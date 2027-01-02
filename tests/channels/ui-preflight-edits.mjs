import assert from "node:assert/strict";
import test from "node:test";

// Upload and binary export both run the upload preflight
// (runUploadPreflight, web/js/ui/serial-actions.ts) and then write the grid.
// Issue #321: the write read the grid again after the preflight answered, so
// a cell committed while the preflight was in flight reached the write
// unchecked -- a frequency the driver refuses failed at the write stage
// instead of being highlighted. The write now carries exactly the rows the
// preflight checked, and an edit made while it ran has it run again.
import { installIndexPage, pageElement } from "../support/index-page.mjs";
import {
  channelRows,
  createDeferred,
  dispatch,
  flushMicrotasks,
  importSampleCsv,
  selectRadioBySearch,
} from "../support/ui-interactions.mjs";
import { fakeRowCheck, withRadioSessions } from "../support/fake-runtime-api.mjs";

const HEADERS = ["Location", "Name", "Frequency"];
const ROWS = [
  { Location: "0", Name: "ALPHA", Frequency: "146.520000" },
  { Location: "1", Name: "BRAVO", Frequency: "146.940000" },
];
const COLUMNS = {
  Location: { kind: "int", editable: false, min: 0, max: 127 },
  Name: { kind: "text", editable: true, maxLength: 7 },
  Frequency: { kind: "freq", editable: true },
};
const RADIO = { vendor: "Acme", model: "One", module: "one", className: "OneRadio", key: "one:OneRadio", isLiveRadio: false };
const OTHER_RADIO = { vendor: "Acme", model: "Two", module: "two", className: "TwoRadio", key: "two:TwoRadio", isLiveRadio: false };
// The value the stand-in driver refuses, as the UV-5R's refuses 220 MHz
// (tests/channels/row-edit-check.mjs).
const REFUSED = "220.000000";

// What the stand-in driver says about a set of rows: every refused frequency
// is an issue on its cell.
function findingsFor(rows) {
  const issues = rows
    .map((row, rowIndex) => (row.Frequency === REFUSED
      ? { rowIndex, column: "Frequency", message: `Frequency ${REFUSED} is out of supported range` }
      : null))
    .filter(Boolean);
  return { valid: issues.length === 0, issues, warnings: [] };
}

// The two ways to start a write, each with the button a user presses and the
// runtime call that does the write.
const WRITES = [
  { name: "binary export", button: () => pageElement("exportBinaryEl"), blocked: /STATUS Export blocked: 1 invalid value\(s\) highlighted in red in channels\./ },
  { name: "upload", button: () => pageElement("radioUploadEl"), blocked: /STATUS Upload blocked: 1 invalid value\(s\) highlighted in red in channels\./ },
];

// Boots the page with two channels loaded and a port connected. Every
// preflight row check is held until the test releases it; rowCheck is the
// grid's per-edit check.
async function bootUi(t, rowCheckOptions = {}) {
  const { window } = installIndexPage();
  const { createUiController } = await import("../../web/js/ui.ts");
  const preflights = [];
  const writes = [];
  const csvExports = [];
  const rowCheck = fakeRowCheck({
    findings: (row) => findingsFor([row]),
    ...rowCheckOptions,
  });
  const ui = createUiController();
  ui.setRuntimeApi(withRadioSessions({
    listRadios: async () => ({ radios: [RADIO, OTHER_RADIO] }),
    getRuntimeInfo: async () => ({ chirpRevision: "test-revision" }),
    getDefaultSchema: async () => ({ headers: HEADERS }),
    getRadioMetadata: async () => ({ headers: HEADERS, columns: COLUMNS }),
    getRadioSettings: async () => ({ supported: false, available: false, requiresImage: false, message: "", groups: [] }),
    parseCsv: async () => ({ headers: HEADERS, rows: ROWS.map((row) => ({ ...row })), errors: [] }),
    normalizeAndValidateRows: rowCheck.normalizeAndValidateRows,
    validateRowsForUpload: (payload) => {
      const answer = createDeferred();
      preflights.push({ rows: payload.rows, release: () => answer.resolve(findingsFor(payload.rows)) });
      return answer.promise;
    },
    validateRadioSettings: async () => ({ valid: true, issues: [], settings: [], available: true }),
    exportImage: async (payload) => {
      writes.push(payload);
      return { imageBase64: "AQID", settings: [], vendor: RADIO.vendor, model: RADIO.model };
    },
    uploadSelectedRadio: async (payload) => {
      writes.push(payload);
      return { settings: [] };
    },
    // CSV export, which hands the runtime the grid's rows to render. Held
    // until the test releases it, as a call waits in the runtime's queue: the
    // runtime serializes the rows only once the call reaches the head of that
    // queue (prepareRpcCall, web/js/rpc-dispatch.ts), so they are read here
    // at release, not when the call is made.
    normalizeRows: ({ rows }) => {
      const answer = createDeferred();
      const csvExport = {
        rows: null,
        release() {
          csvExport.rows = JSON.parse(JSON.stringify(rows));
          answer.resolve("Location,Name,Frequency\n");
        },
      };
      csvExports.push(csvExport);
      return answer.promise;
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
  return { document, preflights, writes, csvExports, rowCheck };
}

function cell(document, rowIdx, column) {
  return channelRows(document)[rowIdx].children[HEADERS.indexOf(column)];
}

// Type into a cell and leave it, as a user does.
function commit(document, rowIdx, column, text) {
  const editor = cell(document, rowIdx, column).children[0];
  editor.value = text;
  editor.focus();
  editor.blur();
}

const frequencies = (rows) => rows.map((row) => row.Frequency);

for (const write of WRITES) {
  test(`a refused value committed while the ${write.name}'s preflight runs blocks it as a highlighted cell`, async (t) => {
    const { document, preflights, writes } = await bootUi(t);

    const click = dispatch(write.button(), "click");
    await flushMicrotasks();
    assert.equal(preflights.length, 1);
    assert.deepEqual(frequencies(preflights[0].rows), ["146.520000", "146.940000"]);

    commit(document, 0, "Frequency", REFUSED);
    await flushMicrotasks();
    preflights[0].release();
    await flushMicrotasks();

    // The answer was about rows the grid no longer holds: the preflight runs
    // again, on the rows as they now stand.
    assert.equal(preflights.length, 2, "the edit has the preflight run again");
    assert.deepEqual(frequencies(preflights[1].rows), [REFUSED, "146.940000"]);
    preflights[1].release();
    await click;
    // Upload's click listener does not await the transfer it starts.
    await flushMicrotasks();

    assert.equal(writes.length, 0, "a value the driver refuses is never written");
    assert.equal(cell(document, 0, "Frequency").classList.contains("is-invalid"), true);
    const debug = document.querySelector("#debug-output").value;
    assert.match(debug, write.blocked);
    assert.match(debug, /PREFLIGHT repeated: the channels or settings changed while it ran\./);
  });

  test(`the ${write.name} writes exactly the rows its preflight checked`, async (t) => {
    const { document, preflights, writes } = await bootUi(t);

    const click = dispatch(write.button(), "click");
    await flushMicrotasks();
    commit(document, 1, "Name", "CHARLIE");
    await flushMicrotasks();
    preflights[0].release();
    await flushMicrotasks();
    assert.equal(preflights.length, 2);
    preflights[1].release();
    await click;
    // Upload's click listener does not await the transfer it starts.
    await flushMicrotasks();

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].rows, preflights[1].rows);
    assert.equal(writes[0].rows[1].Name, "CHARLIE");
  });

  test(`a cell still pending when the ${write.name} starts is checked as the runtime stored it`, async (t) => {
    // The grid's check stores "146.55" as "146.550000"; until it answers, the
    // grid holds the typed text, which is not what the radio would be given.
    const { document, preflights, writes, rowCheck } = await bootUi(t, {
      held: true,
      verdict: (column, value) => (column === "Frequency" && value === "146.55"
        ? { value: "146.550000", accepted: true }
        : { value, accepted: true }),
    });
    commit(document, 0, "Frequency", "146.55");
    await flushMicrotasks();
    assert.equal(cell(document, 0, "Frequency").classList.contains("is-pending"), true);

    const click = dispatch(write.button(), "click");
    await flushMicrotasks();
    assert.equal(preflights.length, 0, "the preflight waits for the pending cell's answer");

    rowCheck.release();
    await flushMicrotasks();
    assert.equal(preflights.length, 1);
    assert.deepEqual(frequencies(preflights[0].rows), ["146.550000", "146.940000"]);
    preflights[0].release();
    await click;
    // Upload's click listener does not await the transfer it starts.
    await flushMicrotasks();

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].rows, preflights[0].rows);
  });
}

// Issue #366: CSV export runs no preflight, but the runtime still renders the
// grid's rows, so it has the same wait to make: a cell still pending holds the
// text as typed, which normalize_rows may refuse or write out unnormalized.
test("a cell still pending when the CSV export starts is exported as the runtime stored it", async (t) => {
  const { document, csvExports, rowCheck } = await bootUi(t, {
    held: true,
    verdict: (column, value) => (column === "Frequency" && value === "146.55"
      ? { value: "146.550000", accepted: true }
      : { value, accepted: true }),
  });
  commit(document, 0, "Frequency", "146.55");
  await flushMicrotasks();
  assert.equal(cell(document, 0, "Frequency").classList.contains("is-pending"), true);

  const click = dispatch(pageElement("exportCsvEl"), "click");
  await flushMicrotasks();
  assert.equal(csvExports.length, 0, "the export waits for the pending cell's answer");

  rowCheck.release();
  await flushMicrotasks();
  assert.equal(csvExports.length, 1);
  csvExports[0].release();
  await click;
  assert.deepEqual(frequencies(csvExports[0].rows), ["146.550000", "146.940000"]);
  assert.match(document.querySelector("#debug-output").value, /STATUS Exported Acme_One_\d{8}\.csv/);
});

// The export's call can wait in the runtime's queue (behind a driver import,
// say), and the runtime reads the rows only when the call reaches its head. A
// cell committed in that wait is written into its row as typed, before the
// runtime has checked it: the export carries the grid as it stood once every
// cell had its answer, not the row objects the grid goes on writing to.
test("a cell committed while the CSV export waits in the runtime's queue is not exported as typed", async (t) => {
  const { document, csvExports } = await bootUi(t, { held: true });

  const click = dispatch(pageElement("exportCsvEl"), "click");
  await flushMicrotasks();
  assert.equal(csvExports.length, 1, "the export's call is queued");

  commit(document, 0, "Frequency", "146.55");
  await flushMicrotasks();
  assert.equal(cell(document, 0, "Frequency").classList.contains("is-pending"), true);

  csvExports[0].release();
  await click;
  assert.deepEqual(frequencies(csvExports[0].rows), ["146.520000", "146.940000"]);
  assert.match(document.querySelector("#debug-output").value, /STATUS Exported Acme_One_\d{8}\.csv/);
});

// The preflight waits for pending cells before it resolves the session's id.
// A radio selected during that wait has closed the session, so the export is
// cancelled as for any radio change, not reported as a failure.
test("a radio selected while the export waits for a pending cell cancels the export", async (t) => {
  const { document, preflights, writes, rowCheck } = await bootUi(t, { held: true });
  commit(document, 0, "Frequency", "146.55");
  await flushMicrotasks();

  const click = dispatch(pageElement("exportBinaryEl"), "click");
  await flushMicrotasks();
  assert.equal(preflights.length, 0, "the preflight waits for the pending cell's answer");

  selectRadioBySearch(document, "Acme Two");
  await flushMicrotasks();
  rowCheck.release();
  await flushMicrotasks();
  // The newly selected radio checks the grid's rows against its own rules.
  rowCheck.release();
  await click;

  assert.equal(preflights.length, 0, "nothing is checked against the closed session");
  assert.equal(writes.length, 0);
  const debug = document.querySelector("#debug-output").value;
  assert.match(debug, /STATUS Export cancelled: the selected radio changed\./);
  assert.doesNotMatch(debug, /failed/i);
});

test("a grid that keeps changing under every preflight cancels the write", async (t) => {
  const { document, preflights, writes } = await bootUi(t);

  const click = dispatch(pageElement("exportBinaryEl"), "click");
  for (const name of ["ONE", "TWO", "THREE"]) {
    await flushMicrotasks();
    commit(document, 1, "Name", name);
    await flushMicrotasks();
    preflights.at(-1).release();
  }
  await click;

  assert.equal(preflights.length, 3, "the check is not repeated without end");
  assert.equal(writes.length, 0);
  assert.match(
    document.querySelector("#debug-output").value,
    /STATUS Export cancelled: the channels kept changing while they were checked\./,
  );
});
