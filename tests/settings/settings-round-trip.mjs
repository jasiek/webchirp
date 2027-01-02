import assert from "node:assert/strict";
import test from "node:test";

import {
  ensureModule,
  loadImageFor,
  readCatalog,
  readImage,
  sharedHarness,
} from "../support/chirp.mjs";

// Reading a radio's settings and writing them straight back used to fail for 9
// of the 231 upstream test images that carry a settings tree. Four distinct
// mechanisms accounted for all of them, and each fixture below is named for the
// one it pins:
//
//   * UNINITIALIZED — the driver built a value from image content its own
//     validation rejects. RadioSettingGroup.__init__ logs and swallows that
//     (chirp/chirp/settings.py:80-90), leaving _current at None, so the value
//     serializes as null and replaying null reached len(None) in set_value().
//   * AUTOPAD — RadioSettingValueString.set_value() pads to maxlength before
//     storing, and retevis_c2 narrows the charset to DTMF digits afterwards, so
//     the driver refuses the space-padded string it had just emitted.
//   * DUPLICATE_NAMES — two sibling groups share a name (kguv920pa.py:770-771,
//     retevis_ha2.py:1212-1213). A name lookup resolves both to the first, so
//     every setting under the second looked absent from the image.
//   * LIST_ROOT — icf520.get_settings() returns list(RadioSettingGroup(...)),
//     a bare list rather than a RadioSettings, which indexes only by integer.
const UNINITIALIZED_VALUE_IMAGES = [
  "Yaesu_FT-25R.img",
  "Yaesu_FT-4VR.img",
  "Yaesu_FT-4XE.img",
  "Yaesu_FT-65E.img",
  "Yaesu_FT-65R.img",
];
const AUTOPAD_CHARSET_IMAGES = ["Retevis_C2.img"];
const DUPLICATE_GROUP_NAME_IMAGES = ["Wouxun_KG-UV920P-A.img", "Retevis_HA2.img"];
const LIST_ROOT_IMAGES = ["Icom_IC-F621-2.img"];

const ALL_FIXTURES = [
  ...UNINITIALIZED_VALUE_IMAGES,
  ...AUTOPAD_CHARSET_IMAGES,
  ...DUPLICATE_GROUP_NAME_IMAGES,
  ...LIST_ROOT_IMAGES,
];

// A plain driver with an ordinary settings tree, used to prove the round trip
// still writes the values a user actually edited.
const EDITABLE_IMAGE = "Baofeng_UV-5R.img";

// Every test here drives the same runtime. sharedHarness() memoizes the boot,
// so six tests cost one WebAssembly runtime rather than six; the catalog read
// is cheap enough to repeat.
async function context() {
  return { harness: await sharedHarness(), catalog: await readCatalog() };
}

/** Flatten a serialized settings tree into path -> value entries. */
function flattenSettings(nodes, prefix = []) {
  const out = [];
  for (const node of nodes || []) {
    const nodePath = [...prefix, String(node.id)];
    if (node.kind === "group") {
      out.push(...flattenSettings(node.children, nodePath));
      continue;
    }
    for (const value of node.values || []) {
      out.push({ path: nodePath.join("."), node, value });
    }
  }
  return out;
}

/** Collect names shared by two nodes in the SAME sibling array, at any depth.
 *
 * Sibling scope is the whole point: a name lookup only goes wrong when two
 * children of one container answer to it. Pooling names across levels or
 * across parents would let this pass on an unrelated coincidence, and keep
 * passing after the duplication these fixtures pin is gone.
 */
function duplicateSiblingNames(nodes, prefix = []) {
  const out = [];
  const seen = new Set();
  for (const node of nodes || []) {
    const id = String(node.id);
    if (seen.has(id)) {
      out.push([...prefix, id].join("."));
    }
    seen.add(id);
    if (node.kind === "group") {
      out.push(...duplicateSiblingNames(node.children, [...prefix, id]));
    }
  }
  return out;
}

/** Re-apply a serialized settings tree onto a fresh radio built from the same
 * bytes, which is exactly what the upload and export paths do. */
async function reapplySettings(harness, match, raw, settings) {
  return harness.runPythonJson(
    `
_r = _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
    chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
_res = _validate_and_apply_radio_settings(_r, json.loads(_s), apply_changes=True)
json.dumps({"valid": _res["valid"], "issues": _res["issues"], "settings": _res["settings"]})
    `,
    {
      _m: match.module,
      _c: match.className,
      _b: Buffer.from(raw).toString("base64"),
      _s: JSON.stringify(settings),
    },
  );
}

test("settings survive a read/write cycle for every image that used to refuse one", async () => {
  const { harness, catalog } = await context();

  for (const name of ALL_FIXTURES) {
    const { match, loaded, raw } = await loadImageFor(harness, catalog, name);
    assert.ok(
      (loaded.settings || []).length > 0,
      `${name} should read a settings tree to write back`,
    );

    const result = await reapplySettings(harness, match, raw, loaded.settings);
    const detail = (result.issues || [])
      .map((issue) => `${issue.path.join(".")} -> ${issue.message}`)
      .join("; ");
    assert.equal(result.valid, true, `${name} refused its own settings: ${detail}`);

    // The write path is what upload runs, so it has to agree.
    const exported = await harness.exportCodeplugBinary(
      match.module,
      match.className,
      loaded.rows,
      loaded.settings,
    );
    assert.ok(exported.image.length > 0, `${name} produced no image`);
  }
});

test("a value CHIRP could not initialize serializes as null and is not written back", async () => {
  const { harness, catalog } = await context();

  // ft4 stores '------' in cw_id/passwd, which its own charset rejects, so the
  // value never initializes. Without a fixture that actually carries one, the
  // skip added for it would pass vacuously.
  let uninitialized = 0;
  for (const name of UNINITIALIZED_VALUE_IMAGES) {
    const { loaded } = await loadImageFor(harness, catalog, name);
    for (const entry of flattenSettings(loaded.settings)) {
      if (entry.value.initialized === false) {
        uninitialized += 1;
        assert.equal(
          entry.value.current,
          null,
          `${name}: ${entry.path} is uninitialized but carries a value`,
        );
      }
    }
  }
  assert.ok(uninitialized > 0, "expected at least one uninitialized value across the fixtures");
});

test("a string CHIRP autopadded past its own charset round-trips unchanged", async () => {
  const { harness, catalog } = await context();

  const { loaded } = await loadImageFor(harness, catalog, AUTOPAD_CHARSET_IMAGES[0]);
  const entry = flattenSettings(loaded.settings).find(
    (candidate) => candidate.path === "dtmf.dtmf_local_id",
  );
  assert.ok(entry, "Retevis_C2 should expose dtmf.dtmf_local_id");
  // The padding is the point: it is a character DTMF_CHARS does not allow, so
  // writing this value back is what the driver refuses.
  assert.match(String(entry.value.current), / $/, "expected the driver's own trailing pad");
});

test("sibling groups that share a name are both reachable when replaying", async () => {
  const { harness, catalog } = await context();

  for (const name of DUPLICATE_GROUP_NAME_IMAGES) {
    const { loaded } = await loadImageFor(harness, catalog, name);
    const duplicated = duplicateSiblingNames(loaded.settings);
    assert.ok(
      duplicated.length > 0,
      `${name} should still carry the duplicate sibling name this fixture pins`,
    );
  }
});

test("a driver whose get_settings returns a bare list is still addressable", async () => {
  const { harness, catalog } = await context();

  const { match, raw } = await loadImageFor(harness, catalog, LIST_ROOT_IMAGES[0]);
  const shape = await harness.runPythonJson(
    `
_r = _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
    chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
_tree = _r.get_settings()
json.dumps({"isRadioSettings": isinstance(_tree, chirp_settings.RadioSettings)})
    `,
    {
      _m: match.module,
      _c: match.className,
      _b: Buffer.from(raw).toString("base64"),
    },
  );
  assert.equal(
    shape.isRadioSettings,
    false,
    "Icom_IC-F621-2 should still return the bare list this fixture pins",
  );
});

test("an edited value is still written, and one the driver refuses is still reported", async () => {
  const { harness, catalog } = await context();

  const { match, loaded, raw } = await loadImageFor(harness, catalog, EDITABLE_IMAGE);
  const entries = flattenSettings(loaded.settings);
  const editable = entries.find(
    (entry) =>
      entry.value.type === "boolean" &&
      entry.value.mutable &&
      entry.value.initialized &&
      entry.node.values.length === 1,
  );
  assert.ok(editable, `${EDITABLE_IMAGE} should expose an editable boolean setting`);

  // Skipping unchanged values must not turn into skipping every value: flip one
  // and require the flip to survive a write and a re-read.
  const flipped = JSON.parse(JSON.stringify(loaded.settings));
  const flippedEntry = flattenSettings(flipped).find((entry) => entry.path === editable.path);
  flippedEntry.value.current = !editable.value.current;

  const exported = await harness.exportCodeplugBinary(
    match.module,
    match.className,
    loaded.rows,
    flipped,
  );
  const reloaded = await harness.loadCodeplugBinary(exported.image);
  const after = flattenSettings(reloaded.settings).find((entry) => entry.path === editable.path);
  assert.equal(
    after.value.current,
    !editable.value.current,
    `${editable.path} should have kept the edited value`,
  );

  // And a genuinely bad edit must still surface rather than being skipped.
  const enumEntry = entries.find(
    (entry) => entry.value.type === "enum" && entry.value.mutable && entry.value.initialized,
  );
  assert.ok(enumEntry, `${EDITABLE_IMAGE} should expose an editable enum setting`);
  const broken = JSON.parse(JSON.stringify(loaded.settings));
  const brokenEntry = flattenSettings(broken).find((entry) => entry.path === enumEntry.path);
  brokenEntry.value.current = "webchirp-not-an-option";

  const result = await reapplySettings(harness, match, raw, broken);
  assert.equal(result.valid, false, "an out-of-range edit should be reported, not skipped");
  assert.ok(
    result.issues.some((issue) => issue.path.join(".") === enumEntry.path),
    `expected an issue on ${enumEntry.path}, got ${JSON.stringify(result.issues)}`,
  );
});

// The reply to a refused edit is the tree the panel redraws, with the refused
// value marked invalid. It has to carry what the user typed: echoing the
// radio's old value would show the field as unedited while still marking it
// invalid, and the user's entry would be gone (issue 97).
test("a value CHIRP refuses comes back as the user submitted it", async () => {
  const { harness, catalog } = await context();
  const { match, loaded, raw } = await loadImageFor(harness, catalog, EDITABLE_IMAGE);
  const entries = flattenSettings(loaded.settings);
  const enumEntry = entries.find(
    (entry) => entry.value.type === "enum" && entry.value.mutable && entry.value.initialized,
  );
  const otherEntry = entries.find(
    (entry) => entry.path !== enumEntry.path && entry.value.initialized,
  );
  const broken = JSON.parse(JSON.stringify(loaded.settings));
  flattenSettings(broken).find((entry) => entry.path === enumEntry.path)
    .value.current = "webchirp-not-an-option";

  const result = await reapplySettings(harness, match, raw, broken);
  assert.equal(result.valid, false);
  const echoed = flattenSettings(result.settings);
  assert.equal(
    echoed.find((entry) => entry.path === enumEntry.path).value.current,
    "webchirp-not-an-option",
  );
  // Only the refused value is overridden; the rest still read off the radio.
  assert.deepEqual(
    echoed.find((entry) => entry.path === otherEntry.path).value.current,
    otherEntry.value.current,
  );
});

// A driver whose set_settings writes every element straight through, paired
// with a settings byte the driver's own range rejects. uv5r declares `abr` as
// 0-24 and `timeout` as a 16-entry list, both over a full u8, so a radio that
// stores anything higher yields a setting CHIRP loaded as uninitialized.
// Writing that back reaches int(None) in bitwise.py, which aborted the upload
// of a setting the user never touched. No upstream image carries both halves,
// so the byte is planted here.
const UNWRITABLE_BYTE_CASES = [
  { field: "abr", byte: 255, why: "integer outside the driver's declared 0-24" },
  { field: "timeout", byte: 0x7f, why: "list index with no matching option" },
];

/** Plant one byte in a fresh radio, then run the upload path's settings step
 * against it. Returns what CHIRP refused to load and whether the write stood.
 *
 * The payload flips one other boolean: the driver's set_settings() only runs
 * for a payload that edits something, and that run is what the pruning of
 * unloadable settings protects. */
async function applyWithPlantedByte(harness, match, raw, field, byte) {
  return harness.runPythonJson(
    `
_r = _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
    chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
setattr(_r._memobj.settings, _f, _v)
_before = int(getattr(_r._memobj.settings, _f))
_dead = [e.get_name() for e in _r.get_settings().walk()
         if any(not v.initialized for v in e)]
_payload = _serialize_radio_settings(_r.get_settings())
def _flip_one(_nodes):
    for _n in _nodes:
        if _n["kind"] == "group":
            if _flip_one(_n["children"]):
                return True
        elif (_n["id"] != _f and len(_n["values"]) == 1
              and _n["values"][0]["type"] == "boolean" and _n["values"][0]["mutable"]):
            _n["values"][0]["current"] = not _n["values"][0]["current"]
            return True
    return False
_edited = _flip_one(_payload)
_res = _validate_and_apply_radio_settings(_r, _payload, apply_changes=True)
json.dumps({"dead": _dead, "edited": _edited, "valid": _res["valid"], "issues": _res["issues"],
            "before": _before, "after": int(getattr(_r._memobj.settings, _f))})
    `,
    {
      _m: match.module,
      _c: match.className,
      _b: Buffer.from(raw).toString("base64"),
      _f: field,
      _v: byte,
    },
  );
}

test("a setting CHIRP could not load does not abort the write for every other one", async () => {
  const { harness, catalog } = await context();
  const { match, raw } = await loadImageFor(harness, catalog, EDITABLE_IMAGE);

  for (const { field, byte, why } of UNWRITABLE_BYTE_CASES) {
    const result = await applyWithPlantedByte(harness, match, raw, field, byte);

    // Without this the rest of the case passes vacuously: the planted byte has
    // to actually be one the driver refuses to load.
    assert.ok(
      result.dead.includes(field),
      `${field} (${why}) should read back uninitialized, got ${JSON.stringify(result.dead)}`,
    );
    assert.ok(result.edited, "the payload should edit a setting, so set_settings() runs");
    assert.equal(
      result.valid,
      true,
      `${field} aborted the write: ${JSON.stringify(result.issues)}`,
    );
    // Skipped means skipped. Writing a repaired or zeroed value would silently
    // change a radio setting the user never asked us to touch.
    assert.equal(result.after, result.before, `${field} was rewritten while being skipped`);
  }
});

// Issue #355: the panel lets the user fill in a value CHIRP could not load,
// as desktop CHIRP's editor does (its change handler sets the value whether
// or not it was initialized, wxui/settingsedit.py). The write skipped every
// uninitialized value, the user's entry included, so the edit vanished from
// the image and from the panel without a word.
test("an edit to a setting CHIRP could not load is written", async () => {
  const { harness, catalog } = await context();
  const { match, raw } = await loadImageFor(harness, catalog, EDITABLE_IMAGE);

  for (const { field, byte, why } of UNWRITABLE_BYTE_CASES) {
    const result = await harness.runPythonJson(
      `
_r = _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
    chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
setattr(_r._memobj.settings, _f, _v)
def _find(_nodes):
    for _n in _nodes:
        if _n["kind"] == "group":
            _hit = _find(_n["children"])
            if _hit:
                return _hit
        elif _n["id"] == _f:
            return _n
    return None
_payload = _serialize_radio_settings(_r.get_settings())
_value = _find(_payload)["values"][0]
_loaded = {"initialized": _value["initialized"], "mutable": _value["mutable"]}
# The second option of a list is stored as index 1; an integer as itself.
_byte = 1 if _value["type"] == "enum" else 5
_value["current"] = _value["options"][_byte] if _value["type"] == "enum" else _byte
_res = _validate_and_apply_radio_settings(_r, _payload, apply_changes=True)
_reply = _find(_res["settings"])["values"][0]
json.dumps({"loaded": _loaded, "edit": _value["current"], "byte": _byte, "valid": _res["valid"],
            "issues": _res["issues"], "reply": _reply,
            "after": int(getattr(_r._memobj.settings, _f))})
      `,
      {
        _m: match.module,
        _c: match.className,
        _b: Buffer.from(raw).toString("base64"),
        _f: field,
        _v: byte,
      },
    );

    assert.deepEqual(
      result.loaded,
      { initialized: false, mutable: true },
      `${field} (${why}) should read back uninitialized and editable`,
    );
    assert.equal(result.valid, true, `${field}: ${JSON.stringify(result.issues)}`);
    assert.equal(result.after, result.byte, `${field} should hold the edit in the image`);
    assert.equal(result.reply.initialized, true, `${field} should come back initialized`);
    assert.equal(result.reply.current, result.edit, `${field} should come back as edited`);
  }
});

// The FT-4 family's set_settings() writes only the settings whose changed() is
// true (ft4.py), and CHIRP's set_value() marks a value changed only when it
// already held one (settings.py), so a value that never loaded and is then
// filled in stays unchanged as far as the driver can tell. This image's CW ID
// holds bytes outside the driver's charset, so it loads blank.
const CHANGED_ONLY_IMAGE = "Yaesu_FT-4VR.img";

test("an edit to a setting CHIRP could not load is written by a driver that writes only changed settings", async () => {
  const { harness, catalog } = await context();
  const { match, raw } = await loadImageFor(harness, catalog, CHANGED_ONLY_IMAGE);

  const result = await harness.runPythonJson(
    `
def _radio():
    return _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
        chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
def _find(_nodes):
    for _n in _nodes:
        if _n["kind"] == "group":
            _hit = _find(_n["children"])
            if _hit:
                return _hit
        elif _n["id"] == _f:
            return _n
    return None
def _stored(_r):
    return "".join(chr(int(_x)) for _x in getattr(_r._memobj.settings, _f))
# CHIRP alone: filling the value in leaves it unchanged in the driver's eyes.
_bare = [_e for _e in _radio().get_settings().walk() if _e.get_name() == _f][0]
_bare.value.set_value(_v)
_r = _radio()
_payload = _serialize_radio_settings(_r.get_settings())
_value = _find(_payload)["values"][0]
_loaded = {"initialized": _value["initialized"], "mutable": _value["mutable"]}
_before = _stored(_r)
_value["current"] = _v
_res = _validate_and_apply_radio_settings(_r, _payload, apply_changes=True)
json.dumps({"bareChanged": _bare.changed(), "loaded": _loaded, "before": _before,
            "valid": _res["valid"], "issues": _res["issues"],
            "reply": _find(_res["settings"])["values"][0], "after": _stored(_r)})
    `,
    {
      _m: match.module,
      _c: match.className,
      _b: Buffer.from(raw).toString("base64"),
      _f: "cw_id",
      _v: "AB1CD",
    },
  );

  assert.deepEqual(result.loaded, { initialized: false, mutable: true });
  // Once CHIRP marks this value changed itself, the line in
  // _apply_serialized_settings that does it is redundant: remove it.
  assert.equal(result.bareChanged, false, "CHIRP now marks a filled-in value changed");
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.notEqual(result.before.trimEnd(), "AB1CD");
  assert.equal(result.after.trimEnd(), "AB1CD", "the CW ID should hold the edit in the image");
  assert.equal(result.reply.initialized, true);
  assert.equal(result.reply.current.trimEnd(), "AB1CD");
});

// A setting holding several values is written whole or not at all, so an edit
// beside a value CHIRP could not load used to pass the check and then vanish
// from the write. The KG-UV6's mode password is six digits; two planted out of
// the driver's 0-9 range load blank and editable. The image carries no CHIRP
// metadata, so the driver is named rather than resolved from the catalog.
const MULTI_VALUE_IMAGE = "Wouxun_KG-UV6.img";
const MULTI_VALUE_RADIO = { module: "wouxun", className: "KGUV6DRadio" };

test("an edit beside a value CHIRP could not load asks for the rest instead of vanishing", async () => {
  const { harness } = await context();
  const match = MULTI_VALUE_RADIO;
  await ensureModule(harness, match.module);
  const raw = await readImage(MULTI_VALUE_IMAGE);

  async function fillIn(fill) {
    return harness.runPythonJson(
      `
_r = _import_radio_class(_m, _c)(memmap.MemoryMapBytes(bytes(
    chirp_common.CloneModeRadio._strip_metadata(base64.b64decode(_b))[0])))
_pwd = _r._memobj.settings.mode_password
_pwd[4] = 12
_pwd[5] = 13
def _find(_nodes):
    for _n in _nodes:
        if _n["kind"] == "group":
            _hit = _find(_n["children"])
            if _hit:
                return _hit
        elif _n["id"] == "mode_password":
            return _n
    return None
_payload = _serialize_radio_settings(_r.get_settings())
_values = _find(_payload)["values"]
_loaded = [_v["initialized"] for _v in _values]
for _i, _x in json.loads(_fill).items():
    _values[int(_i)]["current"] = _x
def _outcome(_res):
    return {"valid": _res["valid"],
            "issues": sorted(_i["valueIndex"] for _i in _res["issues"]
                             if _i["path"][-1] == "mode_password"),
            "others": [_i for _i in _res["issues"] if _i["path"][-1] != "mode_password"]}
_check = _outcome(_validate_and_apply_radio_settings(
    _r, json.loads(json.dumps(_payload)), apply_changes=False))
_write = _outcome(_validate_and_apply_radio_settings(_r, _payload, apply_changes=True))
json.dumps({"loaded": _loaded, "check": _check, "write": _write,
            "after": [int(_x) for _x in _pwd]})
      `,
      {
        _m: match.module,
        _c: match.className,
        _b: Buffer.from(raw).toString("base64"),
        _fill: JSON.stringify(fill),
      },
    );
  }

  const cases = [
    { fill: { 4: 7 }, blamed: [5], why: "one blank digit filled in, one left" },
    { fill: { 0: 1 }, blamed: [4, 5], why: "a loaded digit edited beside two blanks" },
  ];
  for (const { fill, blamed, why } of cases) {
    const result = await fillIn(fill);
    assert.deepEqual(result.loaded, [true, true, true, true, false, false]);
    for (const [step, outcome] of [
      ["check", result.check],
      ["write", result.write],
    ]) {
      assert.deepEqual(outcome.others, [], `${why}: ${step}`);
      assert.equal(outcome.valid, false, `${why}: the ${step} should refuse the edit`);
      assert.deepEqual(outcome.issues, blamed, `${why}: the ${step} should point at`);
    }
    assert.deepEqual(result.after, [0, 0, 0, 0, 12, 13], `${why}: nothing should be written`);
  }

  const whole = await fillIn({ 4: 7, 5: 8 });
  assert.equal(whole.check.valid, true, JSON.stringify(whole.check));
  assert.equal(whole.write.valid, true, JSON.stringify(whole.write));
  assert.deepEqual(whole.after, [0, 0, 0, 0, 7, 8], "every digit filled in should be written");

  const untouched = await fillIn({});
  assert.equal(untouched.check.valid, true, "blank values nobody edited stay out quietly");
  assert.equal(untouched.write.valid, true);
  assert.deepEqual(untouched.after, [0, 0, 0, 0, 12, 13]);
});

// A RadioSetting holding several values carries mutability on each value, not
// on the setting: one locked value must not lock its siblings (issue 98).
test("a multi-value setting reports mutability per value only", async () => {
  const { harness } = await context();
  const node = await harness.runPythonJson(
    `
_open = chirp_settings.RadioSettingValueString(0, 8, "Open")
_locked = chirp_settings.RadioSettingValueString(0, 8, "Locked")
_locked.set_mutable(False)
_setting = chirp_settings.RadioSetting("pair", "Pair", _open, _locked)
json.dumps(_serialize_setting_node(_setting, []))
    `,
  );
  assert.equal("mutable" in node, false, "the setting itself carries no aggregate flag");
  assert.deepEqual(node.values.map((value) => value.mutable), [true, false]);
});

// The write side of the same rule: an edit to the mutable sibling of a locked
// value reaches the driver, while a setting whose every value is locked is
// still withheld (issue 98, Codex review on PR 239).
test("an edit beside a locked value is written, an all-locked setting is not", async () => {
  const { harness } = await context();
  const written = await harness.runPythonJson(
    `
def _mixed_tree():
    _open = chirp_settings.RadioSettingValueString(0, 8, "Open")
    _locked = chirp_settings.RadioSettingValueString(0, 8, "Locked")
    _locked.set_mutable(False)
    _frozen = chirp_settings.RadioSettingValueString(0, 8, "Frozen")
    _frozen.set_mutable(False)
    return chirp_settings.RadioSettings(chirp_settings.RadioSettingGroup(
        "basic", "Basic",
        chirp_settings.RadioSetting("pair", "Pair", _open, _locked),
        chirp_settings.RadioSetting("frozen", "Frozen", _frozen),
    ))

class _MixedRadio:
    written = None
    def get_features(self):
        _rf = chirp_common.RadioFeatures()
        _rf.has_settings = True
        return _rf
    def get_settings(self):
        return _mixed_tree()
    def set_settings(self, settings):
        _MixedRadio.written = {
            s.get_name(): [str(v.get_value()).rstrip() for v in s]
            for g in settings for s in g.values()
        }

_payload = _serialize_radio_settings(_mixed_tree())
_payload[0]["children"][0]["values"][0]["current"] = "Edited"
_res = _validate_and_apply_radio_settings(_MixedRadio(), _payload, apply_changes=True)
json.dumps({"valid": _res["valid"], "written": _MixedRadio.written})
    `,
  );
  assert.equal(written.valid, true);
  assert.deepEqual(written.written, { pair: ["Edited", "Locked"] });
});
