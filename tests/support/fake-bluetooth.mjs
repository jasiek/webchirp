import { makeEmitter } from "./fake-serial.mjs";

// Model the verified dongle GATT surface, recording operation order and letting
// tests pause or reject an operation without substituting the serial provider.
// echo: true jumpers the dongle's UART TX to RX, so every byte written to FF02
// comes back as an FF01 notification on a later turn, as a loopback plug does.
export function makeBluetoothDongle({ onOperation = async () => {}, echo = false } = {}) {
  const calls = [];
  const characteristics = new Map();

  // Copy payloads as the Bluetooth stack does, so later buffer mutation cannot
  // rewrite the history the test is checking.
  async function record(operation, bytes) {
    const call = { operation, ...(bytes ? { bytes: Array.from(bytes) } : {}) };
    calls.push(call);
    await onOperation(call);
    if (echo && operation === "ff02:command") {
      setImmediate(() => {
        if (device.gatt.connected) {
          notify(new DataView(Uint8Array.from(call.bytes).buffer));
        }
      });
    }
  }

  // Deliver the original DataView, including its byte window, as browsers do.
  function notify(value) {
    rx.value = value;
    rx.emit("characteristicvaluechanged", { target: rx });
  }

  // Use the same event-listener bookkeeping as the other serial test fakes.
  function characteristic(uuid, properties) {
    const value = makeEmitter({
      properties,
      async startNotifications() { await record(`${uuid}:subscribe`); return value; },
      async writeValueWithResponse(bytes) { await record(`${uuid}:response`, bytes); },
      async writeValueWithoutResponse(bytes) { await record(`${uuid}:command`, bytes); },
    });
    characteristics.set(uuid, value);
    return value;
  }

  const tx = characteristic("ff02", { writeWithoutResponse: true });
  const rx = characteristic("ff01", { indicate: true });
  const baud = characteristic("ae10", { write: true });
  const service = {
    async getCharacteristic(uuid) {
      const short = uuid.slice(4, 8);
      await record(`characteristic:${short}`);
      if (!characteristics.has(short)) throw new DOMException("Missing characteristic", "NotFoundError");
      return characteristics.get(short);
    },
  };
  const device = makeEmitter({ name: "BT-1AD", gatt: {
    connected: false,
    async connect() { await record("connect"); this.connected = true; return this; },
    async getPrimaryService(uuid) { await record(`service:${uuid}`); return service; },
    disconnect() {
      calls.push({ operation: "disconnect" });
      if (this.connected) {
        this.connected = false;
        device.emit("gattserverdisconnected", { target: device });
      }
    },
  } });
  return { device, tx, rx, baud, calls, characteristics, notify };
}

// Model a radio's own Bluetooth: service FFE0 with one FFE1 characteristic
// that is written to and notifies back. Any other service is missing, as on
// the radio, so dongle profiles probe it as a mismatch.
// echo: true returns every written chunk as an FFE1 notification.
export function makeBluetoothRadio({ onOperation = async () => {}, echo = false,
  properties = { write: true, writeWithoutResponse: true, notify: true } } = {}) {
  const calls = [];
  let device;
  async function record(operation, bytes) {
    const call = { operation, ...(bytes ? { bytes: Array.from(bytes) } : {}) };
    calls.push(call);
    await onOperation(call);
    if (echo && bytes && /^ffe1:(response|command)$/.test(operation)) {
      setImmediate(() => {
        if (device.gatt.connected) notify(new DataView(Uint8Array.from(call.bytes).buffer));
      });
    }
  }
  function notify(value) {
    uart.value = value;
    uart.emit("characteristicvaluechanged", { target: uart });
  }
  const uart = makeEmitter({
    properties: { ...properties },
    async startNotifications() { await record("ffe1:subscribe"); return uart; },
    async writeValueWithResponse(bytes) { await record("ffe1:response", bytes); },
    async writeValueWithoutResponse(bytes) { await record("ffe1:command", bytes); },
  });
  const characteristics = new Map([["ffe1", uart]]);
  const service = {
    async getCharacteristic(uuid) {
      const short = uuid.slice(4, 8);
      await record(`characteristic:${short}`);
      if (!characteristics.has(short)) throw new DOMException("Missing characteristic", "NotFoundError");
      return characteristics.get(short);
    },
  };
  device = makeEmitter({ name: "walkie-talkie", gatt: {
    connected: false,
    async connect() { await record("connect"); this.connected = true; return this; },
    async getPrimaryService(uuid) {
      await record(`service:${uuid}`);
      if (uuid !== "0000ffe0-0000-1000-8000-00805f9b34fb") throw new DOMException("Missing service", "NotFoundError");
      return service;
    },
    disconnect() {
      calls.push({ operation: "disconnect" });
      if (this.connected) {
        this.connected = false;
        device.emit("gattserverdisconnected", { target: device });
      }
    },
  } });
  return { device, uart, calls, characteristics, notify };
}

// Model the TIDRADIO TD-BL-1 GATT surface on service FF00:
//   - Radio data: write FF02 (TX), notify FF01 (RX)
//   - Dongle AT:  write-with-response FF22, notify FF21
// Each GATT connect() hands out fresh characteristic objects, matching browser
// invalidation across AT+RST reboots so tests verify rebind and listener cleanup.
export function makeTidradioBl1Dongle({
  baud = 115200,
  onOperation = async () => {},
  onAtCommand = null,
  echo = false,
  failReconnects = 0,
  txProperties = { write: true, writeWithoutResponse: true },
  rxProperties = { notify: true },
  atProperties = { write: true },
  atReplyProperties = { notify: true },
  omitCharacteristics = [],
  rstRejectsWrite = false,
} = {}) {
  const BAUD_BY_CODE = { 2: 9600, 5: 38400, 6: 57600, 7: 115200 };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const calls = [];
  const allCharacteristics = [];
  const state = {
    activeBaud: baud,
    storedBaud: baud,
    connections: 0,
    remainingReconnectFailures: failReconnects,
  };
  const omitted = new Set(omitCharacteristics);
  let device;
  let activeConnectionToken = null;
  let inFlightConnectionToken = null;
  let currentService = null;
  let currentChars = new Map();

  function assertConnected() {
    if (!device.gatt.connected) {
      throw new DOMException("GATT Server is disconnected.", "NetworkError");
    }
  }

  function assertCurrentService(service) {
    if (!device.gatt.connected || currentService !== service) {
      throw new DOMException(
        "GATT service is no longer valid for the active connection.",
        "NetworkError",
      );
    }
  }

  function assertCurrentCharacteristic(uuid, char) {
    if (!device.gatt.connected || currentChars.get(uuid) !== char) {
      throw new DOMException(
        `GATT characteristic ${uuid} is no longer valid for the active connection.`,
        "NetworkError",
      );
    }
  }

  function makeChar(uuid, properties) {
    const char = makeEmitter({
      uuid: `0000${uuid}-0000-1000-8000-00805f9b34fb`,
      properties: { ...properties },
      subscribed: false,
      async startNotifications() {
        assertCurrentCharacteristic(uuid, char);
        if (!char.properties.notify && !char.properties.indicate) {
          throw new DOMException(`GATT characteristic ${uuid} does not support notifications.`, "NotSupportedError");
        }
        await record(`${uuid}:subscribe`, null, () => assertCurrentCharacteristic(uuid, char));
        char.subscribed = true;
        return char;
      },
      async writeValueWithResponse(bytes) {
        assertCurrentCharacteristic(uuid, char);
        if (!char.properties.write) {
          throw new DOMException(`GATT characteristic ${uuid} does not support write with response.`, "NotSupportedError");
        }
        await record(`${uuid}:response`, bytes, () => assertCurrentCharacteristic(uuid, char));
      },
      async writeValueWithoutResponse(bytes) {
        assertCurrentCharacteristic(uuid, char);
        if (!char.properties.writeWithoutResponse) {
          throw new DOMException(`GATT characteristic ${uuid} does not support write without response.`, "NotSupportedError");
        }
        await record(`${uuid}:command`, bytes, () => assertCurrentCharacteristic(uuid, char));
      },
    });
    allCharacteristics.push(char);
    return char;
  }

  function buildSessionCharacteristics() {
    const map = new Map();
    if (!omitted.has("ff02")) map.set("ff02", makeChar("ff02", txProperties));
    if (!omitted.has("ff01")) map.set("ff01", makeChar("ff01", rxProperties));
    if (!omitted.has("ff22")) map.set("ff22", makeChar("ff22", atProperties));
    if (!omitted.has("ff21")) map.set("ff21", makeChar("ff21", atReplyProperties));
    currentChars = map;
    const service = {
      async getCharacteristic(uuid) {
        assertCurrentService(service);
        const short = uuid.slice(4, 8);
        await record(`characteristic:${short}`, null, () => assertCurrentService(service));
        if (!currentChars.has(short)) throw new DOMException("Missing characteristic", "NotFoundError");
        return currentChars.get(short);
      },
    };
    currentService = service;
  }

  function notifyChar(short, value) {
    const char = currentChars.get(short);
    if (!char || !char.subscribed) return;
    char.value = value instanceof DataView ? value : new DataView(Uint8Array.from(value).buffer);
    char.emit("characteristicvaluechanged", { target: char });
  }

  function notify(value) {
    notifyChar("ff01", value);
  }

  function notifyAt(value) {
    notifyChar("ff21", typeof value === "string" ? encoder.encode(value) : value);
  }

  function handleAt(text) {
    const cmd = text.trim();
    if (onAtCommand) {
      const handled = onAtCommand(cmd, { state, notifyAt, device });
      if (handled === true) return;
    }
    if (cmd === "AT+NAME?") {
      setImmediate(() => { if (device.gatt.connected) notifyAt("\r\n+NAME: TIDRADIO KIT\r\nOK"); });
    } else if (cmd === "AT+BAUD?") {
      setImmediate(() => { if (device.gatt.connected) notifyAt(`+BAUD: ${state.activeBaud}bps\r\nOK`); });
    } else if (cmd.startsWith("AT+BAUD=")) {
      const code = Number(cmd.slice(8));
      if (BAUD_BY_CODE[code]) state.storedBaud = BAUD_BY_CODE[code];
    } else if (cmd === "AT+RST") {
      state.activeBaud = state.storedBaud;
      setImmediate(() => {
        if (device.gatt.connected) {
          notifyAt("\r\nOK\0\0\0\0\0\0\0");
          device.gatt.connected = false;
          device.emit("gattserverdisconnected", { target: device });
        }
      });
      if (rstRejectsWrite) {
        throw new DOMException("GATT operation failed because the device disconnected.", "NetworkError");
      }
    } else {
      setImmediate(() => { if (device.gatt.connected) notifyAt(new Uint8Array(text.length)); });
    }
  }

  async function record(operation, bytes, assertStillValid = null) {
    const call = {
      operation,
      ...(bytes ? { bytes: Array.from(bytes) } : {}),
      ...(operation.startsWith("ff22:") && bytes ? { text: decoder.decode(bytes) } : {}),
    };
    const connectionToken = operation !== "connect" ? activeConnectionToken : null;
    if (connectionToken !== null && inFlightConnectionToken === connectionToken) {
      throw new DOMException("GATT operation already in progress.", "NetworkError");
    }
    if (connectionToken !== null) {
      inFlightConnectionToken = connectionToken;
    }
    calls.push(call);
    try {
      await onOperation(call);
    } finally {
      if (connectionToken !== null && inFlightConnectionToken === connectionToken) {
        inFlightConnectionToken = null;
      }
    }
    if (assertStillValid) {
      assertStillValid();
    }
    if (echo && bytes && /^ff02:(command|response)$/.test(operation)) {
      setImmediate(() => {
        if (device.gatt.connected) notify(new DataView(Uint8Array.from(call.bytes).buffer));
      });
    }
    if (operation === "ff22:response" && bytes) {
      handleAt(decoder.decode(bytes));
    }
  }

  device = makeEmitter({
    name: "TIDRADIO KIT",
    gatt: {
      connected: false,
      async connect() {
        await record("connect");
        if (this.connected) {
          return this;
        }
        if (state.connections > 0 && state.remainingReconnectFailures > 0) {
          state.remainingReconnectFailures -= 1;
          throw new DOMException("Connection failed while rebooting.", "NetworkError");
        }
        state.connections += 1;
        this.connected = true;
        activeConnectionToken = Symbol("ble-connection");
        inFlightConnectionToken = null;
        buildSessionCharacteristics();
        return this;
      },
      async getPrimaryService(uuid) {
        assertConnected();
        const service = currentService;
        await record(`service:${uuid}`, null, () => assertCurrentService(service));
        if (uuid !== "0000ff00-0000-1000-8000-00805f9b34fb") {
          throw new DOMException("Missing service", "NotFoundError");
        }
        return service;
      },
      disconnect() {
        calls.push({ operation: "disconnect" });
        if (this.connected) {
          this.connected = false;
          activeConnectionToken = null;
          inFlightConnectionToken = null;
          currentService = null;
          device.emit("gattserverdisconnected", { target: device });
        }
      },
    },
  });

  return {
    device,
    state,
    calls,
    allCharacteristics,
    get characteristics() { return currentChars; },
    get tx() { return currentChars.get("ff02"); },
    get rx() { return currentChars.get("ff01"); },
    get at() { return currentChars.get("ff22"); },
    get atReply() { return currentChars.get("ff21"); },
    notify,
    notifyAt,
  };
}
