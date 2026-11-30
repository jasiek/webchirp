import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SerialPortMock } from "serialport";
import { NativeSerialPort } from "../../web/js/native-serial-port.ts";
import { SerialBridge } from "../../web/js/serial-bridge.ts";
import {
  USB_CHIP_SETUP_FAILED,
  USB_DEVICE_OPEN_FAILED,
  USB_INTERFACE_BUSY,
  isUsbChipSetupFailed,
} from "../../web/js/serial-errors.ts";
import { assertSerialTransport } from "../../web/js/serial-transport.ts";
import { WebBluetoothSerialPort } from "../../web/js/webbluetooth-serial.ts";
import { CdcSerialPort } from "../../web/js/webusb-serial.ts";
import { makeBluetoothDongle, makeBluetoothRadio } from "../support/fake-bluetooth.mjs";
import { makeEmitter } from "../support/fake-serial.mjs";
import { tick } from "../support/globals.mjs";
import { CHIP_NAMES, createChipLoopbackPort, createEchoPort } from "../support/loopback-harness.mjs";
import { NodeSerialPort } from "../support/node-serial-port.mjs";

// One set of cases, run against every implementation of the serial transport
// contract (web/js/serial-transport.ts), each over the fake that stands in
// for its hardware:
//
//   ftdi, pl2303, ch340, cp2102  the real chip drivers over a looped-back fake
//                                USBDevice (tests/support/loopback-harness.mjs)
//   cdc-polyfill                 CdcSerialPort around a looped-back stand-in for
//                                the CDN polyfill, which cannot load offline
//   webserial-native             NativeSerialPort around a looped-back
//                                Web Serial-shaped port
//   webbluetooth-bt1ad           WebBluetoothSerialPort over the BT-1AD GATT
//                                fake with TX jumpered to RX
//   webbluetooth-ffe0            WebBluetoothSerialPort over a radio's own
//                                FFE0/FFE1 GATT fake, echoing writes
//   node-serialport              NodeSerialPort over serialport's own
//                                SerialPortMock (MockBinding, echo on), which
//                                runs the real stream code without a device
//
// Where a transport declares it cannot do something (capabilities), the case
// checks that it is refused exactly as declared rather than skipping it.
// Protocol details that belong to one chip stay in that chip's own test file.

const NO_SIGNALS = null;

// A chip driver over a looped-back fake USBDevice. A line change is seen as a
// control transfer reaching the device; loss is navigator.usb's event.
function chipFixture(chip) {
  const usb = makeEmitter();
  const { port, device, controlLog } = createChipLoopbackPort(chip, { usb, latencyMs: 1 });
  return {
    port,
    usbDevice: device,
    deviceLineWrites: () => controlLog.filter((entry) => entry.direction === "out").length,
    loseDevice: () => usb.emit("disconnect", { target: usb, device }),
    loseOtherDevice: () => usb.emit("disconnect", {
      target: usb, device: { vendorId: device.vendorId, productId: device.productId },
    }),
  };
}

// The polyfill's stand-in records the device it was built for, as the real
// one does, and loops TX to RX.
function cdcFixture() {
  const usb = makeEmitter();
  const device = { vendorId: 0x2341, productId: 0x0043 };
  const polyfillPort = createEchoPort();
  polyfillPort.getInfo = () => ({ usbVendorId: device.vendorId, usbProductId: device.productId });
  let lineWrites = 0;
  const setSignals = polyfillPort.setSignals.bind(polyfillPort);
  polyfillPort.setSignals = async (signals) => {
    lineWrites += 1;
    return setSignals(signals);
  };
  return {
    port: new CdcSerialPort(polyfillPort, device, { usb }),
    usbDevice: device,
    deviceLineWrites: () => lineWrites,
    loseDevice: () => usb.emit("disconnect", { target: usb, device }),
    loseOtherDevice: () => usb.emit("disconnect", { target: usb, device: { ...device } }),
  };
}

// Native Web Serial: the browser fires "disconnect" at the SerialPort, which
// bubbles to navigator.serial.
function nativeFixture() {
  const serial = makeEmitter();
  const nativePort = createEchoPort();
  let lineWrites = 0;
  const setSignals = nativePort.setSignals.bind(nativePort);
  nativePort.setSignals = async (signals) => {
    lineWrites += 1;
    return setSignals(signals);
  };
  return {
    port: new NativeSerialPort(nativePort, { events: serial }),
    usbDevice: null,
    deviceLineWrites: () => lineWrites,
    loseDevice: () => serial.emit("disconnect", { target: nativePort }),
    loseOtherDevice: () => serial.emit("disconnect", { target: createEchoPort() }),
  };
}

// BT-1AD over GATT: loss is the link dropping. It has no DTR/RTS command, so
// its line writes are never observed.
function bluetoothFixture() {
  const dongle = makeBluetoothDongle({ echo: true });
  return {
    port: new WebBluetoothSerialPort(dongle.device, { settleMs: 0 }),
    usbDevice: null,
    deviceLineWrites: NO_SIGNALS,
    loseDevice: () => dongle.device.emit("gattserverdisconnected", { target: dongle.device }),
    loseOtherDevice: () => makeBluetoothDongle().device.emit("gattserverdisconnected", {}),
  };
}

// A radio's own Bluetooth (FFE0/FFE1): loss is the link dropping, no lines.
function bluetoothRadioFixture() {
  const radio = makeBluetoothRadio({ echo: true });
  return {
    port: new WebBluetoothSerialPort(radio.device, { settleMs: 0 }),
    usbDevice: null,
    deviceLineWrites: NO_SIGNALS,
    loseDevice: () => radio.device.emit("gattserverdisconnected", { target: radio.device }),
    loseOtherDevice: () => makeBluetoothRadio().device.emit("gattserverdisconnected", {}),
  };
}

let mockPortCount = 0;

// node-serialport over MockBinding. A line change is the binding's set(); loss
// is the stream's own disconnect path, which a failed binding read takes.
function nodeFixture() {
  const path = `/dev/conformance-${mockPortCount += 1}`;
  SerialPortMock.binding.createPort(path, { echo: true });
  const port = new NodeSerialPort(path, { SerialPortClass: SerialPortMock });
  let lineWrites = 0;
  const watchBinding = () => {
    const binding = port.nodePort?.port;
    if (binding && !binding.countedSet) {
      const set = binding.set.bind(binding);
      binding.set = async (options) => {
        lineWrites += 1;
        return set(options);
      };
      binding.countedSet = true;
    }
  };
  const open = port.open.bind(port);
  port.open = async (options) => {
    await open(options);
    watchBinding();
  };
  return {
    port,
    usbDevice: null,
    deviceLineWrites: () => lineWrites,
    // No handle while closed, so nothing to lose.
    loseDevice: () => port.nodePort?._disconnected(new Error("device unplugged")),
    loseOtherDevice: () => {
      const other = `/dev/conformance-${mockPortCount += 1}`;
      SerialPortMock.binding.createPort(other);
      new SerialPortMock({ path: other, baudRate: 9600 }, () => {}).on("open", function onOpen() {
        this._disconnected(new Error("another device unplugged"));
      });
    },
  };
}

const TRANSPORTS = [
  ...CHIP_NAMES.map((chip) => ({ name: chip, create: () => chipFixture(chip) })),
  { name: "cdc-polyfill", create: cdcFixture },
  { name: "webserial-native", create: nativeFixture },
  { name: "webbluetooth-bt1ad", create: bluetoothFixture },
  { name: "webbluetooth-ffe0", create: bluetoothRadioFixture },
  { name: "node-serialport", create: nodeFixture },
];

const OPEN_OPTIONS = { baudRate: 57600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" };

// Write bytes through the port's own streams and read them back off the
// loopback, as many chunks as it takes.
async function roundTrip(port, bytes) {
  const writer = port.writable.getWriter();
  const reader = port.readable.getReader();
  try {
    await writer.write(Uint8Array.from(bytes));
    const received = [];
    const deadline = Date.now() + 2000;
    while (received.length < bytes.length && Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ value: null, done: false }), 100)),
      ]);
      if (done) {
        break;
      }
      if (value) {
        received.push(...value);
      }
    }
    return received;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    writer.releaseLock();
  }
}

// Open the port behind a SerialBridge, the way the app and the CLI use it,
// and record every option set the bridge hands the port.
async function openThroughBridge(port) {
  const applied = [];
  for (const method of ["open", "reconfigure"]) {
    if (typeof port[method] === "function") {
      const original = port[method].bind(port);
      port[method] = async (options) => {
        applied.push({ method, ...options });
        return original(options);
      };
    }
  }
  const bridge = new SerialBridge({ requestTransport: async () => port });
  await bridge.open(57600);
  return { bridge, applied };
}

// Wait until the bridge has buffered at least count bytes.
async function waitForBuffered(bridge, count) {
  const deadline = Date.now() + 2000;
  while (bridge.readBuffer.length < count && Date.now() < deadline) {
    await bridge.inWaiting(50);
  }
  return bridge.readBuffer.length;
}

for (const { name, create } of TRANSPORTS) {
  describe(`${name} transport`, () => {
    test("assertSerialTransport passes, closed and open", async () => {
      const { port } = create();
      assert.equal(assertSerialTransport(port), port);
      await port.open(OPEN_OPTIONS);
      assert.equal(assertSerialTransport(port), port);
      await port.close();
    });

    test("open, write and read round-trip bytes through a loopback", async () => {
      const { port } = create();
      await port.open(OPEN_OPTIONS);
      // 0x11/0x13 are the bytes software flow control would eat.
      const bytes = [0x00, 0x11, 0x13, 0x55, 0xaa, 0xff];
      assert.deepEqual(await roundTrip(port, bytes), bytes);
      await port.close();
    });

    test("setSignals reaches the device, or is refused as capabilities.signals says", async () => {
      const fixture = create();
      const { port } = fixture;
      await port.open(OPEN_OPTIONS);
      if (port.capabilities.signals) {
        const before = fixture.deviceLineWrites();
        await port.setSignals({ dataTerminalReady: true, requestToSend: false });
        assert.ok(fixture.deviceLineWrites() > before, "the line change never reached the device");
      } else {
        assert.equal(fixture.deviceLineWrites, NO_SIGNALS);
        await assert.rejects(() => port.setSignals({ dataTerminalReady: true }));
        // The bridge refuses up front, naming the adapter, rather than
        // leaving it to the transport's own error.
        const bridge = new SerialBridge({ requestTransport: async () => port });
        await port.close();
        await bridge.open(57600);
        await assert.rejects(() => bridge.setSignals(true, null), /cannot set DTR\/RTS/);
        await bridge.close();
        return;
      }
      await port.close();
    });

    test("close releases the device and a second open works", async () => {
      // Every rate change at clone start reopens the same port object. The
      // chip drivers once latched the flag their read loop watches at close(),
      // so a reopened port handed back streams that delivered nothing.
      const { port } = create();
      await port.open(OPEN_OPTIONS);
      assert.deepEqual(await roundTrip(port, [0x01, 0x02]), [0x01, 0x02]);
      await port.close();
      assert.equal(port.readable ?? null, null, "a closed port keeps no readable");
      await port.open(OPEN_OPTIONS);
      assert.deepEqual(await roundTrip(port, [0x03, 0x04]), [0x03, 0x04]);
      await port.close();
    });

    // A read pending when close() is called must not be left pending for
    // ever: the close ends it ({done: true}), or refuses as Web Serial's does
    // (InvalidStateError) while the readable is locked, leaving the read to
    // the reader's own cancel.
    test("close() ends a pending read, or refuses while the readable is locked", async () => {
      const { port } = create();
      await port.open(OPEN_OPTIONS);
      const reader = port.readable.getReader();
      const read = reader.read();
      await tick();
      const settled = (promise) => Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve("still pending"), 500)),
      ]);

      const refusal = await port.close().then(() => null, (error) => error);
      if (refusal) {
        assert.equal(refusal.name, "InvalidStateError", refusal.message);
        await reader.cancel();
        assert.deepEqual(await settled(read), { value: undefined, done: true });
        reader.releaseLock();
        await port.close();
        return;
      }
      assert.deepEqual(await settled(read), { value: undefined, done: true }, "close() left the read pending");
    });

    test("a framing change succeeds or is refused exactly as capabilities.framing says", async () => {
      const { port } = create();
      const { bridge, applied } = await openThroughBridge(port);
      const before = applied.length;
      if (port.capabilities.framing) {
        const res = await bridge.reconfigure({ parity: "even", stopBits: 2 });
        assert.equal(res.reconfigured, true);
        const last = applied.at(-1);
        assert.equal(last.method, port.capabilities.reconfigure === "update" ? "reconfigure" : "open");
        assert.equal(last.parity, "even");
        assert.equal(last.stopBits, 2);
      } else {
        await assert.rejects(
          () => bridge.reconfigure({ parity: "even" }),
          /cannot change parity: it runs at 8N1 only/,
        );
        assert.equal(applied.length, before, "a refused change must not touch the port");
        assert.equal(bridge.portOptions.parity, "none");
      }
      await bridge.close();
    });

    test("a reconfigure keeps buffered bytes", async () => {
      const { port } = create();
      const { bridge, applied } = await openThroughBridge(port);
      await bridge.writeBytes([0x06, 0x16]);
      assert.equal(await waitForBuffered(bridge, 2), 2);

      const res = await bridge.reconfigure({ baudRate: 115200 });

      assert.equal(res.reconfigured, true);
      assert.equal(applied.at(-1).baudRate, 115200);
      assert.equal(
        applied.at(-1).method,
        port.capabilities.reconfigure === "update" ? "reconfigure" : "open",
        "the bridge must take the route the transport declares",
      );
      assert.deepEqual(await bridge.readBytes(2, 500), [0x06, 0x16]);
      // And the line still carries traffic at the new rate.
      await bridge.writeBytes([0x51]);
      assert.deepEqual(await bridge.readBytes(1, 1000), [0x51]);
      await bridge.close();
    });

    test("disconnect fires the normalised callback once, and only for this port", async () => {
      const fixture = create();
      const { port } = fixture;
      const seen = [];
      port.onDisconnect((payload) => seen.push(payload));

      // Not while closed, not for another device, not on an intentional close.
      fixture.loseDevice();
      await port.open(OPEN_OPTIONS);
      fixture.loseOtherDevice();
      await tick();
      await port.close();
      await tick();
      assert.equal(seen.length, 0);

      await port.open(OPEN_OPTIONS);
      fixture.loseDevice();
      await tick();
      fixture.loseDevice();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(seen.length, 1);
      assert.deepEqual(Object.keys(seen[0]).sort(), ["port", "transport"]);
      assert.equal(seen[0].port, port);
      assert.equal(seen[0].transport, port.transport);
      // The bridge closes a lost port; that must still work.
      await port.close();
    });

    // The same loss end to end: whichever the transport notices first -- its
    // own event, or its streams ending -- the bridge reports it once and holds
    // nothing after, so a clone is refused rather than offered.
    test("a lost device is one loss report through the bridge, which then holds nothing", async () => {
      const fixture = create();
      const { bridge } = await openThroughBridge(fixture.port);
      const lost = [];
      bridge.onPortLost = (info) => lost.push(info);

      fixture.loseDevice();
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(lost.length, 1);
      assert.equal(bridge.port, null);
      assert.equal(bridge.getPortInfo().connected, false);
      await assert.rejects(() => bridge.prepareClone(true, true, 0, 57600), /Port is not connected/);
      assert.equal(lost.length, 1);
    });

    test("usbDevice is the USBDevice behind the port, or null", () => {
      const fixture = create();
      assert.equal(fixture.port.usbDevice, fixture.usbDevice);
    });
  });
}

// A refused claimInterface -- another driver holds the interface -- is thrown
// by every chip driver under one name, which is what reporting filters on
// (isUsbInterfaceBusy, web/js/serial-errors.ts); the message keeps the chip
// and the browser's own wording for the debug panel.
test("every chip driver names a refused interface claim UsbInterfaceBusyError", async () => {
  for (const chip of CHIP_NAMES) {
    const { port, device } = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    device.claimInterface = async () => {
      throw new DOMException("Failed to execute 'claimInterface' on 'USBDevice': Unable to claim interface.", "NetworkError");
    };
    await assert.rejects(port.open(OPEN_OPTIONS), (error) => {
      assert.equal(error.name, USB_INTERFACE_BUSY, chip);
      assert.match(error.message, new RegExp(`could not claim USB interface .*Unable to claim interface`));
      return true;
    }, chip);
  }
});

// Only contention is the user's machine. A claim refused for any other reason
// -- an interface the device lacks -- is this app's mistake: it is named as
// a chip-setup failure, which reporting keeps, and the claim's own sentence
// stays.
test("every chip driver names other claim failures as chip setup failures", async () => {
  for (const chip of CHIP_NAMES) {
    const { port, device } = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    device.claimInterface = async () => {
      throw new DOMException("The interface number provided is not supported by the device in its current configuration.", "NotFoundError");
    };
    await assert.rejects(port.open(OPEN_OPTIONS), (error) => {
      assert.equal(error.name, USB_CHIP_SETUP_FAILED, chip);
      assert.match(error.message, /could not claim USB interface 0: The interface number/);
      return true;
    }, chip);
  }
});

// Everything a driver does to its chip after the device is open -- a register
// read that comes back empty, a control transfer that stalls -- fails as the
// named chip-setup error, with the driver's own sentence and the failure as
// its cause, so a connect metric can group these apart from the device and
// the claim. A browser-named failure in the same window, NetworkError for a
// device that went away, keeps its name: it says something more exact.
test("every chip driver names a failure in its own chip setup", async () => {
  for (const chip of CHIP_NAMES) {
    const plain = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    const refusal = new Error("A transfer error has occurred.");
    plain.device.controlTransferIn = async () => { throw refusal; };
    plain.device.controlTransferOut = async () => { throw refusal; };
    await assert.rejects(plain.port.open(OPEN_OPTIONS), (error) => {
      assert.ok(isUsbChipSetupFailed(error), `${chip}: got ${error.name}`);
      assert.equal(error.message, refusal.message, chip);
      assert.equal(error.cause, refusal, chip);
      return true;
    }, chip);

    // The interface describing no bulk pair is the same stage: the driver's
    // own check, after the claim, before any register is touched.
    const bare = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    bare.device.configuration.interfaces[0].alternate.endpoints = [];
    await assert.rejects(bare.port.open(OPEN_OPTIONS), (error) => {
      assert.ok(isUsbChipSetupFailed(error), `${chip}: got ${error.name}`);
      assert.match(error.message, /bulk IN\/OUT endpoints not found on interface 0/, chip);
      return true;
    }, chip);

    const named = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    named.device.controlTransferIn = async () => {
      throw new DOMException("The device was disconnected.", "NetworkError");
    };
    named.device.controlTransferOut = async () => {
      throw new DOMException("The device was disconnected.", "NetworkError");
    };
    await assert.rejects(named.port.open(OPEN_OPTIONS), (error) => {
      assert.equal(error.name, "NetworkError", chip);
      return true;
    }, chip);
  }
});

// The ownership a real USBDevice enforces, which the loopback fake does not:
// opening a device already open is refused (InvalidStateError), and so is
// claiming an interface already claimed (NetworkError, the busy-interface
// error). Counts what the driver gives back.
function enforceUsbOwnership(device) {
  const held = { open: false, claimed: false, released: 0, closed: 0 };
  const { open, close, claimInterface, releaseInterface } = device;
  device.open = async () => {
    if (held.open) {
      throw new DOMException("The device is already open.", "InvalidStateError");
    }
    await open();
    held.open = true;
  };
  device.close = async () => {
    held.closed += 1;
    held.open = false;
    await close();
  };
  device.claimInterface = async (interfaceNumber) => {
    if (held.claimed) {
      throw new DOMException("Unable to claim interface.", "NetworkError");
    }
    await claimInterface(interfaceNumber);
    held.claimed = true;
  };
  device.releaseInterface = async (interfaceNumber) => {
    held.released += 1;
    held.claimed = false;
    await releaseInterface(interfaceNumber);
  };
  return held;
}

// A setup that fails once the device is open has to give it back, claimed
// interface and all, whatever failed: a port that keeps it fails every retry
// at the open or the claim, naming the wrong problem. Nothing else will give
// it back: the loopback page closes only a port that opened.
test("every chip driver hands the device back when its setup fails", async () => {
  for (const chip of CHIP_NAMES) {
    const { port, device } = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    const held = enforceUsbOwnership(device);
    const healthy = device.controlTransferOut;
    device.controlTransferOut = async () => ({ status: "stall" });

    await assert.rejects(port.open(OPEN_OPTIONS), (error) => {
      assert.ok(isUsbChipSetupFailed(error), `${chip}: got ${error.name}: ${error.message}`);
      return true;
    }, chip);
    assert.deepEqual(held, { open: false, claimed: false, released: 1, closed: 1 }, chip);

    // So the retry against a chip that now answers opens.
    device.controlTransferOut = healthy;
    await port.open(OPEN_OPTIONS);
    assert.ok(port.readable, chip);
    await port.close();
  }
});

test("every chip driver closes the device when its interface claim fails", async () => {
  for (const chip of CHIP_NAMES) {
    const { port, device } = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
    const held = enforceUsbOwnership(device);
    device.claimInterface = async () => {
      throw new DOMException("The interface number provided is not supported by the device in its current configuration.", "NotFoundError");
    };

    await assert.rejects(port.open(OPEN_OPTIONS), /could not claim USB interface 0/, chip);
    // Nothing was claimed, so nothing is released; the device is still closed.
    assert.deepEqual(held, { open: false, claimed: false, released: 0, closed: 1 }, chip);
  }
});

// An open refused because the device is gone keeps Chromium's NotFoundError,
// which analytics counts as a disconnect: the adapter was unplugged after the
// chooser, while the connect waited on the runtime. The user's machine
// refusing the device -- the OS (NetworkError) or a missing permission
// (SecurityError) -- is the named device-open failure, the first of a WebUSB
// connect's three stages, which reporting drops. A refusal that may be this
// app's doing, a device already open, keeps the browser's name and stays
// reported. Every one keeps the chip and the browser's sentence.
test("every chip driver names the refusals of an open by whose fault they are", async () => {
  for (const chip of CHIP_NAMES) {
    for (const [refusal, sentence, expectedName] of [
      ["NotFoundError", "The device was disconnected.", "NotFoundError"],
      ["NetworkError", "Failed to open the device.", USB_DEVICE_OPEN_FAILED],
      ["SecurityError", "Access denied.", USB_DEVICE_OPEN_FAILED],
      ["InvalidStateError", "The device is already open.", "InvalidStateError"],
    ]) {
      const { port, device } = createChipLoopbackPort(chip, { usb: makeEmitter(), latencyMs: 1 });
      device.open = async () => {
        throw new DOMException(sentence, refusal);
      };
      await assert.rejects(port.open(OPEN_OPTIONS), (error) => {
        assert.equal(error.name, expectedName, `${chip} ${refusal}`);
        assert.ok(error.message.endsWith(`: could not open USB device: ${sentence}`), error.message);
        assert.equal(error.cause?.name, refusal);
        return true;
      });
    }
  }
});

// The declared capabilities, pinned per transport: a change here is a
// behaviour change for the radios that need framing or control lines, so it
// has to be made on purpose.
test("each transport declares the capabilities its adapter has", async () => {
  const declared = {};
  for (const { name, create } of TRANSPORTS) {
    const { port } = create();
    await port.open(OPEN_OPTIONS);
    declared[name] = { transport: port.transport, ...port.capabilities };
    await port.close();
  }
  // Every chip driver programs the frame open() asks for. The CH340 declares
  // it only once open() has read a chip version that keeps framing in its LCR
  // (the harness answers 0x31); ch340-webusb.mjs covers the older parts.
  const chip = { transport: "webusb", framing: true, signals: true, reconfigure: "reopen" };
  assert.deepEqual(declared, {
    ftdi: chip,
    pl2303: chip,
    ch340: chip,
    cp2102: chip,
    "cdc-polyfill": { transport: "webusb", framing: true, signals: true, reconfigure: "reopen" },
    "webserial-native": { transport: "webserial", framing: true, signals: true, reconfigure: "reopen" },
    "webbluetooth-bt1ad": { transport: "webbluetooth", framing: false, signals: false, reconfigure: "update" },
    "webbluetooth-ffe0": { transport: "webbluetooth", framing: false, signals: false, reconfigure: "update" },
    "node-serialport": { transport: "node", framing: true, signals: true, reconfigure: "update" },
  });
});
