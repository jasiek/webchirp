import assert from "node:assert/strict";
import test from "node:test";

import { ensureModule, loadImageFor, readCatalog, readImage, sharedHarness } from "../support/chirp.mjs";

// The editor behind the grid's Extra column (web/js/ui/channel-extra.ts) needs
// two things the row sidecar cannot give it: what type each driver extra is,
// and what else it would accept. get_channel_extra answers that by reading the
// memory the row occupies and serializing the driver's own setting objects.
//
// h777 is the driver these tests run against because it is small, imports in
// a moment from the mounted CHIRP tree, and exposes a documented boolean
// extra: Busy Channel Lockout, with a set_doc() explanation the modal shows
// under the label.
//
// The image is built the way a download would build it and recorded on a
// radio session, which the probes below read through the interpreter global
// _extra_session; each SETUP opens a fresh one and closes the last.
const SETUP = `
import base64, json

_cls = _import_radio_class("h777", "H777Radio")
_radio = _cls(None)
_radio._mmap = memmap.MemoryMapBytes(bytes(_radio._memsize))
_radio.process_mmap()

for _number, _freq in ((1, 446006250), (2, 446093750)):
    _seed = chirp_common.Memory()
    _seed.number = _number
    _seed.freq = _freq
    _seed.mode = "FM"
    _radio.set_memory(_seed)

if "_extra_session" in globals():
    close_session(_extra_session.session_id)
_extra_session = open_radio_session("h777", "H777Radio")
_image = _extra_session.record_radio(_radio, ImageOrigin.FILE)
_rows, _unreadable, _ = _radio_rows_from_instance(_radio)
json.dumps({"rows": _rows, "imageBase64": base64.b64encode(_image).decode("ascii")})
`;

const DESCRIBE = `
import json
json.dumps(get_channel_extra(_extra_session.session_id, _location))
`;

// Export rows against the session's image and report what the driver actually
// stored, which is the only proof a sidecar edit reached the radio.
const EXPORT_AND_READ = `
import base64, json

_cls = _import_radio_class("h777", "H777Radio")
_base = _radio_from_image_bytes(_cls, base64.b64decode(_base_b64))
_extra_session.record_radio(_base, ImageOrigin.FILE)

_exported = export_image_base64(_extra_session.session_id, json.loads(_rows_json), [])
_radio = _radio_from_image_bytes(_cls, base64.b64decode(_exported["imageBase64"]))
_memory = _radio.get_memory(int(_location))
json.dumps({
    "extras": _row_extras_from_memory(_memory),
    "freq": int(getattr(_memory, "freq", 0) or 0),
})
`;

function fieldNamed(payload, name) {
  return (payload.fields || []).find((field) => field.name === name);
}

test("a channel's driver extras are described with their type and their doc", async () => {
  const harness = await sharedHarness();
  await harness.runPythonJson(SETUP);

  const payload = await harness.runPythonJson(DESCRIBE, { _location: "1" });
  assert.equal(payload.available, true, payload.message);

  const bcl = fieldNamed(payload, "bcl");
  assert.ok(bcl, "the driver's Busy Channel Lockout extra was not described");
  assert.equal(bcl.type, "boolean", "a boolean extra must render as a checkbox");
  assert.equal(bcl.label, "Busy Channel Lockout", "the field carries the driver's own label");
  assert.equal(bcl.mutable, true);
  assert.match(bcl.doc, /already in use/, "the driver's set_doc() text reaches the editor");
  // The value comes from the image, so the editor opens on what the radio
  // holds rather than on a guess.
  assert.equal(typeof bcl.current, "boolean");
});

// The sidecar is a mapping of names to bare values; a value the editor could
// change but the row could not carry back would be worse than no field at all.
test("every described field is one the row sidecar can carry", async () => {
  const harness = await sharedHarness();
  await harness.runPythonJson(SETUP);
  const payload = await harness.runPythonJson(DESCRIBE, { _location: "1" });
  for (const field of payload.fields) {
    assert.ok(field.name, "a field with no name cannot be stored on the row");
    assert.ok(
      ["boolean", "enum", "integer", "float", "string"].includes(field.type),
      `field ${field.name} has type ${field.type}, which the modal cannot render`,
    );
    assert.ok(
      field.current === null || ["boolean", "number", "string"].includes(typeof field.current),
      `field ${field.name} reports a value the sidecar cannot hold`,
    );
  }
});

test("a slot outside the radio's memory bounds reports why it has no fields", async () => {
  const harness = await sharedHarness();
  await harness.runPythonJson(SETUP);
  // h777 numbers its memories 1-16, so 99 is a slot the driver refuses to read.
  const payload = await harness.runPythonJson(DESCRIBE, { _location: "99" });
  assert.equal(payload.available, false);
  assert.deepEqual(payload.fields, []);
  assert.ok(payload.message, "an unavailable payload must say why");
});

test("a row with no Location says so rather than failing", async () => {
  const harness = await sharedHarness();
  await harness.runPythonJson(SETUP);
  const payload = await harness.runPythonJson(DESCRIBE, { _location: "" });
  assert.equal(payload.available, false);
  assert.match(payload.message, /memory slot/);
});

// The point of the editor: an edit that touches nothing but the sidecar has to
// reach the radio. Every visible column is unchanged here, so the upload path's
// "this row equals the memory, skip it" shortcut is what this exercises --
// before the extras editor existed, a skipped row never replayed its sidecar.
test("an edit to nothing but a channel's extras still reaches the driver", async () => {
  const harness = await sharedHarness();
  const { rows, imageBase64 } = await harness.runPythonJson(SETUP);
  const row = rows.find((entry) => Number(entry.Location) === 1);
  assert.ok(row?.__extra, "channel 1 should have arrived carrying its extras");

  const before = row.__extra.bcl;
  assert.equal(typeof before, "boolean", "this test needs a boolean extra to flip");
  const edited = rows.map((entry) => ({ ...entry }));
  edited[0] = { ...row, __extra: { ...row.__extra, bcl: !before } };

  const after = await harness.runPythonJson(EXPORT_AND_READ, {
    _base_b64: imageBase64,
    _rows_json: JSON.stringify(edited),
    _location: "1",
  });
  assert.equal(after.extras.bcl, !before, "the extras-only edit was skipped as a no-op");
  // Guard the test: a row whose columns were rewritten would prove nothing
  // about the skip path.
  assert.equal(after.freq, 446006250, "the channel itself should be untouched");
});

test("a row that carries no extras is left on the driver's own values", async () => {
  const harness = await sharedHarness();
  const { rows, imageBase64 } = await harness.runPythonJson(SETUP);
  const stripped = rows.map(({ __extra, ...columns }) => columns);
  const expected = rows.find((entry) => Number(entry.Location) === 1).__extra.bcl;

  const after = await harness.runPythonJson(EXPORT_AND_READ, {
    _base_b64: imageBase64,
    _rows_json: JSON.stringify(stripped),
    _location: "1",
  });
  assert.equal(after.extras.bcl, expected);
});

// The preflight is where a rejected extra has to stop the operation. The write
// path cannot: the only way to reach it is with a clone already in progress and
// memories already written, so raising there leaves a half-programmed radio. It
// logs the driver's traceback and carries on, and this is what makes sure it
// never gets the chance.
const PREFLIGHT = `
import json
json.dumps(validate_rows_for_upload(json.loads(_rows_json), _extra_session.session_id))
`;

function extraIssues(result) {
  return (result.issues || []).filter((issue) => issue.column === "Extra");
}

// h777's channel extras are both booleans, and a boolean refuses nothing --
// RadioSettingValueBoolean coerces whatever it is given. The UV-5R is the
// driver with an extra that can say no: PTT ID is a RadioSettingValueList, so
// an option outside its own list raises, which is what a sidecar carried over
// from another driver or edited by hand hands it.
test("a value the driver refuses blocks the upload instead of vanishing", async () => {
  const harness = await sharedHarness();
  const catalog = await readCatalog();
  const { loaded } = await loadImageFor(harness, catalog, "Baofeng_UV-5R.img");
  const withExtras = loaded.rows.findIndex((row) => row.__extra?.pttid !== undefined);
  assert.ok(withExtras >= 0, "the UV-5R image should carry PTT ID on its channels");

  const edited = loaded.rows.map((row) => ({ ...row }));
  edited[withExtras] = {
    ...edited[withExtras],
    __extra: { ...edited[withExtras].__extra, pttid: "Telepathy" },
  };

  const result = await harness.runPythonJson(
    `import json\njson.dumps(validate_rows_for_upload(json.loads(_rows_json), _sid))`,
    { _rows_json: JSON.stringify(edited), _sid: loaded.sessionId },
  );
  const issues = extraIssues(result);
  assert.equal(result.valid, false, "a refused extra must fail the preflight");
  assert.equal(issues.length, 1, JSON.stringify(result.issues));
  assert.equal(issues[0].rowIndex, withExtras);
  // Named by the label the user saw, not by the driver's internal key.
  assert.match(issues[0].message, /PTT ID/);
});

test("an unedited codeplug reports nothing about its extras", async () => {
  const harness = await sharedHarness();
  const { rows } = await harness.runPythonJson(SETUP);
  const result = await harness.runPythonJson(PREFLIGHT, {
    _rows_json: JSON.stringify(rows),
  });
  assert.deepEqual(extraIssues(result), []);
  assert.equal(result.valid, true, JSON.stringify(result.issues));
});

// A row whose columns match its memory is classified "skip", which returns
// before validate_memory is ever called -- so before this, an extras-only edit
// reached the radio with no driver validation at all. h777 has no
// extras-dependent rule to trip (hf90, ft450d and ar8200 do), so what is pinned
// here is that the pass runs and stays quiet, which is the half a regression
// would break silently.
test("an extras-only edit is still put through the driver's validation", async () => {
  const harness = await sharedHarness();
  const { rows } = await harness.runPythonJson(SETUP);
  const edited = rows.map((row) => ({ ...row }));
  edited[0] = { ...rows[0], __extra: { ...rows[0].__extra, bcl: !rows[0].__extra.bcl } };

  const result = await harness.runPythonJson(PREFLIGHT, {
    _rows_json: JSON.stringify(edited),
  });
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.deepEqual(extraIssues(result), []);
});

// Issue #356: a row with any grid column changed was validated with no extras
// attached, and the pass with them ran only for rows whose columns were
// untouched, so a rule that ties a column to an extra never ran on the change
// that broke it. ft450d warns when a channel's filter width is not one its
// mode offers. The image predates metadata, so it is loaded through CHIRP's
// detection rather than the catalog.
test("a column edit is validated with the channel's extras attached", async () => {
  const harness = await sharedHarness();
  await ensureModule(harness, "ft450d");
  const loaded = await harness.loadCodeplugBinary(await readImage("Yaesu_FT-450D.img"));
  const index = loaded.rows.findIndex(
    (row) => row.Mode === "FM" && row.__extra?.bpfilter !== undefined,
  );
  assert.ok(index >= 0, "the FT-450D image should hold an FM channel with a filter width");
  const row = loaded.rows[index];

  // The preflight checks each row on its own, so this one is all it is sent.
  async function findings(edited) {
    const result = await harness.runPythonJson(
      `import json\njson.dumps(validate_rows_for_upload(json.loads(_rows_json), _sid))`,
      { _rows_json: JSON.stringify([edited]), _sid: loaded.sessionId },
    );
    return [...result.issues, ...result.warnings].map((finding) => [
      finding.column,
      finding.message,
    ]);
  }
  async function extraFindings(edited) {
    return (await findings(edited))
      .filter(([column]) => column === "Extra")
      .map(([, message]) => message);
  }

  // The filter the channel already has, under a mode that does not offer it.
  const modeChanged = await extraFindings({ ...row, Mode: "USB" });
  assert.equal(modeChanged.length, 1, JSON.stringify(modeChanged));
  assert.ok(
    modeChanged[0].startsWith(`Filter width ${row.__extra.bpfilter} is not allowed for mode USB`),
    modeChanged[0],
  );

  // A filter its mode does not offer, alongside an edit to another column.
  const filterChanged = await extraFindings({
    ...row,
    Name: "EDITED",
    __extra: { ...row.__extra, bpfilter: "9.0 kHz" },
  });
  assert.equal(filterChanged.length, 1, JSON.stringify(filterChanged));
  assert.match(filterChanged[0], /^Filter width 9\.0 kHz is not allowed for mode FM/);

  assert.deepEqual(await extraFindings({ ...row, Name: "EDITED" }), []);

  // What the driver says regardless of the extras is said once, on its column.
  const outOfBand = await findings({ ...row, Frequency: "145.000000" });
  assert.ok(outOfBand.some(([column]) => column === "Frequency"), JSON.stringify(outOfBand));
  assert.deepEqual(outOfBand.filter(([column]) => column === "Extra"), []);
});

// The write itself (_apply_rows_to_radio_instance) is the only check a caller
// that ran no preflight gets -- the agent CLI -- so a changed channel the
// driver refuses with its extras attached must be refused there too, as the
// preflight refuses it, and one it only warns about still written. ft450d
// only warns about a filter width its mode does not offer, and no clone-mode
// driver in CHIRP makes an extras rule an error (ar8200, a live radio, is the
// one that does), so the probe raises ft450d's warning as an error while it
// runs.
const EXPORT_WITH_STRICT_FILTER = `
import json

_cls = resolve_session(_sid).image_cls
_own = vars(_cls).get("validate_memory")
_lenient = _cls.validate_memory

def _strict(self, mem):
    return [
        chirp_common.ValidationError(str(_m)) if str(_m).startswith("Filter width") else _m
        for _m in _lenient(self, mem)
    ]

def _export():
    try:
        export_image_base64(_sid, json.loads(_rows_json), [])
    except Exception as exc:
        return {"type": type(exc).__name__, "message": str(exc)}
    return None

_cls.validate_memory = _strict
try:
    _strict_preflight = validate_rows_for_upload(json.loads(_rows_json), _sid)
    _strict_export = _export()
finally:
    if _own is None:
        del _cls.validate_memory
    else:
        _cls.validate_memory = _own
json.dumps({
    "strictIssues": _strict_preflight["issues"],
    "strictExport": _strict_export,
    "lenientExport": _export(),
})
`;

test("a changed channel the driver refuses with its extras attached is not written", async (t) => {
  const harness = await sharedHarness();
  await ensureModule(harness, "ft450d");
  const loaded = await harness.loadCodeplugBinary(await readImage("Yaesu_FT-450D.img"));
  t.after(() => harness.rpc("close_session", { session_id: loaded.sessionId }));
  const index = loaded.rows.findIndex(
    (row) => row.Mode === "FM" && row.__extra?.bpfilter !== undefined,
  );
  assert.ok(index >= 0, "the FT-450D image should hold an FM channel with a filter width");
  const row = loaded.rows[index];
  // A filter its mode does not offer, on its own -- a row whose columns are
  // untouched, which the write classifies "skip" -- and alongside an edit to
  // another column, with every other channel as it was read so the export
  // erases nothing.
  const cases = [
    ["an extras-only edit", { ...row, __extra: { ...row.__extra, bpfilter: "9.0 kHz" } }],
    ["a column edit", { ...row, Name: "EDITED", __extra: { ...row.__extra, bpfilter: "9.0 kHz" } }],
  ];
  for (const [label, edited] of cases) {
    const rows = loaded.rows.map((entry, rowIndex) => (rowIndex === index ? edited : entry));
    const result = await harness.runPythonJson(EXPORT_WITH_STRICT_FILTER, {
      _rows_json: JSON.stringify(rows),
      _sid: loaded.sessionId,
    });

    assert.deepEqual(
      result.strictIssues.map((issue) => [issue.rowIndex, issue.column]),
      [[index, "Extra"]],
      label,
    );
    assert.equal(
      result.strictExport?.type,
      "RuntimeUnsupportedError",
      `${label}: ${JSON.stringify(result.strictExport)}`,
    );
    assert.match(
      result.strictExport.message,
      new RegExp(`^Channel ${row.Location}: Filter width 9\\.0 kHz is not allowed for mode FM`),
      label,
    );
    // A warning is the driver's to resolve, as the warning says it will.
    assert.equal(result.lenientExport, null, label);
  }
});

// A channel created, pasted or imported over an occupied slot gets a sidecar
// of only the extras the user changed in the editor (save() in
// web/js/ui/channel-extra.ts): the rest are the driver's to set when the
// channel is written, and ft450d zeroes the record first. Judged against the
// previous occupant's extras instead, the USB channel replacing an FM one was
// told its FM filter width was not a USB one -- a warning, or under a driver
// that makes the rule an error, a channel refused that writes cleanly.
test("a channel replacing another is judged on the extras the write leaves it", async (t) => {
  const harness = await sharedHarness();
  await ensureModule(harness, "ft450d");
  const loaded = await harness.loadCodeplugBinary(await readImage("Yaesu_FT-450D.img"));
  t.after(() => harness.rpc("close_session", { session_id: loaded.sessionId }));
  const index = loaded.rows.findIndex(
    (row) => row.Mode === "FM" && typeof row.__extra?.ipo === "boolean",
  );
  assert.ok(index >= 0, "the FT-450D image should hold an FM channel with its extras");
  const previous = loaded.rows[index];
  const rows = loaded.rows.map((row, rowIndex) => (rowIndex === index
    ? {
      ...row,
      Name: "NEWCH",
      Frequency: "14.200000",
      Duplex: "",
      Offset: "0.000000",
      Tone: "",
      Mode: "USB",
      __extra: { ipo: !previous.__extra.ipo },
    }
    : row));

  const result = await harness.runPythonJson(EXPORT_WITH_STRICT_FILTER, {
    _rows_json: JSON.stringify(rows),
    _sid: loaded.sessionId,
  });
  assert.deepEqual(result.strictIssues, []);
  assert.equal(result.strictExport, null, JSON.stringify(result.strictExport));

  // What was judged is what the slot holds: a USB width, and the one extra
  // the row carried.
  const written = await harness.runPythonJson(`
import base64, json
_exported = export_image_base64(_sid, json.loads(_rows_json), [])
_radio = _radio_from_image_bytes(resolve_session(_sid).image_cls, base64.b64decode(_exported["imageBase64"]))
json.dumps(_row_extras_from_memory(_radio.get_memory(int(_location))))
`, { _rows_json: JSON.stringify(rows), _sid: loaded.sessionId, _location: previous.Location });
  assert.ok(["1.8 kHz", "2.4 kHz", "3.0 kHz"].includes(written.bpfilter), JSON.stringify(written));
  assert.equal(written.ipo, !previous.__extra.ipo);
});

// Most drivers that hang extras off a channel (uv5r, h777, btech, anytone...)
// return from get_memory before building Memory.extra when the slot is empty
// in the image. A channel the user adds to an empty slot, or any channel on a
// radio picked without an image, still gets those settings once written, so
// the editor has to describe them for it too.
test("an empty slot describes the extras its channel will get once written", async () => {
  const harness = await sharedHarness();
  await harness.runPythonJson(SETUP);
  // SETUP fills slots 1 and 2 only.
  const payload = await harness.runPythonJson(DESCRIBE, { _location: "3" });
  assert.equal(payload.available, true, payload.message);
  assert.ok(fieldNamed(payload, "bcl"), "the empty slot's Busy Channel Lockout was not described");
});

// h777 reads a zeroed memory as empty, so a blank instance has no occupied
// slot at all to read extras from.
test("a radio picked without an image describes its channels' extras", async () => {
  const harness = await sharedHarness();
  await ensureModule(harness, "h777");
  const payload = await harness.runPythonJson(`
import json
_blank = open_radio_session("h777", "H777Radio")
try:
    _payload = get_channel_extra(_blank.session_id, "10")
finally:
    close_session(_blank.session_id)
json.dumps(_payload)
`);
  assert.equal(payload.available, true, payload.message);
  assert.ok(fieldNamed(payload, "bcl"), "the Busy Channel Lockout extra was not described");
});

// The preflight half of the same gap: the empty memory a moved row was checked
// against had no extras, so a value the driver refuses passed, and the write
// path then dropped it silently.
test("a refused extra on a row moved to an empty slot blocks the upload", async () => {
  const harness = await sharedHarness();
  const catalog = await readCatalog();
  const { loaded } = await loadImageFor(harness, catalog, "Baofeng_UV-5R.img");
  const source = loaded.rows.findIndex((row) => row.__extra?.pttid !== undefined);
  assert.ok(source >= 0, "the UV-5R image should carry PTT ID on its channels");
  const used = new Set(loaded.rows.map((row) => Number(row.Location)));
  const empty = Array.from({ length: 128 }, (_, index) => index).find((n) => !used.has(n));
  assert.ok(empty !== undefined, "the UV-5R image should have an empty slot");

  const edited = loaded.rows.map((row) => ({ ...row }));
  edited[source] = {
    ...edited[source],
    Location: String(empty),
    __extra: { ...edited[source].__extra, pttid: "Telepathy" },
  };

  const result = await harness.runPythonJson(
    `import json\njson.dumps(validate_rows_for_upload(json.loads(_rows_json), _sid))`,
    { _rows_json: JSON.stringify(edited), _sid: loaded.sessionId },
  );
  const issues = extraIssues(result);
  assert.equal(result.valid, false, "a refused extra must fail the preflight");
  assert.equal(issues.length, 1, JSON.stringify(result.issues));
  assert.equal(issues[0].rowIndex, source);
  assert.match(issues[0].message, /PTT ID/);
});
