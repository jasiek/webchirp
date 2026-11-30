import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { repoRoot } from "../support/repo-paths.mjs";
import { installIndexPage } from "../support/index-page.mjs";
import {
  channelRows,
  dispatch,
  domEvent,
  flushMicrotasks,
  keydownEvent,
  selectRadioBySearch,
  setInputFiles,
} from "../support/ui-interactions.mjs";
import { withRadioSessions } from "../support/fake-runtime-api.mjs";

// The grid's Extra column and the modal behind it (web/js/ui/channel-extra.ts).
// Driven through createUiController rather than the module alone, because the
// column only exists when the loaded rows carry driver extras, and that is the
// grid's decision, not the modal's.
//
// The rows arrive through the binary import path on purpose: extras come off a
// radio or an image, never out of a CSV, so that is the only load that produces
// the state this feature applies to.
const HEADERS = ["Location", "Name", "Frequency", "Comment"];

const RADIO = {
  vendor: "Baofeng",
  model: "BF-888",
  module: "h777",
  className: "H777Radio",
  key: "h777:H777Radio",
  isLiveRadio: false,
};

// A second driver to switch to. Its extras share none of RADIO's names, which
// is what makes a save carried across the switch a silent loss at upload.
const OTHER_RADIO = {
  vendor: "Acme",
  model: "Other",
  module: "acme",
  className: "AcmeRadio",
  key: "acme:AcmeRadio",
  isLiveRadio: false,
};

// One field of each shape the modal has to render, including an immutable one:
// CHIRP reports those for values a driver will not let anyone write.
const EXTRA_FIELDS = [
  {
    name: "bcl",
    label: "Busy Channel Lockout",
    doc: "Prevents transmitting on a channel that is already in use",
    type: "boolean",
    mutable: true,
    current: true,
  },
  {
    name: "scode",
    label: "S-CODE",
    type: "enum",
    options: ["1", "2", "3"],
    mutable: true,
    current: "1",
  },
  {
    name: "voxlevel",
    label: "VOX level",
    type: "integer",
    min: 0,
    max: 5,
    mutable: false,
    current: 3,
  },
];

const IMAGE_ROWS = [
  {
    Location: "1",
    Name: "Alpha",
    Frequency: "446.006250",
    Comment: "",
    // The channel's own values, which differ from what the driver reports for
    // the slot: the modal has to open on these.
    __extra: { bcl: false, scode: "3" },
  },
  { Location: "2", Name: "Bravo", Frequency: "446.093750", Comment: "" },
];

async function boot({ rows = IMAGE_ROWS, getChannelExtra } = {}) {
  const { document } = installIndexPage();
  const { createUiController } = await import("../../web/js/ui.ts");
  const ui = createUiController();
  const calls = [];
  ui.setRuntimeApi(withRadioSessions({
    listRadios: async () => ({ radios: [RADIO, OTHER_RADIO] }),
    getRuntimeInfo: async () => ({ chirpRevision: "test-revision" }),
    getDefaultSchema: async () => ({ headers: HEADERS }),
    getRadioMetadata: async () => ({ headers: HEADERS, columns: {} }),
    getRadioSettings: async () => ({
      supported: false, available: false, requiresImage: false, message: "", groups: [],
    }),
    loadImage: async () => ({
      module: RADIO.module,
      className: RADIO.className,
      vendor: RADIO.vendor,
      model: RADIO.model,
      headers: HEADERS,
      rows: rows.map((row) => ({ ...row })),
      settings: [],
    }),
    getChannelExtra: async (payload) => {
      calls.push(payload);
      return getChannelExtra
        ? getChannelExtra(payload)
        : { available: true, message: "", fields: EXTRA_FIELDS };
    },
  }));
  await ui.init(true);

  // The binary import path, which is what a dropped or picked .img runs
  // through. Reusable: loading a second image is how the editor's rows get
  // replaced wholesale, which a modal left open has to survive.
  async function loadImage() {
    const imgInput = document.querySelector("#codeplug-file");
    setInputFiles(imgInput, [{
      name: "codeplug.img",
      arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer,
    }]);
    imgInput.dispatchEvent(domEvent({ type: "change" }));
    await flushMicrotasks();
  }
  await loadImage();
  // The grid's rows, read back through the controller: globalThis.currentRows
  // is bound to whichever controller was built first in this process.
  return { document, calls, rows: () => ui.selectedRowsForOperations(), loadImage };
}

function headerLabels(document) {
  return Array.from(document.querySelector("#mem-table thead").children[0].children).map((th) => th.textContent);
}

// Clicks a row's Extra button. The click bubbles to the tbody, where the grid
// delegates cell events.
async function openExtraModal(document, rowIdx) {
  const row = channelRows(document)[rowIdx];
  const button = row.querySelector(".channel-extra-button");
  assert.ok(button, `row ${rowIdx} has no Extra button`);
  button.dispatchEvent(domEvent({ type: "click" }));
  await flushMicrotasks();
  return button;
}

function modalIsOpen(document) {
  return !document.querySelector("#channel-extra-modal").classList.contains("hidden");
}

function controlFor(document, name) {
  return document.querySelector("#channel-extra-grid").querySelector(`[name="${name}"]`);
}

async function submitModal(document) {
  await dispatch(document.querySelector("#channel-extra-form"), "submit");
  await flushMicrotasks();
}

test("the Extra column appears once loaded channels carry driver extras", async () => {
  const { document } = await boot();
  assert.deepEqual(
    headerLabels(document),
    ["#", "Name", "Frequency", "Comment", "Extra"],
    "Extra is appended after Comment, and only there",
  );
  // Every row gets the button, including the one with no extras of its own:
  // the driver still has settings for that channel, they are just at defaults.
  for (const row of channelRows(document)) {
    assert.ok(row.querySelector(".channel-extra-button"), "a row is missing its Extra button");
  }
  // Both halves of the column are addressed by data-column, which is what the
  // stylesheet pins them to the right edge with (see the last test here).
  const headerCells = document.querySelector("#mem-table thead").children[0].children;
  assert.equal(headerCells[headerCells.length - 1].dataset.column, "Extra");
  assert.equal(
    channelRows(document)[0].children[headerCells.length - 1].dataset.column,
    "Extra",
  );
});

test("a codeplug without driver extras has no Extra column", async () => {
  const { document } = await boot({
    rows: IMAGE_ROWS.map(({ __extra, ...columns }) => columns),
  });
  assert.deepEqual(headerLabels(document), ["#", "Name", "Frequency", "Comment"]);
  assert.equal(
    channelRows(document)[0].querySelector(".channel-extra-button"),
    null,
    "the column should not exist when nothing carries extras",
  );
});

test("the modal opens on the channel's own values, not the slot's", async () => {
  const { document, calls } = await boot();
  await openExtraModal(document, 0);

  assert.ok(modalIsOpen(document));
  assert.deepEqual(calls, [{ module: "h777", className: "H777Radio", location: "1" }]);
  assert.match(
    document.querySelector("#channel-extra-title").textContent,
    /channel 1/,
    "the title should name the channel being edited",
  );
  // The row says bcl is off and scode is 3; the driver reported on and 1.
  assert.equal(controlFor(document, "bcl").checked, false);
  assert.equal(controlFor(document, "scode").value, "3");
  // A field the row has never carried opens on what the driver reported.
  assert.equal(controlFor(document, "voxlevel").value, "3");
  assert.equal(
    controlFor(document, "voxlevel").disabled,
    true,
    "an immutable extra must not be editable",
  );
});

test("saving writes the edited values onto the row", async () => {
  const { document, rows } = await boot();
  await openExtraModal(document, 0);

  controlFor(document, "bcl").checked = true;
  controlFor(document, "scode").value = "2";
  await submitModal(document);

  assert.equal(modalIsOpen(document), false, "a successful save closes the modal");
  assert.deepEqual(
    rows()[0].__extra,
    { bcl: true, scode: "2" },
    "the sidecar should hold the edited values, and not the immutable field",
  );
});

// The values a field opens on come from the memory the row's Location points
// at, so for a channel that carries nothing of its own they belong to whatever
// occupied that slot before -- the channel this one replaced, or the image's
// own. Writing them back would hand a replacement channel the settings of the
// one it replaced, which is the exact failure the row sidecar exists to
// prevent; a field nobody touched has to stay out of the sidecar so the driver
// applies its own defaults at upload.
test("a channel with no extras of its own stores only what was changed", async () => {
  const { document, rows } = await boot();
  await openExtraModal(document, 1);
  // bcl is left showing the slot's true, and must not be recorded for it.
  controlFor(document, "scode").value = "2";
  await submitModal(document);

  assert.deepEqual(rows()[1].__extra, { scode: "2" });
});

test("the editor says whose values a sidecar-free channel is showing", async () => {
  const { document } = await boot();
  await openExtraModal(document, 1);
  assert.match(
    document.querySelector("#channel-extra-message").textContent,
    /no settings of its own/,
  );
  // A channel that does carry its own gets no such warning.
  await openExtraModal(document, 0);
  assert.equal(document.querySelector("#channel-extra-message").hidden, true);
});

test("closing without changing anything leaves the row without a sidecar", async () => {
  const { document, rows } = await boot();
  await openExtraModal(document, 1);
  await submitModal(document);

  assert.equal(
    rows()[1].__extra,
    undefined,
    "an empty sidecar would stop the driver applying its own defaults",
  );
});

test("a save is refused once the channel list has been replaced under it", async () => {
  const { document, rows, loadImage } = await boot();
  await openExtraModal(document, 0);
  controlFor(document, "scode").value = "2";
  // A download or a second image load replaces state.currentRows wholesale and
  // does not close this modal; the row it is holding is no longer in the editor.
  const detached = rows()[0];
  await loadImage();
  await submitModal(document);

  assert.equal(modalIsOpen(document), false);
  assert.deepEqual(
    detached.__extra,
    { bcl: false, scode: "3" },
    "the detached row must not be edited as if it were still in the editor",
  );
});

test("a save is refused once another radio has been selected under it", async () => {
  const { document, rows } = await boot();
  await openExtraModal(document, 0);
  controlFor(document, "scode").value = "2";
  // Choosing another radio keeps the rows and leaves this modal open, but the
  // fields on screen are the first driver's: stored, their names would be
  // skipped at upload by a driver that does not have them.
  selectRadioBySearch(document, "Acme Other");
  await flushMicrotasks();
  assert.ok(rows().length > 0, "a radio switch keeps the channel list");
  await submitModal(document);

  assert.equal(modalIsOpen(document), false);
  assert.deepEqual(
    rows()[0].__extra,
    { bcl: false, scode: "3" },
    "the old driver's values must not be stored on the row",
  );
  assert.match(
    document.querySelector("#debug-output").value,
    /selected radio changed while the extra settings were open/,
  );
});

test("an integer typed in exponential notation is read whole", async () => {
  const { document, rows } = await boot({
    getChannelExtra: async () => ({
      available: true,
      message: "",
      fields: [{ name: "voxlevel", label: "VOX level", type: "integer", min: 0, max: 99, mutable: true, current: 3 }],
    }),
  });
  await openExtraModal(document, 0);
  // A number input accepts this, and it means 10; parseInt would read it as 1.
  controlFor(document, "voxlevel").value = "1e1";
  await submitModal(document);

  assert.equal(rows()[0].__extra.voxlevel, 10);
});

test("a fractional value for an integer extra is rejected", async () => {
  const { document } = await boot({
    getChannelExtra: async () => ({
      available: true,
      message: "",
      fields: [{ name: "voxlevel", label: "VOX level", type: "integer", min: 0, max: 99, mutable: true, current: 3 }],
    }),
  });
  await openExtraModal(document, 0);
  controlFor(document, "voxlevel").value = "2.5";
  await submitModal(document);

  assert.equal(modalIsOpen(document), true);
  assert.match(document.querySelector("#channel-extra-grid").textContent, /whole number/);
});

test("a fraction that rounds to a whole number is rejected too", async () => {
  // The near-miss the exponential test above cannot catch. Number() rounds to
  // the nearest double before any check sees the value, and the largest double
  // below 1 is about 0.99999999999999989 -- so ".99999999999999999" arrives as
  // a genuine 1 and "1.0000000000000000001" as the same. An isInteger check on
  // that result accepts both, and the channel silently takes a VOX level the
  // user did not type. The rule has to read the digits instead
  // (denotesInteger, web/js/ui/setting-values.ts).
  for (const typed of [".99999999999999999", "1.0000000000000000001"]) {
    const { document, rows } = await boot({
      getChannelExtra: async () => ({
        available: true,
        message: "",
        fields: [{ name: "voxlevel", label: "VOX level", type: "integer", min: 0, max: 99, mutable: true, current: 3 }],
      }),
    });
    await openExtraModal(document, 0);
    controlFor(document, "voxlevel").value = typed;
    await submitModal(document);

    assert.equal(modalIsOpen(document), true, `${typed} should not have saved`);
    assert.match(document.querySelector("#channel-extra-grid").textContent, /whole number/);
    assert.equal(rows()[0].__extra.voxlevel, undefined, `${typed} must write nothing`);
  }
});

test("focus enters the dialog on open and returns to the button on close", async () => {
  const { document } = await boot({
    // Nothing renders, which is the case that used to leave the keyboard on the
    // button behind the overlay for as long as the modal stayed up.
    getChannelExtra: async () => ({ available: false, message: "No extra settings.", fields: [] }),
  });
  const button = await openExtraModal(document, 0);
  assert.equal(document.activeElement, document.querySelector("#channel-extra-cancel"));

  assert.notEqual(document.activeElement, button, "focus has left the button for the dialog");
  document.querySelector("#channel-extra-cancel").dispatchEvent(domEvent({ type: "click" }));
  assert.equal(document.activeElement, button, "focus should go back to the button that opened it");
});

test("an out-of-range value is reported and blocks the save", async () => {
  const { document, rows } = await boot({
    getChannelExtra: async () => ({
      available: true,
      message: "",
      fields: [{ name: "voxlevel", label: "VOX level", type: "integer", min: 0, max: 5, mutable: true, current: 3 }],
    }),
  });
  await openExtraModal(document, 0);
  controlFor(document, "voxlevel").value = "9";
  await submitModal(document);

  assert.equal(modalIsOpen(document), true, "an invalid value must keep the modal open");
  assert.match(
    document.querySelector("#channel-extra-grid").textContent,
    /at most 5/,
    "the offending field should say what is wrong with it",
  );
  assert.equal(
    rows()[0].__extra.voxlevel,
    undefined,
    "nothing should have been written",
  );
});

test("a read-only extra the driver reports out of range does not block saving the others", async () => {
  // Issue #370: the save validated every field before skipping the immutable
  // ones, so a disabled field the user cannot change -- unset, or outside its
  // own bounds -- refused the edit to every other field.
  const { document, rows } = await boot({
    getChannelExtra: async () => ({
      available: true,
      message: "",
      fields: [
        EXTRA_FIELDS[0],
        { name: "voxunset", label: "VOX delay", type: "integer", min: 0, max: 5, mutable: false, current: null },
        { name: "voxlevel", label: "VOX level", type: "integer", min: 0, max: 5, mutable: false, current: 9 },
      ],
    }),
  });
  await openExtraModal(document, 0);
  assert.equal(controlFor(document, "voxlevel").disabled, true);
  controlFor(document, "bcl").checked = true;
  await submitModal(document);

  assert.equal(modalIsOpen(document), false, "the save went through");
  assert.equal(document.querySelector("#channel-extra-grid .is-invalid"), null, "no read-only field is flagged");
  assert.equal(rows()[0].__extra.bcl, true);
  assert.equal("voxunset" in rows()[0].__extra, false);
  assert.equal("voxlevel" in rows()[0].__extra, false);
});

test("a driver with nothing to offer says so instead of showing an empty form", async () => {
  const { document } = await boot({
    getChannelExtra: async () => ({
      available: false,
      message: "This radio has no extra settings for its channels.",
      fields: [],
    }),
  });
  await openExtraModal(document, 0);

  assert.equal(modalIsOpen(document), true);
  assert.equal(document.querySelector("#channel-extra-message").hidden, false);
  assert.match(
    document.querySelector("#channel-extra-message").textContent,
    /no extra settings/,
  );
  assert.equal(
    document.querySelector("#channel-extra-save").disabled,
    true,
    "there is nothing to save",
  );
});

test("Escape closes the editor without touching the row", async () => {
  const { document, rows } = await boot();
  const button = await openExtraModal(document, 0);
  controlFor(document, "scode").value = "2";
  assert.notEqual(document.activeElement, button, "focus has left the button for the dialog");

  document.dispatchEvent(keydownEvent("Escape"));
  assert.equal(modalIsOpen(document), false);
  assert.deepEqual(rows()[0].__extra, { bcl: false, scode: "3" });
  assert.equal(
    document.activeElement === button,
    true,
    "Escape should hand the keyboard back to the button too",
  );
});

test("a response for a channel the user has left behind is discarded", async () => {
  let release = () => {};
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let firstCall = true;
  const { document } = await boot({
    getChannelExtra: async ({ location }) => {
      if (firstCall) {
        firstCall = false;
        await pending;
        return { available: true, message: "", fields: [{ ...EXTRA_FIELDS[1], current: "1" }] };
      }
      return { available: true, message: "", fields: [{ ...EXTRA_FIELDS[1], current: location }] };
    },
  });

  await openExtraModal(document, 0);
  // The first read is still in flight; the user opens another channel.
  await openExtraModal(document, 1);
  release();
  await flushMicrotasks();

  assert.match(
    document.querySelector("#channel-extra-title").textContent,
    /channel 2/,
    "the modal should still be showing the second channel",
  );
  assert.equal(
    controlFor(document, "scode").value,
    "2",
    "the superseded response rendered over the current one",
  );
});

// Layout is the browser's own and cannot be checked headlessly -- jsdom does
// no layout at all -- so what is asserted here is the stylesheet rule that
// produces it, in the same spirit as the sticky-header test in
// tests/channels/ui-column-widths.mjs. This one earns its keep: Extra is the
// eighteenth of eighteen columns, so without the pin it sits past the right
// edge at any ordinary window width and the whole feature is invisible until
// someone thinks to scroll for it, which is exactly how it was first reported.
test("the Extra column stays pinned to the right edge of the grid", () => {
  const styles = fs.readFileSync(path.join(repoRoot, "web", "styles.css"), "utf8");
  const cells = styles.match(/#mem-table td\[data-column="Extra"\] \{([^}]*)\}/);
  assert.ok(cells, "the Extra column's cells must carry their own rule");
  assert.match(cells[1], /position:\s*sticky/);
  assert.match(cells[1], /right:\s*0/);
  // Opaque, or the cells it travels over show through it; above them in the
  // stacking order, or it travels under them instead.
  assert.match(cells[1], /background:/);
  assert.match(cells[1], /z-index:/);
  // border-collapse gives the borders to the table, so a sticky cell's left
  // edge scrolls away with it and the shadow is what stands in.
  assert.match(cells[1], /box-shadow:[^;]*inset 1px 0/);

  const header = styles.match(/#mem-table th\[data-column="Extra"\] \{([^}]*)\}/);
  assert.ok(header, "the Extra header must be pinned on both axes");
  // position and top come from the shared #mem-table th rule; right is what
  // makes this one sticky horizontally as well.
  assert.match(header[1], /right:\s*0/);
  assert.match(header[1], /z-index:/);
});
