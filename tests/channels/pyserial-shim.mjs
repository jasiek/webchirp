import assert from "node:assert/strict";
import test from "node:test";

import { listRegisteredRadios, readCatalog, readImage, sharedHarness } from "../support/chirp.mjs";

// Drivers that import pyserial at module scope. Without the serial shim in
// runtime_bridge.py they raise ModuleNotFoundError in Pyodide and silently
// never register with CHIRP's directory (issue #29).
const PYSERIAL_DRIVER_MODULES = ["tg_uv2p", "idrp"];

test("drivers importing pyserial at module scope import cleanly", async () => {
  const harness = await sharedHarness();
  const results = await harness.runPythonJson(
    `
_out = {}
for _name in _shim_modules:
    try:
        importlib.import_module("chirp.drivers." + str(_name))
        _out[str(_name)] = "ok"
    except Exception as _exc:
        _out[str(_name)] = "%s: %s" % (type(_exc).__name__, _exc)
json.dumps(_out)
    `,
    { _shim_modules: PYSERIAL_DRIVER_MODULES },
  );
  for (const name of PYSERIAL_DRIVER_MODULES) {
    assert.equal(results[name], "ok", `chirp.drivers.${name} failed to import: ${results[name]}`);
  }
});

test("TG-UV2+ registers and is listed by list_registered_radios", async () => {
  const harness = await sharedHarness();
  const radios = await listRegisteredRadios(harness, ["tg_uv2p"]);
  const tguv2p = radios.find((radio) => radio.key === "tg_uv2p:QuanshengTGUV2P");
  assert.ok(tguv2p, "tg_uv2p:QuanshengTGUV2P missing from registered radios");
  assert.equal(tguv2p.vendor, "Quansheng");
  assert.equal(tguv2p.model, "TG-UV2+");
});

// FINDINGS idrp-never-registers (CHIRP pin d99bb227): idrp.IDRPx000V has no
// @directory.register upstream, so it is absent from desktop CHIRP's radio
// list too. The shim makes the module import (above); nothing makes it
// register, and the committed catalog has no entry for it. This test will fail
// once upstream registers the class; then remove the FINDINGS entry and this
// test, and regenerate the catalog.
test("upstream idrp imports but never registers, so the catalog lacks it", async () => {
  const harness = await sharedHarness();
  const radios = await listRegisteredRadios(harness, ["idrp"]);
  assert.deepEqual(radios, [], "idrp registered a radio with CHIRP's directory");
  const directory = await harness.runPythonJson(`
from chirp import directory as _directory
_idrp = importlib.import_module("chirp.drivers.idrp")
json.dumps({
    "classDefined": isinstance(getattr(_idrp, "IDRPx000V", None), type),
    "registered": _idrp.IDRPx000V in _directory.DRV_TO_RADIO.values(),
})
`);
  assert.deepEqual(directory, { classDefined: true, registered: false });

  const catalog = await readCatalog();
  assert.deepEqual(
    catalog.filter((radio) => radio.module === "idrp").map((radio) => radio.key),
    [],
    "web/radio-catalog.json lists an idrp radio",
  );
});

test("upstream Quansheng TG-UV2+ image loads and detects its driver", async () => {
  const harness = await sharedHarness();
  const loaded = await harness.loadCodeplugBinary(await readImage("Quansheng_TG-UV2+.img"));
  assert.equal(loaded.module, "tg_uv2p");
  assert.equal(loaded.className, "QuanshengTGUV2P");
  assert.equal(loaded.vendor, "Quansheng");
  assert.equal(loaded.model, "TG-UV2+");
  assert.ok(loaded.rows.length > 0, "expected channel rows from the loaded image");
});

test("shim Serial refuses construction with a clear error", async () => {
  const harness = await sharedHarness();
  const result = await harness.runPythonJson(
    `
import serial
try:
    serial.Serial(port="/dev/never", baudrate=9600)
    _shim_error = ""
except serial.SerialException as _exc:
    _shim_error = str(_exc)
json.dumps({"error": _shim_error, "stopbitsTwo": serial.STOPBITS_TWO})
    `,
  );
  assert.match(result.error, /Web Serial bridge/);
  assert.equal(result.stopbitsTwo, 2);
});

// pyserial's write() reports how many bytes it sent. Drivers that validate the
// count -- puxing_px888k.pipewrite raises "operation returned <None>", tk11
// treats a falsy count as a failed transfer -- could never clone while the shim
// returned None (issue #79).
test("shim pipe write() returns the number of bytes written", async () => {
  const harness = await sharedHarness();
  const result = await harness.runPythonJson(
    `
_pipe = WebSerialPipe()
json.dumps({
  "bytesWritten": _pipe.write(b"\\x02\\x06abc"),
  "bytearrayWritten": _pipe.write(bytearray(b"\\x01\\x02\\x03")),
  "strWritten": _pipe.write("PROGRAM"),
  "emptyWritten": _pipe.write(b""),
})
    `,
  );
  assert.equal(result.bytesWritten, 5);
  assert.equal(result.bytearrayWritten, 3);
  assert.equal(result.strWritten, 7);
  assert.equal(result.emptyWritten, 0);
});

// pyserial's read(size) returns b"" for a size of 0 or less without touching
// the port. kguv920pa reads a frame body of the length its header gives, then
// the checksum byte; a zero-length body read here took the checksum, and the
// checksum read then timed out (issue #354).
test("shim pipe read() of nothing returns b'' without reading the port", async (t) => {
  const harness = await sharedHarness();
  const counts = [];
  harness.serialBridge.readBytes = async (count) => {
    counts.push(count);
    return [0x5a];
  };
  t.after(() => {
    // The stub's own readBytes is on its prototype.
    delete harness.serialBridge.readBytes;
  });

  const result = await harness.runPythonJson(
    `
_pipe = WebSerialPipe()
json.dumps({
  "zero": list(_pipe.read(0)),
  "negative": list(_pipe.read(-1)),
  "one": list(_pipe.read(1)),
})
    `,
  );

  assert.deepEqual(result, { zero: [], negative: [], one: [0x5a] });
  assert.deepEqual(counts, [1], "only the one-byte read may reach the port");
});

test("puxing_px888k pipewrite accepts the shim pipe", async () => {
  const harness = await sharedHarness();
  const result = await harness.runPythonJson(
    `
_px = importlib.import_module("chirp.drivers.puxing_px888k")
try:
    _px.pipewrite(WebSerialPipe(), _px.HANDSHAKE_OUT)
    _pipewrite_error = ""
except Exception as _exc:
    _pipewrite_error = "%s: %s" % (type(_exc).__name__, _exc)
json.dumps({"error": _pipewrite_error})
    `,
  );
  assert.equal(result.error, "");
});

// Issue #77: thd72 calls `self.pipe.setRTS()` with no argument and guards only
// against AttributeError, so a required parameter here aborts the clone with a
// TypeError before the first block. The lines must also actually reach the
// transport -- storing a boolean makes every mid-clone toggle inert.
test("pipe control lines default to asserted and reach the serial bridge", async () => {
  const harness = await sharedHarness();
  const before = harness.serialBridge.signalCalls.length;
  const result = await harness.runPythonJson(
    `
_pipe = WebSerialPipe(dtr=False, rts=False)
_seeded = [_pipe.dtr, _pipe.rts]
_pipe.setRTS()
_after_bare_setrts = [_pipe.dtr, _pipe.rts]
_pipe.dtr = True
_pipe.setDTR(False)
json.dumps({
  "seeded": _seeded,
  "afterBareSetRts": _after_bare_setrts,
  "final": [_pipe.dtr, _pipe.rts],
})
    `,
  );

  assert.deepEqual(result.seeded, [false, false]);
  assert.deepEqual(result.afterBareSetRts, [false, true], "setRTS() must default to True");
  assert.deepEqual(result.final, [false, true]);
  // Seeding the constructor must not touch the port: _prepare_clone_session()
  // owns the initial assertion, together with the settle delay.
  assert.deepEqual(harness.serialBridge.signalCalls.slice(before), [
    { dataTerminalReady: false, requestToSend: true },
    { dataTerminalReady: true, requestToSend: true },
    { dataTerminalReady: false, requestToSend: true },
  ]);
});

// Drivers reconfigure the port mid-clone and the pipe used to only remember the
// number: thd72 jumps to 57600 after "0M PROGRAM", icf.start_hispeed_clone to
// 38400 for 11 Icom models, and tk8180/nx800 to 19200. The framing spellings
// differ between pyserial and Web Serial, and pyserial values with no Web
// Serial equivalent must be kept for read-back but not guessed at on the port.
test("pipe baud-rate and framing changes reach the transport", async () => {
  const harness = await sharedHarness();
  const before = harness.serialBridge.reconfigureCalls.length;
  const result = await harness.runPythonJson(
    `
_pipe = WebSerialPipe(baudrate=9600)
_seeded = _pipe.baudrate
_pipe.baudrate = 9600
_pipe.baudrate = 57600
_pipe.stopbits = 2
_pipe.parity = "E"
_pipe.stopbits = 1.5
json.dumps({
  "seeded": _seeded,
  "baudrate": _pipe.baudrate,
  "stopbits": _pipe.stopbits,
  "parity": _pipe.parity,
})
    `,
  );

  assert.equal(result.seeded, 9600, "the constructor seeds the rate the port was opened at");
  assert.equal(result.baudrate, 57600);
  // pyserial's own value is what reads back, not the Web Serial translation.
  assert.equal(result.stopbits, 1.5);
  assert.equal(result.parity, "E");
  assert.deepEqual(harness.serialBridge.reconfigureCalls.slice(before), [
    // Seeding pushes nothing, and neither does re-assigning the current rate.
    { baudRate: 57600 },
    { baudRate: 57600, stopBits: 2 },
    { baudRate: 57600, stopBits: 2, parity: "even" },
    // 1.5 stop bits has no Web Serial equivalent, so the port is left alone.
  ]);
});
