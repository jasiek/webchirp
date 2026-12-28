import assert from "node:assert/strict";
import test from "node:test";
import { BrowserSerialBridge } from "../../web/js/serial.ts";
import { errorDetails } from "../../web/js/error-details.ts";
import { isPortSelectionCancelled } from "../../web/js/serial-errors.ts";
import { WebBluetoothSerialPort, createWebBluetoothSerial } from "../../web/js/webbluetooth-serial.ts";
import { bt1adDriver } from "../../web/js/webbluetooth/bt-1ad.ts";
import { ffe0UartDriver } from "../../web/js/webbluetooth/ffe0-uart.ts";
import { TD_BL1_BAUD_CODES, tidradioBl1Driver } from "../../web/js/webbluetooth/tidradio-bl1.ts";
import { makeBluetoothDongle, makeBluetoothRadio, makeTidradioBl1Dongle } from "../support/fake-bluetooth.mjs";
import { withNavigator, tick } from "../support/globals.mjs";

// Open the actual provider without its hardware settling delay in unit tests.
async function openPort(t, dongle = makeBluetoothDongle()) {
  const port = new WebBluetoothSerialPort(dongle.device, { settleMs: 0 });
  t.after(() => port.close());
  await port.open({ baudRate: 9600 });
  return { port, ...dongle };
}

// Exercise the existing buffering/reconfigure bridge with the real BLE port.
async function openBridge(t, dongle = makeBluetoothDongle()) {
  withNavigator(t, { bluetooth: { requestDevice() {} } });
  const port = new WebBluetoothSerialPort(dongle.device, { settleMs: 0 });
  const bridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => port }),
  });
  bridge.setPreferredTransport("webbluetooth");
  t.after(() => bridge.close());
  await bridge.open(9600);
  return { bridge, port, ...dongle };
}

test("Bluetooth chooser lists BT-1AD, built-in FFE0 radios and TIDRADIO TD-BL-1 with both UART services", async (t) => {
  const dongle = makeBluetoothDongle();
  let requested;
  withNavigator(t, { bluetooth: { async requestDevice(options) { requested = options; return dongle.device; } } });
  const port = await createWebBluetoothSerial().requestPort();
  assert.equal(port.device, dongle.device);
  assert.deepEqual(requested, {
    filters: [
      { services: ["0000bf98-0000-1000-8000-00805f9b34fb"] },
      { services: ["0000ffe0-0000-1000-8000-00805f9b34fb"] },
      { namePrefix: "walkie-talkie" },
      { namePrefix: "TIDRADIO" },
    ],
    optionalServices: ["0000ff00-0000-1000-8000-00805f9b34fb", "0000ffe0-0000-1000-8000-00805f9b34fb"],
  });
});

test("open subscribes to FF01 and sends baud as LE32 to AE10 with a write response", async (t) => {
  const { calls, port } = await openPort(t);
  assert.deepEqual(calls, [
    { operation: "connect" },
    { operation: "service:0000ff00-0000-1000-8000-00805f9b34fb" },
    { operation: "characteristic:ff02" },
    { operation: "characteristic:ff01" },
    { operation: "characteristic:ae10" },
    { operation: "ff01:subscribe" },
    { operation: "ae10:response", bytes: [0x80, 0x25, 0, 0] },
  ]);
  await port.reconfigure({ baudRate: 115200 });
  assert.deepEqual(calls.at(-1), { operation: "ae10:response", bytes: [0, 0xc2, 1, 0] });
  const count = calls.length;
  await port.reconfigure({ baudRate: 115200 });
  assert.equal(calls.length, count, "unchanged rate must not reset the UART");
});

test("raw UART writes keep byte windows, twenty-byte chunks and GATT operation order", async (t) => {
  let active = false;
  const dongle = makeBluetoothDongle({ async onOperation(call) {
    if (!call.operation.endsWith(":command") && !call.operation.endsWith(":response")) return;
    assert.equal(active, false, "GATT writes must never overlap");
    active = true;
    await tick();
    active = false;
  } });
  const { port, calls } = await openPort(t, dongle);
  const writer = port.writable.getWriter();
  const source = Uint8Array.from({ length: 47 }, (_, i) => i);
  const write = writer.write(source.subarray(1, 46));
  await tick();
  await Promise.all([write, port.reconfigure({ baudRate: 19200 })]);
  await writer.write(Uint8Array.of(0x06));
  writer.releaseLock();
  assert.deepEqual(calls.filter((call) => call.operation === "ff02:command").map((call) => call.bytes), [
    Array.from(source.slice(1, 21)), Array.from(source.slice(21, 41)), Array.from(source.slice(41, 46)), [6],
  ]);
  assert.deepEqual(calls.slice(-5).map((call) => call.operation), [
    "ff02:command", "ff02:command", "ff02:command", "ae10:response", "ff02:command",
  ]);
});

test("FF01 preserves offset DataViews, buffer ownership and coalesced ACK bytes", async (t) => {
  const { bridge, notify } = await openBridge(t);
  const buffer = Uint8Array.of(0xee, 0x06, 0x41, 0x42, 0x06, 0xff);
  notify(new DataView(buffer.buffer, 1, 4));
  buffer.fill(0);
  notify(new DataView(Uint8Array.of(0x43, 0x44).buffer));
  assert.deepEqual(await bridge.readBytes(1, 100), [6]);
  assert.deepEqual(await bridge.readBytes(5, 100), [0x41, 0x42, 6, 0x43, 0x44]);
});

test("mid-clone baud changes keep the GATT link, streams and buffered input", async (t) => {
  let dongle;
  dongle = makeBluetoothDongle({ async onOperation(call) {
    if (call.operation === "ae10:response" && call.bytes[0] === 0x00) {
      dongle.notify(new DataView(Uint8Array.of(0x22).buffer));
    }
  } });
  const { bridge, port, calls, notify } = await openBridge(t, dongle);
  const reader = bridge.reader;
  const writer = bridge.writer;
  notify(new DataView(Uint8Array.of(0x11).buffer));
  await tick();
  await bridge.reconfigure({ baudRate: 115200 });
  assert.equal(bridge.port, port);
  assert.equal(bridge.reader, reader);
  assert.equal(bridge.writer, writer);
  assert.equal(bridge.baudRate, 115200);
  assert.deepEqual(await bridge.readBytes(2, 100), [0x11, 0x22]);
  assert.equal(calls.filter((call) => call.operation === "connect").length, 1);
  assert.equal(calls.filter((call) => call.operation === "disconnect").length, 0);
});

test("intentional close removes notification listeners without reporting port loss", async (t) => {
  const { port, device, rx } = await openPort(t);
  let losses = 0;
  port.onDisconnect(() => { losses += 1; });
  const reader = port.readable.getReader();
  const pendingRead = reader.read();
  await port.close();
  assert.deepEqual(await pendingRead, { done: true, value: undefined });
  reader.releaseLock();
  assert.equal(device.gatt.connected, false);
  assert.equal(losses, 0);
  assert.equal(device.listenerCount("gattserverdisconnected"), 0);
  assert.equal(rx.listenerCount("characteristicvaluechanged"), 0);
  assert.equal(port.readable, null);
  assert.equal(port.writable, null);
});

test("unexpected BLE link loss tears down the bridge and reports the device", async (t) => {
  const { bridge, device, rx } = await openBridge(t);
  const lost = new Promise((resolve) => { bridge.onPortLost = resolve; });
  device.gatt.disconnect();
  const event = await lost;
  assert.match(event.deviceName, /BT-1AD/);
  assert.equal(bridge.port, null);
  assert.equal(bridge.writer, null);
  // The report does not wait for the transport's close (a lost device's may
  // never settle); this one does settle, and drops its listener.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rx.listenerCount("characteristicvaluechanged"), 0);
});

test("failed partial opens clean up both GATT and event listeners before retry", async () => {
  for (const stage of ["characteristic:ae10", "ff01:subscribe", "ae10:response"]) {
    let fail = true;
    const dongle = makeBluetoothDongle({ async onOperation(call) {
      if (fail && call.operation === stage) throw new Error(`failed ${stage}`);
    } });
    const port = new WebBluetoothSerialPort(dongle.device, { settleMs: 0 });
    await assert.rejects(port.open({ baudRate: 9600 }), /failed/);
    assert.equal(dongle.device.gatt.connected, false);
    assert.equal(dongle.device.listenerCount("gattserverdisconnected"), 0);
    assert.equal(dongle.rx.listenerCount("characteristicvaluechanged"), 0);
    assert.equal(port.readable, null);
    assert.equal(port.writable, null);
    fail = false;
    await port.open({ baudRate: 9600 });
    assert.equal(dongle.device.gatt.connected, true);
    await port.close();
  }
});

test("unsupported BT-1AD UART settings are rejected before subscription or writes", async () => {
  const dongle = makeBluetoothDongle();
  const port = new WebBluetoothSerialPort(dongle.device, { settleMs: 0 });
  for (const options of [{ baudRate: 0 }, { baudRate: 1.5 }, { baudRate: 2 ** 32 },
    { baudRate: 9600, parity: "even" }, { baudRate: 9600, stopBits: 2 },
    { baudRate: 9600, dataBits: 7 }, { baudRate: 9600, flowControl: "hardware" }]) {
    await assert.rejects(port.open(options), /baud rate|8N1/);
  }
  assert.ok(dongle.calls.every((call) => !/:subscribe|:response|:command/.test(call.operation)));
  assert.equal(dongle.device.gatt.connected, false);
});

test("driver probing skips unmatched profiles and identifies BT-1AD without its advertised name", async (t) => {
  const dongle = makeBluetoothDongle();
  dongle.device.name = "Custom advertised name";
  const probes = [];
  const drivers = [
    { async probe() { probes.push("unmatched"); return null; } },
    bt1adDriver,
    { async probe() { throw new Error("Must stop at the first match"); } },
  ];
  const port = new WebBluetoothSerialPort(dongle.device, { drivers, settleMs: 0 });
  t.after(() => port.close());
  await port.open({ baudRate: 9600 });
  assert.deepEqual(probes, ["unmatched"]);
  assert.equal(port.driverName, "BT-1AD");
});

test("missing or incompatible BT-1AD characteristics reject the device without protocol writes", async () => {
  for (const mismatch of ["missing", "properties"]) {
    const dongle = makeBluetoothDongle();
    if (mismatch === "missing") dongle.characteristics.delete("ae10");
    else dongle.rx.properties.indicate = false;
    const port = new WebBluetoothSerialPort(dongle.device, { settleMs: 0 });
    await assert.rejects(port.open({ baudRate: 9600 }), /No supported BLE serial driver/);
    assert.equal(dongle.device.gatt.connected, false);
    assert.equal(dongle.device.listenerCount("gattserverdisconnected"), 0);
    assert.ok(dongle.calls.every((call) => !/:subscribe|:response|:command/.test(call.operation)));
  }
});

test("probe link failures propagate without trying another driver", async () => {
  const dongle = makeBluetoothDongle({ async onOperation(call) {
    if (call.operation.startsWith("service:")) throw new DOMException("Lost link", "NetworkError");
  } });
  const port = new WebBluetoothSerialPort(dongle.device, { drivers: [bt1adDriver,
    { async probe() { assert.fail("Link failures are not profile mismatches"); } },
  ] });
  await assert.rejects(port.open({ baudRate: 9600 }), /Lost link/);
  assert.equal(dongle.device.gatt.connected, false);
});

test("chooser includes every registered profile and deduplicates service permissions", async (t) => {
  const dongle = makeBluetoothDongle();
  let requested;
  withNavigator(t, { bluetooth: { async requestDevice(options) { requested = options; return dongle.device; } } });
  const second = { filters: [{ namePrefix: "Future adapter" }], optionalServices: ["other-service", ...bt1adDriver.optionalServices] };
  await createWebBluetoothSerial({ drivers: [bt1adDriver, second] }).requestPort();
  assert.deepEqual(requested.filters, [...bt1adDriver.filters, ...second.filters]);
  assert.deepEqual(requested.optionalServices, [...bt1adDriver.optionalServices, "other-service"]);
});

test("BLE-only browsers advertise capability and chooser dismissal is a cancellation", async (t) => {
  withNavigator(t, { bluetooth: { async requestDevice() { throw new DOMException("User cancelled", "NotFoundError"); } } });
  const bridge = new BrowserSerialBridge();
  assert.deepEqual(bridge.getCapability(), { supported: true, native: false, webusb: false, webbluetooth: true });
  bridge.setPreferredTransport("webbluetooth");
  await assert.rejects(bridge.open(9600), isPortSelectionCancelled);
  assert.equal(bridge.port, null);
  assert.equal(bridge.writer, null);
});

test("explicit Bluetooth selection overrides wired providers and fails clearly when absent", async (t) => {
  const native = { requestPort() {} };
  const bluetooth = { requestPort() {} };
  withNavigator(t, { serial: native, usb: {}, bluetooth: { requestDevice() {} } });
  const bridge = new BrowserSerialBridge({ createWebBluetoothSerial: () => bluetooth });
  assert.equal(bridge._ensureSerial(), native, "auto preserves native serial priority");
  bridge.setPreferredTransport("webbluetooth");
  assert.equal(bridge._ensureSerial(), bluetooth);
  assert.equal(bridge.transport, "webbluetooth");
  delete navigator.bluetooth;
  bridge.setPreferredTransport("webbluetooth");
  assert.throws(() => bridge._ensureSerial(), /Web Bluetooth is not supported/);
});

// Built-in radio Bluetooth (FFE0/FFE1): one characteristic both ways, no rate.
async function openRadio(t, radio = makeBluetoothRadio()) {
  const port = new WebBluetoothSerialPort(radio.device, { settleMs: 0 });
  t.after(() => port.close());
  await port.open({ baudRate: 115200 });
  return { port, ...radio };
}

test("a built-in FFE0 radio is matched after BT-1AD misses, subscribed and never sent a rate", async (t) => {
  const { calls, port } = await openRadio(t);
  assert.equal(port.driverName, "Built-in Bluetooth (FFE0)");
  assert.deepEqual(calls, [
    { operation: "connect" },
    { operation: "service:0000ff00-0000-1000-8000-00805f9b34fb" },
    { operation: "service:0000ffe0-0000-1000-8000-00805f9b34fb" },
    { operation: "characteristic:ffe1" },
    { operation: "ffe1:subscribe" },
  ]);
  await port.reconfigure({ baudRate: 9600 });
  assert.equal(calls.length, 5, "a rate change must not touch the radio");
  assert.deepEqual(port.capabilities, { framing: false, signals: false, reconfigure: "update" });
});

test("FFE1 writes go out in acknowledged twenty-byte chunks, in order", async (t) => {
  const { calls, port } = await openRadio(t);
  const writer = port.writable.getWriter();
  const bytes = Uint8Array.from({ length: 45 }, (_, i) => i);
  await writer.write(bytes);
  writer.releaseLock();
  const writes = calls.filter((call) => call.operation.startsWith("ffe1:") && call.bytes);
  assert.deepEqual(writes.map((call) => call.operation), ["ffe1:response", "ffe1:response", "ffe1:response"]);
  assert.deepEqual(writes.flatMap((call) => call.bytes), Array.from(bytes));
  assert.deepEqual(writes.map((call) => call.bytes.length), [20, 20, 5]);
});

test("FFE1 without write responses falls back to unacknowledged writes", async (t) => {
  const radio = makeBluetoothRadio({ properties: { writeWithoutResponse: true, notify: true } });
  const { calls, port } = await openRadio(t, radio);
  const writer = port.writable.getWriter();
  await writer.write(Uint8Array.of(1, 2, 3));
  writer.releaseLock();
  assert.deepEqual(calls.at(-1), { operation: "ffe1:command", bytes: [1, 2, 3] });
});

test("FFE1 notifications reach the readable stream", async (t) => {
  const radio = makeBluetoothRadio({ echo: true });
  const { port } = await openRadio(t, radio);
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  await writer.write(Uint8Array.of(0x06));
  writer.releaseLock();
  const { value } = await reader.read();
  reader.releaseLock();
  assert.deepEqual(Array.from(value), [0x06]);
});

test("an FFE1 that cannot notify or be written is not a radio UART", async () => {
  for (const properties of [{ write: true }, { notify: true }]) {
    const radio = makeBluetoothRadio({ properties });
    const port = new WebBluetoothSerialPort(radio.device, { settleMs: 0 });
    await assert.rejects(port.open({ baudRate: 115200 }), /No supported BLE serial driver/);
    assert.equal(radio.device.gatt.connected, false);
    assert.ok(radio.calls.every((call) => !/:subscribe|:response|:command/.test(call.operation)));
  }
});

test("built-in Bluetooth refuses settings other than 8N1 before subscribing", async () => {
  const radio = makeBluetoothRadio();
  const port = new WebBluetoothSerialPort(radio.device, { drivers: [ffe0UartDriver] });
  await assert.rejects(port.open({ baudRate: 115200, parity: "even" }), /8N1/);
  assert.ok(radio.calls.every((call) => call.operation !== "ffe1:subscribe"));
});

// TIDRADIO TD-BL-1: FF01/FF02 radio UART + FF21/FF22 AT channel with AT+RST reboot on baud change.
const FAST_BL1_OPTIONS = {
  baudWriteDelayMs: 0,
  atTimeoutMs: 300,
  disconnectTimeoutMs: 200,
  reconnectDelayMs: 0,
  reconnectIntervalMs: 1,
  reconnectTimeoutMs: 500,
};

async function openBl1(t, dongle = makeTidradioBl1Dongle(), baudRate = 115200, extraOptions = {}) {
  const port = new WebBluetoothSerialPort(dongle.device, { ...FAST_BL1_OPTIONS, ...extraOptions });
  t.after(() => port.close());
  await port.open({ baudRate });
  return { port, ...dongle };
}

test("TD-BL-1 is matched by GATT profile and skips AT+RST when stored baud already matches", async (t) => {
  const dongle = makeTidradioBl1Dongle({ baud: 115200 });
  dongle.device.name = "Renamed dongle";
  const { port, calls, state } = await openBl1(t, dongle, 115200);
  assert.equal(port.driverName, "TIDRADIO TD-BL-1");
  assert.deepEqual(port.capabilities, { framing: false, signals: false, reconfigure: "update" });
  assert.equal(state.connections, 1, "matching baud rate must not reboot or reconnect");
  const atWrites = calls.filter((call) => call.operation === "ff22:response").map((call) => call.text);
  assert.deepEqual(atWrites, ["AT+BAUD?\r\n"]);
  await port.reconfigure({ baudRate: 115200 });
  assert.equal(calls.filter((call) => call.operation === "ff22:response").length, 1);
});

test("TD-BL-1 changes baud via AT+BAUD=<code>, AT+RST, retries reconnect, rebinds and verifies", async (t) => {
  assert.deepEqual(TD_BL1_BAUD_CODES, { 9600: 2, 38400: 5, 57600: 6, 115200: 7 });
  for (const [baudText, code] of Object.entries(TD_BL1_BAUD_CODES)) {
    const targetBaud = Number(baudText);
    const initialBaud = targetBaud === 115200 ? 9600 : 115200;
    const dongle = makeTidradioBl1Dongle({
      baud: initialBaud,
      echo: true,
      failReconnects: 2,
      rstRejectsWrite: true,
    });
    const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
    let losses = 0;
    port.onDisconnect(() => { losses += 1; });
    await port.open({ baudRate: targetBaud });
    assert.equal(losses, 0, "expected AT+RST reboot must not report port loss");
    assert.equal(dongle.state.activeBaud, targetBaud);
    assert.equal(dongle.state.connections, 2);
    const atWrites = dongle.calls.filter((call) => call.operation === "ff22:response").map((call) => call.text);
    assert.deepEqual(atWrites, ["AT+BAUD?\r\n", `AT+BAUD=${code}\r\n`, "AT+RST\r\n", "AT+BAUD?\r\n"]);

    // Verify radio data flows over the rebound post-reset characteristics.
    const writer = port.writable.getWriter();
    const reader = port.readable.getReader();
    await writer.write(Uint8Array.of(0x55, 0xaa));
    const { value } = await reader.read();
    reader.releaseLock();
    writer.releaseLock();
    assert.deepEqual(Array.from(value), [0x55, 0xaa]);

    await port.close();
    assert.equal(dongle.device.listenerCount("gattserverdisconnected"), 0);
    for (const char of dongle.allCharacteristics) {
      assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
    }
  }
});

test("TD-BL-1 mid-session reconfigure survives AT+RST with streams and buffered bytes intact", async (t) => {
  const dongle = makeTidradioBl1Dongle({ baud: 9600, echo: true });
  withNavigator(t, { bluetooth: { requestDevice() {} } });
  const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
  const bridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => port }),
  });
  bridge.setPreferredTransport("webbluetooth");
  t.after(() => bridge.close());
  let losses = 0;
  bridge.onPortLost = () => { losses += 1; };

  await bridge.open(9600);
  const reader = bridge.reader;
  const writer = bridge.writer;
  dongle.notify(new DataView(Uint8Array.of(0x11).buffer));
  await tick();

  await bridge.reconfigure({ baudRate: 57600 });
  assert.equal(losses, 0);
  assert.equal(bridge.port, port);
  assert.equal(bridge.reader, reader);
  assert.equal(bridge.writer, writer);
  assert.equal(bridge.baudRate, 57600);
  assert.equal(dongle.state.activeBaud, 57600);

  await bridge.writeBytes([0x22]);
  assert.deepEqual(await bridge.readBytes(2, 500), [0x11, 0x22]);
});

test("TD-BL-1 AT parser strips NUL padding, handles chunked replies and offset DataViews", async (t) => {
  const encoder = new TextEncoder();
  const dongle = makeTidradioBl1Dongle({
    baud: 38400,
    onAtCommand(cmd, { notifyAt }) {
      if (cmd !== "AT+BAUD?") return false;
      setImmediate(() => {
        notifyAt(new Uint8Array([0, 0, 0]));
        const padded = encoder.encode("XX+BAUD: 38400YY");
        notifyAt(new DataView(padded.buffer, 2, padded.length - 4));
        notifyAt("bps\r\nOK\0\0\0");
      });
      return true;
    },
  });
  const { port, state } = await openBl1(t, dongle, 38400);
  assert.equal(port.driverName, "TIDRADIO TD-BL-1");
  assert.equal(state.connections, 1);
});

test("TD-BL-1 writes 20-byte chunks to FF02 without response, falling back to with-response", async (t) => {
  const { port, calls } = await openBl1(t, makeTidradioBl1Dongle({ baud: 115200 }), 115200);
  const writer = port.writable.getWriter();
  const bytes = Uint8Array.from({ length: 45 }, (_, i) => i);
  await writer.write(bytes);
  writer.releaseLock();
  const writes = calls.filter((call) => call.operation === "ff02:command");
  assert.deepEqual(writes.map((call) => call.bytes.length), [20, 20, 5]);
  assert.deepEqual(writes.flatMap((call) => call.bytes), Array.from(bytes));

  const ackDongle = makeTidradioBl1Dongle({ baud: 115200, txProperties: { write: true, writeWithoutResponse: false } });
  const ack = await openBl1(t, ackDongle, 115200);
  const ackWriter = ack.port.writable.getWriter();
  await ackWriter.write(Uint8Array.of(1, 2, 3));
  ackWriter.releaseLock();
  assert.deepEqual(ackDongle.calls.at(-1), { operation: "ff02:response", bytes: [1, 2, 3] });
});

test("TD-BL-1 refuses unsupported baud rates and non-8N1 framing before subscribing", async () => {
  for (const options of [
    { baudRate: 19200 },
    { baudRate: 4800 },
    { baudRate: 0 },
    { baudRate: 9600, parity: "even" },
    { baudRate: 9600, stopBits: 2 },
    { baudRate: 9600, dataBits: 7 },
    { baudRate: 9600, flowControl: "hardware" },
  ]) {
    const dongle = makeTidradioBl1Dongle();
    const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
    await assert.rejects(port.open(options), /9600, 38400, 57600, 115200|8N1/);
    assert.ok(dongle.calls.every((call) => !/:subscribe|:response|:command/.test(call.operation)));
    assert.equal(dongle.device.gatt.connected, false);
  }
});

test("missing or incompatible TD-BL-1 characteristics reject without protocol writes", async () => {
  const cases = [
    { omitCharacteristics: ["ff22"] },
    { omitCharacteristics: ["ff21"] },
    { atProperties: { write: false, writeWithoutResponse: true } },
    { atReplyProperties: { notify: false } },
    { rxProperties: { notify: false, indicate: true } },
    { txProperties: { write: false, writeWithoutResponse: false } },
  ];
  for (const config of cases) {
    const dongle = makeTidradioBl1Dongle(config);
    const port = new WebBluetoothSerialPort(dongle.device, { drivers: [tidradioBl1Driver], ...FAST_BL1_OPTIONS });
    await assert.rejects(port.open({ baudRate: 115200 }), /No supported BLE serial driver/);
    assert.equal(dongle.device.gatt.connected, false);
    assert.ok(dongle.calls.every((call) => !/:subscribe|:response|:command/.test(call.operation)));
  }
});

test("TD-BL-1 close during post-reset wait aborts immediately without leaking listeners", async () => {
  const dongle = makeTidradioBl1Dongle({ baud: 115200 });
  const port = new WebBluetoothSerialPort(dongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectDelayMs: 10000,
  });
  const opening = port.open({ baudRate: 9600 });
  opening.catch(() => {});
  // Wait until AT+RST has dropped the link and the port is sleeping before reconnect.
  const deadline = Date.now() + 500;
  while (dongle.calls.every((call) => call.text !== "AT+RST\r\n") && Date.now() < deadline) {
    await tick();
  }
  await tick();
  const started = Date.now();
  await port.close();
  await assert.rejects(opening, /closed/);
  assert.ok(Date.now() - started < 500, "close() must abort the reboot delay instead of waiting for it");
  assert.equal(dongle.device.listenerCount("gattserverdisconnected"), 0);
  for (const char of dongle.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }
});

test("TD-BL-1 reports failure cleanly on AT timeout, bad post-reset baud or failed reconnect", async () => {
  // 1. AT+BAUD? times out (no reply on FF21).
  const silent = makeTidradioBl1Dongle({ onAtCommand: () => true });
  const silentPort = new WebBluetoothSerialPort(silent.device, { ...FAST_BL1_OPTIONS, atTimeoutMs: 30 });
  await assert.rejects(silentPort.open({ baudRate: 115200 }), /timed out waiting for reply to AT\+BAUD\?/);
  assert.equal(silent.device.gatt.connected, false);
  for (const char of silent.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }

  // 2. Dongle fails to reconnect after AT+RST during reconfigure.
  const dying = makeTidradioBl1Dongle({ baud: 9600, failReconnects: 100 });
  const dyingPort = new WebBluetoothSerialPort(dying.device, {
    ...FAST_BL1_OPTIONS,
    reconnectTimeoutMs: 15,
    reconnectIntervalMs: 5,
  });
  let losses = 0;
  dyingPort.onDisconnect(() => { losses += 1; });
  await dyingPort.open({ baudRate: 9600 });
  await assert.rejects(dyingPort.reconfigure({ baudRate: 115200 }), /did not reconnect after resetting/);
  assert.equal(losses, 1);
  await dyingPort.close();

  // 3. Dongle comes back reporting the old baud rate instead of the requested one.
  const stubborn = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd, { notifyAt }) {
      if (cmd !== "AT+BAUD?") return false;
      setImmediate(() => notifyAt("+BAUD: 9600bps\r\nOK"));
      return true;
    },
  });
  const stubbornPort = new WebBluetoothSerialPort(stubborn.device, FAST_BL1_OPTIONS);
  await assert.rejects(
    stubbornPort.open({ baudRate: 115200 }),
    /reported 9600 baud after switching to 115200 baud/,
  );
  assert.equal(stubborn.device.gatt.connected, false);

  // 4. A transient startNotifications failure during post-reset reconnect cleans
  // up partial listeners and succeeds on the next retry.
  let failedOnce = false;
  const flaky = makeTidradioBl1Dongle({
    baud: 115200,
    echo: true,
    async onOperation(call) {
      if (flaky.state.connections === 2 && !failedOnce && call.operation === "ff01:subscribe") {
        failedOnce = true;
        throw new DOMException("Transient GATT error after reboot", "NetworkError");
      }
    },
  });
  const flakyPort = new WebBluetoothSerialPort(flaky.device, FAST_BL1_OPTIONS);
  await flakyPort.open({ baudRate: 9600 });
  assert.equal(flaky.state.connections, 3);
  await flakyPort.close();
  for (const char of flaky.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }

  // 5. If post-reset AT+BAUD? fails after a reboot, a subsequent rollback
  // reconfigure to the previous rate does not treat stale port options as a
  // no-op and actually switches the dongle back.
  let baudQueries = 0;
  const rollbackDongle = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd, { notifyAt }) {
      if (cmd !== "AT+BAUD?") return false;
      baudQueries += 1;
      if (baudQueries === 2) {
        setImmediate(() => notifyAt("ERROR\r\n"));
        return true;
      }
      return false;
    },
  });
  const rollbackPort = new WebBluetoothSerialPort(rollbackDongle.device, FAST_BL1_OPTIONS);
  await rollbackPort.open({ baudRate: 9600 });
  await assert.rejects(rollbackPort.reconfigure({ baudRate: 115200 }), /rejected AT\+BAUD\?/);
  assert.equal(rollbackDongle.state.activeBaud, 115200);
  await rollbackPort.reconfigure({ baudRate: 9600 });
  assert.equal(rollbackDongle.state.activeBaud, 9600);
  await rollbackPort.close();
});

test("TD-BL-1 fake rejects stale pre-reset GATT handles after reconnect", async (t) => {
  const dongle = makeTidradioBl1Dongle({ baud: 9600, echo: true });
  const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
  t.after(() => port.close());
  await port.open({ baudRate: 9600 });
  const oldTx = dongle.tx;
  const oldAt = dongle.at;

  await port.reconfigure({ baudRate: 115200 });
  assert.notEqual(dongle.tx, oldTx);
  assert.notEqual(dongle.at, oldAt);
  await assert.rejects(oldTx.writeValueWithoutResponse(Uint8Array.of(0x55)), /no longer valid/);
  await assert.rejects(oldAt.writeValueWithResponse(new TextEncoder().encode("AT+BAUD?\r\n")), /no longer valid/);
});

test("TD-BL-1 preserves live link and original error when AT+RST fails without disconnecting", async (t) => {
  const dongle = makeTidradioBl1Dongle({
    baud: 9600,
    echo: true,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+RST\r\n") {
        throw new DOMException("GATT operation already in progress.", "NetworkError");
      }
    },
  });
  withNavigator(t, { bluetooth: { requestDevice() {} } });
  const port = new WebBluetoothSerialPort(dongle.device, { ...FAST_BL1_OPTIONS, disconnectTimeoutMs: 20 });
  const bridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => port }),
  });
  bridge.setPreferredTransport("webbluetooth");
  t.after(() => bridge.close());
  let losses = 0;
  bridge.onPortLost = () => { losses += 1; };

  await bridge.open(9600);
  await assert.rejects(
    bridge.reconfigure({ baudRate: 115200 }),
    /GATT operation already in progress/,
  );
  assert.equal(losses, 0, "recoverable reset write error must not drop the session");
  assert.equal(dongle.device.gatt.connected, true);
  assert.equal(bridge.port, port);
  assert.equal(bridge.baudRate, 9600);
  assert.equal(dongle.state.activeBaud, 9600);
  assert.equal(dongle.state.storedBaud, 9600, "rollback must restore persisted baud in flash");
  // Live FF01/FF02 streams remain usable after rollback.
  await bridge.writeBytes([0x42]);
  assert.deepEqual(await bridge.readBytes(1, 500), [0x42]);
});

test("TD-BL-1 keeps receiving FF01 bytes until AT+RST disconnects the link", async (t) => {
  let dongle;
  dongle = makeTidradioBl1Dongle({
    baud: 9600,
    echo: true,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+RST\r\n") {
        dongle.notify(new DataView(Uint8Array.of(0x02).buffer));
      }
    },
  });
  withNavigator(t, { bluetooth: { requestDevice() {} } });
  const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
  const bridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => port }),
  });
  bridge.setPreferredTransport("webbluetooth");
  t.after(() => bridge.close());

  await bridge.open(9600);
  dongle.notify(new DataView(Uint8Array.of(0x01).buffer));
  await tick();

  await bridge.reconfigure({ baudRate: 115200 });
  await bridge.writeBytes([0x03]);
  assert.deepEqual(await bridge.readBytes(3, 500), [0x01, 0x02, 0x03]);
});

test("TD-BL-1 bounds in-flight reconnect attempts by deadline and unblocks close()", async () => {
  // 1. A slow connect() exceeding reconnectTimeoutMs times out promptly and
  // cleans up its late connection without rebinding.
  let lateTimer;
  const slowDongle = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "connect" && slowDongle.state.connections >= 1) {
        await new Promise((resolve) => { lateTimer = setTimeout(resolve, 120); });
      }
    },
  });
  const slowPort = new WebBluetoothSerialPort(slowDongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectTimeoutMs: 15,
    reconnectIntervalMs: 5,
  });
  let losses = 0;
  slowPort.onDisconnect(() => { losses += 1; });
  await slowPort.open({ baudRate: 9600 });
  const started = Date.now();
  await assert.rejects(slowPort.reconfigure({ baudRate: 115200 }), /did not reconnect after resetting/);
  assert.ok(Date.now() - started < 100, "reconnect must not wait for a slow connect() past the budget");
  assert.equal(losses, 1);
  // Wait for the late connect() to settle and verify it disconnects without rebinding.
  await new Promise((resolve) => setTimeout(resolve, 150));
  clearTimeout(lateTimer);
  assert.equal(slowDongle.device.gatt.connected, false);
  for (const char of slowDongle.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }
  await slowPort.close();

  // 2. An unresolved connect() does not block port.close().
  let releaseConnect;
  const stalledDongle = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "connect" && stalledDongle.state.connections >= 1) {
        await new Promise((resolve) => { releaseConnect = resolve; });
      }
    },
  });
  const stalledPort = new WebBluetoothSerialPort(stalledDongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectTimeoutMs: 10000,
  });
  await stalledPort.open({ baudRate: 9600 });
  const reconfiguring = stalledPort.reconfigure({ baudRate: 115200 });
  reconfiguring.catch(() => {});
  const deadline = Date.now() + 500;
  while (!releaseConnect && Date.now() < deadline) {
    await tick();
  }
  assert.ok(releaseConnect, "expected stalled reconnect attempt to start");
  const closeStarted = Date.now();
  await stalledPort.close();
  assert.ok(Date.now() - closeStarted < 200, "close() must not hang behind an unresolved connect()");
  await assert.rejects(reconfiguring, /closed/);
  releaseConnect();
  await tick();
  assert.equal(stalledDongle.device.gatt.connected, false);
});

test("TD-BL-1 late reconnect cleanup on an abandoned port never disconnects a new port on the same device", async (t) => {
  let releaseLateSubscribe;
  const dongle = makeTidradioBl1Dongle({
    baud: 9600,
    echo: true,
    async onOperation(call) {
      if (call.operation === "ff01:subscribe" && dongle.state.connections === 2 && !releaseLateSubscribe) {
        await new Promise((resolve) => { releaseLateSubscribe = resolve; });
      }
    },
  });
  const firstPort = new WebBluetoothSerialPort(dongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectTimeoutMs: 15,
    reconnectIntervalMs: 5,
  });
  await firstPort.open({ baudRate: 9600 });
  await assert.rejects(firstPort.reconfigure({ baudRate: 115200 }), /did not reconnect after resetting/);
  assert.ok(releaseLateSubscribe, "expected post-reset FF01 subscribe to still be pending");
  await firstPort.close();

  // User picks the same BluetoothDevice again, producing a second wrapper.
  const secondPort = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
  t.after(() => secondPort.close());
  let secondLosses = 0;
  secondPort.onDisconnect(() => { secondLosses += 1; });
  await secondPort.open({ baudRate: 115200 });

  // Now the first wrapper's abandoned subscribe resolves late.
  releaseLateSubscribe();
  await tick();
  assert.equal(secondLosses, 0, "late cleanup from an old wrapper must not fire loss on the new port");
  assert.equal(dongle.device.gatt.connected, true);

  // Confirm the second port is still usable.
  const writer = secondPort.writable.getWriter();
  const reader = secondPort.readable.getReader();
  await writer.write(Uint8Array.of(0x99));
  const { value } = await reader.read();
  reader.releaseLock();
  writer.releaseLock();
  assert.deepEqual(Array.from(value), [0x99]);
});

test("TD-BL-1 bounds a stalled initial AT+BAUD? write by atTimeoutMs and close()", async () => {
  // 1. Stalled FF22 write times out at atTimeoutMs instead of blocking open().
  let releaseWrite1;
  const dongle1 = makeTidradioBl1Dongle({
    baud: 115200,
    async onOperation(call) {
      if (call.operation === "ff22:response" && !releaseWrite1) {
        await new Promise((resolve) => { releaseWrite1 = resolve; });
      }
    },
  });
  const port1 = new WebBluetoothSerialPort(dongle1.device, { ...FAST_BL1_OPTIONS, atTimeoutMs: 15 });
  const started = Date.now();
  await assert.rejects(port1.open({ baudRate: 115200 }), /timed out waiting for reply to AT\+BAUD\?/);
  assert.ok(Date.now() - started < 100, "stalled AT+BAUD? write must time out promptly");
  assert.equal(dongle1.device.gatt.connected, false);
  releaseWrite1?.();
  await tick();

  // 2. Closing the port while AT+BAUD? write is stalled unblocks close() immediately.
  let releaseWrite2;
  const dongle2 = makeTidradioBl1Dongle({
    baud: 115200,
    async onOperation(call) {
      if (call.operation === "ff22:response" && !releaseWrite2) {
        await new Promise((resolve) => { releaseWrite2 = resolve; });
      }
    },
  });
  const port2 = new WebBluetoothSerialPort(dongle2.device, { ...FAST_BL1_OPTIONS, atTimeoutMs: 10000 });
  const opening = port2.open({ baudRate: 115200 });
  opening.catch(() => {});
  const deadline = Date.now() + 500;
  while (!releaseWrite2 && Date.now() < deadline) {
    await tick();
  }
  assert.ok(releaseWrite2, "expected stalled AT+BAUD? write to be in flight");
  const closeStarted = Date.now();
  await port2.close();
  assert.ok(Date.now() - closeStarted < 200, "close() must not block on a stalled AT+BAUD? write");
  await assert.rejects(opening, /closed/);
  releaseWrite2();
  await tick();
});

test("TD-BL-1 bounds a stalled AT+RST write by timeout and close()", async () => {
  // 1. Stalled AT+RST write times out promptly at atTimeoutMs without
  // leaving _reconnecting stuck suppressing future disconnects.
  let releaseRst1;
  const dongle1 = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+RST\r\n" && !releaseRst1) {
        await new Promise((resolve) => { releaseRst1 = resolve; });
      }
    },
  });
  const port1 = new WebBluetoothSerialPort(dongle1.device, {
    ...FAST_BL1_OPTIONS,
    atTimeoutMs: 15,
    disconnectTimeoutMs: 5000,
  });
  await port1.open({ baudRate: 9600 });
  const started = Date.now();
  await assert.rejects(port1.reconfigure({ baudRate: 115200 }), /Timed out writing reset command/);
  assert.ok(Date.now() - started < 100, "stalled AT+RST write must time out promptly");
  // Link stayed alive; a subsequent real disconnect is not suppressed.
  let losses = 0;
  port1.onDisconnect(() => { losses += 1; });
  dongle1.device.gatt.disconnect();
  assert.equal(losses, 1);
  releaseRst1?.();
  await port1.close();

  // 2. Closing the port while AT+RST write is stalled unblocks close() immediately.
  let releaseRst2;
  const dongle2 = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+RST\r\n" && !releaseRst2) {
        await new Promise((resolve) => { releaseRst2 = resolve; });
      }
    },
  });
  const port2 = new WebBluetoothSerialPort(dongle2.device, {
    ...FAST_BL1_OPTIONS,
    atTimeoutMs: 10000,
    disconnectTimeoutMs: 10000,
  });
  await port2.open({ baudRate: 9600 });
  const reconfiguring = port2.reconfigure({ baudRate: 115200 });
  reconfiguring.catch(() => {});
  const deadline = Date.now() + 500;
  while (!releaseRst2 && Date.now() < deadline) {
    await tick();
  }
  assert.ok(releaseRst2, "expected stalled AT+RST write to be in flight");
  const closeStarted = Date.now();
  await port2.close();
  assert.ok(Date.now() - closeStarted < 200, "close() must not block on a stalled AT+RST write");
  await assert.rejects(reconfiguring, /closed/);
  releaseRst2();
  await tick();
});

test("TD-BL-1 bounds a stalled initial FF21 startNotifications() by atTimeoutMs and close()", async () => {
  // 1. Stalled initial FF21 subscribe times out promptly and cleans up on late settlement.
  let releaseSub1;
  const dongle1 = makeTidradioBl1Dongle({
    baud: 115200,
    async onOperation(call) {
      if (call.operation === "ff21:subscribe" && !releaseSub1) {
        await new Promise((resolve) => { releaseSub1 = resolve; });
      }
    },
  });
  const port1 = new WebBluetoothSerialPort(dongle1.device, { ...FAST_BL1_OPTIONS, atTimeoutMs: 15 });
  const started = Date.now();
  await assert.rejects(port1.open({ baudRate: 115200 }), /timed out enabling AT notifications/);
  assert.ok(Date.now() - started < 100, "stalled initial FF21 subscribe must time out promptly");
  assert.equal(dongle1.device.gatt.connected, false);
  releaseSub1?.();
  await tick();
  for (const char of dongle1.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }

  // 2. Closing the port while initial FF21 subscribe is stalled unblocks close() immediately.
  let releaseSub2;
  const dongle2 = makeTidradioBl1Dongle({
    baud: 115200,
    async onOperation(call) {
      if (call.operation === "ff21:subscribe" && !releaseSub2) {
        await new Promise((resolve) => { releaseSub2 = resolve; });
      }
    },
  });
  const port2 = new WebBluetoothSerialPort(dongle2.device, { ...FAST_BL1_OPTIONS, atTimeoutMs: 10000 });
  const opening = port2.open({ baudRate: 115200 });
  opening.catch(() => {});
  const deadline = Date.now() + 500;
  while (!releaseSub2 && Date.now() < deadline) {
    await tick();
  }
  assert.ok(releaseSub2, "expected stalled FF21 subscribe to be in flight");
  const closeStarted = Date.now();
  await port2.close();
  assert.ok(Date.now() - closeStarted < 200, "close() must not block on a stalled FF21 subscribe");
  await assert.rejects(opening, /closed/);
  releaseSub2();
  await tick();
  for (const char of dongle2.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }
});

test("TD-BL-1 reconnect preserves underlying GATT error type, cause and stack in diagnostics", async (t) => {
  withNavigator(t, { bluetooth: { requestDevice() {} } });

  const makeFailingDongle = () => {
    const dongle = makeTidradioBl1Dongle({
      baud: 9600,
      async onOperation(call) {
        if (call.operation === "ff21:subscribe" && dongle.state.connections >= 2) {
          throw new DOMException("FF21 permission denied", "SecurityError");
        }
      },
    });
    return dongle;
  };

  // 1. Direct WebBluetoothSerialPort.reconfigure().
  const dongle = makeFailingDongle();
  const port = new WebBluetoothSerialPort(dongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectTimeoutMs: 25,
    reconnectIntervalMs: 5,
  });
  await port.open({ baudRate: 9600 });
  await assert.rejects(
    port.reconfigure({ baudRate: 115200 }),
    (error) => {
      assert.equal(error.name, "SecurityError");
      assert.match(error.message, /SecurityError: FF21 permission denied/);
      assert.equal(error.cause?.name, "SecurityError");
      assert.equal(error.cause?.message, "FF21 permission denied");
      const details = errorDetails(error);
      assert.match(details, /FF21 permission denied/);
      assert.match(details, /Caused by:/);
      return true;
    },
  );
  await port.close();

  // 2. BrowserSerialBridge.reconfigure() (mid-clone) and applyBaudRate()
  // (clone-start): port-loss teardown must not overwrite the GATT failure with
  // "Bluetooth serial port was closed." before the bridge wraps it.
  for (const mode of ["reconfigure", "applyBaudRate"]) {
    const bridgeDongle = makeFailingDongle();
    const bridgePort = new WebBluetoothSerialPort(bridgeDongle.device, {
      ...FAST_BL1_OPTIONS,
      reconnectTimeoutMs: 25,
      reconnectIntervalMs: 5,
    });
    const bridge = new BrowserSerialBridge({
      createWebBluetoothSerial: () => ({ requestPort: async () => bridgePort }),
    });
    bridge.setPreferredTransport("webbluetooth");
    t.after(() => bridge.close());
    let lostCount = 0;
    bridge.onPortLost = () => { lostCount += 1; };
    await bridge.open(9600);
    await assert.rejects(
      mode === "reconfigure"
        ? bridge.reconfigure({ baudRate: 115200 })
        : bridge.applyBaudRate(115200),
      (error) => {
        assert.doesNotMatch(error.message, /port was closed/);
        assert.match(error.message, /SecurityError: FF21 permission denied/);
        assert.equal(error.cause?.name, "SecurityError");
        assert.equal(error.cause?.cause?.name, "SecurityError");
        const details = errorDetails(error);
        assert.match(details, /SecurityError: FF21 permission denied/);
        assert.match(details, /Caused by:/);
        return true;
      },
    );
    assert.equal(lostCount, 1);
  }
});

test("TD-BL-1 fake gates FF01 and FF21 notifications on per-connection startNotifications()", async () => {
  const dongle = makeTidradioBl1Dongle({ baud: 115200 });
  await dongle.device.gatt.connect();
  let rxEvents = 0;
  let atEvents = 0;
  dongle.rx.addEventListener("characteristicvaluechanged", () => { rxEvents += 1; });
  dongle.atReply.addEventListener("characteristicvaluechanged", () => { atEvents += 1; });

  dongle.notify(Uint8Array.of(0x01));
  dongle.notifyAt("+BAUD: 115200bps\r\nOK");
  assert.equal(rxEvents, 0, "FF01 must stay silent before startNotifications()");
  assert.equal(atEvents, 0, "FF21 must stay silent before startNotifications()");

  await dongle.rx.startNotifications();
  await dongle.atReply.startNotifications();
  dongle.notify(Uint8Array.of(0x02));
  dongle.notifyAt("+BAUD: 115200bps\r\nOK");
  assert.equal(rxEvents, 1);
  assert.equal(atEvents, 1);
  dongle.device.gatt.disconnect();
});

test("TD-BL-1 fake invalidates pre-reset service handles and enforces characteristic property flags", async (t) => {
  const dongle = makeTidradioBl1Dongle({ baud: 9600 });
  const port = new WebBluetoothSerialPort(dongle.device, FAST_BL1_OPTIONS);
  t.after(() => port.close());
  await port.open({ baudRate: 9600 });
  const preResetService = await dongle.device.gatt.getPrimaryService("0000ff00-0000-1000-8000-00805f9b34fb");
  // FF22 supports write-with-response only; write-without-response must fail.
  await assert.rejects(
    dongle.at.writeValueWithoutResponse(new TextEncoder().encode("AT+BAUD?\r\n")),
    (error) => error.name === "NotSupportedError",
  );

  await port.reconfigure({ baudRate: 115200 });
  await assert.rejects(
    preResetService.getCharacteristic("0000ff01-0000-1000-8000-00805f9b34fb"),
    /service is no longer valid/,
  );
});

test("close() during stalled open() stages or multi-chunk writes aborts immediately and cleans up late GATT state", async () => {
  for (const stalledOp of ["connect", "characteristic:ff22", "ff01:subscribe"]) {
    let release;
    const dongle = makeTidradioBl1Dongle({
      baud: 115200,
      async onOperation(call) {
        if (call.operation === stalledOp && !release) {
          await new Promise((resolve) => { release = resolve; });
        }
      },
    });
    const port = new WebBluetoothSerialPort(dongle.device, {
      ...FAST_BL1_OPTIONS,
      drivers: [tidradioBl1Driver],
    });
    const opening = port.open({ baudRate: 115200 });
    opening.catch(() => {});
    const deadline = Date.now() + 500;
    while (!release && Date.now() < deadline) {
      await tick();
    }
    assert.ok(release, `expected ${stalledOp} to stall during open()`);
    // Concurrent open() on the same port while opening is in flight must reject without clobbering.
    await assert.rejects(port.open({ baudRate: 115200 }), /already open/);

    const started = Date.now();
    await port.close();
    await assert.rejects(opening, /closed/);
    assert.ok(Date.now() - started < 200, `close() and open() must settle immediately during ${stalledOp}`);

    // Release the stalled GATT operation and verify late completion disconnects and leaves no listeners.
    release();
    await tick();
    await tick();
    assert.equal(dongle.device.gatt.connected, false, `late ${stalledOp} must not leave GATT connected`);
    assert.equal(dongle.device.listenerCount("gattserverdisconnected"), 0);
    for (const char of dongle.allCharacteristics) {
      assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
    }
  }

  // Stalled multi-chunk UART write unblocks close() and stops issuing further chunks.
  let releaseChunk;
  const writeDongle = makeTidradioBl1Dongle({
    baud: 115200,
    async onOperation(call) {
      if (call.operation === "ff02:command" && !releaseChunk) {
        await new Promise((resolve) => { releaseChunk = resolve; });
      }
    },
  });
  const writePort = new WebBluetoothSerialPort(writeDongle.device, FAST_BL1_OPTIONS);
  await writePort.open({ baudRate: 115200 });
  const writer = writePort.writable.getWriter();
  const writing = writer.write(new Uint8Array(80));
  writing.catch(() => {});
  const deadline = Date.now() + 500;
  while (!releaseChunk && Date.now() < deadline) {
    await tick();
  }
  assert.ok(releaseChunk, "expected first 20-byte chunk write to be in flight");
  const closeStarted = Date.now();
  await writePort.close();
  assert.ok(Date.now() - closeStarted < 200, "close() must not block behind a stalled FF02 write");
  await assert.rejects(writing, /closed/);
  writer.releaseLock();
  releaseChunk();
  await tick();
  assert.equal(
    writeDongle.calls.filter((call) => call.operation === "ff02:command").length,
    1,
    "aborted multi-chunk write must not send remaining chunks",
  );
});

test("unexpected BLE disconnect during reconfigure aborts immediately without waiting for AT or settle timers", async () => {
  const dongle = makeTidradioBl1Dongle({ baud: 9600 });
  const port = new WebBluetoothSerialPort(dongle.device, {
    ...FAST_BL1_OPTIONS,
    baudWriteDelayMs: 10000,
    atTimeoutMs: 10000,
  });
  let losses = 0;
  port.onDisconnect(() => { losses += 1; });
  await port.open({ baudRate: 9600 });

  const reconfiguring = port.reconfigure({ baudRate: 115200 });
  reconfiguring.catch(() => {});
  const deadline = Date.now() + 500;
  while (dongle.calls.every((call) => call.text !== "AT+BAUD=7\r\n") && Date.now() < deadline) {
    await tick();
  }
  await tick();
  const started = Date.now();
  dongle.device.gatt.disconnect();
  await assert.rejects(reconfiguring, /Bluetooth serial adapter disconnected/);
  assert.ok(Date.now() - started < 200, "unexpected disconnect must abort baudWriteDelayMs immediately");
  assert.equal(losses, 1);
  for (const char of dongle.allCharacteristics) {
    assert.equal(char.listenerCount("characteristicvaluechanged"), 0);
  }
  await port.close();
});

test("timed-out post-reset rebind stops before touching a superseded GATT connection or reopened port", async (t) => {
  let releaseService;
  const dongle = makeTidradioBl1Dongle({
    baud: 9600,
    echo: true,
    async onOperation(call) {
      if (call.operation.startsWith("service:") && dongle.state.connections === 2 && !releaseService) {
        await new Promise((resolve) => { releaseService = resolve; });
      }
    },
  });
  const port = new WebBluetoothSerialPort(dongle.device, {
    ...FAST_BL1_OPTIONS,
    drivers: [tidradioBl1Driver],
    reconnectTimeoutMs: 15,
    reconnectIntervalMs: 5,
  });
  await port.open({ baudRate: 9600 });
  await assert.rejects(port.reconfigure({ baudRate: 115200 }), /did not reconnect after resetting/);
  assert.ok(releaseService, "expected post-reset getPrimaryService to still be pending");
  await port.close();

  // Reopen the same WebBluetoothSerialPort wrapper on a fresh session.
  t.after(() => port.close());
  await port.open({ baudRate: 115200 });
  const callsBeforeLateResolve = dongle.calls.length;

  // Releasing the abandoned attempt's getPrimaryService must not issue
  // getCharacteristic or startNotifications calls against the active session.
  releaseService();
  await tick();
  await tick();
  assert.equal(dongle.calls.length, callsBeforeLateResolve);
  assert.equal(dongle.device.gatt.connected, true);
});

test("TD-BL-1 rollback restores persisted baud after verification mismatch, timed-out AT+BAUD= or retried flash restore", async (t) => {
  withNavigator(t, { bluetooth: { requestDevice() {} } });

  // 1. AT+BAUD=7 persists 115200 in flash, link drops and reconnects without
  // actually rebooting (activeBaud stays 9600): verification fails, and
  // SerialBridge rollback to 9600 must still restore storedBaud to 9600.
  const unrebooted = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd, { device, notifyAt }) {
      if (cmd !== "AT+RST") return false;
      setImmediate(() => {
        if (device.gatt.connected) {
          notifyAt("\r\nOK\0\0\0");
          device.gatt.connected = false;
          device.emit("gattserverdisconnected", { target: device });
        }
      });
      return true;
    },
  });
  const unrebootedPort = new WebBluetoothSerialPort(unrebooted.device, FAST_BL1_OPTIONS);
  const bridge1 = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => unrebootedPort }),
  });
  bridge1.setPreferredTransport("webbluetooth");
  t.after(() => bridge1.close());
  await bridge1.open(9600);
  await assert.rejects(
    bridge1.reconfigure({ baudRate: 115200 }),
    /reported 9600 baud after switching to 115200 baud/,
  );
  assert.equal(unrebooted.state.activeBaud, 9600);
  assert.equal(unrebooted.state.storedBaud, 9600, "rollback after verification mismatch must restore flash baud");

  // 2. AT+BAUD=7 lands in flash before the GATT write rejects; SerialBridge
  // rollback to 9600 must still restore storedBaud to 9600.
  let failedBaudWrite = false;
  const slowWrite = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+BAUD=7\r\n" && !failedBaudWrite) {
        failedBaudWrite = true;
        slowWrite.state.storedBaud = 115200;
        throw new DOMException("ATT write response lost", "NetworkError");
      }
    },
  });
  const slowWritePort = new WebBluetoothSerialPort(slowWrite.device, FAST_BL1_OPTIONS);
  const bridge2 = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => slowWritePort }),
  });
  bridge2.setPreferredTransport("webbluetooth");
  t.after(() => bridge2.close());
  await bridge2.open(9600);
  await assert.rejects(bridge2.reconfigure({ baudRate: 115200 }), /ATT write response lost/);
  assert.equal(slowWrite.state.activeBaud, 9600);
  assert.equal(slowWrite.state.storedBaud, 9600, "rollback after failed AT+BAUD= must restore flash baud");

  // 3. If a flash-restore AT+BAUD=2 fails once and is retried while activeBaud
  // is already 9600, the retry restores flash without sending AT+RST.
  let failFirstRestore = true;
  const retryFlash = makeTidradioBl1Dongle({
    baud: 9600,
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+RST\r\n") {
        throw new DOMException("GATT busy", "NetworkError");
      }
      if (call.operation === "ff22:response" && call.text === "AT+BAUD=2\r\n" && failFirstRestore) {
        failFirstRestore = false;
        throw new DOMException("Transient write error", "NetworkError");
      }
    },
  });
  const retryPort = new WebBluetoothSerialPort(retryFlash.device, {
    ...FAST_BL1_OPTIONS,
    disconnectTimeoutMs: 10,
  });
  t.after(() => retryPort.close());
  await retryPort.open({ baudRate: 9600 });
  await assert.rejects(retryPort.reconfigure({ baudRate: 115200 }), /GATT busy/);
  assert.equal(retryFlash.state.storedBaud, 115200);
  await assert.rejects(retryPort.reconfigure({ baudRate: 9600 }), /Transient write error/);
  assert.equal(retryFlash.state.storedBaud, 115200);
  const rstCountBefore = retryFlash.calls.filter((call) => call.text === "AT+RST\r\n").length;
  await retryPort.reconfigure({ baudRate: 9600 });
  assert.equal(retryFlash.state.storedBaud, 9600);
  assert.equal(
    retryFlash.calls.filter((call) => call.text === "AT+RST\r\n").length,
    rstCountBefore,
    "retrying flash restore when active baud already matches must not send AT+RST",
  );
});

test("TD-BL-1 includes partial non-OK AT text in timeout diagnostics and preserves non-Error GATT rejections", async () => {
  const partialDongle = makeTidradioBl1Dongle({
    onAtCommand(cmd, { notifyAt }) {
      if (cmd !== "AT+BAUD?") return false;
      setImmediate(() => notifyAt("+BAUD: 115200bps"));
      return true;
    },
  });
  const partialPort = new WebBluetoothSerialPort(partialDongle.device, {
    ...FAST_BL1_OPTIONS,
    atTimeoutMs: 25,
  });
  await assert.rejects(
    partialPort.open({ baudRate: 115200 }),
    /timed out waiting for reply to AT\+BAUD\? \(received "\+BAUD: 115200bps"\)/,
  );

  const plainErrorObj = { name: "SecurityError", message: "Custom GATT denial" };
  const plainErrorDongle = makeTidradioBl1Dongle({
    async onOperation(call) {
      if (call.operation === "ff22:response") {
        throw plainErrorObj;
      }
    },
  });
  const plainErrorPort = new WebBluetoothSerialPort(plainErrorDongle.device, FAST_BL1_OPTIONS);
  await assert.rejects(
    plainErrorPort.open({ baudRate: 115200 }),
    (error) => error === plainErrorObj,
  );
});

test("TD-BL-1 serializes early FF21 replies before FF22 write resolves, forces disconnect on slow BLE supervision, and guards shared/unawaited-close sessions", async (t) => {
  // 1. FF21 notification arrives while FF22 writeValueWithResponse is still in
  // flight: _sendAtCommand must wait for writeValueWithResponse to finish so
  // AT+BAUD=<code> does not collide with an in-progress GATT operation.
  let earlyDongle;
  earlyDongle = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd) {
      return cmd === "AT+BAUD?";
    },
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+BAUD?\r\n") {
        earlyDongle.notifyAt(`+BAUD: ${earlyDongle.state.activeBaud}bps\r\nOK`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  });
  const earlyPort = new WebBluetoothSerialPort(earlyDongle.device, FAST_BL1_OPTIONS);
  t.after(() => earlyPort.close());
  await earlyPort.open({ baudRate: 115200 });
  assert.equal(earlyDongle.state.activeBaud, 115200);

  // 1b. Early FF21 ERROR reply arriving before FF22 writeValueWithResponse
  // settles during post-reset verification must also wait for write completion
  // so SerialBridge.reconfigure() rollback does not hit GATT busy.
  withNavigator(t, { bluetooth: { requestDevice() {} } });
  let baudQueries = 0;
  let earlyErrorDongle;
  earlyErrorDongle = makeTidradioBl1Dongle({
    baud: 9600,
    echo: true,
    onAtCommand(cmd) {
      if (cmd !== "AT+BAUD?") return false;
      return baudQueries === 2;
    },
    async onOperation(call) {
      if (call.operation === "ff22:response" && call.text === "AT+BAUD?\r\n") {
        baudQueries += 1;
        if (baudQueries === 2) {
          earlyErrorDongle.notifyAt("ERROR\r\n");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    },
  });
  const earlyErrorPort = new WebBluetoothSerialPort(earlyErrorDongle.device, FAST_BL1_OPTIONS);
  const earlyErrorBridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => earlyErrorPort }),
  });
  earlyErrorBridge.setPreferredTransport("webbluetooth");
  t.after(() => earlyErrorBridge.close());
  let earlyErrorLosses = 0;
  earlyErrorBridge.onPortLost = () => { earlyErrorLosses += 1; };
  await earlyErrorBridge.open(9600);
  await assert.rejects(
    earlyErrorBridge.reconfigure({ baudRate: 115200 }),
    /rejected AT\+BAUD\?: ERROR/,
  );
  assert.equal(earlyErrorLosses, 0, "rollback must wait for in-flight AT write and preserve the session");
  assert.equal(earlyErrorDongle.state.activeBaud, 9600);
  assert.equal(earlyErrorDongle.state.storedBaud, 9600);

  // 2. AT+RST succeeds and reboots the dongle, while the OS BLE stack has not
  // fired gattserverdisconnected within disconnectTimeoutMs: _reconnectAfterReset
  // forces gatt.disconnect() and establishes a fresh connection.
  const delayedSupervision = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd, { state, notifyAt }) {
      if (cmd !== "AT+RST") return false;
      state.activeBaud = state.storedBaud;
      setImmediate(() => notifyAt("\r\nOK\0\0\0"));
      return true;
    },
  });
  const delayedPort = new WebBluetoothSerialPort(delayedSupervision.device, {
    ...FAST_BL1_OPTIONS,
    disconnectTimeoutMs: 10,
  });
  t.after(() => delayedPort.close());
  await delayedPort.open({ baudRate: 115200 });
  assert.equal(delayedSupervision.state.connections, 2);
  assert.equal(delayedSupervision.state.activeBaud, 115200);

  // 2b. AT+RST takes effect and rejects its write while gattserverdisconnected
  // arrives >50 ms later (within disconnectTimeoutMs): _reconnectAfterReset
  // waits out the configured window instead of treating the link as still live.
  const delayedDropAfterReject = makeTidradioBl1Dongle({
    baud: 9600,
    onAtCommand(cmd, { state, device }) {
      if (cmd !== "AT+RST") return false;
      state.activeBaud = state.storedBaud;
      setTimeout(() => {
        if (device.gatt.connected) {
          device.gatt.connected = false;
          device.emit("gattserverdisconnected", { target: device });
        }
      }, 80);
      throw new DOMException("GATT operation failed because the device disconnected.", "NetworkError");
    },
  });
  const delayedRejectPort = new WebBluetoothSerialPort(delayedDropAfterReject.device, {
    ...FAST_BL1_OPTIONS,
    disconnectTimeoutMs: 250,
  });
  const delayedRejectBridge = new BrowserSerialBridge({
    createWebBluetoothSerial: () => ({ requestPort: async () => delayedRejectPort }),
  });
  delayedRejectBridge.setPreferredTransport("webbluetooth");
  t.after(() => delayedRejectBridge.close());
  let delayedRejectLosses = 0;
  delayedRejectBridge.onPortLost = () => { delayedRejectLosses += 1; };
  await delayedRejectBridge.open(9600);
  await delayedRejectBridge.reconfigure({ baudRate: 115200 });
  assert.equal(delayedRejectLosses, 0);
  assert.equal(delayedDropAfterReject.state.connections, 2);
  assert.equal(delayedDropAfterReject.state.activeBaud, 115200);

  // 3. A second WebBluetoothSerialPort wrapper on the same BluetoothDevice
  // cannot hijack an active port during its AT+RST reboot window, and an
  // un-awaited close() never clobbers an immediate reopen.
  const sharedDongle = makeTidradioBl1Dongle({ baud: 9600 });
  const portA = new WebBluetoothSerialPort(sharedDongle.device, {
    ...FAST_BL1_OPTIONS,
    reconnectDelayMs: 60,
  });
  t.after(() => portA.close());
  await portA.open({ baudRate: 9600 });
  const reconfiguring = portA.reconfigure({ baudRate: 115200 });
  const waitDeadline = Date.now() + 500;
  while (sharedDongle.device.gatt.connected && Date.now() < waitDeadline) {
    await tick();
  }
  assert.equal(sharedDongle.device.gatt.connected, false, "expected portA to be in AT+RST reboot window");
  const portB = new WebBluetoothSerialPort(sharedDongle.device, FAST_BL1_OPTIONS);
  await assert.rejects(portB.open({ baudRate: 9600 }), /already open/);
  await reconfiguring;
  assert.equal(sharedDongle.state.activeBaud, 115200);

  void portA.close();
  await portA.open({ baudRate: 115200 });
  assert.equal(sharedDongle.device.gatt.connected, true);
  // Unexpected disconnect detaches gattserverdisconnected even before close().
  sharedDongle.device.gatt.disconnect();
  assert.equal(sharedDongle.device.listenerCount("gattserverdisconnected"), 0);
});
