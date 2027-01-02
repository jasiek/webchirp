import assert from "node:assert/strict";
import test from "node:test";

import { undecodedChannelsNote } from "../../web/js/ui/format.ts";
import { readImage, sharedHarness } from "../support/chirp.mjs";

// A memory the driver cannot decode used to disappear from the grid with
// nothing in the debug panel, and the upload path read that absence as "the
// user deleted this channel" and erased the slot on the radio.
const FIXTURE_IMAGE = "Baofeng_UV-5R.img";

// Both probes monkeypatch the driver class and the runtime's serial_log -- on
// the jsbridge module that owns it, since _log_debug resolves the name there
// and the flattened global is only a copy -- and
// what this file tests is the state a failed decode leaves behind -- the
// per-driver unreadable record and the cached image. Each probe lifts its
// patches in a finally and starts from a clean load, so sharing would work
// today, but a fresh runtime per probe keeps its starting state a fact rather
// than something the previous probe's clean-up has to guarantee.
const FRESH_RUNTIME = { isolated: true };

// The decode failure is injected on the driver *class* and lifted again before
// the export, so every radio built afterwards reads the slot without error.
// That is the case a read-before-erase guard cannot catch: export reconstructs
// a fresh radio from the cached image, the re-read succeeds, and the slot is
// erased for being absent from the rows. Protection has to come from what the
// extraction recorded, not from the failure happening to repeat.
const TRANSIENT_FAILURE_PROBE = `
import base64, json

ensure_radio_module("uv5r")

_clean = load_image_base64(_image_b64)
_module = _clean["module"]
_class_name = _clean["className"]
_target = int(_clean["rows"][0]["Location"])
_clean_freq = str(_clean["rows"][0].get("Frequency", ""))

_cls = _import_radio_class(_module, _class_name)
_real_get_memory = _cls.get_memory
def _failing_get_memory(self, number, *args, **kwargs):
    if int(number) == _target:
        raise ValueError("simulated decode failure")
    return _real_get_memory(self, number, *args, **kwargs)

_captured = []
_real_serial_log = jsbridge.serial_log
jsbridge.serial_log = lambda message: _captured.append(str(message))
try:
    _cls.get_memory = _failing_get_memory
    try:
        _loaded = load_image_base64(_image_b64)
    finally:
        _cls.get_memory = _real_get_memory
    _loaded_location = get_radio_column_metadata(_loaded["sessionId"])["columns"]["Location"]
    # The session the failing load opened is the one that recorded the slot;
    # exporting through it is what the browser's Export Binary does.
    _exported = export_image_base64(_loaded["sessionId"], _loaded["rows"], [])
finally:
    jsbridge.serial_log = _real_serial_log

# Re-read the exported image with a clean driver: the protected slot has to
# still be there, carrying the value it had before the failure.
_after = load_image_base64(_exported["imageBase64"])
_after_row = next(
    (_r for _r in _after["rows"] if int(_r["Location"]) == _target),
    None,
)

json.dumps({
    "target": _target,
    "cleanRowCount": len(_clean["rows"]),
    "cleanUnreadable": _clean["unreadableChannels"],
    "cleanFrequency": _clean_freq,
    "loadedRowCount": len(_loaded["rows"]),
    "loadedUnreadable": _loaded["unreadableChannels"],
    "cleanLocationUnreadable": get_radio_column_metadata(_clean["sessionId"])["columns"]["Location"].get("unreadable"),
    "loadedLocationUnreadable": _loaded_location.get("unreadable"),
    "survivedFrequency": None if _after_row is None else str(_after_row.get("Frequency", "")),
    "afterRowCount": len(_after["rows"]),
    "log": "\\n".join(_captured),
})
`;

// Every slot fails with a message naming its own number, so the driver's
// exception text -- the grouping key -- is unique per channel. Grouping alone
// would then emit one full traceback per memory.
const UNIQUE_MESSAGES_PROBE = `
import base64, json

ensure_radio_module("uv5r")

_clean = load_image_base64(_image_b64)
_module = _clean["module"]
_class_name = _clean["className"]

_cls = _import_radio_class(_module, _class_name)
_real_get_memory = _cls.get_memory
def _always_failing_get_memory(self, number, *args, **kwargs):
    raise ValueError("corrupt memory at slot " + str(int(number)))

_captured = []
_real_serial_log = jsbridge.serial_log
jsbridge.serial_log = lambda message: _captured.append(str(message))
try:
    _cls.get_memory = _always_failing_get_memory
    try:
        _loaded = load_image_base64(_image_b64)
    finally:
        _cls.get_memory = _real_get_memory
finally:
    jsbridge.serial_log = _real_serial_log

json.dumps({
    "maxGroups": MAX_LOGGED_FAILURE_GROUPS,
    "rowCount": len(_loaded["rows"]),
    "unreadableCount": len(_loaded["unreadableChannels"]),
    "logLines": _captured,
})
`;

// Issue #357: a row the user supplies for a memory that would not decode is
// their replacement for it, as desktop CHIRP lets one be written over an
// error row. The slot fails to decode for as long as it holds the image's
// bytes, so once the row is written it reads back like any other. Before,
// the per-edit check and the preflight reported the decode failure on the
// row, and the write raised it.
const REPLACEMENT_PROBE = `
import base64, json

ensure_radio_module("uv5r")

_clean = load_image_base64(_image_b64)
_target = int(_clean["rows"][0]["Location"])
_cls = _import_radio_class(_clean["module"], _clean["className"])
_corrupt = resolve_session(_clean["sessionId"]).radio_instance().get_raw_memory(_target)
_real_get_memory = _cls.get_memory
def _corrupt_get_memory(self, number, *args, **kwargs):
    if int(number) == _target and self.get_raw_memory(_target) == _corrupt:
        raise ValueError("simulated corrupt memory")
    return _real_get_memory(self, number, *args, **kwargs)

def _attempt(_frequency):
    _loaded = load_image_base64(_image_b64)
    _sid = _loaded["sessionId"]
    _row = dict(_clean["rows"][0], Name="FIXED", Frequency=_frequency)
    _rows = _loaded["rows"] + [_row]
    _checked = normalize_and_validate_rows(_sid, [{"row": _row, "edits": []}])["rows"][0]
    _preflight = validate_rows_for_upload(_rows, _sid)
    try:
        _exported = export_image_base64(_sid, _rows, [])
    except Exception as _exc:
        return {"loadedUnreadable": _loaded["unreadableChannels"], "checked": _checked,
                "preflight": _preflight, "exportError": repr(_exc)}
    _after = load_image_base64(_exported["imageBase64"])
    _after_row = next((_r for _r in _after["rows"] if int(_r["Location"]) == _target), None)
    return {
        "loadedUnreadable": _loaded["unreadableChannels"],
        "checked": _checked,
        "preflight": _preflight,
        "exportError": None,
        "sessionUnreadable": resolve_session(_sid).describe()["unreadableChannels"],
        "afterUnreadable": _after["unreadableChannels"],
        "afterRow": _after_row,
    }

# The upload writes the same rows the same way; only the radio end of it is
# stubbed, since there is no radio to clone to.
def _attempt_upload():
    _loaded = load_image_base64(_image_b64)
    _session = resolve_session(_loaded["sessionId"])
    _row = dict(_clean["rows"][0], Name="FIXED", Frequency="146.520000")
    _upload_selected_radio_sync(_session, _loaded["rows"] + [_row], [])
    _after = load_image_base64(base64.b64encode(_session.image).decode())
    return {
        "sessionUnreadable": _session.describe()["unreadableChannels"],
        "afterUnreadable": _after["unreadableChannels"],
    }

import webchirp_bridge.clone as _clone
_real_prepare = _clone._prepare_clone_session
_real_pipe = _clone._new_serial_pipe
_real_sync_out = _cls.sync_out
_cls.get_memory = _corrupt_get_memory
_cls.sync_out = lambda self: None
_clone._prepare_clone_session = lambda radio_cls: ""
_clone._new_serial_pipe = lambda radio_cls, transport="": None
try:
    _replaced = _attempt("146.520000")
    _blank = _attempt("")
    _uploaded = _attempt_upload()
    # The Extra editor asks for the slot's settings before anything has been
    # written there, so the slot still holds the bytes that would not decode.
    _extra_sid = load_image_base64(_image_b64)["sessionId"]
    _extra = get_channel_extra(_extra_sid, str(_target))
    _extra["sessionUnreadable"] = resolve_session(_extra_sid).describe()["unreadableChannels"]
finally:
    _cls.get_memory = _real_get_memory
    _cls.sync_out = _real_sync_out
    _clone._prepare_clone_session = _real_prepare
    _clone._new_serial_pipe = _real_pipe

json.dumps({"target": _target, "replaced": _replaced, "blank": _blank, "uploaded": _uploaded, "extra": _extra})
`;

test("a row supplied for a memory that would not decode replaces it", async () => {
  const harness = await sharedHarness(FRESH_RUNTIME);
  const raw = await readImage(FIXTURE_IMAGE);
  const { target, replaced, blank, uploaded, extra } = await harness.runPythonJson(REPLACEMENT_PROBE, {
    _image_b64: raw.toString("base64"),
  });

  // Without this the rest passes vacuously: the slot has to fail to decode.
  assert.deepEqual(replaced.loadedUnreadable, [target]);

  assert.deepEqual(replaced.checked.issues, [], "the per-edit check should accept the row");
  assert.equal(replaced.preflight.valid, true, JSON.stringify(replaced.preflight.issues));
  assert.equal(replaced.exportError, null);
  assert.equal(replaced.afterRow?.Name, "FIXED");
  assert.equal(replaced.afterRow?.Frequency, "146.520000");
  assert.deepEqual(replaced.afterUnreadable, [], "the written slot should decode");
  assert.deepEqual(replaced.sessionUnreadable, [], "the session should stop protecting it");

  // A row that clears the Frequency writes nothing there, so the slot is
  // still the one that would not decode, and still protected.
  assert.deepEqual(blank.checked.issues, []);
  assert.equal(blank.preflight.valid, true, JSON.stringify(blank.preflight.issues));
  assert.equal(blank.exportError, null);
  assert.deepEqual(blank.afterUnreadable, [target]);
  assert.deepEqual(blank.sessionUnreadable, [target]);

  assert.deepEqual(uploaded.afterUnreadable, [], "the uploaded slot should decode");
  assert.deepEqual(uploaded.sessionUnreadable, [], "an upload should stop protecting it too");

  // The replacement row's Extra settings open as the defaults a channel
  // written there gets, as for an empty slot, rather than as a read failure.
  assert.equal(extra.available, true, extra.message);
  assert.ok(
    extra.fields.some((field) => field.name === "bcl"),
    JSON.stringify(extra.fields.map((field) => field.name)),
  );
  assert.deepEqual(extra.sessionUnreadable, [target], "reading extras writes nothing to the session");
});

test("a channel that failed to decode survives export even when the failure does not repeat", async () => {
  const harness = await sharedHarness(FRESH_RUNTIME);
  const raw = await readImage(FIXTURE_IMAGE);
  const result = await harness.runPythonJson(TRANSIENT_FAILURE_PROBE, {
    _image_b64: raw.toString("base64"),
  });

  // The fixture has to decode cleanly, or the rest proves nothing.
  assert.deepEqual(result.cleanUnreadable, [], "fixture image should decode without failures");
  assert.ok(result.cleanRowCount > 0, "fixture image should yield channels");
  assert.ok(result.cleanFrequency, "target channel should have a frequency to compare");

  // Extraction: the row is still dropped, but it is now accounted for.
  assert.equal(
    result.loadedRowCount,
    result.cleanRowCount - 1,
    "the failing channel should be dropped from the rows",
  );
  assert.deepEqual(
    result.loadedUnreadable,
    [result.target],
    "the failing channel should be reported as unreadable",
  );

  // The grid learns it too, from the Location column, so its empty-memory
  // rows never offer the slot as free.
  assert.equal(result.cleanLocationUnreadable, null, "a clean read lists no unreadable memories");
  assert.deepEqual(result.loadedLocationUnreadable, [result.target]);

  // The debug panel gets the traceback, not just a count.
  assert.match(result.log, /could not be decoded by the driver/);
  assert.match(result.log, new RegExp(`Channels ${result.target}\\b`));
  assert.match(result.log, /simulated decode failure/);
  assert.match(result.log, /Traceback \(most recent call last\)/);

  // Export: the slot is missing from the rows and reads back fine on the fresh
  // instance, so only the recorded set can keep it from being erased.
  assert.match(result.log, /were left untouched because the driver could not decode them/);
  assert.equal(
    result.survivedFrequency,
    result.cleanFrequency,
    `channel ${result.target} did not survive the export intact`,
  );
  assert.equal(result.afterRowCount, result.cleanRowCount, "no channel should have been lost");
});

test("unique per-channel failure messages cannot flood the debug panel", async () => {
  const harness = await sharedHarness(FRESH_RUNTIME);
  const raw = await readImage(FIXTURE_IMAGE);
  const result = await harness.runPythonJson(UNIQUE_MESSAGES_PROBE, {
    _image_b64: raw.toString("base64"),
  });

  assert.equal(result.rowCount, 0, "every channel should have failed to decode");
  assert.ok(
    result.unreadableCount > result.maxGroups,
    "the fixture must fail on more channels than the group cap, or the cap is untested",
  );

  // Each distinct message would otherwise carry its own full traceback.
  const traces = result.logLines.filter((line) => line.includes("Traceback (most recent call last)"));
  assert.ok(
    traces.length <= result.maxGroups,
    `expected at most ${result.maxGroups} tracebacks, got ${traces.length}`,
  );

  // The channels that were not named individually still have to be accounted for.
  const remainder = result.logLines.filter((line) => line.includes("further distinct failures"));
  assert.equal(remainder.length, 1, "the truncated groups should be summarised exactly once");
});

test("the status note stays silent unless channels were dropped", () => {
  assert.equal(undecodedChannelsNote([]), "");
  assert.equal(undecodedChannelsNote(undefined), "");
  assert.match(undecodedChannelsNote([7]), /1 channel could not be decoded/);
  assert.match(undecodedChannelsNote([7, 8]), /2 channels could not be decoded/);
});
