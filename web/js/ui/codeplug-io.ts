import {
  base64ToBytes,
  buildExportFileName,
  bytesToBase64,
  undecodedChannelsNote,
} from "./format.ts";
import {
  classifyErrorKind,
  codeplugParams,
  errorTypeName,
  radioEventParams,
  trackEvent,
} from "./analytics.ts";
import { FLOWS, OUTCOMES, recordFlow } from "./metrics.ts";
import { requireRuntimeApi } from "./state.ts";
import type { UiContext } from "../types/ui-context.js";
import type { RadioSessionHandle, UiState } from "./state.ts";
import type { CatalogRadio, ParsedCsv } from "../runtime-rpc.ts";
import type { RadioMetadata } from "./channel-values.ts";

const LOADABLE_FILE_KINDS = new Map([
  [".csv", "csv"],
  [".img", "img"],
]);

// How long an export's object URL outlives its click. Generous on purpose:
// the browser may still be reading the blob, and holding it costs only memory.
export const DOWNLOAD_URL_LIFETIME_MS = 60_000;

export const DROPPABLE_FILE_DESCRIPTION = "a CHIRP CSV (.csv) or binary codeplug (.img) file";

// Decide which loader a file belongs to, or null when it is neither kind we can
// read. Dispatch is on the extension rather than the MIME type because
// browsers report .img files inconsistently (empty type on some platforms,
// application/octet-stream on others) and report CSV as anything from
// text/csv to application/vnd.ms-excel depending on what is installed.
export function classifyLoadableFile(fileName: string | null | undefined): string | null {
  const extension = String(fileName || "").toLowerCase().match(/\.[^.\\/]+$/)?.[0];
  if (!extension) {
    return null;
  }
  return LOADABLE_FILE_KINDS.get(extension) || null;
}

// Reading and writing channel data as files: CSV parse/export through the
// Python runtime, CHIRP binary .img import/export, drag-and-drop loading of
// either kind, and the replace-or-merge prompt shown when an import would
// discard channels already in the editor.
export function createCodeplugIo(ctx: UiContext) {
  const { dom, state, log } = ctx;
  type ImportChoice = "replace" | "merge" | "cancel";
  let importChoiceResolve: ((choice: ImportChoice) => void) | null = null;
  let fileLoadInFlight = false;
  // dragenter/dragleave fire once per element the pointer crosses, so the
  // overlay is driven by the depth of nested enters rather than by any single
  // leave event.
  let dragDepth = 0;

  // File names are never reported: the format, how the file arrived, and what
  // the user did with the replace-or-merge prompt are the parts that say
  // anything about the feature. "cancelled" is a mode of its own because an
  // abandoned import is the interesting outcome of that prompt.
  function trackCodeplugImport(format: string, source: string, mode: string): void {
    trackEvent("codeplug_import", {
      ...radioEventParams(state.selectedRadio),
      ...codeplugParams(state),
      format,
      import_source: source,
      import_mode: mode,
    });
    // A cancelled import is not a completed flow. The user answered the
    // replace-or-merge prompt with "neither", which is the feature working;
    // counting it here would depress the success rate of a flow that never ran.
    if (mode === "cancelled") {
      return;
    }
    recordFlow(FLOWS.CODEPLUG_IMPORT, OUTCOMES.OK, {
      ...radioEventParams(state.selectedRadio),
      ...codeplugParams(state),
      format,
      import_source: source,
    });
  }

  function isImportChoiceModalOpen() {
    return !dom.importChoiceModalEl.classList.contains("hidden");
  }

  function resolveImportChoice(choice: ImportChoice) {
    if (!importChoiceResolve) {
      return;
    }
    const resolve = importChoiceResolve;
    importChoiceResolve = null;
    dom.importChoiceModalEl.classList.add("hidden");
    resolve(choice);
  }

  // Ask the user what to do with imported channels when the editor already
  // holds real ones. Resolves to "replace", "merge", or "cancel".
  function askImportChoice(message: string): Promise<ImportChoice> {
    dom.importChoiceMessageEl.textContent = message;
    dom.importChoiceModalEl.classList.remove("hidden");
    return new Promise((resolve) => {
      importChoiceResolve = resolve;
    });
  }

  // Parse CSV through the Python runtime for the radio selected when the parse
  // answers. The rows are imported into that radio, so its session goes along
  // and each channel's power comes back as one of its levels; a parse made for
  // a radio the user has since left is made again for the current one, rather
  // than applying another radio's labels. A failure counts only while its
  // radio is still selected: one whose session was closed under it retries.
  async function parseCsvForCurrentRadio(
    csvText: string,
  ): Promise<{ parsed: ParsedCsv; session: RadioSessionHandle | null }> {
    log.setStatus("Parsing CSV with CHIRP Python...");
    for (;;) {
      const session = ctx.session.current();
      try {
        const sessionId = await ctx.session.idOf(session);
        const parsed = await requireRuntimeApi(state).parseCsv({ csvText, sessionId });
        if (ctx.session.isCurrent(session)) {
          return { parsed, session };
        }
      } catch (error) {
        if (ctx.session.isCurrent(session)) {
          throw error;
        }
      }
    }
  }

  // Apply a parsed CSV to the editor: "replace" swaps the channel list out
  // wholesale (Locations come from the file); "merge" appends the imported
  // channels below the existing ones, where they keep the Location the file
  // gave them unless it is out of bounds or already taken by a loaded channel.
  /**
   * @param parsed parse_csv's result.
   * @param csvSource Where the rows came from, for reporting.
   */
  function applyParsedCsv(
    parsed: ParsedCsv,
    mode: "replace" | "merge" = "replace",
    csvSource: UiState["codeplugSource"] = "csv",
  ) {
    const headersFromMeta = state.radioMetadata.headers || [];
    const parsedHeaders = parsed.headers || [];
    state.currentHeaders = headersFromMeta.length ? headersFromMeta : parsedHeaders;
    const imported = parsed.rows || [];
    if (mode === "merge") {
      // An edit of the grid like any other, so Undo takes the merge back.
      ctx.table.recordUndoStep(`Merge ${imported.length} imported channel(s)`);
      state.currentRows = state.currentRows.concat(imported);
      state.codeplugSource = "mixed";
      // Merging is an edit: imported channels have to be given somewhere to
      // live that the loaded ones are not already using.
      ctx.table.reconcileLocations();
    } else {
      // Another codeplug: nothing recorded about the last one applies.
      ctx.table.resetUndoHistory();
      state.currentRows = imported;
      state.codeplugSource = csvSource;
      // Replacing is not. The file's Locations are the user's data, so they
      // are only sorted into memory order; a duplicate or out-of-bounds one
      // stays wrong until the upload preflight says so.
      ctx.table.sortRowsByLocation();
    }
    ctx.table.clearInvalidHighlights();
    ctx.table.resetRowSelection();
    ctx.table.render();

    const issues = parsed.errors.length
      ? ` (${parsed.errors.length} parse warnings)`
      : "";
    // Each adjusted channel is in Debug Output; the status only says it happened.
    const adjusted = Number(parsed.powerAdjusted) || 0;
    const power = adjusted ? ` Power set to this radio's closest level on ${adjusted}.` : "";
    if (mode === "merge") {
      log.setStatus(`Merged ${imported.length} imported channel(s); ${state.currentRows.length} total${issues}.${power}`);
    } else {
      log.setStatus(`Loaded ${state.currentRows.length} channel(s)${issues}.${power}`);
    }
  }

  // Startup state: no channels, but a full column schema in place so the grid
  // can accept a hand-inserted channel, validate it and offer the driver's own
  // pickers before anything has been loaded. That schema is CHIRP's generic
  // CSV driver reporting its own RadioFeatures -- CHIRP has no "no radio"
  // state either, and an editor with nothing loaded is a CSVRadio there. A
  // radio selection replaces the whole thing with that driver's schema.
  // The grid is already empty when the page starts, so this sets the schema
  // and leaves the channels alone: Load works before startup ends, and a file
  // loaded meanwhile is the user's, not something startup may clear.
  async function loadEmptySchema() {
    const defaults = await requireRuntimeApi(state).getDefaultSchema();
    // Only when nothing has claimed the schema yet: a radio restored from the
    // cookie can win this race, and its driver's metadata outranks the CSV
    // driver's.
    if (!state.radioMetadata.headers?.length && defaults.columns) {
      state.radioMetadata = defaults;
    }
    state.currentHeaders = state.radioMetadata.headers?.length
      ? state.radioMetadata.headers
      : (defaults.headers || []);
    ctx.table.render();
  }

  // Load a CSV file into the editor, asking first when doing so would discard
  // channels the user already has. Shared by the Load button and drops.
  async function importCsvFile(file: File, source = "button"): Promise<void> {
    const csvText = await file.text();
    let { parsed, session } = await parseCsvForCurrentRadio(csvText);
    let mode: "replace" | "merge" = "replace";
    if (ctx.table.hasRealChannels()) {
      const choice = await askImportChoice(
        `The editor holds ${state.currentRows.length} channel(s) that will be lost if replaced. `
        + `${file.name} contains ${(parsed.rows || []).length} channel(s). `
        + "Replace the existing channels, or merge by appending the imported channels below them?",
      );
      if (choice === "cancel") {
        trackCodeplugImport("csv", source, "cancelled");
        log.setStatus("CSV import cancelled.");
        return;
      }
      mode = choice;
      // The prompt waits on the user, who may have picked another radio
      // meanwhile; the answer still holds, the parsed power levels do not.
      if (!ctx.session.isCurrent(session)) {
        ({ parsed, session } = await parseCsvForCurrentRadio(csvText));
      }
    }
    applyParsedCsv(parsed, mode);
    trackCodeplugImport("csv", source, mode);
  }

  // Save a generated file through a temporary object URL. The anchor is put in
  // the document before it is clicked and the URL is revoked only later:
  // Firefox and Safari start reading the blob after click() returns, so a
  // detached anchor or a same-tick revoke gives a truncated or missing file.
  function downloadBlob(filename: string, blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.hidden = true;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  }

  // Ask Python runtime to normalize current rows and export as CSV file.
  async function exportCsv() {
    log.setStatus("Normalizing rows with CHIRP Python...");
    // A cell still pending holds the text as typed, which the runtime has not
    // stored yet and may refuse: export the grid as it stands once every cell
    // has its answer, as the upload preflight does.
    await ctx.table.rowChecksSettled();
    // A copy of that grid: the runtime reads the rows only when the call
    // reaches the head of its queue, and a cell committed before then is
    // written into its row as typed.
    const rows = structuredClone(state.currentRows);
    const csvText = await requireRuntimeApi(state).normalizeRows({
      rows,
      // Empty when no radio is selected: the rows are then rendered as CHIRP's
      // generic CSV driver's own.
      sessionId: await ctx.session.currentId(),
    });
    const fileName = buildExportFileName(
      state.selectedRadio?.vendor || "webchirp",
      state.selectedRadio?.model || "export",
      "csv",
    );
    downloadBlob(fileName, new Blob([csvText], { type: "text/csv;charset=utf-8" }));
    trackEvent("codeplug_export", {
      ...radioEventParams(state.selectedRadio),
      ...codeplugParams(state),
      format: "csv",
    });
    log.setStatus(`Exported ${fileName}`);
  }

  // Build the selected radio's .img from the grid and settings and save it.
  // The runtime writes the rows into the image the way an upload writes them
  // to the radio, and refuses the same values, so the export runs the upload's
  // preflight first: a value the driver rejects (Mode AM on a radio with only
  // FM and NFM) blocks it as a highlighted cell, rather than reaching the
  // runtime and coming back as an error with a traceback, which reads as a
  // defect and is reported to Sentry as one. The image is built for the
  // session the rows were checked against, from the rows and settings the
  // check passed; a radio picked while the check ran cancels the export
  // rather than writing rows checked for another radio. One picked while the
  // image is built still gets the file it asked for, but the settings the
  // runtime reports back are that session's, not the new radio's.
  async function exportBinaryCodeplug(session: RadioSessionHandle | null) {
    const radio = state.selectedRadio;
    if (!radio) {
      log.setStatus("Search for and select a radio first.");
      return;
    }
    log.setStatus("Running export preflight validation...");
    const preflight = await ctx.serial.runUploadPreflight(session);
    if (preflight.stale) {
      log.setStatus(`Export cancelled: ${preflight.summary}.`);
      return;
    }
    if (!preflight.valid) {
      log.setStatus(`Export blocked: ${preflight.summary || "preflight validation failed"}.`);
      return;
    }
    log.setStatus("Preparing CHIRP binary codeplug...");
    const result = await requireRuntimeApi(state).exportImage({
      sessionId: await ctx.session.idOf(session),
      rows: preflight.rows,
      settings: preflight.settings,
    });
    if (ctx.session.isCurrent(session)) {
      ctx.settings.setGroups(result.settings);
      ctx.settings.render();
    }
    const bytes = base64ToBytes(result.imageBase64 || "");
    const fileName = buildExportFileName(
      result.vendor || radio.vendor,
      result.model || radio.model,
      "img",
    );
    downloadBlob(fileName, new Blob([bytes], { type: "application/octet-stream" }));
    // A memory that would not decode, and that a row now fills, is an
    // ordinary one in the image just saved.
    await ctx.catalog.refreshUnreadableChannels(session, "binary export");
    trackEvent("codeplug_export", {
      ...radioEventParams(radio),
      ...codeplugParams(state),
      format: "img",
    });
    log.setStatus(`Exported ${fileName}`);
  }

  async function importBinaryCodeplug(file: File, source = "button"): Promise<void> {
    const raw = new Uint8Array(await file.arrayBuffer());
    const imageBase64 = bytesToBase64(raw);
    log.setStatus("Loading CHIRP binary codeplug...");
    // The session the editor works on until this import is adopted. A
    // selection made while the import is in flight replaces it, and the
    // import then gives way rather than override what the user just picked.
    const previousSession = ctx.session.current();
    const loaded = await requireRuntimeApi(state).loadImage({
      imageBase64,
      module: state.selectedRadio?.module,
      className: state.selectedRadio?.className,
    });
    // The load opened a session for the image's driver, holding the image.
    // Until it is adopted the previous radio, its session, settings and rows
    // stay the editor's, so everything the image's editor state needs is read
    // first and a failure closes only this session: runFileLoad reports a
    // throw from here as a failed import without re-rendering, and the
    // editor it leaves must be the one it shows.
    const imageSessionId = String(loaded.sessionId || "");
    let radio: CatalogRadio | null;
    let metadata: RadioMetadata;
    try {
      radio = ctx.catalog.radioForImage(loaded);
      if (!radio) {
        throw new Error(
          `Loaded image radio ${loaded.module}.${loaded.className} is not available in current radio catalog`,
        );
      }
      // Read through the image's session, so it reports the detected driver
      // as the image configures it.
      metadata = await ctx.catalog.fetchSessionMetadata(imageSessionId);
    } catch (error) {
      ctx.session.discard(imageSessionId);
      throw error;
    }
    if (!ctx.session.isCurrent(previousSession)) {
      ctx.session.discard(imageSessionId);
      log.setStatus("Import cancelled: the selected radio changed.");
      return;
    }
    ctx.catalog.adoptImageRadio(radio, imageSessionId);
    const imageSession = ctx.session.current();
    // Rows before the schema: applying it runs the row check
    // (adoptPowerLevels in web/js/ui/channel-table.ts), which has to measure
    // this file's channels rather than whatever the grid held before.
    ctx.table.resetUndoHistory();
    state.currentRows = Array.isArray(loaded.rows) ? loaded.rows : [];
    ctx.catalog.applyRadioMetadata(metadata);
    ctx.settings.replaceState({
      supported: Array.isArray(loaded.settings) && loaded.settings.length > 0,
      available: Array.isArray(loaded.settings) && loaded.settings.length > 0,
      requiresImage: false,
      message: "",
      groups: ctx.settings.cloneGroups(loaded.settings || []),
    });
    ctx.settings.clearInvalid();
    state.currentHeaders = state.radioMetadata.headers?.length
      ? state.radioMetadata.headers
      : (loaded.headers || state.currentHeaders);
    state.codeplugSource = "img";
    ctx.table.sortRowsByLocation();
    ctx.table.clearInvalidHighlights();
    ctx.table.resetRowSelection();
    ctx.table.render();
    ctx.settings.updateViewButtons();
    ctx.settings.render();
    // The image has now supplied both the detected driver's schema and its
    // settings, so its session counts as loaded: reselecting the radio must
    // keep this state rather than reload a blank one.
    ctx.session.markLoaded(imageSession);
    // Reported after the image has selected its radio, so the event names the
    // driver the file turned out to need rather than whatever was selected
    // before the load.
    trackCodeplugImport("img", source, "replace");
    log.setStatus(
      `Loaded binary codeplug for ${loaded.vendor || radio.vendor} ${loaded.model || radio.model}.`
        + undecodedChannelsNote(loaded.unreadableChannels),
    );
  }

  // Serialize file loads. A second load starting while the replace-or-merge
  // prompt is open would overwrite the pending choice and strand the first
  // one's promise forever, and two loads racing to replace the channel list
  // would leave the editor showing whichever finished last.
  async function runFileLoad(
    label: string,
    work: () => Promise<unknown>,
    { format = "unknown", source = "button" }: { format?: string; source?: string } = {},
  ): Promise<void> {
    if (fileLoadInFlight) {
      log.setStatus("A file is already loading; wait for it to finish.");
      return;
    }
    fileLoadInFlight = true;
    try {
      await work();
    } catch (error) {
      // The counterpart to codeplug_import. Without it a file CHIRP could not
      // parse — the most interesting import there is — looks exactly like a
      // file nobody tried to import.
      const errorKind = classifyErrorKind(error);
      const errorType = errorTypeName(error);
      trackEvent("codeplug_import_failed", {
        ...radioEventParams(state.selectedRadio),
        format,
        import_source: source,
        error_kind: errorKind,
        error_type: errorType,
      });
      recordFlow(FLOWS.CODEPLUG_IMPORT, OUTCOMES.FAILED, {
        ...radioEventParams(state.selectedRadio),
        format,
        import_source: source,
        error_kind: errorKind,
        error_type: errorType,
      });
      log.reportActionError(label, error);
    } finally {
      fileLoadInFlight = false;
    }
  }

  // Route a picked or dropped file to the CSV or binary loader by extension.
  async function loadCodeplugFile(file: File, source = "button"): Promise<void> {
    const kind = classifyLoadableFile(file.name);
    if (!kind) {
      log.setStatus(`Cannot load ${file.name}: choose ${DROPPABLE_FILE_DESCRIPTION}.`);
      log.logDebug(`LOAD REJECTED ${file.name} (unsupported file type)`);
      return;
    }
    if (kind === "csv") {
      await importCsvFile(file, source);
      return;
    }
    await importBinaryCodeplug(file, source);
  }

  // Keep the export menu's visible state and expanded label in sync.
  function setExportMenuOpen(open: boolean): void {
    dom.exportMenuEl.hidden = !open;
    dom.exportMenuToggleEl.setAttribute("aria-expanded", String(open));
  }

  // Close the export choices after a selection or outside click.
  function closeExportMenu() {
    setExportMenuOpen(false);
  }

  // Report whether Escape should dismiss the export choices.
  function isExportMenuOpen() {
    return !dom.exportMenuEl.hidden;
  }

  // Only file drags are ours to handle; text dragged within the page (between
  // channel cells, say) must keep its native behaviour.
  function dragCarriesFiles(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    return types ? Array.from(types).includes("Files") : false;
  }

  function setDropOverlayVisible(visible: boolean): void {
    dom.dropOverlayEl.classList.toggle("hidden", !visible);
  }

  async function handleFileDrop(event: DragEvent): Promise<void> {
    if (!dragCarriesFiles(event)) {
      return;
    }
    // Without this the browser leaves the app and displays the dropped file.
    event.preventDefault();
    dragDepth = 0;
    setDropOverlayVisible(false);

    const files = Array.from<File>(event.dataTransfer?.files || []);
    if (files.length === 0) {
      return;
    }
    // Named in the log up front so the file is identifiable even when the load
    // fails with a traceback that does not mention it.
    const [file] = files;
    const ignored = files.length > 1 ? `; ignoring ${files.length - 1} other file(s)` : "";
    log.logDebug(`DROP ${file.name}${ignored}`);
    await runFileLoad("File drop", () => loadCodeplugFile(file, "drag_drop"), {
      format: classifyLoadableFile(file.name) || "unknown",
      source: "drag_drop",
    });
  }

  // Files dropped anywhere on the page load into the channel browser, so these
  // listeners live on the window rather than on a single drop target.
  function bindDragAndDrop() {
    window.addEventListener("dragenter", (event) => {
      if (!dragCarriesFiles(event)) {
        return;
      }
      event.preventDefault();
      dragDepth += 1;
      setDropOverlayVisible(true);
    });

    window.addEventListener("dragover", (event) => {
      if (!dragCarriesFiles(event)) {
        return;
      }
      // A dragover default that is not prevented means "not a drop target",
      // and the drop event never fires.
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "copy";
      }
      // Covers drags that entered the window before the page finished wiring
      // up, which produce dragover without a matching dragenter.
      setDropOverlayVisible(true);
    });

    window.addEventListener("dragleave", (event) => {
      if (!dragCarriesFiles(event)) {
        return;
      }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        setDropOverlayVisible(false);
      }
    });

    window.addEventListener("drop", handleFileDrop);
  }

  function bindEvents() {
    bindDragAndDrop();
    setExportMenuOpen(false);

    dom.importChoiceReplaceEl.addEventListener("click", () => {
      resolveImportChoice("replace");
    });
    dom.importChoiceMergeEl.addEventListener("click", () => {
      resolveImportChoice("merge");
    });
    dom.importChoiceCancelEl.addEventListener("click", () => {
      resolveImportChoice("cancel");
    });
    dom.importChoiceModalEl.addEventListener("click", (event) => {
      if (event.target === dom.importChoiceModalEl) {
        resolveImportChoice("cancel");
      }
    });

    dom.loadCodeplugEl.addEventListener("click", () => {
      dom.fileInput.click();
    });

    dom.fileInput.addEventListener("change", async () => {
      const file = dom.fileInput.files?.[0];
      if (!file) {
        return;
      }

      try {
        await runFileLoad("File load", () => loadCodeplugFile(file), {
          format: classifyLoadableFile(file.name) || "unknown",
        });
      } finally {
        dom.fileInput.value = "";
      }
    });

    dom.exportMenuToggleEl.addEventListener("click", () => {
      setExportMenuOpen(!isExportMenuOpen());
    });

    document.addEventListener("click", (event) => {
      const target = event.target as Node;
      if (isExportMenuOpen()
        && !dom.exportMenuToggleEl.contains(target)
        && !dom.exportMenuEl.contains(target)) {
        closeExportMenu();
      }
    });

    dom.exportCsvEl.addEventListener("click", async () => {
      closeExportMenu();
      try {
        await exportCsv();
      } catch (error) {
        log.reportActionError("Export", error);
      }
    });

    dom.exportBinaryEl.addEventListener("click", async () => {
      closeExportMenu();
      // The session the export is for: a refusal names its settings, which
      // mean nothing on another radio's panel.
      const session = ctx.session.current();
      try {
        await exportBinaryCodeplug(session);
      } catch (error) {
        if (ctx.session.isCurrent(session)) {
          ctx.settings.markRefused(error);
        }
        log.reportActionError("Binary export", error);
      }
    });
  }

  return {
    bindEvents,
    loadEmptySchema,
    isImportChoiceModalOpen,
    resolveImportChoice,
    isExportMenuOpen,
    closeExportMenu,
  };
}
