import assert from "node:assert/strict";
import test from "node:test";

import { installIndexPage, pageElement } from "../support/index-page.mjs";
import {
  createDeferred,
  dispatch,
  emit,
  flushMicrotasks,
  selectRadioBySearch,
} from "../support/ui-interactions.mjs";
import { fakeSentryTracing } from "../support/fake-sentry-tracing.mjs";
import { makeWindow } from "../support/fake-window.mjs";
import { withRadioSessions } from "../support/fake-runtime-api.mjs";
import { initSentry, resetSentryForTests } from "../../web/js/sentry.ts";
import { USB_CHIP_SETUP_FAILED, createSerialUnsupportedError } from "../../web/js/serial-errors.ts";
import { runtimeCallError } from "../support/runtime-call-errors.mjs";

// The clone buttons must stay dead until a serial port has actually been
// opened: pressing Download with no port only ever produced a runtime error.
// They must also stay dead while a transfer runs: every runtime call waits
// its turn in one queue, so a second press only lined up another transfer
// behind the first.

// Presses the connect toggle and waits for its click handler to finish.
function pressConnectToggle(ctx) {
  return dispatch(ctx.dom.serialConnectToggleEl, "click");
}

// Build a serial action context with independently selectable connection results.
function makeContext({ hasInvalidSettings = false, transport = "webserial" } = {}) {
  const dom = {
    serialConnectToggleEl: pageElement("serialConnectToggleEl"),
    webusbConnectToggleEl: pageElement("webusbConnectToggleEl"),
    webbluetoothConnectToggleEl: pageElement("webbluetoothConnectToggleEl"),
    radioDownloadEl: pageElement("radioDownloadEl"),
    radioUploadEl: pageElement("radioUploadEl"),
    liveRadioSupportWarningEl: pageElement("liveRadioSupportWarningEl"),
    unsupportedBrowserContinueEl: pageElement("unsupportedBrowserContinueEl"),
    radioSearchEl: pageElement("radioSearchEl"),
    sidebarControlEls: [],
  };
  dom.sidebarControlEls = [
    dom.serialConnectToggleEl,
    dom.webusbConnectToggleEl,
    dom.webbluetoothConnectToggleEl,
    dom.radioDownloadEl,
    dom.radioUploadEl,
  ];
  const state = {
    selectedRadio: { vendor: "Baofeng", model: "UV-5R", module: "uv5r", className: "BaofengUV5R" },
    runtimeApi: {
      serialConnect: async () => ({ connected: true, transport, message: "ok" }),
      serialDisconnect: async () => ({ connected: false, message: "bye" }),
    },
  };
  return {
    dom,
    state,
    log: {
      setStatus() {},
      logSerial() {},
      logDebug() {},
      reportActionError() {},
    },
    actions: {},
    settings: { hasInvalidSettings: () => hasInvalidSettings },
  };
}

// Set the platform before importing UI helpers so each case controls visibility.
async function loadSerialActions(userAgent = "FakeBrowser/1.0") {
  installIndexPage({ navigator: { userAgent, maxTouchPoints: 0 } });
  const { createSerialActions } = await import("../../web/js/ui/serial-actions.ts");
  return createSerialActions;
}

test("clone buttons stay disabled until a serial port is connected", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });

  // Sidebar enabled after init, but no port picked yet.
  serial.setSidebarControlsEnabled(true);
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
  assert.equal(ctx.dom.radioDownloadEl.title, "Connect to a serial port first");
  assert.equal(ctx.dom.radioUploadEl.title, "Connect to a serial port first");
  // The connect controls themselves stay usable — that is how a port is picked.
  assert.equal(ctx.dom.serialConnectToggleEl.disabled, false);

  serial.bindEvents();
  await pressConnectToggle(ctx);
  assert.equal(ctx.dom.radioDownloadEl.disabled, false);
  assert.equal(ctx.dom.radioUploadEl.disabled, false);
  assert.equal(ctx.dom.radioDownloadEl.title, "");
  assert.equal(ctx.dom.radioUploadEl.title, "");

  // Disconnecting takes them away again.
  await pressConnectToggle(ctx);
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
});

test("a browser with no transport keeps Connect disabled with an explanation", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: false, native: false, webusb: false, webbluetooth: false } });
  serial.setSidebarControlsEnabled(true);
  assert.equal(ctx.dom.serialConnectToggleEl.hidden, false);
  for (const button of [ctx.dom.serialConnectToggleEl, ctx.dom.webusbConnectToggleEl, ctx.dom.webbluetoothConnectToggleEl]) {
    assert.equal(button.disabled, true);
  }
  assert.match(ctx.dom.serialConnectToggleEl.title, /no supported serial transport API/);
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
});

test("unsupported transports never count as failed connects while adapter failures do", async (t) => {
  const createSerialActions = await loadSerialActions();
  resetSentryForTests();
  t.after(resetSentryForTests);
  const metrics = [];
  await initSentry(makeWindow(), { loadSdk: async () => ({
    ...fakeSentryTracing,
    init() {},
    metrics: { count: (name, value, options) => metrics.push({ name, value, ...options }) },
  }) });
  const named = createSerialUnsupportedError("Transport unavailable.");
  for (const error of [named, new Error(`pyodide.ffi.JsException: ${named}`), new Error("Adapter open failed")]) {
    const ctx = makeContext();
    const errors = [];
    ctx.log.reportActionError = (action, thrown) => errors.push(thrown);
    ctx.state.runtimeApi.serialConnect = async () => { throw error; };
    const serial = createSerialActions(ctx);
    serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
    serial.setSidebarControlsEnabled(true);
    serial.bindEvents();
    await pressConnectToggle(ctx);
    assert.equal(errors.length, error.message === "Adapter open failed" ? 1 : 0);
  }
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].attributes.flow, "serial_connect");
  assert.equal(metrics[0].attributes.outcome, "failed");
});

// The chooser has answered before the open runs, so the cable it picked is
// known even when the open fails -- and that is when the metric most needs
// it: "WebUSB connects fail" becomes "PL2303 cables fail at chip setup".
const PL2303_CABLE = Object.freeze({
  transport: "webusb", chip: "pl2303", usbVendorId: "0x067B", usbProductId: "0x2303",
});

test("a connect's metric names the cable the chooser picked, whichever way it ends", async (t) => {
  const createSerialActions = await loadSerialActions();
  resetSentryForTests();
  t.after(resetSentryForTests);
  const metrics = [];
  await initSentry(makeWindow(), { loadSdk: async () => ({
    ...fakeSentryTracing,
    init() {},
    withScope() {},
    captureException() {},
    metrics: { count: (name, value, options) => metrics.push({ name, value, ...options }) },
  }) });
  const controller = {
    capability: { supported: true, native: true },
    async choosePort() {},
    describeChosenPort: () => PL2303_CABLE,
  };

  // The failure as production sees it: serialConnect is an RPC, so the chip
  // driver's error crosses Python and arrives as a JsException whose cause
  // carries the name.
  const message = "PL2303 vendor read failed (value 0x8484): stall";
  const failing = makeContext();
  failing.state.runtimeApi.serialConnect = async () => {
    throw runtimeCallError("JsException", `${USB_CHIP_SETUP_FAILED}: ${message}`, {
      js: { name: USB_CHIP_SETUP_FAILED, message },
    }, "webserial_connect");
  };
  const failed = createSerialActions(failing);
  failed.setSerialController(controller);
  failed.setSidebarControlsEnabled(true);
  failed.bindEvents();
  await pressConnectToggle(failing);
  assert.equal(metrics.length, 1);
  const failure = metrics[0].attributes;

  // Both contexts share the page's one toggle, so this press also re-runs the
  // failing instance; the success is the last outcome recorded.
  const succeeding = makeContext({ transport: "webusb" });
  const ok = createSerialActions(succeeding);
  ok.setSerialController(controller);
  ok.setSidebarControlsEnabled(true);
  ok.bindEvents();
  await pressConnectToggle(succeeding);
  const success = metrics.at(-1).attributes;

  assert.equal(failure.outcome, "failed");
  // The transport the chosen port would have gone over, not the "auto" the
  // click asked for, and the stage the open died in.
  assert.equal(failure.transport, "webusb");
  // The stage is the kind; the type stays the Python class the RPC raised.
  assert.equal(failure.error_kind, "usb_chip_setup_failed");
  assert.equal(failure.error_type, "JsException");
  assert.equal(success.outcome, "ok");
  for (const attributes of [failure, success]) {
    assert.equal(attributes.chip, "pl2303");
    assert.equal(attributes.usb_vendor_id, "0x067B");
    assert.equal(attributes.usb_product_id, "0x2303");
  }
});

test("a connect whose chooser was dismissed names no cable", async (t) => {
  const createSerialActions = await loadSerialActions();
  resetSentryForTests();
  t.after(resetSentryForTests);
  const metrics = [];
  await initSentry(makeWindow(), { loadSdk: async () => ({
    ...fakeSentryTracing,
    init() {},
    withScope() {},
    captureException() {},
    metrics: { count: (name, value, options) => metrics.push({ name, value, ...options }) },
  }) });
  const ctx = makeContext();
  const serial = createSerialActions(ctx);
  serial.setSerialController({
    capability: { supported: true, native: true },
    async choosePort() { throw new Error("Adapter open failed"); },
    describeChosenPort: () => null,
  });
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();
  await pressConnectToggle(ctx);
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].attributes.outcome, "failed");
  assert.equal("chip" in metrics[0].attributes, false);
  assert.equal("usb_vendor_id" in metrics[0].attributes, false);
});

test("a connected port does not override the other clone-button blocks", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext({ hasInvalidSettings: true });
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();
  await pressConnectToggle(ctx);

  assert.equal(ctx.dom.radioDownloadEl.disabled, false);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.title, "Fix invalid radio settings before upload");

  // A live-mode radio blocks both regardless of the connection.
  ctx.state.selectedRadio = { ...ctx.state.selectedRadio, isLiveRadio: true };
  serial.updateSerialActionState();
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
  assert.equal(
    ctx.dom.radioDownloadEl.title,
    "Live-mode radios are not supported in this UI yet",
  );
});

test("losing the port mid-session takes the clone buttons away again", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();
  await pressConnectToggle(ctx);
  assert.equal(ctx.dom.radioDownloadEl.disabled, false);

  // The bridge reports the adapter as gone; it has already closed the port.
  serial.handlePortLost("USB VID:PID 0x0403:0x6015");
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
  assert.equal(ctx.dom.radioDownloadEl.title, "Connect to a serial port first");
  // The toggle has to offer a way back in, not read "Disconnect".
  assert.equal(ctx.dom.serialConnectToggleEl.textContent, "Connect via WebSerial");

  // Reconnecting brings them back.
  await pressConnectToggle(ctx);
  assert.equal(ctx.dom.radioDownloadEl.disabled, false);
});

// The bridge reports a loss the moment it happens, while the connect's result
// is still crossing the runtime. Ignored as "not connected yet", that report
// was then overtaken by the result, and the clone buttons came on against a
// port the bridge had already dropped.
test("a port lost before the connect's result arrives leaves the clone buttons off", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const statuses = [];
  ctx.log.setStatus = (message) => statuses.push(message);
  let serial = null;
  ctx.state.runtimeApi.serialConnect = async () => {
    serial.handlePortLost("USB VID:PID 0x0403:0x6015");
    return { connected: true, transport: "webserial", message: "Connected at 9600 baud" };
  };
  serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();

  await pressConnectToggle(ctx);

  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
  assert.equal(ctx.dom.serialConnectToggleEl.textContent, "Connect via WebSerial");
  assert.equal(statuses.at(-1), "Serial port disconnected; reconnect to continue.");

  // A loss heard while no connect was running is still nobody's: the next
  // connect starts clean.
  serial.handlePortLost("USB VID:PID 0x0403:0x6015");
  ctx.state.runtimeApi.serialConnect = async () => ({ connected: true, transport: "webserial", message: "ok" });
  await pressConnectToggle(ctx);
  assert.equal(ctx.dom.radioUploadEl.disabled, false);
});

test("a port lost to a failed mid-clone settings change says so", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const statuses = [];
  ctx.log.setStatus = (message) => statuses.push(message);
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();
  await pressConnectToggle(ctx);

  serial.handlePortLost("USB VID:PID 0x0403:0x6015", "reconfigure");

  assert.equal(
    statuses.at(-1),
    "Serial port closed after the radio's driver changed its settings; reconnect to continue.",
  );
  assert.equal(ctx.dom.radioUploadEl.disabled, true);
});

// A browser without WebAssembly stack switching can boot the runtime and edit
// files -- drivers import from the mounted CHIRP archive -- but CHIRP's clone
// loops block on the serial bridge through Pyodide's run_sync, which needs
// JSPI. The refusal belongs where the user starts a clone, not on an overlay
// at init, and it must name the cause rather than fail inside Python.
test("a browser without JSPI is refused at connect time with the reason", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext();
  const statuses = [];
  const serialLog = [];
  ctx.log.setStatus = (message) => statuses.push(message);
  ctx.log.logSerial = (message) => serialLog.push(message);
  let connectCalls = 0;
  ctx.state.runtimeApi.serialConnect = async () => {
    connectCalls += 1;
    return { connected: true, transport: "webserial", message: "ok" };
  };
  const serial = createSerialActions(ctx);
  serial.setSerialController({ capability: { supported: true, native: true }, async choosePort() {} });
  serial.setCloneSupported(false);
  serial.setSidebarControlsEnabled(true);
  serial.bindEvents();

  await pressConnectToggle(ctx);
  assert.equal(connectCalls, 0, "no port must be opened without JSPI");
  assert.match(statuses.at(-1), /WebAssembly stack switching \(JSPI\)/);
  assert.match(statuses.at(-1), /Editing CSV and image files still works/);
  assert.deepEqual(serialLog, [statuses.at(-1)]);
  assert.equal(ctx.dom.radioDownloadEl.disabled, true, "still no port, so still no clone");

  // The same browser with JSPI connects as before.
  serial.setCloneSupported(true);
  await pressConnectToggle(ctx);
  assert.equal(connectCalls, 1);
  assert.equal(ctx.dom.radioDownloadEl.disabled, false);
});

test("WebBluetooth visibility preserves wired transport choices on each platform", async () => {
  for (const { userAgent, capability, visible } of [
    { userAgent: "Desktop", capability: { supported: true, native: true, webusb: true, webbluetooth: true }, visible: [true, false, true] },
    { userAgent: "Android", capability: { supported: true, native: true, webusb: true, webbluetooth: true }, visible: [true, true, true] },
    { userAgent: "Android", capability: { native: false, webusb: true, webbluetooth: true }, visible: [false, true, true] },
    { userAgent: "Desktop", capability: { native: false, webusb: false, webbluetooth: true }, visible: [false, false, true] },
    { userAgent: "Desktop", capability: { supported: true, native: true, webusb: false, webbluetooth: false }, visible: [true, false, false] },
    { userAgent: "Desktop", capability: { native: false, webusb: false, webbluetooth: false }, visible: [true, false, false] },
  ]) {
    const createSerialActions = await loadSerialActions(userAgent);
    const ctx = makeContext();
    const serial = createSerialActions(ctx);
    serial.setSerialController({ capability });
    assert.deepEqual([
      !ctx.dom.serialConnectToggleEl.hidden,
      !ctx.dom.webusbConnectToggleEl.hidden,
      !ctx.dom.webbluetoothConnectToggleEl.hidden,
    ], visible, JSON.stringify({ userAgent, capability }));
  }
});

test("each connected transport leaves exactly its own Disconnect button", async () => {
  for (const transport of ["webserial", "webusb", "webbluetooth"]) {
    const createSerialActions = await loadSerialActions("Android");
    const ctx = makeContext({ transport });
    const serial = createSerialActions(ctx);
    const preferred = [];
    serial.setSerialController({
      capability: { supported: true, native: true, webusb: true, webbluetooth: true },
      async choosePort(value) { preferred.push(value); },
    });
    serial.setSidebarControlsEnabled(true);
    serial.bindEvents();
    const buttons = {
      webserial: ctx.dom.serialConnectToggleEl,
      webusb: ctx.dom.webusbConnectToggleEl,
      webbluetooth: ctx.dom.webbluetoothConnectToggleEl,
    };
    const activeButton = buttons[transport];
    await dispatch(activeButton, "click");
    assert.deepEqual(preferred, [transport === "webserial" ? "auto" : transport]);
    assert.deepEqual(Object.values(buttons).filter((button) => !button.hidden), [activeButton]);
    assert.equal(activeButton.textContent, "Disconnect");
    assert.equal(ctx.dom.radioDownloadEl.disabled, false);

    await dispatch(activeButton, "click");
    assert.ok(Object.values(buttons).every((button) => !button.hidden));
    assert.equal(ctx.dom.webbluetoothConnectToggleEl.textContent, "Connect via WebBluetooth");
    assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  }
});

test("WebBluetooth follows selection, startup, busy and JSPI restrictions", async () => {
  const createSerialActions = await loadSerialActions();
  const ctx = makeContext({ transport: "webbluetooth" });
  const serial = createSerialActions(ctx);
  serial.setSerialController({
    capability: { supported: true, native: true, webbluetooth: true },
    async choosePort() {},
  });
  const button = ctx.dom.webbluetoothConnectToggleEl;
  assert.equal(button.disabled, true, "startup blocks BLE too");
  serial.setSidebarControlsEnabled(true);
  assert.equal(button.disabled, false);
  const radio = ctx.state.selectedRadio;
  ctx.state.selectedRadio = null;
  serial.updateSerialActionState();
  assert.equal(button.disabled, true);
  assert.equal(button.title, "Search for and select a radio first");
  ctx.state.selectedRadio = { ...radio, isLiveRadio: true };
  serial.updateSerialActionState();
  assert.equal(button.disabled, true);
  assert.match(button.title, /Live-mode/);
  ctx.state.selectedRadio = radio;
  serial.updateSerialActionState();

  const statuses = [];
  ctx.log.setStatus = (message) => statuses.push(message);
  let finishConnect;
  let connectCalls = 0;
  ctx.state.runtimeApi.serialConnect = () => {
    connectCalls += 1;
    return new Promise((resolve) => { finishConnect = resolve; });
  };
  serial.bindEvents();
  serial.setCloneSupported(false);
  await dispatch(button, "click");
  assert.equal(connectCalls, 0);
  assert.match(statuses.at(-1), /JSPI/);

  serial.setCloneSupported(true);
  // Left pending: the click's connect is held in the runtime until finishConnect.
  const clicked = dispatch(button, "click");
  await flushMicrotasks();
  assert.equal(connectCalls, 1);
  assert.equal(button.disabled, true);
  assert.equal(ctx.dom.serialConnectToggleEl.disabled, true);
  assert.equal(ctx.dom.webusbConnectToggleEl.disabled, true);
  finishConnect({ connected: true, transport: "webbluetooth" });
  await clicked;
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Disconnect");
  serial.handlePortLost("BLE dongle");
  assert.equal(button.textContent, "Connect via WebBluetooth");
  assert.equal(ctx.dom.radioDownloadEl.disabled, true);
  assert.equal(ctx.dom.serialConnectToggleEl.hidden, false);
});

const CLONE_RUNNING_TITLE = "A radio transfer is already running";
const CLONE_CATALOG = [{
  vendor: "Acme", model: "Clone", variant: "",
  module: "acme", className: "Radio", key: "acme:Radio", isLiveRadio: false,
}];
const CLONE_HEADERS = ["Location", "Name"];
// One radio-wide setting, so the radio has a settings summary: the upload
// preflight repaints it, and repainting it re-runs updateSerialActionState()
// in the middle of the transfer.
const CLONE_SETTINGS = [{
  kind: "group", id: "basic", label: "Basic", path: ["basic"],
  children: [{
    kind: "setting", id: "beep", label: "Beep", path: ["basic", "beep"],
    doc: null, volatile: false, warning: null,
    values: [{ type: "string", current: "On", mutable: true, index: 0 }],
  }],
}];

// Boots the whole UI on index.html with a radio selected and a port connected
// through the WebSerial toggle, so a transfer runs through the same modules
// (settings summary, radio session, debug log) it does in the app. runtime
// overrides the stubbed runtime methods; returns the controller and the three
// serial controls a user presses.
async function bootConnectedUi(runtime = {}, controller = undefined) {
  const booted = await bootUi(runtime, controller);
  await dispatch(booted.controls.connect, "click");
  return booted;
}

// bootConnectedUi() short of the connect, for a test that holds it in flight.
async function bootUi(runtime = {}, controller = { capability: { supported: true, native: true }, async choosePort() {} }) {
  const { document } = installIndexPage();
  const { createUiController } = await import("../../web/js/ui.ts");
  const ui = createUiController();
  ui.setRuntimeApi(withRadioSessions({
    listRadios: async () => ({ radios: CLONE_CATALOG }),
    getRuntimeInfo: async () => ({ chirpRevision: "test-revision" }),
    getDefaultSchema: async () => ({ headers: CLONE_HEADERS, columns: {} }),
    getRadioMetadata: async () => ({ headers: CLONE_HEADERS, columns: {} }),
    getRadioSettings: async () => ({
      supported: true, available: true, requiresImage: false, message: "", groups: CLONE_SETTINGS,
    }),
    serialConnect: async () => ({ connected: true, transport: "webserial", message: "ok" }),
    serialDisconnect: async () => ({ connected: false, message: "bye" }),
    validateRowsForUpload: async () => ({ valid: true, issues: [], warnings: [] }),
    validateRadioSettings: async () => ({ valid: true, issues: [], settings: CLONE_SETTINGS }),
    ...runtime,
  }));
  ui.setSerialController(controller);
  await ui.init(true);
  selectRadioBySearch(document, "Acme Clone");
  await flushMicrotasks();
  const controls = {
    connect: pageElement("serialConnectToggleEl"),
    download: pageElement("radioDownloadEl"),
    upload: pageElement("radioUploadEl"),
  };
  return { ui, document, controls };
}

test("a running download holds every serial control until it ends", async () => {
  const transfer = createDeferred();
  const calls = [];
  const { controls } = await bootConnectedUi({
    downloadSelectedRadio: () => {
      calls.push("download");
      return transfer.promise;
    },
    uploadSelectedRadio: async () => {
      calls.push("upload");
      return { settings: CLONE_SETTINGS };
    },
    serialDisconnect: async () => {
      calls.push("disconnect");
      return { connected: false, message: "bye" };
    },
  });
  assert.equal(controls.download.disabled, false);

  await dispatch(controls.download, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["download"]);
  for (const control of Object.values(controls)) {
    assert.equal(control.disabled, true, `#${control.id} must wait for the transfer`);
    assert.equal(control.title, CLONE_RUNNING_TITLE, `#${control.id} must say why`);
  }

  // Pressing anything again while the first transfer runs -- Download, Upload
  // or the toggle, which reads Disconnect -- must not queue a call behind it.
  await dispatch(controls.download, "click");
  await dispatch(controls.upload, "click");
  await dispatch(controls.connect, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["download"]);

  transfer.resolve({ headers: CLONE_HEADERS, rows: [{ Location: "1", Name: "ONE" }], settings: CLONE_SETTINGS });
  await flushMicrotasks();
  for (const control of Object.values(controls)) {
    assert.equal(control.disabled, false, `#${control.id} must come back`);
    assert.equal(control.title, "", `#${control.id} must drop the busy title`);
  }
  assert.equal(controls.connect.textContent, "Disconnect");
});

const OTHER_RADIO = {
  vendor: "Acme", model: "Other", variant: "",
  module: "acme", className: "Other", key: "acme:Other", isLiveRadio: false,
};

test("a running transfer holds the radio search until it ends", async () => {
  const transfer = createDeferred();
  const { document, controls } = await bootConnectedUi({
    listRadios: async () => ({ radios: [...CLONE_CATALOG, OTHER_RADIO] }),
    downloadSelectedRadio: () => transfer.promise,
  });
  const search = pageElement("radioSearchEl");
  const readout = pageElement("radioSelectionNameEl");
  assert.equal(search.disabled, false);

  await dispatch(controls.download, "click");
  await flushMicrotasks();
  assert.equal(search.disabled, true);
  assert.equal(search.title, CLONE_RUNNING_TITLE);

  // jsdom delivers key events to a disabled input, which stands in for a
  // pick from a suggestion list left open when the transfer started.
  selectRadioBySearch(document, "Acme Other");
  await flushMicrotasks();
  assert.equal(readout.textContent, "Acme Clone");
  assert.equal(pageElement("radioSearchResultsEl").hidden, true);

  transfer.resolve({ headers: CLONE_HEADERS, rows: [{ Location: "1", Name: "ONE" }], settings: CLONE_SETTINGS });
  await flushMicrotasks();
  assert.equal(search.disabled, false);
  assert.equal(search.title, "");
  selectRadioBySearch(document, "Acme Other");
  await flushMicrotasks();
  assert.equal(readout.textContent, "Acme Other");
});

// Issue #368: a connect or disconnect held the controls by disabling them
// directly, and any repaint while it ran -- a radio picked, a setting changed
// -- handed them back: a second Connect started an overlapping connect, and
// Download and Upload came back against a port being closed.

// Runtime stubs that record each download or upload reaching the runtime.
function recordedTransfers(calls) {
  return {
    downloadSelectedRadio: async () => {
      calls.push("download");
      return { headers: CLONE_HEADERS, rows: [], settings: CLONE_SETTINGS };
    },
    uploadSelectedRadio: async () => {
      calls.push("upload");
      return { settings: CLONE_SETTINGS };
    },
  };
}

// Presses Download, then Upload, while a connect or disconnect is in flight.
// Both are disabled, which jsdom does not enforce on a dispatched click, so
// this is the press that reaches its handler anyway: it must start nothing
// that would wait behind the port change. One at a time, so a transfer the
// first started cannot be what refuses the second.
async function assertNoTransferQueued(controls, calls, expected) {
  for (const control of [controls.download, controls.upload]) {
    await dispatch(control, "click");
    await flushMicrotasks();
    assert.deepEqual(calls, expected, `#${control.id} must start no transfer`);
  }
}

test("a radio picked while a connect is in flight keeps the connect controls held", async () => {
  const opened = createDeferred();
  const calls = [];
  const { document, controls } = await bootUi({
    listRadios: async () => ({ radios: [...CLONE_CATALOG, OTHER_RADIO] }),
    serialConnect: () => {
      calls.push("connect");
      return opened.promise;
    },
    ...recordedTransfers(calls),
  }, {
    capability: { supported: true, native: true, webusb: true },
    async choosePort() {
      calls.push("choose");
    },
  });
  const webusb = pageElement("webusbConnectToggleEl");

  const clicked = dispatch(controls.connect, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["choose", "connect"]);
  assert.equal(controls.connect.disabled, true);

  selectRadioBySearch(document, "Acme Other");
  await flushMicrotasks();
  assert.equal(pageElement("radioSelectionNameEl").textContent, "Acme Other", "the pick itself went through");
  assert.equal(controls.connect.disabled, true, "the repaint must not hand Connect back");
  assert.equal(webusb.disabled, true);

  await dispatch(controls.connect, "click");
  await dispatch(webusb, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["choose", "connect"], "no second chooser or connect overlaps the first");
  await assertNoTransferQueued(controls, calls, ["choose", "connect"]);

  opened.resolve({ connected: true, transport: "webserial", message: "ok" });
  await clicked;
  assert.equal(controls.connect.disabled, false);
  assert.equal(controls.connect.textContent, "Disconnect");
  assert.equal(controls.download.disabled, false);
});

test("a disconnect in flight holds every serial control through a repaint", async () => {
  const closed = createDeferred();
  const calls = [];
  const { document, controls } = await bootConnectedUi({
    listRadios: async () => ({ radios: [...CLONE_CATALOG, OTHER_RADIO] }),
    serialDisconnect: () => {
      calls.push("disconnect");
      return closed.promise;
    },
    ...recordedTransfers(calls),
  });
  assert.equal(controls.download.disabled, false);

  const clicked = dispatch(controls.connect, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["disconnect"]);
  selectRadioBySearch(document, "Acme Other");
  await flushMicrotasks();
  assert.equal(pageElement("radioSelectionNameEl").textContent, "Acme Other");
  for (const control of Object.values(controls)) {
    assert.equal(control.disabled, true, `#${control.id} must wait for the disconnect`);
  }

  await dispatch(controls.connect, "click");
  await flushMicrotasks();
  assert.deepEqual(calls, ["disconnect"], "the toggle, still reading Disconnect, starts no second one");
  await assertNoTransferQueued(controls, calls, ["disconnect"]);

  closed.resolve({ connected: false, message: "bye" });
  await clicked;
  assert.equal(controls.connect.disabled, false);
  assert.equal(controls.connect.textContent, "Connect via WebSerial");
  assert.equal(controls.download.disabled, true, "nothing to download from once the port is closed");
  assert.equal(controls.upload.disabled, true);
});

// A one-group settings tree whose tab names where it came from, so a test can
// tell which codeplug's settings the editor shows.
function labelledSettings(label) {
  return [{ ...CLONE_SETTINGS[0], id: label, label, path: [label] }];
}

// The image an Open dropped mid-transfer holds: Acme Other's, with its own
// channel and settings.
const IMAGE_RUNTIME = {
  loadImage: async () => ({
    module: "acme", className: "Other", vendor: "Acme", model: "Other",
    headers: CLONE_HEADERS,
    rows: [{ Location: "1", Name: "IMAGE" }],
    settings: labelledSettings("FromImage"),
  }),
};

// Drops a .img on the page, the way a user opens one mid-transfer.
async function dropImage() {
  await emit(window, "drop", {
    dataTransfer: {
      types: ["Files"],
      files: [{ name: "other.img", arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }],
    },
  });
  await flushMicrotasks();
}

// Whether the editor shows the image's codeplug: its radio, channel and
// settings, with no trace of the transfer's.
function assertEditorHoldsImage(ui, transferSettingsLabel) {
  assert.equal(pageElement("radioSelectionNameEl").textContent, "Acme Other");
  assert.deepEqual(ui.selectedRowsForOperations().map((row) => row.Name), ["IMAGE"]);
  const tabs = pageElement("settingsTabsEl").textContent;
  assert.match(tabs, /FromImage/);
  assert.doesNotMatch(tabs, new RegExp(transferSettingsLabel));
}

// The runtime runs one call at a time, so an image opened during a download
// loads once the transfer ends, and lands while the download fetches its
// schema. The fakes here answer at once, so each ordering is set up by hand.
for (const [when, duringSchema] of [["while its schema loads", true], ["before it returns", false]]) {
  test(`a download whose editor moved to an image ${when} is not applied`, async () => {
    const transfer = createDeferred();
    const schema = createDeferred();
    let holdSchema = false;
    const { ui, controls } = await bootConnectedUi({
      ...IMAGE_RUNTIME,
      listRadios: async () => ({ radios: [...CLONE_CATALOG, OTHER_RADIO] }),
      getRadioMetadata: async ({ className }) => {
        if (holdSchema && className === "Radio") {
          holdSchema = false;
          await schema.promise;
        }
        return { headers: CLONE_HEADERS, columns: {} };
      },
      downloadSelectedRadio: () => transfer.promise,
    });
    await dispatch(controls.download, "click");
    await flushMicrotasks();

    const downloaded = {
      headers: CLONE_HEADERS,
      rows: [{ Location: "1", Name: "RADIO" }],
      settings: labelledSettings("FromRadio"),
    };
    if (duringSchema) {
      holdSchema = true;
      transfer.resolve(downloaded);
      await flushMicrotasks();
      await dropImage();
      schema.resolve();
    } else {
      await dropImage();
      transfer.resolve(downloaded);
    }
    await flushMicrotasks();

    assertEditorHoldsImage(ui, "FromRadio");
    assert.match(pageElement("debugOutputEl").value, /download finished after another codeplug was opened/);
    assert.equal(controls.download.disabled, false);
  });
}

test("an image opened during an upload keeps its own settings", async () => {
  const write = createDeferred();
  const { ui, controls } = await bootConnectedUi({
    ...IMAGE_RUNTIME,
    listRadios: async () => ({ radios: [...CLONE_CATALOG, OTHER_RADIO] }),
    uploadSelectedRadio: () => write.promise,
  });
  await dispatch(controls.upload, "click");
  await flushMicrotasks();
  await dropImage();

  write.resolve({ settings: labelledSettings("FromUpload") });
  await flushMicrotasks();
  assertEditorHoldsImage(ui, "FromUpload");
  // The write itself still happened, and says so.
  assert.match(pageElement("debugOutputEl").value, /Acme Clone upload complete\./);
});

// WEBCHIRP-FRONTEND-1W: an Android user pressed Upload three times while the
// earlier writes were still timing out, and each press queued another one.
test("repeated Upload presses start and report one write, and its failure frees the controls", async (t) => {
  resetSentryForTests();
  t.after(resetSentryForTests);
  const metrics = [];
  await initSentry(makeWindow(), { loadSdk: async () => ({
    ...fakeSentryTracing,
    init() {},
    withScope() {},
    captureException() {},
    metrics: {
      count: (name, value, options) => metrics.push({ name, ...options }),
      distribution() {},
    },
  }) });
  const transfer = createDeferred();
  let uploads = 0;
  const { controls } = await bootConnectedUi({
    uploadSelectedRadio: () => {
      uploads += 1;
      return transfer.promise;
    },
  });

  for (let press = 0; press < 3; press += 1) {
    await dispatch(controls.upload, "click");
    await flushMicrotasks();
  }
  assert.equal(uploads, 1);
  // The preflight repainted the settings summary, which re-ran
  // updateSerialActionState() mid-transfer; the hold has to survive that.
  assert.equal(controls.upload.disabled, true);
  assert.equal(controls.upload.title, CLONE_RUNNING_TITLE);
  assert.equal(controls.download.disabled, true);

  transfer.reject(new Error("Radio did not respond"));
  await flushMicrotasks();
  for (const control of Object.values(controls)) {
    assert.equal(control.disabled, false, `#${control.id} must come back after a failure`);
  }
  // One transfer, one outcome: the presses that were refused report nothing.
  const outcomes = metrics
    .filter((metric) => metric.name === "flow.completed" && metric.attributes.flow === "radio_upload")
    .map((metric) => metric.attributes.outcome);
  assert.deepEqual(outcomes, ["failed"]);
});

test("a port lost mid-transfer shows at once, and Connect returns when the transfer fails", async () => {
  const transfer = createDeferred();
  let connects = 0;
  const { ui, controls } = await bootConnectedUi({
    serialConnect: async () => {
      connects += 1;
      return { connected: true, transport: "webserial", message: "ok" };
    },
    downloadSelectedRadio: () => transfer.promise,
  });
  assert.equal(connects, 1);
  await dispatch(controls.download, "click");
  await flushMicrotasks();

  // The connection is gone the moment the bridge says so...
  ui.onSerialPortLost("USB VID:PID 0x0403:0x6015");
  assert.equal(controls.connect.textContent, "Connect via WebSerial");
  assert.equal(controls.download.disabled, true);
  assert.equal(controls.upload.disabled, true);
  // ...but a Connect pressed now would wait behind the dying transfer and
  // open the port chooser after the click that asked for it had expired.
  assert.equal(controls.connect.disabled, true);
  assert.equal(controls.connect.title, CLONE_RUNNING_TITLE);
  await dispatch(controls.connect, "click");
  assert.equal(connects, 1);

  // The bridge fails the transfer's next read on the closed port.
  transfer.reject(new Error("Port is not connected."));
  await flushMicrotasks();
  assert.equal(controls.connect.disabled, false);
  assert.equal(controls.download.disabled, true);
  assert.equal(controls.download.title, "Connect to a serial port first");

  await dispatch(controls.connect, "click");
  assert.equal(connects, 2);
  assert.equal(controls.download.disabled, false);
});

// Sentry drops a driver's own clone failures (isDriverCloneFailure,
// web/js/sentry.ts), so a transport that loses bytes shows only as a clone
// failure rate that moves with the transport. Every outcome has to carry it,
// successes too, and a failure that follows a lost port keeps the transport
// the clone started over: the loss clears the connection's before the
// failure arrives.
test("every clone outcome carries the transport the clone started over", async (t) => {
  resetSentryForTests();
  t.after(resetSentryForTests);
  const metrics = [];
  await initSentry(makeWindow(), { loadSdk: async () => ({
    ...fakeSentryTracing,
    init() {},
    withScope() {},
    captureException() {},
    metrics: {
      count: (name, value, options) => metrics.push({ name, ...options }),
      distribution() {},
    },
  }) });
  const write = createDeferred();
  const { ui, controls } = await bootConnectedUi({
    serialConnect: async () => ({ connected: true, transport: "webusb", message: "ok" }),
    downloadSelectedRadio: async () => ({
      headers: CLONE_HEADERS, rows: [{ Location: "1", Name: "ONE" }], settings: CLONE_SETTINGS,
    }),
    uploadSelectedRadio: () => write.promise,
  }, {
    capability: { supported: true, native: true },
    async choosePort() {},
    describeChosenPort: () => ({
      transport: "webusb", chip: "ftdi", usbVendorId: "0x0403", usbProductId: "0x6015",
    }),
  });

  await dispatch(controls.download, "click");
  await flushMicrotasks();
  await dispatch(controls.upload, "click");
  await flushMicrotasks();
  // The loss clears the connection's transport and cable; the upload that
  // was running over them still reports both -- the failure a cable most
  // needs to explain is the one where the adapter went away.
  ui.onSerialPortLost("USB VID:PID 0x0403:0x6015");
  write.reject(new Error("Port is not connected."));
  await flushMicrotasks();

  const outcomes = metrics
    .filter((metric) => metric.name === "flow.completed" && metric.attributes.flow.startsWith("radio_"))
    .map(({ attributes }) => [
      attributes.flow, attributes.outcome, attributes.transport,
      attributes.chip, attributes.usb_vendor_id, attributes.usb_product_id,
    ]);
  assert.deepEqual(outcomes, [
    ["radio_download", "ok", "webusb", "ftdi", "0x0403", "0x6015"],
    ["radio_upload", "failed", "webusb", "ftdi", "0x0403", "0x6015"],
  ]);
});
