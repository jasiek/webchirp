import assert from "node:assert/strict";
import test from "node:test";

// A memory the driver could not decode when the image was read is listed in
// the Location column's "unreadable" metadata: the grid draws it as a locked
// line rather than a free memory, and the runtime keeps it out of the erase
// an upload or export does for every memory the rows leave out. A row the
// user supplies for that memory replaces it (issue #357), and once an upload
// or a binary export has written that row the runtime stops protecting the
// memory (_apply_rows_to_radio_instance,
// web/python/webchirp_bridge/radio_memories.py). The grid has to stop too: a
// memory emptied after that write is a free memory like any other, which the
// next upload would erase, and drawing it locked tells the user the opposite.
//
// The runtime here is a stand-in that keeps its unreadable list as the real
// one does: each write drops the memories its rows covered.
import { installIndexPage, pageElement } from "../support/index-page.mjs";
import {
  channelRows,
  clickLocationButton,
  dispatch,
  flushMicrotasks,
  importSampleCsv,
  selectRadioBySearch,
} from "../support/ui-interactions.mjs";
import { withRadioSessions } from "../support/fake-runtime-api.mjs";

const HEADERS = ["Location", "Name", "Frequency"];
const COLUMNS = {
  Location: { kind: "int", editable: false, min: 0, max: 9 },
  Name: { kind: "text", editable: true },
  Frequency: { kind: "freq", editable: true },
};
// Memory 6 would not decode; Golf is the row the user put there.
const ROWS = [
  { Location: "0", Name: "Alpha", Frequency: "146.520000" },
  { Location: "4", Name: "Delta", Frequency: "147.000000" },
  { Location: "6", Name: "Golf", Frequency: "145.500000" },
];
const RADIO = { vendor: "Acme", model: "One", module: "one", className: "OneRadio", key: "one:OneRadio", isLiveRadio: false };

const WRITES = [
  { name: "binary export", button: () => pageElement("exportBinaryEl") },
  { name: "upload", button: () => pageElement("radioUploadEl") },
];

// Boots the page with ROWS loaded for a radio whose memory 6 is unreadable,
// and a port connected for the upload.
async function bootUi(t) {
  const { window } = installIndexPage();
  const { createUiController } = await import("../../web/js/ui.ts");
  let unreadable = [6];
  // What the runtime does once a write holds a row for an unreadable memory.
  const written = (rows) => {
    unreadable = unreadable.filter((slot) => !rows.some((row) => Number(row.Location) === slot));
  };
  const ui = createUiController();
  ui.setRuntimeApi(withRadioSessions({
    listRadios: async () => ({ radios: [RADIO] }),
    getRuntimeInfo: async () => ({ chirpRevision: "test-revision" }),
    getDefaultSchema: async () => ({ headers: HEADERS }),
    getRadioMetadata: async () => ({
      headers: HEADERS,
      columns: {
        ...COLUMNS,
        Location: { ...COLUMNS.Location, ...(unreadable.length ? { unreadable: [...unreadable] } : {}) },
      },
    }),
    getRadioSettings: async () => ({ supported: false, available: false, requiresImage: false, message: "", groups: [] }),
    parseCsv: async () => ({ headers: HEADERS, rows: ROWS.map((row) => ({ ...row })), errors: [] }),
    validateRowsForUpload: async () => ({ valid: true, issues: [], warnings: [] }),
    validateRadioSettings: async () => ({ valid: true, issues: [], settings: [], available: true }),
    exportImage: async ({ rows }) => {
      written(rows);
      return { imageBase64: "AQID", settings: [], vendor: RADIO.vendor, model: RADIO.model };
    },
    uploadSelectedRadio: async ({ rows }) => {
      written(rows);
      return { settings: [] };
    },
    serialConnect: async () => ({ connected: true, transport: "webserial", message: "ok" }),
    serialDisconnect: async () => ({ connected: false, message: "bye" }),
  }));
  ui.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  await ui.init(true);
  // A successful export saves through an object URL and revokes it a minute
  // later; neither exists in jsdom, and the timer would hold the process open.
  const { createObjectURL, revokeObjectURL } = URL;
  const anchorClick = window.HTMLAnchorElement.prototype.click;
  URL.createObjectURL = () => "blob:test/0";
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = () => {};
  t.after(() => {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    window.HTMLAnchorElement.prototype.click = anchorClick;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = window.document;
  selectRadioBySearch(document, "Acme One");
  await flushMicrotasks();
  await importSampleCsv(document);
  await dispatch(pageElement("serialConnectToggleEl"), "click");
  await dispatch(document.querySelector("#channel-show-empty"), "click");
  return { document, window };
}

function emptyMemoryLine(document, slot) {
  const tbody = document.querySelector("#mem-table tbody");
  return Array.from(tbody.children).find((tr) => tr.dataset.slot === String(slot));
}

function locations(document) {
  return channelRows(document).map((tr) => tr.children[0].children[0].textContent.trim());
}

function lastStatus(document) {
  const lines = document.querySelector("#debug-output").value.split("\n");
  return lines.filter((line) => line.includes("STATUS ")).at(-1)?.replace(/^.*STATUS /, "") ?? "";
}

for (const write of WRITES) {
  test(`a memory a row replaced is free once the ${write.name} has written it`, async (t) => {
    const { document, window } = await bootUi(t);
    assert.deepEqual(locations(document), ["0", "4", "6"]);

    await dispatch(write.button(), "click");
    // Upload's click listener does not await the transfer it starts.
    await flushMicrotasks();
    await flushMicrotasks();

    clickLocationButton(document, locations(document).indexOf("6"));
    await dispatch(document.querySelector("#channel-remove"), "click");
    assert.deepEqual(locations(document), ["0", "4"]);

    // Memory 6 decodes in the image the write left on the session, so it is
    // an ordinary empty memory now: unlocked, and a click makes it a channel.
    const line = emptyMemoryLine(document, 6);
    assert.ok(line, "memory 6 is drawn as an empty memory");
    assert.equal(line.classList.contains("is-unreadable-memory"), false);
    for (const td of Array.from(line.children)) {
      assert.equal(td.children[0].disabled, false, `${td.dataset.column} is unlocked`);
    }
    line.children[0].children[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await flushMicrotasks();
    assert.equal(lastStatus(document), "Inserted new channel at memory 6.");
    assert.deepEqual(locations(document), ["0", "4", "6"]);
  });
}

test("a memory no write has replaced stays locked", async (t) => {
  const { document } = await bootUi(t);

  clickLocationButton(document, locations(document).indexOf("6"));
  await dispatch(document.querySelector("#channel-remove"), "click");

  assert.ok(emptyMemoryLine(document, 6).classList.contains("is-unreadable-memory"));
});
