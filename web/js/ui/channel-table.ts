import {
  buildFrsRows,
  buildGmrsRows,
  buildMursRows,
  buildPmr446Rows,
} from "../datasources.ts";
import {
  buildRowsFromClipboardText,
  computeMovedRowOrder,
  looksLikeChannelTsv,
  rowLooksNonEmpty,
  serializeRowsToTsv,
} from "../clipboard.ts";
import { rowExtras } from "../row-extra.ts";
import { requireRuntimeApi } from "./state.ts";
import { errorDetails } from "./format.ts";
import { callsignFromName } from "../callsign-lookup.ts";
import { radioEventParams, trackEvent } from "./analytics.ts";
import type { UiContext } from "../types/ui-context.js";
import type { ChannelRow, ColumnMeta, RadioMetadata } from "./channel-values.ts";
import { powerOptionsOf } from "../row-power.ts";
import type { RowBuilderHooks } from "../row-power.ts";
import type {
  RowEdit,
  RowEditRequest,
  RowEditResult,
  RowIssue,
} from "../runtime-rpc.ts";
import type { RadioSessionHandle } from "./state.ts";

/** A grid cell's editor: a button (Location, Extra), a select or a text input. */
type CellEditor = HTMLButtonElement | HTMLSelectElement | HTMLInputElement;

/**
 * Which channel and column a grid cell shows. A cell of an empty memory's row
 * has no channel: its rowIdx is -1 and slot is the memory number.
 */
interface CellReference {
  rowIdx: number;
  column: string;
  slot?: number;
}

/**
 * One line of the grid: a channel (by its index in state.currentRows), or a
 * memory with no channel in it, which exists only while the grid draws.
 */
type DisplayEntry =
  | { kind: "row"; rowIdx: number }
  | { kind: "slot"; slot: number; unreadable: boolean };

// The editable channel grid: rendering, row selection, the row operations
// (insert/remove/move/copy/cut/paste), the band-plan presets, and the
// invalid-cell highlighting the upload preflight drives. Owns the selection
// and invalid-cell state; the rows themselves live in the shared state so
// export, upload and import paths can read them.
export function createChannelTable(ctx: UiContext) {
  const { dom, state, log, actions } = ctx;
  let selectedRowIndexes = new Set<number>();
  let selectionAnchorIndex: number | null = null;
  const invalidCellKeys = new Set<string>();
  // What the runtime said about a cell, for its tooltip: the driver's
  // objection, or what normalizing the value did ("truncated to 7
  // characters"). Keyed like invalidCellKeys and cleared with them.
  const cellNotes = new Map<string, string>();

  // --- Edits checked by the runtime ---------------------------------------
  // The grid applies no column rules of its own. Every value written into a
  // row -- a committed cell, a paste, a bulk edit, a row builder's write --
  // goes to normalize_and_validate_rows
  // (web/python/webchirp_bridge/row_validation.py), which stores it by the
  // radio's own rules and runs the driver's check on the row. That call waits
  // its turn in the runtime's FIFO queue, behind a clone or a driver sweep if
  // one is running, so a committed cell shows what was typed at once, marked
  // pending, and takes the runtime's answer when it arrives.
  //
  // A row's version counts the writes made to it through the table; a
  // response is applied only while the row is still at the version it was
  // sent at and the radio session it was checked against is still
  // state.radioSession. A second edit of the row, or a change of radio,
  // discards the older answer.
  const rowVersions = new WeakMap<ChannelRow, number>();
  // The edits a row is waiting on, by column: the edit as sent, and what the
  // cell held before it, which is the fallback a rejected edit keeps and what
  // the row is sent with so a resend applies every pending edit again.
  const pendingEdits = new WeakMap<ChannelRow, Map<string, { edit: RowEdit; base: unknown }>>();
  // How many checks are in flight per row, so a row rewritten while one is
  // can be checked again as it now stands (rowsRewritten).
  const checksInFlight = new WeakMap<ChannelRow, number>();
  // Every checkRows() run not yet finished, so a write can wait until no cell
  // is pending (rowChecksSettled).
  const runningChecks = new Set<Promise<void>>();
  // How many runtime calls buildRows() may make before giving up on a builder
  // whose branches keep asking new questions. Each call answers every write a
  // run made, so a builder settles in one or two; this only stops a loop.
  const MAX_BUILD_ROUNDS = 6;
  // What a cell whose check failed says on hover.
  const UNCHECKED_NOTE = "Could not be checked against the radio's rules; see Debug Output.";

  // --- Grid rendering -----------------------------------------------------
  // This grid is the heaviest DOM in the app: every enum cell carries a full
  // CHIRP option list (tone, DTCS, mode), so a 500-channel codeplug is ~190k
  // elements and building it from scratch takes 2-3 seconds. Each row
  // operation used to pay exactly that. Three things keep the cost
  // proportional to what the user can see instead of to the codeplug:
  //   * only the rows overlapping the viewport (plus overscan) are in the DOM,
  //     with spacer rows standing in for the rest;
  //   * row elements are recycled — scrolling or editing rebinds the existing
  //     inputs and selects to different channels, which is what avoids
  //     rebuilding those option lists;
  //   * cell events are delegated to the tbody, so a recycled row needs no
  //     listener rebinding and no row carries per-cell closures.
  // Rows outside the window are still fully present in state.currentRows; only
  // their elements are absent. The trade-off is that browser find-in-page and
  // Tab only reach the rendered rows.
  const OVERSCAN_ROWS = 8;
  const ESTIMATED_ROW_HEIGHT = 30;

  // Headers the grid abbreviates, keyed by CHIRP's own column name. "Location"
  // is what CHIRP calls a channel's memory slot, and it stays the key that rows,
  // CSV files, metadata and preflight messages all use -- only the header cell
  // is shortened, because the column holds a slot number two or three digits
  // wide and the spelled-out word was what made it wide. renderHeader() keeps
  // the full name reachable from the header's tooltip and accessible name.
  const COLUMN_LABELS = new Map([["Location", "#"]]);

  // The grid's one synthetic column, appended after Comment: driver-specific
  // per-channel settings have no CSV header and no fixed shape, so the cell
  // holds a button that opens the editor (web/js/ui/channel-extra.ts) rather
  // than a value. It is not part of state.currentHeaders, which stays CHIRP's
  // own column list -- everything that serializes a row reads that, and a
  // header no CSV knows would have to be filtered back out everywhere.
  const EXTRA_COLUMN = "Extra";

  // Show the column only once something in the grid actually carries extras,
  // which is to say once a codeplug has been read from a radio or an image: a
  // driver's extras arrive with the memories it decoded. Rows typed in the grid
  // or imported from CSV have none, and neither does a radio whose driver
  // exposes no extras at all -- in both cases the column would be a button that
  // opens an empty dialog.
  function extraColumnVisible() {
    return state.currentRows.some((row) => rowExtras(row));
  }

  // The columns the grid renders: CHIRP's own, plus Extra when it applies.
  function gridColumns() {
    const columns = state.currentHeaders.slice();
    if (extraColumnVisible()) {
      columns.push(EXTRA_COLUMN);
    }
    return columns;
  }

  // The schema the current row elements were built for; a change to either
  // invalidates every editor.
  let renderedColumns: string[] = [];
  let renderedMetadata: RadioMetadata | null = null;
  let locationColumnIndex = -1;
  // The window: rowElements[i] shows channel windowStart + i.
  let rowElements: HTMLTableRowElement[] = [];
  let spacers: { above: SpacerRow; below: SpacerRow } | null = null;
  let windowStart = 0;
  let measuredRowHeight = 0;
  let windowUpdateHandle = 0;
  let isRemeasuring = false;
  // The value bindCellEditor last wrote into each text editor. Text that still
  // equals it is the row's own value, not something the user typed.
  const boundEditorValues = new WeakMap<Element, string>();
  // The channel bindRowElement last bound each row element to. A render runs
  // after the list has changed, so the element's row index may already name
  // another channel by the time the focused cell is captured.
  const boundRows = new WeakMap<Element, ChannelRow>();
  // The empty memory bindEmptyMemory last bound each row element to, with the
  // codeplug generation and session it belonged to. Replacing the codeplug or
  // changing radio moves those on, so focus and any typed draft do not carry
  // across to whatever now sits at that slot number.
  interface BoundSlot {
    slot: number;
    generation: number;
    session: RadioSessionHandle | null;
  }
  const boundSlots = new WeakMap<Element, BoundSlot>();
  let codeplugGeneration = 0;
  // Set while restoreFocusedCell moves focus between recycled elements, or
  // takes it off an editor whose channel is no longer shown: the focusout that
  // fires on the element left behind is not the user leaving a cell, and that
  // element already shows another channel.
  let isMovingFocus = false;

  // --- Empty memories -----------------------------------------------------
  // A codeplug's rows are its occupied memories only: the runtime never sends
  // an empty one (_radio_rows_from_instance), and an upload erases every
  // memory without a row. The "Show empty memories" toggle adds a line for
  // each unused memory between the radio's bounds without putting anything
  // into state.currentRows, so upload, export, the row checks and the
  // preflight never see them. The rows a user inserted and left blank are
  // real rows and are always shown. Typing into an empty memory's line is
  // what makes it a channel (fillEmptyMemory).
  //
  // Everything keyed by a row index -- the selection, the invalid-cell keys,
  // tr.dataset.rowIdx -- still means the index in state.currentRows. Only the
  // window is laid out over displayEntries, so with the toggle off the two
  // coincide and nothing else changes.
  const SHOW_EMPTY_KEY = "webchirp-show-empty-memories";
  const SHOW_EMPTY_HINT = "Show empty memories: list this radio's unused memory slots as blank rows you can fill in";
  const HIDE_EMPTY_HINT = "Hide empty memories: list only the slots that hold a channel";
  const NO_RADIO_EMPTY_HINT = "Select a radio to show its empty memories";
  const UNREADABLE_NOTE = "The driver could not read this memory, so it is left as it is on the radio.";
  const EMPTY_MEMORY_HINT = "Empty memory: click to add a channel here, or type into any cell";
  let showEmptyMemories = readShowEmptyPreference();
  // The blank channels selecting an empty memory made, with the row version
  // each had then. Such a channel stands for the empty memory only while it is
  // selected: deselected before anything was written to it, it is taken out
  // again and the memory is empty as it was (releaseUnselectedClaims).
  const selectionClaims = new WeakMap<ChannelRow, number>();

  // --- Undo and redo ------------------------------------------------------
  // Each edit of the grid records what the rows were just before it:
  // recordUndoStep() at the top of every operation that writes rows (a
  // committed cell, Paste, Cut, Remove, Move, Insert, a band plan or
  // repeater import, Edit in bulk, the Extra editor). Undo puts the last
  // record back and keeps what it replaced for Redo; a new edit drops the
  // redo side. A record is a deep copy, so later edits to the live rows never
  // reach it, and restoring copies it again, so the same record can be
  // restored twice. A different codeplug or radio (resetUndoHistory) makes
  // every record meaningless, so those clear the history.
  interface PendingUndoRow {
    rowIndex: number;
    sourceRow: ChannelRow;
    sourceVersion: number;
    edits: Array<{ column: string; edit: RowEdit; base: unknown }>;
  }
  interface UndoRecord {
    label: string;
    rows: ChannelRow[];
    pending: PendingUndoRow[];
    selected: number[];
    session: unknown;
  }
  const UNDO_LIMIT = 100;
  const undoStack: UndoRecord[] = [];
  const redoStack: UndoRecord[] = [];

  function copyRows(rows: readonly ChannelRow[]): ChannelRow[] {
    return rows.map((row) => structuredClone(row));
  }

  // The rows as an edit should be able to return to. An untouched claim
  // stands for an empty memory, so it is left out: undoing back to it gives
  // the empty memory, not a permanent blank channel. Any edits still waiting
  // on the runtime travel with the record so settling updates the snapshot
  // and restoring before it settles re-submits them for normalization.
  function captureUndoRecord(label: string): UndoRecord {
    const rows = state.currentRows.filter((row) => !isUntouchedClaim(row));
    const selected = new Set(selectedChannelRows());
    const pending: PendingUndoRow[] = [];
    rows.forEach((row, rowIndex) => {
      const edits = pendingEdits.get(row);
      if (edits && edits.size > 0) {
        pending.push({
          rowIndex,
          sourceRow: row,
          sourceVersion: rowVersion(row),
          edits: Array.from(edits, ([column, { edit, base }]) => ({
            column,
            edit: structuredClone(edit),
            base: structuredClone(base),
          })),
        });
      }
    });
    return {
      label,
      rows: copyRows(rows),
      pending,
      selected: rows.flatMap((row, index) => (selected.has(row) ? [index] : [])),
      session: state.radioSession,
    };
  }

  // When an in-flight edit settles, update any undo or redo snapshot that
  // captured this row at that version so restoring it already holds the
  // normalized values instead of the raw typed text.
  function settleUndoRecords(row: ChannelRow, version: number, result: RowEditResult | undefined): void {
    if (!result) {
      return;
    }
    for (const stack of [undoStack, redoStack]) {
      for (const record of stack) {
        if (record.session !== state.radioSession || record.pending.length === 0) {
          continue;
        }
        record.pending = record.pending.filter((entry) => {
          if (entry.sourceRow !== row || entry.sourceVersion !== version) {
            return true;
          }
          const snapshotRow = record.rows[entry.rowIndex];
          if (snapshotRow) {
            for (const cell of result.cells) {
              snapshotRow[cell.column] = cell.value;
            }
          }
          return false;
        });
      }
    }
  }

  function recordUndoStep(label: string): void {
    undoStack.push(captureUndoRecord(label));
    if (undoStack.length > UNDO_LIMIT) {
      undoStack.shift();
    }
    redoStack.length = 0;
  }

  function resetUndoHistory(): void {
    codeplugGeneration += 1;
    undoStack.length = 0;
    redoStack.length = 0;
  }

  function restoreUndoRecord(record: UndoRecord): void {
    codeplugGeneration += 1;
    state.currentRows = copyRows(record.rows);
    for (const entry of record.pending) {
      const row = state.currentRows[entry.rowIndex];
      if (!row) {
        continue;
      }
      const restored = new Map<string, { edit: RowEdit; base: unknown }>();
      for (const { column, edit, base } of entry.edits) {
        restored.set(column, {
          edit: structuredClone(edit),
          base: structuredClone(base),
        });
      }
      if (restored.size > 0) {
        pendingEdits.set(row, restored);
      }
    }
    clearInvalidHighlights();
    selectedRowIndexes = new Set(record.selected);
    selectionAnchorIndex = record.selected[0] ?? null;
    render();
    // The restored rows are new objects, so whatever the driver said about
    // their earlier selves is gone with them: one call asks again, and any
    // rows restored with pending edits are normalized in the same batch.
    void checkRows(state.currentRows);
  }

  // Undo (direction -1) or redo (+1) one edit.
  function stepUndoHistory(direction: -1 | 1): void {
    const from = direction < 0 ? undoStack : redoStack;
    const to = direction < 0 ? redoStack : undoStack;
    const verb = direction < 0 ? "Undo" : "Redo";
    const record = from.pop();
    if (!record) {
      log.setStatus(direction < 0 ? "Nothing to undo." : "Nothing to redo.");
      return;
    }
    if (record.session !== state.radioSession) {
      // Belt and braces: the radio changed without the history being cleared.
      resetUndoHistory();
      log.setStatus(direction < 0 ? "Nothing to undo." : "Nothing to redo.");
      return;
    }
    to.push(captureUndoRecord(record.label));
    restoreUndoRecord(record);
    log.setStatus(`${verb}: ${record.label}.`);
  }

  // Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z (Cmd on a Mac), from ui.ts's keydown. A
  // grid cell holding text not yet committed keeps the browser's own undo,
  // which takes back the typing; once the cell's value is committed (or in
  // any other cell) the keys undo the grid. Returns whether it handled the
  // event.
  function handleUndoKey(event: KeyboardEvent): boolean {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
      return false;
    }
    const key = event.key.toLowerCase();
    const direction = key === "z" ? (event.shiftKey ? 1 : -1) : key === "y" && !event.shiftKey ? 1 : 0;
    if (direction === 0 || state.currentEditorView !== "channels" || actions.isAnyModalOpen()) {
      return false;
    }
    const target = event.target;
    if (target instanceof Element && target.closest("input, select, textarea, [contenteditable='true'], [contenteditable='']")) {
      const cell = cellReferenceFor(target);
      if (!cell || hasUncommittedText(cell, target)) {
        return false;
      }
      // The editor is about to be rebound to the restored row; let go of it
      // first so its focusout cannot commit what it showed before.
      releaseFocusFrom(target);
    }
    event.preventDefault();
    stepUndoHistory(direction);
    return true;
  }

  // Blur a grid editor without its focusout committing the value it shows:
  // the value is about to be replaced, and the render that does it would
  // otherwise put the editor's old text back over the new value as a draft.
  function releaseFocusFrom(target: Element): void {
    isMovingFocus = true;
    try {
      (target as HTMLElement).blur?.();
    } finally {
      isMovingFocus = false;
    }
  }

  function hasUncommittedText(cell: CellReference, target: Element): boolean {
    if (!(target instanceof HTMLInputElement) || target.type === "button") {
      return false;
    }
    if (cell.slot !== undefined) {
      return target.value !== "";
    }
    const row = state.currentRows[cell.rowIdx];
    return Boolean(row) && target.value !== String(row?.[cell.column] ?? "");
  }
  let displayEntries: DisplayEntry[] = [];
  // state.currentRows index -> position in displayEntries, and memory number
  // -> position for the empty ones.
  let displayPositionOfRow: number[] = [];
  let displayPositionOfSlot = new Map<number, number>();

  // The window's localStorage, or null where it is missing, not a real
  // Storage, or throws to read (blocked site data, some private modes): the
  // toggle then starts off on every visit.
  function preferenceStorage(): Pick<Storage, "getItem" | "setItem"> | null {
    try {
      const storage = globalThis.window?.localStorage;
      return typeof storage?.getItem === "function" && typeof storage.setItem === "function" ? storage : null;
    } catch {
      return null;
    }
  }

  function readShowEmptyPreference(): boolean {
    try {
      return preferenceStorage()?.getItem(SHOW_EMPTY_KEY) === "true";
    } catch {
      return false;
    }
  }

  function writeShowEmptyPreference(value: boolean): void {
    try {
      preferenceStorage()?.setItem(SHOW_EMPTY_KEY, String(value));
    } catch {
      // Remembering the choice is a nicety; the toggle still works this visit.
    }
  }

  // Empty memories need a radio: without one the grid's schema is CHIRP's CSV
  // driver, whose memory count is unbounded, so there is no last slot.
  function emptyMemoriesAvailable(): boolean {
    return Boolean(state.radioSession)
      && state.currentHeaders.includes("Location")
      && Number.isFinite(locationBounds().hi);
  }

  function emptyMemoriesShown(): boolean {
    return showEmptyMemories && emptyMemoriesAvailable();
  }

  // Lay out the grid's lines: every row in its order, with a line for each
  // free memory before the row whose Location follows it. A row whose
  // Location is missing, duplicated or out of bounds keeps its place and
  // claims no line of its own, as it does with the toggle off.
  function buildDisplayEntries(): void {
    const rows = state.currentRows;
    const entries: DisplayEntry[] = [];
    const rowPositions = new Array<number>(rows.length);
    const slotPositions = new Map<number, number>();
    if (!emptyMemoriesShown()) {
      rows.forEach((_row, rowIdx) => {
        rowPositions[rowIdx] = entries.length;
        entries.push({ kind: "row", rowIdx });
      });
    } else {
      const { lo, hi } = locationBounds();
      const occupied = new Set<number>();
      for (const row of rows) {
        const location = parsedLocation(row);
        if (location !== null) {
          occupied.add(location);
        }
      }
      const unreadable = new Set(state.radioMetadata.columns.Location?.unreadable ?? []);
      let next = lo;
      const addEmptyThrough = (last: number) => {
        for (; next <= last; next += 1) {
          if (!occupied.has(next)) {
            slotPositions.set(next, entries.length);
            entries.push({ kind: "slot", slot: next, unreadable: unreadable.has(next) });
          }
        }
      };
      rows.forEach((row, rowIdx) => {
        const location = parsedLocation(row);
        if (location !== null && location >= lo && location <= hi) {
          addEmptyThrough(location - 1);
          next = Math.max(next, location + 1);
        }
        rowPositions[rowIdx] = entries.length;
        entries.push({ kind: "row", rowIdx });
      });
      addEmptyThrough(hi);
    }
    displayEntries = entries;
    displayPositionOfRow = rowPositions;
    displayPositionOfSlot = slotPositions;
  }

  // The toggle follows the radio: disabled without one, and shown released
  // then whatever was chosen, which comes back with the next radio.
  function renderShowEmptyToggle(): void {
    const button = dom.channelShowEmptyEl;
    const available = emptyMemoriesAvailable();
    const shown = showEmptyMemories && available;
    button.disabled = !available;
    button.setAttribute("aria-pressed", shown ? "true" : "false");
    const hint = !available ? NO_RADIO_EMPTY_HINT : shown ? HIDE_EMPTY_HINT : SHOW_EMPTY_HINT;
    button.title = hint;
    button.setAttribute("aria-label", hint.replace(/:.*$/, ""));
  }

  function toggleEmptyMemories(): void {
    if (!emptyMemoriesAvailable()) {
      return;
    }
    showEmptyMemories = !showEmptyMemories;
    writeShowEmptyPreference(showEmptyMemories);
    render();
    log.setStatus(showEmptyMemories ? "Showing empty memories." : "Hiding empty memories.");
  }

  // Row-keyed state survives a change that moves rows within
  // state.currentRows: the selection, its anchor and the per-cell findings
  // follow their rows to where they now sit.
  function preservingRowState(mutate: () => void): void {
    const before = state.currentRows.slice();
    mutate();
    const after = new Map(state.currentRows.map((row, index) => [row, index]));
    const moved = (index: number): number | undefined => {
      const row = before[index];
      return row ? after.get(row) : undefined;
    };
    selectedRowIndexes = new Set(
      [...selectedRowIndexes].map(moved).filter((index) => index !== undefined),
    );
    selectionAnchorIndex = selectionAnchorIndex === null ? null : moved(selectionAnchorIndex) ?? null;
    const rekey = (key: string): string | null => {
      const colon = key.indexOf(":");
      const index = moved(Number(key.slice(0, colon)));
      return index === undefined ? null : `${index}${key.slice(colon)}`;
    };
    const invalid = [...invalidCellKeys];
    invalidCellKeys.clear();
    for (const key of invalid) {
      const next = rekey(key);
      if (next !== null) {
        invalidCellKeys.add(next);
      }
    }
    const notes = [...cellNotes];
    cellNotes.clear();
    for (const [key, note] of notes) {
      const next = rekey(key);
      if (next !== null) {
        cellNotes.set(next, note);
      }
    }
  }

  // Make an empty memory a channel: the blank row Insert (+) would add, in
  // this memory rather than the lowest free one. Returns the channel's row --
  // the one already there if something claimed the memory since its line was
  // drawn -- or null for a memory the driver could not read, which is left as
  // it is. The caller renders.
  function claimEmptyMemory(slot: number): ChannelRow | null {
    if (new Set(state.radioMetadata.columns.Location?.unreadable ?? []).has(slot)) {
      log.setStatus(`Memory ${slot} could not be read from the radio; it is left as it is.`);
      return null;
    }
    const existing = state.currentRows.find((row) => parsedLocation(row) === slot);
    if (existing) {
      return existing;
    }
    const row = createBlankChannelRow();
    row.Location = String(slot);
    preservingRowState(() => {
      state.currentRows.push(row);
      sortRowsByLocation();
    });
    log.setStatus(`Inserted new channel at memory ${slot}.`);
    return row;
  }

  // A channel selecting an empty memory made, and nothing has written to it
  // since: no edit (typed, pasted, bulk), no move, no answer pending.
  function isUntouchedClaim(row: ChannelRow | undefined): boolean {
    if (!row) {
      return false;
    }
    const claimed = selectionClaims.get(row);
    return claimed !== undefined
      && claimed === rowVersion(row)
      && (pendingEdits.get(row)?.size ?? 0) === 0
      && !rowLooksNonEmpty(row);
  }

  function unselectedClaims(): ChannelRow[] {
    const selected = new Set(selectedChannelRows());
    return state.currentRows.filter((row) => isUntouchedClaim(row) && !selected.has(row));
  }

  // Give the memories of untouched, deselected claims back: their channels
  // leave the rows, and the memories are empty again. Runs at every render,
  // which every change of selection reaches.
  function releaseUnselectedClaims(): void {
    const released = new Set(unselectedClaims());
    if (released.size === 0) {
      return;
    }
    preservingRowState(() => {
      state.currentRows = state.currentRows.filter((row) => !released.has(row));
    });
  }

  // Typing into an empty memory's line makes it a channel, written like any
  // committed cell. Text that is still empty (a cell tabbed through) writes
  // nothing, so passing over an empty memory never creates a row an upload
  // would then write.
  function fillEmptyMemory(slot: number, column: string, text: string): Promise<void> {
    if (text.trim() === "" || !emptyMemoriesShown()) {
      return Promise.resolve();
    }
    // Recorded before the memory becomes a channel, so undoing the edit
    // gives the empty memory back rather than a blank channel.
    recordUndoStep(`Edit ${column} of channel ${slot}`);
    const row = claimEmptyMemory(slot);
    render();
    if (!row) {
      return Promise.resolve();
    }
    return submitRowEdits([{ row, edits: [{ column, value: text }] }]);
  }

  // Clicking an empty memory's number selects it the way a channel's number
  // does, which first makes it a channel: a selection is of channels, and
  // everything that acts on one -- Edit in bulk, Remove, Copy, Paste --
  // then works on it as on a row Insert (+) added. Until something writes to
  // it, the channel is a claim, released again when it is deselected.
  function selectEmptyMemory(
    event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey">,
    slot: number,
  ): void {
    if (!emptyMemoriesShown()) {
      return;
    }
    const existed = state.currentRows.some((row) => parsedLocation(row) === slot);
    const row = claimEmptyMemory(slot);
    if (!row) {
      return;
    }
    if (!existed) {
      selectionClaims.set(row, rowVersion(row));
    }
    // Before render() lays the grid out again, so the selection it paints
    // already holds the new channel.
    updateRowSelectionFromLocationClick(event, state.currentRows.indexOf(row));
    render();
  }

  function sortedSelectedRowIndexes() {
    return Array.from(selectedRowIndexes)
      .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < state.currentRows.length)
      .sort((a, b) => a - b);
  }

  function selectedRowsForOperations() {
    const indexes = sortedSelectedRowIndexes();
    if (indexes.length === 0) {
      return state.currentRows;
    }
    return indexes.map((idx) => state.currentRows[idx]).filter(Boolean);
  }

  // The rows the user actually selected, and only those -- never the
  // select-nothing-means-all-rows fallback above. Anything that writes to the
  // selection has to read it this way: the bulk editor asked for "the selected
  // channels" through the fallback would silently rewrite the whole codeplug.
  function selectedChannelRows() {
    return sortedSelectedRowIndexes().map((idx) => state.currentRows[idx]).filter(Boolean);
  }

  // Tell the controls that gate on a selection that it moved. The selection
  // lives here, so every path that touches it reports through this one call --
  // the click handler below, and every row operation by way of render().
  function notifySelectionChanged() {
    actions.channelSelectionChanged();
  }

  function resetRowSelection() {
    selectedRowIndexes.clear();
    selectionAnchorIndex = null;
    notifySelectionChanged();
  }

  function invalidCellKey(rowIdx: number, column: string): string {
    return `${Number(rowIdx)}:${String(column || "")}`;
  }

  function clearInvalidHighlights() {
    invalidCellKeys.clear();
    cellNotes.clear();
  }

  function clearInvalidCell(rowIdx: number, column: string): void {
    const key = invalidCellKey(rowIdx, column);
    const hadNote = cellNotes.delete(key);
    if (!invalidCellKeys.has(key) && !hadNote) {
      return;
    }
    invalidCellKeys.delete(key);
    const td = cellElement(Number(rowIdx), String(column || "")) as HTMLElement | null;
    td?.classList.remove("is-invalid");
    if (td) {
      showCellNote(td, "");
    }
  }

  // Show what the runtime said about a cell where the user hovers. The editor
  // fills its cell and may carry a title of its own -- the power legend, the
  // read-only explanation, the Extra button's label -- which the browser shows
  // in preference to the cell's, so the note goes on the editor, ahead of that
  // title, as well as on the cell. An empty note gives the editor back its own
  // title, which matters because editors are recycled across channels.
  function showCellNote(td: HTMLElement, note: string): void {
    td.title = note;
    const editor = td.children[0] as HTMLElement | undefined;
    if (!editor) {
      return;
    }
    const own = editor.dataset.ownTitle ?? "";
    editor.title = note && own ? `${note}\n\n${own}` : note || own;
  }

  // Drop the preflight highlight from the given columns of the given rows and
  // leave every other flagged cell marked. For a caller that rewrites part of
  // the grid rather than replacing it: the bulk editor (web/js/ui/channel-bulk-edit.ts)
  // writes a few columns across a selection, and clearing the whole set there
  // would take the markers off cells whose values it never touched, leaving
  // them invalid but no longer visibly so until the next upload attempt.
  function clearInvalidHighlightsForCells(
    rows: readonly ChannelRow[],
    columns: readonly string[] | null | undefined,
  ): void {
    const columnList = (columns || []).map((column) => String(column || ""));
    if (columnList.length === 0) {
      return;
    }
    for (const row of rows || []) {
      const rowIdx = state.currentRows.indexOf(row);
      if (rowIdx < 0) {
        continue;
      }
      for (const column of columnList) {
        clearInvalidCell(rowIdx, column);
      }
    }
  }

  // Selection is a per-row class, so it can be repainted without rebinding the
  // cells. Only the rows currently in the window need touching; rows outside it
  // pick the class up from bindRowElement when they scroll back in.
  function applyRowSelectionVisuals() {
    rowElements.forEach((tr, offset) => {
      const entry = displayEntries[windowStart + offset];
      const isSelected = entry?.kind === "row" && selectedRowIndexes.has(entry.rowIdx);
      tr.classList.toggle("is-selected", isSelected);
      const locationButton = locationButtonIn(tr);
      if (locationButton) {
        locationButton.setAttribute("aria-pressed", isSelected ? "true" : "false");
      }
    });
  }

  function selectRowRange(fromIdx: number, toIdx: number, addToExisting: boolean): void {
    const start = Math.max(0, Math.min(fromIdx, toIdx));
    const end = Math.min(state.currentRows.length - 1, Math.max(fromIdx, toIdx));
    const next = addToExisting ? new Set(selectedRowIndexes) : new Set<number>();
    for (let idx = start; idx <= end; idx += 1) {
      next.add(idx);
    }
    selectedRowIndexes = next;
  }

  function updateRowSelectionFromLocationClick(
    event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey">,
    rowIdx: number,
  ): void {
    const wantsToggle = event.metaKey || event.ctrlKey;
    const anchor = selectionAnchorIndex;
    const wantsRange = event.shiftKey && anchor !== null && Number.isInteger(anchor);

    if (wantsRange) {
      selectRowRange(anchor, rowIdx, wantsToggle);
    } else if (wantsToggle) {
      if (selectedRowIndexes.has(rowIdx)) {
        selectedRowIndexes.delete(rowIdx);
      } else {
        selectedRowIndexes.add(rowIdx);
      }
      selectionAnchorIndex = rowIdx;
    } else if (selectedRowIndexes.size === 1 && selectedRowIndexes.has(rowIdx)) {
      // A second plain click on the one selected channel clears the
      // selection. One of several selected narrows to it first, as before.
      selectedRowIndexes = new Set();
      selectionAnchorIndex = null;
    } else {
      selectedRowIndexes = new Set([rowIdx]);
      selectionAnchorIndex = rowIdx;
    }

    if (unselectedClaims().length > 0) {
      // A claim was deselected: render() gives its memory back.
      render();
      return;
    }
    applyRowSelectionVisuals();
    notifySelectionChanged();
  }

  function defaultValueForColumn(column: string): string {
    if (column === "Location") {
      return "";
    }
    const meta: Partial<ColumnMeta> = state.radioMetadata.columns?.[column] || {};
    if (meta.kind === "enum" && Array.isArray(meta.options) && meta.options.length > 0) {
      // CHIRP's own starting value for the column when the driver offers it
      // (get_radio_column_metadata publishes it from chirp_common.Memory()),
      // and only then the first option. options[0] is a poor default: it is
      // 67.0 on every CTCSS table and WFM on the full mode list, neither of
      // which is what CHIRP calls a new channel.
      return String(meta.default ?? meta.options[0]);
    }
    if (meta.kind === "int" && Number.isFinite(meta.min)) {
      return String(meta.min);
    }
    return "";
  }

  // The driver's memory_bounds, surfaced as the Location column's int range by
  // get_radio_column_metadata(). 147 of CHIRP's driver call sites number
  // memories from 1 rather than 0 (against 65 from 0), so nothing may assume a
  // 0 floor. With no radio selected (the generic-CSV schema) there are no
  // bounds and 0.. applies.
  function locationBounds() {
    const meta: Partial<ColumnMeta> = state.radioMetadata.columns?.Location || {};
    return {
      lo: Number.isFinite(meta.min) ? Number(meta.min) : 0,
      hi: Number.isFinite(meta.max) ? Number(meta.max) : Number.POSITIVE_INFINITY,
    };
  }

  function parsedLocation(row: ChannelRow | null | undefined): number | null {
    const value = Number.parseInt(String(row?.Location ?? "").trim(), 10);
    return Number.isInteger(value) ? value : null;
  }

  // Give every row a memory slot without disturbing the slots rows already
  // hold. A Location is data, not a row index: it says which memory the
  // channel occupies, and a codeplug read from a radio is routinely sparse
  // (the UV-5R test image fills 37 of its 128 slots, at 0-1, 25-31, 50-66,
  // 80-86 and 124-127). Renumbering to the array index used to move every
  // channel on any edit, which uploads then wrote to the wrong memories.
  // Rows keep any in-bounds Location no earlier row has claimed; the rest —
  // blank inserts, pasted rows past the end, imported rows colliding with
  // what is already loaded — take the lowest free slot.
  function assignFreeLocations() {
    if (!state.currentHeaders.includes("Location")) {
      return;
    }
    const { lo, hi } = locationBounds();
    const claimed = new Set<number>();
    const needsSlot: ChannelRow[] = [];
    for (const row of state.currentRows) {
      const location = parsedLocation(row);
      if (location === null || location < lo || location > hi || claimed.has(location)) {
        needsSlot.push(row);
        continue;
      }
      claimed.add(location);
    }
    let next = lo;
    const relocated: ChannelRow[] = [];
    for (const row of needsSlot) {
      while (claimed.has(next)) {
        next += 1;
      }
      // A full codeplug leaves the surplus rows without a slot. Blanking is
      // what keeps that visible: the upload preflight flags an empty Location
      // rather than the runtime rejecting an out-of-bounds one mid-transfer.
      const location = next > hi ? "" : String(next);
      if (row.Location !== location) {
        relocated.push(row);
      }
      row.Location = location;
      claimed.add(next);
    }
    rowsRewritten(relocated);
  }

  // The grid is a view of the radio's memories, so its order is the radio's
  // order: row N is whatever sits in the Nth occupied memory. Before the
  // Location fix that held for free, because Location *was* the row index.
  // Now that a channel keeps its own slot, an inserted row can be handed
  // memory 11 while sitting at the end of the array, so the ordering has to
  // be restored explicitly.
  function sortRowsByLocation() {
    if (!state.currentHeaders.includes("Location")) {
      return;
    }
    const keyed = state.currentRows.map((row, index) => ({
      row,
      index,
      location: parsedLocation(row),
    }));
    keyed.sort((a, b) => {
      // A row with no usable Location has no place in memory order; it sorts
      // last, keeping the order it arrived in, and the upload preflight is
      // what tells the user about it.
      if (a.location === null || b.location === null) {
        if (a.location === b.location) {
          return a.index - b.index;
        }
        return a.location === null ? 1 : -1;
      }
      return a.location - b.location || a.index - b.index;
    });
    state.currentRows = keyed.map((entry) => entry.row);
  }

  // The call every *editing* operation makes after mutating state.currentRows:
  // give slots to rows that need one, then put the list back in memory order.
  // Loading is different and calls sortRowsByLocation() alone — a file's own
  // Locations are the user's data, and a duplicate or out-of-bounds one is for
  // the upload preflight to report, not for this to silently reassign.
  function reconcileLocations() {
    assignFreeLocations();
    sortRowsByLocation();
  }

  // Row operations know which row objects they touched, not where those rows
  // end up once the list is reordered. Resolve identity to position here.
  function selectRowsByIdentity(rows: readonly ChannelRow[]): number[] {
    const positionOf = new Map(state.currentRows.map((row, index) => [row, index]));
    const indexes = rows
      .map((row) => positionOf.get(row))
      .filter((index) => index !== undefined);
    selectedRowIndexes = new Set(indexes);
    selectionAnchorIndex = indexes.length > 0 ? Math.min(...indexes) : null;
    return indexes;
  }

  function createBlankChannelRow(): ChannelRow {
    const row: ChannelRow = {};
    for (const column of state.currentHeaders) {
      row[column] = defaultValueForColumn(column);
    }
    return row;
  }

  function rowVersion(row: ChannelRow): number {
    return rowVersions.get(row) ?? 0;
  }

  // Record a write to a row, which makes any answer still in flight for it
  // stale.
  function bumpRowVersion(row: ChannelRow): number {
    const version = rowVersion(row) + 1;
    rowVersions.set(row, version);
    return version;
  }

  // What to send the runtime for a row: the row as last confirmed -- each
  // pending column back at the value it held before its edit -- and every
  // pending edit, so one answer covers them all however many were made while
  // an earlier one was in flight.
  function editRequestFor(row: ChannelRow, extra: readonly RowEdit[] = []): RowEditRequest {
    const confirmed: ChannelRow = { ...row };
    const edits: RowEdit[] = [];
    for (const [column, { edit, base }] of pendingEdits.get(row) ?? []) {
      confirmed[column] = base;
      edits.push(edit);
    }
    return { row: confirmed, edits: [...edits, ...extra] };
  }

  // Record that rows were changed outside the check path: a move or a slot
  // assignment gave them another Location, an extras editor rewrote their
  // sidecar. The driver's findings depend on all
  // of that, so an answer in flight for one of these rows describes a row
  // that no longer exists and its version moves on. A row with edits still
  // pending, or with a check in flight, is checked again as it now stands --
  // otherwise it would stay pending, or lose findings the dropped answer
  // carried.
  /**
   * @param rows The rows that were rewritten.
   */
  function rowsRewritten(rows: Iterable<ChannelRow>): void {
    const recheck: ChannelRow[] = [];
    for (const row of new Set(rows)) {
      bumpRowVersion(row);
      if ((pendingEdits.get(row)?.size ?? 0) > 0 || (checksInFlight.get(row) ?? 0) > 0) {
        recheck.push(row);
      }
    }
    void checkRows(recheck);
  }

  // One normalize_and_validate_rows call for the session a handle names, or
  // for no radio.
  async function runRowCheck(handle: RadioSessionHandle | null, requests: RowEditRequest[]) {
    const sessionId = await ctx.session.idOf(handle);
    return requireRuntimeApi(state).normalizeAndValidateRows({ sessionId, rows: requests });
  }

  // Take the runtime's answer for one row: the values its edits stored, and
  // what the driver said about the row, which replaces whatever was said
  // before -- except about Location, whose duplicate check needs every row
  // and is the upload preflight's alone.
  function applyRowResult(row: ChannelRow, result: RowEditResult | undefined): void {
    for (const cell of result?.cells ?? []) {
      row[cell.column] = cell.value;
    }
    pendingEdits.delete(row);
    settleUndoRecords(row, rowVersion(row), result);
    const rowIdx = state.currentRows.indexOf(row);
    if (rowIdx < 0 || !result) {
      return;
    }
    const channel = row.Location ?? rowIdx;
    for (const column of [...state.currentHeaders, EXTRA_COLUMN]) {
      if (column !== "Location") {
        invalidCellKeys.delete(invalidCellKey(rowIdx, column));
        cellNotes.delete(invalidCellKey(rowIdx, column));
      }
    }
    // A column edited twice in one request -- a pending edit the bulk editor
    // overwrites (editRequestFor) -- has two verdicts. As with its value, the
    // last is the one on what the cell now holds.
    const notes = new Map(result.cells.map((cell) => [cell.column, cell.note]));
    for (const [column, note] of notes) {
      if (note) {
        cellNotes.set(invalidCellKey(rowIdx, column), note);
        log.logDebug(`ROW CHECK channel=${channel} column=${column}: ${note}`);
      }
    }
    for (const warning of result.warnings) {
      if (warning.column) {
        cellNotes.set(invalidCellKey(rowIdx, warning.column), warning.message);
      }
      log.logDebug(`ROW CHECK WARNING channel=${channel} column=${warning.column || "?"}: ${warning.message}`);
    }
    for (const issue of result.issues) {
      if (issue.column) {
        invalidCellKeys.add(invalidCellKey(rowIdx, issue.column));
        cellNotes.set(invalidCellKey(rowIdx, issue.column), issue.message);
      }
      log.logDebug(`ROW CHECK INVALID channel=${channel} column=${issue.column || "?"}: ${issue.message}`);
    }
  }

  // A check for these rows has answered, or failed.
  function settleInFlight(rows: readonly ChannelRow[]): void {
    for (const row of rows) {
      checksInFlight.set(row, Math.max(0, (checksInFlight.get(row) ?? 1) - 1));
    }
  }

  // Put a failed row check in Debug Output in full -- for a runtime failure
  // errorDetails() is the Python traceback, not the one-line message -- and
  // say so in the status line, which stays short.
  function reportRowCheckFailure(error: unknown): void {
    log.logError(`ROW CHECK ERROR\n${errorDetails(error)}`);
    log.setStatus("Channel values could not be checked (see Debug Output).");
  }

  // Send rows to the runtime and apply each answer that is still current.
  // One call for the whole batch. An answer for a session that is no longer
  // state.radioSession is dropped, and the rows still waiting on it are sent
  // again for the radio now selected, so a radio change never leaves a cell
  // pending or normalized by the wrong driver. A failed call is reported with
  // its traceback and settles the cells it was for: each keeps the value as
  // typed, is no longer pending, and says on hover that it was not checked,
  // so the upload preflight is what will judge it.
  function checkRows(rows: readonly ChannelRow[]): Promise<void> {
    if (rows.length === 0) {
      return Promise.resolve();
    }
    const run = runRowChecks(rows);
    runningChecks.add(run);
    const settle = () => {
      runningChecks.delete(run);
    };
    run.then(settle, settle);
    return run;
  }

  // checkRows() without the bookkeeping that lets rowChecksSettled() wait on it.
  async function runRowChecks(rows: readonly ChannelRow[]): Promise<void> {
    const handle = state.radioSession;
    const versions = rows.map(rowVersion);
    const stillWaiting = () => rows.filter((row, index) => rowVersion(row) === versions[index]);
    for (const row of rows) {
      checksInFlight.set(row, (checksInFlight.get(row) ?? 0) + 1);
    }
    let response: Awaited<ReturnType<typeof runRowCheck>> | null = null;
    try {
      response = await runRowCheck(handle, rows.map((row) => editRequestFor(row)));
    } catch (error) {
      settleInFlight(rows);
      if (state.radioSession !== handle) {
        return checkRows(stillWaiting());
      }
      reportRowCheckFailure(error);
      for (const row of stillWaiting()) {
        const rowIdx = state.currentRows.indexOf(row);
        for (const column of pendingEdits.get(row)?.keys() ?? []) {
          if (rowIdx >= 0) {
            cellNotes.set(invalidCellKey(rowIdx, column), UNCHECKED_NOTE);
          }
        }
        pendingEdits.delete(row);
      }
      renderRowWindow();
      return;
    }
    settleInFlight(rows);
    if (state.radioSession !== handle) {
      return checkRows(stillWaiting());
    }
    rows.forEach((row, index) => {
      if (rowVersion(row) === versions[index]) {
        applyRowResult(row, response?.rows?.[index]);
      }
    });
    renderRowWindow();
  }

  // Resolves once no row check is in flight, so no cell is pending: every
  // value in the grid is the one the runtime stored. A check started while
  // waiting is waited for too.
  async function rowChecksSettled(): Promise<void> {
    while (runningChecks.size > 0) {
      await Promise.allSettled([...runningChecks]);
    }
  }

  // Write edits into rows at once, as typed, and have the runtime check them.
  // Each row shows its typed values marked pending until its answer arrives.
  // base gives the value a column held before the edit, for a caller that has
  // already written the typed value into the row (paste builds its rows that
  // way); otherwise the row's current value is it.
  /**
   * @param requests Each row with the edits to apply to it, in order.
   */
  function submitRowEdits(
    requests: ReadonlyArray<{ row: ChannelRow; edits: readonly RowEdit[]; base?: ChannelRow }>,
  ): Promise<void> {
    for (const { row, edits, base } of requests) {
      const pending = pendingEdits.get(row) ?? new Map<string, { edit: RowEdit; base: unknown }>();
      for (const edit of edits) {
        const previous = pending.has(edit.column)
          ? pending.get(edit.column)?.base
          : (base && Object.hasOwn(base, edit.column) ? base[edit.column] : row[edit.column]);
        // Delete first so the column moves to the end: edits apply in the
        // order they were made.
        pending.delete(edit.column);
        pending.set(edit.column, { edit, base: previous });
        row[edit.column] = edit.value;
      }
      if (pending.size > 0) {
        pendingEdits.set(row, pending);
      }
      bumpRowVersion(row);
    }
    renderRowWindow();
    return checkRows(requests.map(({ row }) => row));
  }

  // Check edits without writing them, for a caller that must know every value
  // is acceptable before it changes anything (the bulk editor). One call.
  // Resolves to null when the call failed; otherwise to the answers and an
  // apply() that writes them -- refusing, and returning false, if any row was
  // written or the radio changed since.
  /**
   * @param requests Each row with the edits it would take, in order.
   */
  async function previewRowEdits(
    requests: ReadonlyArray<{ row: ChannelRow; edits: readonly RowEdit[] }>,
  ): Promise<{ results: RowEditResult[]; apply: () => boolean } | null> {
    const handle = state.radioSession;
    const rows = requests.map(({ row }) => row);
    const versions = rows.map(rowVersion);
    let response: Awaited<ReturnType<typeof runRowCheck>>;
    try {
      response = await runRowCheck(handle, requests.map(({ row, edits }) => editRequestFor(row, edits)));
    } catch (error) {
      reportRowCheckFailure(error);
      return null;
    }
    const results = rows.map((_row, index) => response?.rows?.[index] ?? { cells: [], issues: [], warnings: [] });
    return {
      results,
      apply() {
        if (state.radioSession !== handle || rows.some((row, index) => rowVersion(row) !== versions[index])) {
          return false;
        }
        rows.forEach((row, index) => {
          bumpRowVersion(row);
          applyRowResult(row, results[index]);
        });
        return true;
      },
    };
  }

  // Run a row builder (web/js/repeater-rows.ts, web/js/datasources.ts) against
  // the runtime's rules. A builder decides as it writes -- a repeater whose access
  // tone the radio cannot send is left out, a tone mode is committed only once
  // its tone was taken -- so it needs each write's verdict on the spot, and
  // those come from Python. So the builder is run, writes it has no verdict
  // for are taken as typed and sent in one call per round, and it is run again
  // with the answers, until a run asks for nothing new. A builder is a pure
  // function of its input and these hooks, so a rerun builds afresh; most
  // imports settle after one call, and a branch a rejection opened takes one
  // more. Verdicts are only good for the radio they came from: an answer that
  // arrives after the selection moved on is dropped with every verdict
  // gathered so far, and the builder starts over against the radio now
  // selected -- as a pending cell edit is sent again (checkRows).
  /**
   * @param build The builder, given the grid's row hooks.
   * @returns Whatever the last run of build returned.
   */
  async function buildRows<T>(build: (hooks: RowBuilderHooks) => T): Promise<T> {
    // Verdict per (column, value, previous): what the row held decides what a
    // rejected write leaves behind.
    const verdicts = new Map<string, { value: string; accepted: boolean }>();
    const verdictKey = (column: string, value: string, previous: unknown) =>
      JSON.stringify([column, value, previous === undefined ? null : String(previous)]);
    let handle = state.radioSession;
    for (let round = 0; ; round += 1) {
      // Per row the builder created this run: the blank row it started from
      // and every write it made, in order, so the runtime replays them with
      // the same fallbacks.
      const writes = new Map<ChannelRow, { base: ChannelRow; edits: RowEdit[]; missed: boolean }>();
      const hooks: RowBuilderHooks = {
        createBlankRow() {
          const row = createBlankChannelRow();
          writes.set(row, { base: { ...row }, edits: [], missed: false });
          return row;
        },
        setRowValue(row, column, value) {
          if (!state.currentHeaders.includes(column)) {
            return false;
          }
          const text = String(value ?? "");
          let record = writes.get(row);
          if (!record) {
            record = { base: { ...row }, edits: [], missed: false };
            writes.set(row, record);
          }
          record.edits.push({ column, value: text, allowReadOnly: true });
          const known = verdicts.get(verdictKey(column, text, row[column]));
          if (known) {
            row[column] = known.value;
            return known.accepted;
          }
          record.missed = true;
          row[column] = text;
          return true;
        },
        findEnumOption,
        powerOptions: () => (state.currentHeaders.includes("Power")
          ? powerOptionsOf(state.radioMetadata.columns?.Power)
          : []),
      };
      const built = build(hooks);
      const asked = [...writes.values()].filter((record) => record.missed);
      if (asked.length === 0) {
        return built;
      }
      if (round >= MAX_BUILD_ROUNDS) {
        throw new Error(`Row builder did not settle after ${MAX_BUILD_ROUNDS} runtime checks`);
      }
      let response: Awaited<ReturnType<typeof runRowCheck>>;
      try {
        response = await runRowCheck(handle, asked.map(({ base, edits }) => ({ row: base, edits })));
      } catch (error) {
        // A handle closed under the call fails in idOf(); that is the same
        // radio change as a stale answer, not a failed check.
        if (!ctx.session.isCurrent(handle)) {
          verdicts.clear();
          handle = state.radioSession;
          continue;
        }
        throw error;
      }
      if (!ctx.session.isCurrent(handle)) {
        verdicts.clear();
        handle = state.radioSession;
        continue;
      }
      asked.forEach(({ base, edits }, index) => {
        const current: ChannelRow = { ...base };
        (response?.rows?.[index]?.cells ?? []).forEach((cell, editIndex) => {
          const edit = edits[editIndex];
          if (!edit) {
            return;
          }
          verdicts.set(verdictKey(edit.column, edit.value, current[edit.column]), {
            value: cell.value,
            accepted: cell.accepted,
          });
          current[edit.column] = cell.value;
        });
      });
    }
  }

  // Resolve a caller's ranked list of choices against the column's own option
  // list, returning the first one the driver offers (or "" when it offers
  // none). The ranking is the point: a repeater builder asks for
  // ["FM", "NFM", "FMN"] and takes whichever spelling this driver uses.
  function findEnumOption(column: string, choices: readonly string[], caseInsensitive = false): string {
    if (!state.currentHeaders.includes(column)) {
      return "";
    }
    const meta = state.radioMetadata.columns?.[column];
    // A column with no driver metadata behind it is unconstrained, not
    // unsupported. Until a radio is selected the grid runs on the startup
    // schema (loadEmptySchema in web/js/ui/codeplug-io.ts), which seeds
    // CHIRP's generic CSV headers with no columns behind them, and the
    // runtime checks a write then against the permissive default schema. This
    // has to agree with it: reading the absent option list as "the radio refuses
    // this" made every repeater builder skip every record it was given, so a
    // directory query fetched hundreds of repeaters and inserted none, blaming
    // a selected radio that did not exist.
    if (!meta) {
      return String(choices[0] ?? "");
    }
    const options = Array.isArray(meta.options) ? meta.options.map(String) : [];
    if (caseInsensitive) {
      const normalized = new Map(options.map((option) => [option.toLowerCase(), option]));
      for (const choice of choices) {
        const match = normalized.get(String(choice || "").toLowerCase());
        if (match) {
          return match;
        }
      }
      return "";
    }
    for (const choice of choices) {
      if (options.includes(choice)) {
        return choice;
      }
    }
    return "";
  }


  // Move each Power the newly selected driver does not advertise onto its
  // closest level, and report how many rows that touched once the runtime has
  // answered for them.
  //
  // Power is the one column whose vocabulary is private to a driver: "High",
  // "Hi", "L3" and "0.1W" all name the same kind of thing in different words,
  // while Mode "FM" and Tone "TSQL" come from lists CHIRP shares across every
  // radio. So a Power carried over from another schema -- a channel built
  // before a radio was selected, or under a different driver -- is not a value
  // the new driver disagrees with, it is a word it does not speak, and the
  // upload preflight rejects the whole row for it ("Power '0.1W' is not
  // supported by this radio"). What it meant is a wattage: the schema the row
  // was built under says what its label stood for (optionWatts), and a watt
  // figure says so itself. The runtime turns that into the new radio's closest
  // level, as CHIRP's import between radios does, or clears it -- "no level
  // chosen", the driver's own default -- when nothing gives a wattage
  // (_closest_power_outcome in web/python/webchirp_bridge/row_validation.py).
  // A label the new driver does offer is kept as it is.
  /**
   * @param previous The schema the rows were built under, which the new one
   *   is replacing.
   */
  async function adoptPowerLevels(previous: RadioMetadata | null | undefined): Promise<number> {
    // Another radio: the recorded rows were written to the last one's rules.
    resetUndoHistory();
    if (!state.currentHeaders.includes("Power")) {
      return 0;
    }
    const options = state.radioMetadata.columns?.Power?.options;
    // No option list is a driver that has published nothing about power, so
    // there is nothing to measure a row against.
    if (!Array.isArray(options) || options.length === 0) {
      return 0;
    }
    const spoken = new Set(options.map(String));
    const watts = previous?.columns?.Power?.optionWatts ?? {};
    const requests: Array<{ row: ChannelRow; edits: RowEdit[] }> = [];
    for (const row of state.currentRows) {
      const value = String(row.Power ?? "");
      if (value !== "" && !spoken.has(value)) {
        requests.push({ row, edits: [{ column: "Power", value: watts[value] ?? value, closestPower: true }] });
      }
    }
    if (requests.length === 0) {
      return 0;
    }
    // Said out loud, because it edits rows the user can see; each channel's
    // own line follows as its answer lands.
    log.logDebug(
      `RADIO POWER ${requests.length} channel(s) carry a level this radio does not publish: `
      + "moving each to its closest level.",
    );
    await submitRowEdits(requests);
    return requests.length;
  }

  // A row counts as a real channel when it has a usable frequency or a name;
  // blank inserted rows should not trigger the data-loss prompt.
  function hasRealChannels() {
    return state.currentRows.some((row) => {
      const frequency = Number.parseFloat(String(row?.Frequency ?? ""));
      if (Number.isFinite(frequency) && frequency > 0) {
        return true;
      }
      return String(row?.Name ?? "").trim() !== "";
    });
  }

  // The memory a selection asks new channels to start from: the first
  // selected channel's own, or null with nothing selected (or no usable
  // Location on it), when they take the lowest free memories as before.
  function selectedStartMemory(): number | null {
    const [first] = sortedSelectedRowIndexes();
    return first === undefined || !state.currentHeaders.includes("Location")
      ? null
      : parsedLocation(state.currentRows[first]);
  }

  // Put a block of new channels on consecutive memories from `start`,
  // replacing whatever channel each one lands on: Paste, the band plans and
  // the repeater imports all write this way. When that would overwrite a
  // channel with something in it (a frequency or a name; a blank channel or
  // an untouched claim is no loss), the user is asked first, and declining
  // changes nothing and returns false. beforeWrite runs once the block is
  // going in and before anything changes, which is where the caller records
  // the undo step. Channels past the last memory keep no Location, for
  // reconcileLocations() to place in the lowest free ones.
  function placeBlockFrom(
    rows: readonly ChannelRow[],
    start: number,
    what: string,
    beforeWrite: () => void,
  ): boolean {
    const { hi } = locationBounds();
    const rowByLocation = new Map<number, ChannelRow>();
    for (const row of state.currentRows) {
      const location = parsedLocation(row);
      if (location !== null) {
        rowByLocation.set(location, row);
      }
    }
    const targetLocations = rows.map((_row, offset) => {
      const location = start + offset;
      return location <= hi ? location : null;
    });
    const overwriteLocations: string[] = [];
    for (const location of targetLocations) {
      const target = location === null ? undefined : rowByLocation.get(location);
      if (target && rowLooksNonEmpty(target)) {
        overwriteLocations.push(String(location));
      }
    }
    if (overwriteLocations.length > 0) {
      const summary =
        overwriteLocations.length === 1
          ? `channel ${overwriteLocations[0]}`
          : overwriteLocations.length > 10
            ? `${overwriteLocations.length} existing channels`
            : `channels ${overwriteLocations.join(", ")}`;
      if (!window.confirm(`${what} will overwrite ${summary}. Continue?`)) {
        return false;
      }
    }
    beforeWrite();
    rows.forEach((row, offset) => {
      const location = targetLocations[offset];
      if (location === null) {
        row.Location = "";
        state.currentRows.push(row);
        return;
      }
      // The new channel takes the memory it lands on rather than any it came
      // with: pasting between codeplugs must not drag the source's numbering
      // across.
      row.Location = String(location);
      const target = rowByLocation.get(location);
      const at = target ? state.currentRows.indexOf(target) : -1;
      if (at >= 0) {
        state.currentRows[at] = row;
      } else {
        state.currentRows.push(row);
      }
    });
    return true;
  }

  // Give Insert's new channel the first memory from `start` up that no
  // channel holds -- an untouched claim stands for an empty memory, so it
  // counts as free and is replaced -- or no Location when none is left, for
  // reconcileLocations() to place. Returns the claims replaced; the caller
  // removes them.
  function placeRowsFrom(rows: readonly ChannelRow[], start: number): Set<ChannelRow> {
    const { lo, hi } = locationBounds();
    const held = new Map<number, ChannelRow>();
    for (const row of state.currentRows) {
      const location = parsedLocation(row);
      if (location !== null) {
        held.set(location, row);
      }
    }
    const replaced = new Set<ChannelRow>();
    const isFree = (location: number) => {
      const holder = held.get(location);
      return !holder || (!replaced.has(holder) && isUntouchedClaim(holder));
    };
    let next = Math.max(start, lo);
    for (const row of rows) {
      while (next <= hi && !isFree(next)) {
        next += 1;
      }
      if (next > hi) {
        row.Location = "";
        continue;
      }
      const holder = held.get(next);
      if (holder) {
        replaced.add(holder);
      }
      row.Location = String(next);
      next += 1;
    }
    return replaced;
  }

  // How many channels the radio holds when there is no room for another, or
  // null while there is. Each row needs one memory, including a row still
  // waiting for its own, which reconcileLocations() serves before a new one;
  // an untouched claim stands for an empty memory, so it takes none.
  function fullCodeplugCapacity(): number | null {
    const { lo, hi } = locationBounds();
    const capacity = hi - lo + 1;
    const rows = state.currentRows.filter((row) => !isUntouchedClaim(row)).length;
    return rows >= capacity ? capacity : null;
  }

  function insertNewChannelRow() {
    if (!state.currentHeaders.length) {
      log.setStatus("No channel schema loaded yet.");
      return;
    }
    const capacity = fullCodeplugCapacity();
    if (capacity !== null) {
      // A notice, not a status line: the grid does not change, and the panel
      // a status goes to is collapsed by default.
      log.reportActionRejected("Insert channel", new Error(
        `No free memory: this radio holds ${capacity} channel(s). Remove one before inserting another.`,
      ));
      return;
    }

    // With a channel selected the new one takes the first free memory from
    // the selected channel's on; with none, the lowest free memory. Either
    // way it then sorts into place by that memory.
    recordUndoStep("Insert channel");
    const inserted = createBlankChannelRow();
    const start = selectedStartMemory();
    if (start !== null) {
      const replaced = placeRowsFrom([inserted], start);
      if (replaced.size > 0) {
        state.currentRows = state.currentRows.filter((row) => !replaced.has(row));
      }
    }
    state.currentRows.push(inserted);
    reconcileLocations();
    clearInvalidHighlights();

    selectRowsByIdentity([inserted]);
    render();
    log.setStatus(`Inserted new channel at memory ${inserted.Location}.`);
  }

  function insertRowsAtSelectionOrEnd(rowsToInsert: ChannelRow[], label: string): boolean {
    if (!state.currentHeaders.length) {
      log.setStatus("No channel schema loaded yet.");
      return false;
    }
    if (!Array.isArray(rowsToInsert) || rowsToInsert.length === 0) {
      log.setStatus(`No ${label} entries to insert.`);
      return false;
    }
    // On consecutive memories from the selected channel's, overwriting what
    // is there (after asking, when that is a channel with something in it);
    // with nothing selected, in the lowest free memories, as
    // reconcileLocations() assigns them.
    const undoLabel = `Add ${rowsToInsert.length} ${label} channel(s)`;
    const start = selectedStartMemory();
    if (start !== null) {
      if (!placeBlockFrom(rowsToInsert, start, `The ${label} channels`, () => recordUndoStep(undoLabel))) {
        log.setStatus(`Adding ${label} channels cancelled.`);
        return false;
      }
    } else {
      recordUndoStep(undoLabel);
      state.currentRows.push(...rowsToInsert);
    }
    // Every bulk insert lands here — repeater queries, RSGB queries, band-plan
    // presets — and each one makes the codeplug no longer purely whatever it
    // was read from. Reporting an upload of that as "radio" would answer the
    // provenance question wrongly on exactly the path it exists for.
    state.codeplugSource = "mixed";
    reconcileLocations();
    clearInvalidHighlights();

    selectRowsByIdentity(rowsToInsert);
    render();
    const firstLocation = rowsToInsert[0]?.Location;
    log.setStatus(
      firstLocation
        ? `Inserted ${rowsToInsert.length} ${label} channel(s) from memory ${firstLocation}.`
        : `Inserted ${rowsToInsert.length} ${label} channel(s).`,
    );
    // The builder already applied the column rules; now that the rows have
    // memories, one call has the driver judge them where they landed.
    void checkRows(rowsToInsert);
    return true;
  }

  // Remove exactly these row objects. Identity-based so a removal captured
  // before an await (Cut's clipboard write) deletes the rows that were
  // serialized even if the selection or row order changed while it was
  // pending. Returns how many rows were actually removed.
  function removeChannelRows(rowsToRemove: Iterable<ChannelRow>): number {
    const identity = new Set(rowsToRemove);
    const toRemove = state.currentRows.filter((row) => identity.has(row)).length;
    if (toRemove > 0) {
      recordUndoStep(`Remove ${toRemove} channel(s)`);
    }
    const firstIndex = state.currentRows.findIndex((row) => identity.has(row));
    const before = state.currentRows.length;
    state.currentRows = state.currentRows.filter((row) => !identity.has(row));
    const removed = before - state.currentRows.length;
    if (removed === 0) {
      return 0;
    }
    // No reassignment: removing a channel frees its memory and leaves every
    // surviving channel where it was.
    clearInvalidHighlights();

    resetRowSelection();
    if (state.currentRows.length > 0) {
      const nextIndex = Math.min(firstIndex, state.currentRows.length - 1);
      selectedRowIndexes = new Set([nextIndex]);
      selectionAnchorIndex = nextIndex;
    }
    render();
    return removed;
  }

  // Desktop CHIRP refuses to delete or cut a memory whose driver lists
  // "empty" as immutable -- fixed GMRS/FRS/MURS or call channels
  // (delete_memory_at and cb_copy_getdata in chirp/chirp/wxui/memedit.py) --
  // and an upload that omits one keeps it on the radio, so deleting its row
  // here would silently not happen. The runtime lists those slots on the
  // Location column (_column_metadata_for_session). Refuses the whole removal,
  // as a cut does there, and returns whether it did.
  function refuseUndeletableRemoval(rows: readonly ChannelRow[], verb: string): boolean {
    const undeletable = new Set(state.radioMetadata.columns.Location?.undeletable ?? []);
    // parsedLocation, not Number(): a surplus row's blank Location is no
    // memory at all, where Number("") would read it as memory 0.
    const locked = rows
      .map(parsedLocation)
      .filter((location): location is number => location !== null && undeletable.has(location));
    if (locked.length === 0) {
      return false;
    }
    const named = locked.length === 1
      ? `Channel ${locked[0]}`
      : `Channels ${locked.slice(0, 3).join(", ")}${locked.length > 3 ? ` and ${locked.length - 3} more` : ""}`;
    log.setStatus(`${named} cannot be deleted on this radio; nothing was ${verb}.`);
    log.logDebug(`CHANNEL DELETE refused: the driver does not allow erasing channel(s) ${locked.join(", ")}`);
    return true;
  }

  function removeSelectedChannelRows() {
    const selectedIndexes = sortedSelectedRowIndexes();
    if (selectedIndexes.length === 0) {
      log.setStatus("Select one or more channels to remove.");
      return;
    }
    const rows = selectedIndexes.map((idx) => state.currentRows[idx]);
    if (refuseUndeletableRemoval(rows, "removed")) {
      return;
    }
    const removed = removeChannelRows(rows);
    log.setStatus(`Removed ${removed} selected channel(s).`);
  }

  // Move each selected row by one position, preserving relative order and
  // clamping at the edges. The memory slots stay where they are and the
  // channels rotate through them, so moving a channel up swaps its memory
  // with its neighbour's instead of renumbering the whole codeplug. That
  // keeps the set of occupied memories — and so a sparse layout — intact.
  function moveSelectedChannelRows(direction: number): void {
    const selectedIndexes = sortedSelectedRowIndexes();
    if (selectedIndexes.length === 0) {
      log.setStatus("Select one or more channels to move.");
      return;
    }
    const { order, selected, moved } = computeMovedRowOrder(
      state.currentRows.length,
      selectedIndexes,
      direction,
    );
    if (!moved) {
      log.setStatus(
        direction < 0
          ? "Selected channels are already at the top."
          : "Selected channels are already at the bottom.",
      );
      return;
    }
    recordUndoStep(`Move ${selectedIndexes.length} channel(s) ${direction < 0 ? "up" : "down"}`);
    const locationsByPosition = state.currentRows.map((row) => row.Location);
    const movedRows = selectedIndexes.map((idx) => state.currentRows[idx]);
    state.currentRows = order.map((idx) => state.currentRows[idx]);
    if (state.currentHeaders.includes("Location")) {
      const relocated: ChannelRow[] = [];
      state.currentRows.forEach((row, idx) => {
        if (row.Location !== locationsByPosition[idx]) {
          relocated.push(row);
        }
        row.Location = locationsByPosition[idx];
      });
      rowsRewritten(relocated);
    }
    // Slots were reassigned along the already-ascending positions, so the
    // list is still in memory order and this sort is a no-op — it runs so the
    // invariant holds from one place rather than by argument.
    reconcileLocations();
    clearInvalidHighlights();

    const movedIndexes = selectRowsByIdentity(movedRows);
    // Shift-click extends from the edge the selection travelled towards.
    if (movedIndexes.length > 0) {
      selectionAnchorIndex =
        direction < 0 ? Math.min(...movedIndexes) : Math.max(...movedIndexes);
    }
    render();
    log.setStatus(`Moved ${selected.length} channel(s) ${direction < 0 ? "up" : "down"}.`);
  }

  function hasDomTextSelection() {
    const selection = window.getSelection();
    return Boolean(selection && !selection.isCollapsed && String(selection).trim() !== "");
  }

  // Channel clipboard/reorder shortcuts only apply in the channel view, with
  // no modal open and no cell editor (or other field) focused. Copy/cut also
  // defer to a regular DOM text selection (e.g. copying Debug Output text).
  function channelShortcutsActive(
    event: Event,
    { respectTextSelection = false }: { respectTextSelection?: boolean } = {},
  ): boolean {
    if (state.currentEditorView !== "channels") {
      return false;
    }
    if (actions.isAnyModalOpen()) {
      return false;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("input, select, textarea, [contenteditable='true'], [contenteditable='']")
    ) {
      return false;
    }
    if (respectTextSelection && hasDomTextSelection()) {
      return false;
    }
    return true;
  }

  // Serialize the explicitly selected rows (never the select-nothing-means-
  // all-rows fallback: cut would otherwise silently delete every channel).
  // A cut is refused here, before anything reaches the clipboard, when it
  // would remove a channel the radio cannot delete.
  function selectedChannelTsv(
    actionLabel: string,
    remove: boolean,
  ): { tsv: string; count: number; rows: ChannelRow[] } | null {
    const selectedIndexes = sortedSelectedRowIndexes();
    if (selectedIndexes.length === 0) {
      log.setStatus(`Select one or more channels to ${actionLabel}.`);
      return null;
    }
    const rows = selectedIndexes.map((idx) => state.currentRows[idx]);
    if (remove && refuseUndeletableRemoval(rows, "cut")) {
      return null;
    }
    return {
      tsv: serializeRowsToTsv(rows),
      count: rows.length,
      rows,
    };
  }

  function copySelectedChannels(event: ClipboardEvent): void {
    const payload = selectedChannelTsv("copy", false);
    // A copy event always carries its clipboard; null only for a synthetic one.
    if (!payload || !event.clipboardData) {
      return;
    }
    event.clipboardData.setData("text/plain", payload.tsv);
    event.preventDefault();
    log.setStatus(`Copied ${payload.count} channel(s) to clipboard.`);
  }

  function cutSelectedChannels(event: ClipboardEvent): void {
    const payload = selectedChannelTsv("cut", true);
    if (!payload || !event.clipboardData) {
      return;
    }
    event.clipboardData.setData("text/plain", payload.tsv);
    event.preventDefault();
    const removed = removeChannelRows(payload.rows);
    log.setStatus(`Cut ${removed} channel(s) to clipboard.`);
  }

  async function writeChannelTsvToClipboard(actionLabel: string, remove: boolean): Promise<void> {
    const payload = selectedChannelTsv(actionLabel, remove);
    if (!payload) {
      return;
    }
    if (!navigator.clipboard?.writeText) {
      log.setStatus(`Clipboard write not available; press Ctrl+${remove ? "X" : "C"} / Cmd+${remove ? "X" : "C"} instead.`);
      return;
    }
    try {
      await navigator.clipboard.writeText(payload.tsv);
    } catch (error) {
      log.logError(`CLIPBOARD write failed: ${error}`);
      log.setStatus(`Clipboard write blocked; press Ctrl+${remove ? "X" : "C"} / Cmd+${remove ? "X" : "C"} instead.`);
      return;
    }
    if (remove) {
      // The write may have been parked behind a permission prompt; delete the
      // rows that were serialized, not whatever is selected now -- unless a
      // move meanwhile put one of them on a slot the radio cannot delete.
      if (refuseUndeletableRemoval(payload.rows, "cut")) {
        return;
      }
      const removed = removeChannelRows(payload.rows);
      log.setStatus(`Cut ${removed} channel(s) to clipboard.`);
    } else {
      log.setStatus(`Copied ${payload.count} channel(s) to clipboard.`);
    }
  }

  // Paste-overwrite starting at the first selected row (CHIRP desktop
  // semantics): pasted rows replace existing rows downward, extend the list
  // past the end, and require confirmation when non-empty rows would be
  // overwritten. With no selection, pasted rows append at the end.
  function pasteChannelsFromText(text: string): void {
    if (!state.currentHeaders.length) {
      log.setStatus("No channel schema loaded yet.");
      return;
    }
    if (!looksLikeChannelTsv(text)) {
      log.setStatus("Clipboard does not contain tab-separated channel data.");
      return;
    }
    // Pasted values go into the rows as typed and are recorded as edits, so
    // the whole paste is normalized and checked by the runtime in one call
    // once the rows have their memories (submitRowEdits below). The blank row
    // each one started as is the fallback a rejected value keeps.
    const pastedEdits = new Map<ChannelRow, { base: ChannelRow; edits: RowEdit[] }>();
    const built = buildRowsFromClipboardText(text, {
      createBlankRow() {
        const row = createBlankChannelRow();
        pastedEdits.set(row, { base: { ...row }, edits: [] });
        return row;
      },
      setRowValue(row, column, value) {
        if (!state.currentHeaders.includes(column)) {
          return false;
        }
        const typed = String(value ?? "");
        row[column] = typed;
        pastedEdits.get(row)?.edits.push({ column, value: typed, allowReadOnly: true });
        return true;
      },
    });
    const rows = built?.rows ?? [];
    if (rows.length === 0) {
      log.setStatus("No channels found in pasted text.");
      return;
    }
    // Paste lands on consecutive *memories* from the selected channel's own
    // memory, not on consecutive rows. On a sparse codeplug those differ: the
    // rows below memory 26 might be 124 and 127, and walking rows would fling
    // a pasted block across the radio and clobber distant channels it never
    // named. With nothing selected there is no anchor, so the block goes to
    // the lowest free memories instead.
    const undoLabel = `Paste ${rows.length} channel(s)`;
    const start = selectedStartMemory();
    if (start !== null) {
      if (!placeBlockFrom(rows, start, "Pasted channels", () => recordUndoStep(undoLabel))) {
        log.setStatus("Paste cancelled.");
        return;
      }
    } else {
      recordUndoStep(undoLabel);
      state.currentRows.push(...rows);
    }
    reconcileLocations();
    clearInvalidHighlights();

    selectRowsByIdentity(rows);
    render();
    const firstLocation = rows[0]?.Location;
    log.setStatus(
      firstLocation
        ? `Pasted ${rows.length} channel(s) from memory ${firstLocation}.`
        : `Pasted ${rows.length} channel(s).`,
    );
    void submitRowEdits(rows.map((row) => ({
      row,
      edits: pastedEdits.get(row)?.edits ?? [],
      base: pastedEdits.get(row)?.base,
    })));
  }

  async function pasteChannelsViaApi() {
    if (!navigator.clipboard?.readText) {
      log.setStatus("Clipboard read not available; press Ctrl+V / Cmd+V in the channel view instead.");
      return;
    }
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch (error) {
      log.logError(`CLIPBOARD read failed: ${error}`);
      log.setStatus("Clipboard read blocked; press Ctrl+V / Cmd+V in the channel view instead.");
      return;
    }
    pasteChannelsFromText(text);
  }

  async function addBandPlanChannels(
    builder: (hooks: RowBuilderHooks) => ChannelRow[],
    label: string,
  ): Promise<void> {
    if (!state.currentHeaders.length) {
      log.setStatus("No channel schema loaded yet.");
      return;
    }
    let rows: ChannelRow[];
    try {
      rows = await buildRows(builder);
    } catch (error) {
      log.reportActionError(`Add ${label} channels`, error);
      return;
    }
    insertRowsAtSelectionOrEnd(rows, label);
    // Which band plan gets used is a rough read on where users are: GMRS, FRS
    // and MURS are US, PMR446 is European.
    trackEvent("preset_channels_added", {
      ...radioEventParams(state.selectedRadio),
      preset: label,
      channel_count: rows.length,
    });
  }

  // A driver's power labels ("Hi", "L3", "Mid1") carry no wattage, so spell the
  // driver's own table out on hover. Column-level, not row-level: valid_power_levels
  // is all the driver publishes, and a driver that reuses a label across bands
  // (vx6's 220MHz list) advertises only one of the two wattages — so this describes
  // the levels the driver offers, not what a given channel transmits.
  function columnLegend(column: string): string {
    const meta: Partial<ColumnMeta> = state.radioMetadata.columns?.[column] || {};
    const watts = meta.optionWatts;
    if (!watts || typeof watts !== "object") {
      return "";
    }
    const entries = (Array.isArray(meta.options) ? meta.options.map(String) : [])
      .filter((option) => watts[option])
      .map((option) => `${option} = ${watts[option]}`);
    return entries.length ? `Driver power levels: ${entries.join(", ")}` : "";
  }

  // Create a table cell editor (input/select) from the CHIRP column metadata.
  // Structure only — kind, options and read-only state depend on the column,
  // never on a row — so the element stays valid for any row until the schema
  // changes. bindCellEditor() is what puts a row's data into it.
  function createCellEditor(column: string): CellEditor {
    const meta: Partial<ColumnMeta> = state.radioMetadata.columns?.[column] || {};
    const readOnly = column === "Location" || meta.editable === false;

    // Grey out read-only cells and explain why; Location is excluded because
    // its button is the row-selection handle, not a disabled editor.
    function markReadOnly<T extends HTMLElement>(editor: T): T {
      if (readOnly && column !== "Location") {
        editor.classList.add("readonly-cell");
        editor.title = `${column} is read-only for this radio.`;
      }
      return editor;
    }
    if (column === "Location") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "channel-location-button";
      return button;
    }
    if (column === EXTRA_COLUMN) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "channel-extra-button";
      button.textContent = "Edit";
      button.title = "Edit this channel's driver-specific settings";
      return button;
    }
    if (meta.kind === "enum" && Array.isArray(meta.options) && meta.options.length > 0) {
      const select = document.createElement("select");
      for (const opt of meta.options.map(String)) {
        const optionEl = document.createElement("option");
        optionEl.value = opt;
        optionEl.textContent = opt;
        select.appendChild(optionEl);
      }
      // How many options came from the driver, so bindCellEditor can tell them
      // apart from one it had to add for an off-list row value.
      select.dataset.driverOptions = String(select.children.length);
      select.disabled = readOnly;
      // Before markReadOnly, which has a more urgent tooltip to show.
      const legend = columnLegend(column);
      if (legend) {
        select.title = legend;
      }
      return markReadOnly(select);
    }

    const input = document.createElement("input");
    input.type = "text";
    // Ask the browser for no width of its own: the column is sized from the
    // value this holds, by field-sizing in web/styles.css. Left at its default
    // the control would claim twenty average characters plus a one-character
    // surcharge whatever the channel holds. Where field-sizing is missing the
    // size attribute is still what governs, so columns there fall back to their
    // header widths rather than to that default.
    input.size = 1;
    input.readOnly = readOnly;
    input.disabled = readOnly;
    if (Number.isFinite(meta.maxLength)) {
      input.maxLength = Number(meta.maxLength);
    }
    return markReadOnly(input);
  }

  function bindCellEditor(editor: CellEditor, row: ChannelRow, column: string): void {
    if (column === EXTRA_COLUMN) {
      // Nothing to bind: the button is identical for every row, and marking
      // the ones carrying stored extras would mark every row a download
      // produced -- the runtime records a value for each of them.
      return;
    }
    const value = String(row[column] ?? "");
    if (editor.tagName === "BUTTON") {
      editor.textContent = value;
      return;
    }
    if (editor.tagName !== "SELECT") {
      editor.value = value;
      boundEditorValues.set(editor, value);
      return;
    }
    // Drop any option added for a previous occupant of this recycled element,
    // so the list a row offers is the driver's plus at most that row's own
    // off-list value — exactly what a freshly built select would show.
    // Only a select is left: its option count is what this trims back.
    const select = editor as HTMLSelectElement;
    const driverOptions = Number(select.dataset.driverOptions);
    if (Number.isInteger(driverOptions) && select.length > driverOptions) {
      select.length = driverOptions;
    }
    editor.value = value;
    if (value !== "" && editor.value !== value) {
      // The stored value is outside this driver's option list (a hand-edited or
      // imported codeplug). Show what is really there rather than silently
      // snapping the cell to some other value.
      const optionEl = document.createElement("option");
      optionEl.value = value;
      optionEl.textContent = value;
      editor.appendChild(optionEl);
      editor.value = value;
    }
  }

  // Build one row's elements. Called only when the window grows or the schema
  // changes — never per render.
  function createRowElement() {
    const tr = document.createElement("tr");
    for (const column of renderedColumns) {
      const td = document.createElement("td");
      td.dataset.column = String(column);
      const editor = createCellEditor(column);
      // The title the editor was built with, for showCellNote to put back,
      // and whether it was built disabled, for an unreadable memory's line to
      // put back when the element moves on to a channel.
      editor.dataset.ownTitle = editor.title;
      editor.dataset.ownDisabled = String(editor.disabled);
      td.appendChild(editor);
      tr.appendChild(td);
    }
    return tr;
  }

  // Point an existing row element at a line of the grid: a channel, or an
  // empty memory. This is the whole per-row cost of a render.
  function bindDisplayEntry(tr: HTMLTableRowElement, position: number): void {
    const entry = displayEntries[position];
    if (entry?.kind === "slot") {
      bindEmptyMemory(tr, entry);
      return;
    }
    if (entry) {
      bindRowElement(tr, entry.rowIdx);
    }
  }

  // An empty memory's line: its number, blank editors, nothing selected,
  // pending or flagged. An unreadable one is locked, with the reason on hover.
  // Its Extra button stays in the DOM, hidden by web/styles.css rather than
  // removed, so the line is as tall as a channel's and the window's row
  // height holds for both.
  function bindEmptyMemory(tr: HTMLTableRowElement, entry: { slot: number; unreadable: boolean }): void {
    delete tr.dataset.rowIdx;
    boundRows.delete(tr);
    boundSlots.set(tr, { slot: entry.slot, generation: codeplugGeneration, session: state.radioSession });
    tr.dataset.slot = String(entry.slot);
    tr.classList.remove("is-selected");
    tr.classList.add("is-empty-memory");
    tr.classList.toggle("is-unreadable-memory", entry.unreadable);
    const blank: ChannelRow = { Location: String(entry.slot) };
    renderedColumns.forEach((column, columnIdx) => {
      const td = tr.children[columnIdx] as HTMLElement;
      td.classList.remove("is-invalid", "is-pending");
      showCellNote(td, entry.unreadable ? UNREADABLE_NOTE : column === "Location" ? EMPTY_MEMORY_HINT : "");
      const editor = td.children[0] as CellEditor;
      editor.disabled = entry.unreadable || editor.dataset.ownDisabled === "true";
      bindCellEditor(editor, blank, column);
    });
    const locationButton = locationButtonIn(tr);
    if (locationButton) {
      locationButton.setAttribute("aria-pressed", "false");
      locationButton.classList.remove("has-callsign");
    }
  }

  // Point an existing row element at a model row: values, selection and
  // invalid-cell classes.
  function bindRowElement(tr: HTMLTableRowElement, rowIdx: number): void {
    const row = state.currentRows[rowIdx];
    if (!row) {
      return;
    }
    tr.dataset.rowIdx = String(rowIdx);
    boundSlots.delete(tr);
    boundRows.set(tr, row);
    if (tr.dataset.slot !== undefined) {
      // The element last showed an empty memory: undo what that changed.
      delete tr.dataset.slot;
      tr.classList.remove("is-empty-memory", "is-unreadable-memory");
      for (const td of Array.from(tr.children)) {
        const editor = td.children[0] as CellEditor;
        editor.disabled = editor.dataset.ownDisabled === "true";
      }
    }
    const isSelected = selectedRowIndexes.has(rowIdx);
    tr.classList.toggle("is-selected", isSelected);
    const pending = pendingEdits.get(row);
    renderedColumns.forEach((column, columnIdx) => {
      const td = tr.children[columnIdx] as HTMLElement;
      const key = invalidCellKey(rowIdx, column);
      td.classList.toggle("is-invalid", invalidCellKeys.has(key));
      // Typed but not yet answered by the runtime: the value shown is what was
      // typed, and may still change (web/styles.css dims it).
      td.classList.toggle("is-pending", Boolean(pending?.has(column)));
      showCellNote(td, cellNotes.get(key) ?? "");
      // Each cell holds the one editor createRowElement() put there.
      bindCellEditor(td.children[0] as CellEditor, row, column);
    });
    const locationButton = locationButtonIn(tr);
    if (locationButton) {
      locationButton.setAttribute("aria-pressed", isSelected ? "true" : "false");
      // Mark the cells the context map (web/js/ui/repeater-map.ts) will look up
      // on hover -- the ones whose channel name is a callsign. Whether the
      // directory actually knows that callsign is only answerable over the
      // network, so this marks what is worth hovering, not what has a map.
      locationButton.classList.toggle("has-callsign", Boolean(callsignFromName(row.Name)));
    }
  }

  function locationButtonIn(tr: HTMLTableRowElement): Element | null {
    if (locationColumnIndex < 0) {
      return null;
    }
    return tr.children[locationColumnIndex]?.children[0] || null;
  }

  function cellElement(rowIdx: number, column: string): Element | null {
    const tr = rowElements[(displayPositionOfRow[rowIdx] ?? -1) - windowStart];
    if (!tr || tr.dataset.rowIdx !== String(rowIdx)) {
      return null;
    }
    const columnIdx = renderedColumns.indexOf(column);
    return columnIdx < 0 ? null : tr.children[columnIdx] || null;
  }

  // The cell a reference names now: a channel's, or an empty memory's. An
  // empty memory that has since become a channel resolves to that channel.
  function cellElementFor(cell: CellReference): Element | null {
    if (cell.slot === undefined) {
      return cellElement(cell.rowIdx, cell.column);
    }
    const position = displayPositionOfSlot.get(cell.slot);
    if (position === undefined) {
      const rowIdx = state.currentRows.findIndex((row) => parsedLocation(row) === cell.slot);
      return rowIdx < 0 ? null : cellElement(rowIdx, cell.column);
    }
    const tr = rowElements[position - windowStart];
    if (!tr || tr.dataset.slot !== String(cell.slot)) {
      return null;
    }
    const columnIdx = renderedColumns.indexOf(cell.column);
    return columnIdx < 0 ? null : tr.children[columnIdx] || null;
  }

  // A spacer row stands in for the rows kept out of the DOM, so the scrollbar
  // and the scroll position match the full channel list.
  type SpacerRow = { tr: HTMLTableRowElement; cell: HTMLTableCellElement };
  function createSpacerRow(): SpacerRow {
    const tr = document.createElement("tr");
    tr.className = "mem-row-spacer";
    tr.setAttribute("aria-hidden", "true");
    const cell = document.createElement("td");
    cell.colSpan = Math.max(1, renderedColumns.length);
    tr.appendChild(cell);
    return { tr, cell };
  }

  function schemaChanged(columns: readonly string[]): boolean {
    return renderedMetadata !== state.radioMetadata
      || columns.length !== renderedColumns.length
      || columns.some((column, idx) => column !== renderedColumns[idx]);
  }

  function renderHeader() {
    dom.tableHead.innerHTML = "";
    const headerRow = document.createElement("tr");
    renderedColumns.forEach((column) => {
      const th = document.createElement("th");
      // Cells carry this already; the header needs it too, because the Extra
      // column is pinned to the right edge from the stylesheet and both halves
      // of the column have to be selectable there.
      th.dataset.column = String(column);
      const label = COLUMN_LABELS.get(column) ?? column;
      th.textContent = label;
      // Mirror the cell treatment: grey + tooltip on headers of columns the
      // selected radio marks read-only (Location stays the selection handle).
      const meta: Partial<ColumnMeta> = state.radioMetadata.columns?.[column] || {};
      const legend = columnLegend(column);
      if (legend) {
        th.title = legend;
      }
      if (column === EXTRA_COLUMN) {
        th.title = "Driver-specific settings this radio keeps per channel";
      }
      if (meta.editable === false && column !== "Location") {
        th.classList.add("readonly-cell");
        th.title = `${column} is read-only for this radio.`;
      }
      // An abbreviated header still has to say which column it is: the full
      // name becomes the cell's accessible name, so a screen reader announces
      // it with every cell in the column, and its tooltip unless a more urgent
      // one above already claimed it.
      if (label !== column) {
        th.setAttribute("aria-label", column);
        if (!th.title) {
          th.title = column;
        }
      }
      headerRow.appendChild(th);
    });
    dom.tableHead.appendChild(headerRow);
  }

  function discardRowElements() {
    dom.tableBody.innerHTML = "";
    rowElements = [];
    spacers = null;
    windowStart = 0;
    // Row height is a property of the editors, so it has to be re-measured
    // whenever they are rebuilt.
    measuredRowHeight = 0;
  }

  // Which slice of the channel list has to exist in the DOM.
  function visibleRowRange() {
    const total = displayEntries.length;
    const viewportHeight = dom.tableScrollEl.clientHeight;
    // Headless callers have no layout to virtualize against: the unit tests
    // run on jsdom, which measures nothing, and tests/support/index-page.mjs
    // leaves clientHeight unmeasured. Render every row so their assertions see
    // the whole grid; the windowing below is covered by the browser tests in
    // tests/e2e.
    if (!Number.isFinite(viewportHeight)) {
      return { start: 0, count: total };
    }
    const rowHeight = measuredRowHeight || ESTIMATED_ROW_HEIGHT;
    const windowSize = Math.ceil(Math.max(0, viewportHeight) / rowHeight) + OVERSCAN_ROWS * 2;
    // The header scrolls with the rows, so it offsets every row's position.
    const headerHeight = dom.tableHead.getBoundingClientRect?.().height || 0;
    const scrollTop = (Number(dom.tableScrollEl.scrollTop) || 0) - headerHeight;
    const firstVisible = Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS;
    const start = Math.max(0, Math.min(firstVisible, total - windowSize));
    return { start, count: Math.max(0, Math.min(windowSize, total - start)) };
  }

  // Grow or shrink the pool of row elements. Elements that survive are put back
  // in place rather than rebuilt, so only the size change costs anything.
  function syncRowElementCount(count: number): void {
    if (rowElements.length === count && spacers) {
      return;
    }
    while (rowElements.length < count) {
      rowElements.push(createRowElement());
    }
    rowElements.length = count;
    if (!spacers) {
      spacers = { above: createSpacerRow(), below: createSpacerRow() };
    }
    dom.tableBody.innerHTML = "";
    dom.tableBody.appendChild(spacers.above.tr);
    for (const tr of rowElements) {
      dom.tableBody.appendChild(tr);
    }
    dom.tableBody.appendChild(spacers.below.tr);
  }

  function applySpacerHeights(start: number, count: number): void {
    if (!spacers) {
      return;
    }
    const rowHeight = measuredRowHeight || ESTIMATED_ROW_HEIGHT;
    const below = Math.max(0, displayEntries.length - start - count);
    spacers.above.cell.style.height = `${Math.round(start * rowHeight)}px`;
    spacers.below.cell.style.height = `${Math.round(below * rowHeight)}px`;
  }

  // Returns whether the height changed, i.e. whether the window that was just
  // laid out against the previous value is now wrong.
  function measureRowHeight() {
    const height = rowElements[0]?.getBoundingClientRect?.().height;
    if (!Number.isFinite(height) || height <= 0 || Math.abs(height - measuredRowHeight) < 0.5) {
      return false;
    }
    measuredRowHeight = height;
    return true;
  }

  // Row elements are recycled by position, so a scroll hands the focused editor
  // to a different channel. What is in the editor travels with the capture as
  // raw text and goes back verbatim, rather than being committed here: a
  // half-typed frequency ("146.") does not validate, and committing it would
  // write the previous value back over the caret on every scroll tick and
  // ResizeObserver call (issue #94). A value is committed only when the user
  // really leaves the cell — blur, Enter, or a toolbar click, which blurs the
  // editor before it fires.
  function captureFocusedCell() {
    const active = globalThis.document?.activeElement;
    // Only an editor holds an uncommitted value. The Location button is
    // focusable but is the row-selection handle, not an editor: committing
    // through it would push its empty .value at the Location column, which
    // only the runtime's read-only rule (normalize_cell in
    // web/python/webchirp_bridge/row_normalization.py) would then absorb.
    if (!active || (active.tagName !== "INPUT" && active.tagName !== "SELECT")) {
      return null;
    }
    if (!dom.tableBody.contains?.(active)) {
      return null;
    }
    // Not cellReferenceFor(): the element's row index may be past the end of a
    // list that has just shrunk, and the channel it showed is what restoring
    // goes by. An empty memory's line has no channel: it goes by the slot and
    // codeplug it was bound under instead.
    const column = active.closest<HTMLElement>("td[data-column]")?.dataset.column;
    const tr = active.closest("tr");
    const boundSlot = tr ? boundSlots.get(tr) : undefined;
    const row = tr && !boundSlot ? boundRows.get(tr) : undefined;
    if (!column || (!boundSlot && !row)) {
      return null;
    }
    // Narrowed by the tagName test above.
    const editor = active as HTMLInputElement | HTMLSelectElement;
    const text = String(editor.value ?? "");
    return {
      column,
      // The channel the editor was showing, not its position: the list may
      // have been replaced or reordered since.
      row,
      // For an empty memory, the slot and the codeplug it belonged to.
      boundSlot,
      editor,
      // Only a text editor carries an uncommitted draft; a select commits on
      // change, so there is nothing of its own to put back. Text the user has
      // not changed since the cell was bound is the row's value, which this
      // render may be about to replace (a settled check), not a draft.
      draft: active.tagName === "INPUT" && text !== boundEditorValues.get(active) ? text : null,
      // A select has no caret: these read undefined there, as they always did.
      selectionStart: (editor as HTMLInputElement).selectionStart,
      selectionEnd: (editor as HTMLInputElement).selectionEnd,
    };
  }

  // The element that had focus is still in the pool, now showing another
  // channel: left focused, the next keystroke would edit that channel
  // (issue #349). Take the keyboard off the grid instead.
  function releaseFocus(editor: HTMLInputElement | HTMLSelectElement): void {
    if (editor !== globalThis.document?.activeElement) {
      return;
    }
    isMovingFocus = true;
    try {
      editor.blur();
    } finally {
      isMovingFocus = false;
    }
  }

  // Hand focus to whichever element now shows the row that had it, so typing
  // continues in the same channel it started in.
  function restoreFocusedCell(captured: ReturnType<typeof captureFocusedCell>): void {
    if (!captured) {
      return;
    }
    const { column, boundSlot } = captured;
    // The channel was replaced (a file loaded over it) or removed: what was
    // typed went with it, and must not land on whatever row took its place.
    // An empty memory belongs to the codeplug and radio it was bound under;
    // once either changes, drop focus and any draft the same way.
    if (boundSlot && (boundSlot.generation !== codeplugGeneration || boundSlot.session !== state.radioSession)) {
      releaseFocus(captured.editor);
      return;
    }
    const slot = boundSlot?.slot;
    const rowIdx = slot === undefined && captured.row ? state.currentRows.indexOf(captured.row) : -1;
    if (slot === undefined && rowIdx < 0) {
      releaseFocus(captured.editor);
      return;
    }
    // If another operation put a channel into this empty memory while the user
    // held an uncommitted draft there (for example a merged CSV import), drop
    // the draft rather than writing it over the new channel.
    if (
      slot !== undefined
      && captured.draft !== null
      && !displayPositionOfSlot.has(slot)
      && state.currentRows.some((row) => parsedLocation(row) === slot)
    ) {
      releaseFocus(captured.editor);
      return;
    }
    // A cell's first child is the editor createCellEditor() built for it: a
    // text input, or a select, which has no caret to restore.
    const cell = slot === undefined ? cellElement(rowIdx, column) : cellElementFor({ rowIdx: -1, slot, column });
    const editor = cell?.children[0] as HTMLInputElement | undefined;
    if (!editor) {
      // The channel being edited fell out of the rendered window, so there is
      // no element left to hold the draft. Commit it as a blur would rather
      // than dropping what was typed. After this render rather than inside
      // it: a commit re-renders the window to mark the cell pending. The
      // channel (or empty memory's codeplug) is checked again then, since the
      // list may change before the microtask runs.
      const draft = captured.draft;
      if (draft !== null) {
        queueMicrotask(() => {
          if (boundSlot) {
            if (
              boundSlot.generation === codeplugGeneration
              && boundSlot.session === state.radioSession
              && !state.currentRows.some((row) => parsedLocation(row) === boundSlot.slot)
            ) {
              void commitRawValue({ rowIdx: -1, slot: boundSlot.slot, column }, draft);
            }
            return;
          }
          const currentIdx = captured.row ? state.currentRows.indexOf(captured.row) : -1;
          if (currentIdx >= 0) {
            void commitRawValue({ rowIdx: currentIdx, column }, draft);
          }
        });
      }
      releaseFocus(captured.editor);
      return;
    }
    // bindRowElement has just written the row's stored value into this
    // element; put the in-progress text back over it.
    const draft = captured.draft;
    const restoredDraft = draft !== null && editor.tagName === "INPUT";
    if (restoredDraft) {
      editor.value = draft;
    }
    const refocused = editor !== globalThis.document?.activeElement;
    if (refocused) {
      isMovingFocus = true;
      try {
        editor.focus?.({ preventScroll: true });
      } finally {
        isMovingFocus = false;
      }
    }
    // Rewriting the value collapses the caret to the end, so the selection is
    // restored whenever either the text or the focus moved.
    if ((restoredDraft || refocused) && Number.isFinite(captured.selectionStart) && editor.setSelectionRange) {
      editor.setSelectionRange(captured.selectionStart, captured.selectionEnd);
    }
  }

  function renderRowWindow() {
    if (renderedColumns.length === 0) {
      discardRowElements();
      return;
    }
    const focused = captureFocusedCell();
    buildDisplayEntries();
    const { start, count } = visibleRowRange();
    syncRowElementCount(count);
    windowStart = start;
    for (let offset = 0; offset < count; offset += 1) {
      bindDisplayEntry(rowElements[offset], start + offset);
    }
    applySpacerHeights(start, count);
    if (measureRowHeight() && !isRemeasuring) {
      // The window above was sized against an estimate; redo it now that the
      // real row height is known. Bounded to one extra pass, which leaves focus
      // to the outer one below.
      isRemeasuring = true;
      try {
        renderRowWindow();
      } finally {
        isRemeasuring = false;
      }
    }
    restoreFocusedCell(focused);
  }

  // Coalesce scroll and resize into one update per frame.
  function scheduleWindowUpdate() {
    if (windowUpdateHandle) {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      renderRowWindow();
      return;
    }
    windowUpdateHandle = requestAnimationFrame(() => {
      windowUpdateHandle = 0;
      renderRowWindow();
    });
  }

  // With no channels there is nothing for the header row to label, so the whole
  // grid gives way to the centred "how to get channels in here" notice. index.html
  // ships in that state already, so the notice is up during runtime boot too.
  function renderEmptyState() {
    const isEmpty = state.currentRows.length === 0;
    dom.channelEmptyStateEl.hidden = !isEmpty;
    dom.tableScrollEl.hidden = isEmpty;
  }

  // Render the editable channel table using current rows and metadata rules.
  function render() {
    releaseUnselectedClaims();
    const columns = gridColumns();
    if (schemaChanged(columns)) {
      renderedColumns = columns;
      renderedMetadata = state.radioMetadata;
      locationColumnIndex = columns.indexOf("Location");
      renderHeader();
      discardRowElements();
    }
    renderShowEmptyToggle();
    renderEmptyState();
    renderRowWindow();
    notifySelectionChanged();
  }

  // Record per-cell issues reported by the upload preflight, and return how
  // many cells were highlighted. Like clearInvalidHighlights(), it changes
  // only the record; the caller renders the grid to show it.
  function applyValidationIssues(issues: readonly RowIssue[] | null | undefined): number {
    let applied = 0;
    for (const issue of issues || []) {
      const rowIdx = Number(issue?.rowIndex);
      const column = String(issue?.column || "");
      if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx >= state.currentRows.length || !column) {
        continue;
      }
      invalidCellKeys.add(invalidCellKey(rowIdx, column));
      cellNotes.set(invalidCellKey(rowIdx, column), String(issue?.message || "Invalid value"));
      applied += 1;
      const channel = state.currentRows[rowIdx]?.Location ?? rowIdx;
      log.logDebug(`PREFLIGHT INVALID channel=${channel} column=${column}: ${issue?.message || "Invalid value"}`);
    }
    return applied;
  }

  // Resolve which channel and column an event inside the grid belongs to. The
  // row index is read from the element at event time, never captured when the
  // element was built, so recycled rows always report the channel they are
  // currently showing.
  function cellReferenceFor(target: EventTarget | null): CellReference | null {
    const td = (target as Element | null)?.closest?.<HTMLElement>("td[data-column]");
    const tr = td?.parentNode as HTMLElement | null | undefined;
    if (td && tr?.dataset?.slot !== undefined) {
      const slot = Number(tr.dataset.slot);
      return Number.isInteger(slot) ? { rowIdx: -1, slot, column: td.dataset.column as string } : null;
    }
    const rowIdx = Number(tr?.dataset?.rowIdx);
    if (!td || !Number.isInteger(rowIdx) || !state.currentRows[rowIdx]) {
      return null;
    }
    // The selector matched on data-column, so the cell has one.
    return { rowIdx, column: td.dataset.column as string };
  }

  // Commit a raw editor string to the row it belongs to: stored as typed and
  // marked pending at once, then replaced by what the runtime normalizes it
  // to, with the driver's verdict on the row (submitRowEdits). Text equal to
  // what the cell already holds is not an edit and asks nothing. Takes the
  // text rather than the editor because a draft rescued from a recycled row
  // element has no element left; the re-render that applies the answer
  // writes the value back to whichever element shows the row by then.
  function commitRawValue({ rowIdx, column, slot }: CellReference, text: string): Promise<void> {
    if (slot !== undefined) {
      return fillEmptyMemory(slot, column, text);
    }
    const row = state.currentRows[rowIdx];
    if (!row || (String(row[column] ?? "") === text && !pendingEdits.get(row)?.has(column))) {
      return Promise.resolve();
    }
    recordUndoStep(`Edit ${column} of channel ${row.Location || "?"}`);
    return submitRowEdits([{ row, edits: [{ column, value: text }] }]);
  }

  function commitCellValue(cell: CellReference, editor: HTMLInputElement | HTMLSelectElement): Promise<void> {
    return commitRawValue(cell, editor.value);
  }

  // One listener per event type for the whole grid, instead of three per cell.
  // Each handler reads its event's target as the element inside the tbody
  // that fired it -- a cell editor or one of the row's buttons.
  function bindGridEvents() {
    dom.tableBody.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const extraButton = target?.closest?.(".channel-extra-button") as HTMLButtonElement | null;
      const extraCell = extraButton && cellReferenceFor(extraButton);
      if (extraCell && extraCell.slot === undefined) {
        // The button travels with the call so the editor can hand the keyboard
        // back to it on close.
        actions.openChannelExtra(extraCell.rowIdx, extraButton);
        return;
      }
      const button = target?.closest?.(".channel-location-button");
      const cell = button && cellReferenceFor(button);
      if (cell?.slot !== undefined) {
        selectEmptyMemory(event, cell.slot);
      } else if (cell) {
        updateRowSelectionFromLocationClick(event, cell.rowIdx);
      }
    });

    dom.tableBody.addEventListener("input", (event) => {
      const target = event.target as HTMLElement;
      const cell = cellReferenceFor(target);
      if (cell && cell.slot === undefined) {
        clearInvalidCell(cell.rowIdx, cell.column);
      }
    });

    dom.tableBody.addEventListener("change", (event) => {
      // Checked for SELECT below before it is read as one.
      const target = event.target as HTMLSelectElement;
      if (target?.tagName !== "SELECT") {
        return;
      }
      const cell = cellReferenceFor(event.target);
      if (cell) {
        if (cell.slot === undefined) {
          clearInvalidCell(cell.rowIdx, cell.column);
        }
        void commitCellValue(cell, target);
      }
    });

    // Text cells normalize when they lose focus. blur does not bubble, so the
    // delegated equivalent is focusout.
    dom.tableBody.addEventListener("focusout", (event) => {
      // Checked for INPUT below before it is read as one.
      const target = event.target as HTMLInputElement;
      if (target?.tagName !== "INPUT" || isMovingFocus) {
        return;
      }
      const cell = cellReferenceFor(event.target);
      if (cell) {
        void commitCellValue(cell, target);
      }
    });

    dom.tableScrollEl.addEventListener("scroll", scheduleWindowUpdate, { passive: true });
    // A ResizeObserver also fires when the grid is shown again after the
    // settings view hid it (zero-sized box to real box), which a window resize
    // listener would miss.
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(scheduleWindowUpdate).observe(dom.tableScrollEl);
    } else {
      window.addEventListener("resize", scheduleWindowUpdate);
    }
  }

  function bindEvents() {
    bindGridEvents();
    dom.channelShowEmptyEl.addEventListener("click", () => {
      toggleEmptyMemories();
    });
    dom.channelInsertEl.addEventListener("click", () => {
      insertNewChannelRow();
    });
    dom.channelRemoveEl.addEventListener("click", () => {
      removeSelectedChannelRows();
    });
    dom.channelMoveUpEl.addEventListener("click", () => {
      moveSelectedChannelRows(-1);
    });
    dom.channelMoveDownEl.addEventListener("click", () => {
      moveSelectedChannelRows(1);
    });
    dom.channelCopyEl.addEventListener("click", async () => {
      await writeChannelTsvToClipboard("copy", false);
    });
    dom.channelCutEl.addEventListener("click", async () => {
      await writeChannelTsvToClipboard("cut", true);
    });
    dom.channelPasteEl.addEventListener("click", async () => {
      await pasteChannelsViaApi();
    });
    dom.channelAddGmrsEl.addEventListener("click", () => {
      void addBandPlanChannels(buildGmrsRows, "GMRS");
    });
    dom.channelAddFrsEl.addEventListener("click", () => {
      void addBandPlanChannels(buildFrsRows, "FRS");
    });
    dom.channelAddMursEl.addEventListener("click", () => {
      void addBandPlanChannels(buildMursRows, "MURS");
    });
    dom.channelAddPmr446El.addEventListener("click", () => {
      void addBandPlanChannels(buildPmr446Rows, "PMR446");
    });

    // Ctrl/Cmd+C, X, V arrive as native clipboard events, which supply
    // clipboardData synchronously and need no permission prompt (unlike the
    // async navigator.clipboard API used by the toolbar buttons). The guard defers
    // to normal browser behavior inside inputs/selects and text selections.
    document.addEventListener("copy", (event) => {
      if (!channelShortcutsActive(event, { respectTextSelection: true })) {
        return;
      }
      copySelectedChannels(event);
    });

    document.addEventListener("cut", (event) => {
      if (!channelShortcutsActive(event, { respectTextSelection: true })) {
        return;
      }
      cutSelectedChannels(event);
    });

    document.addEventListener("paste", (event) => {
      if (!channelShortcutsActive(event)) {
        return;
      }
      const text = event.clipboardData?.getData("text/plain") ?? "";
      event.preventDefault();
      pasteChannelsFromText(text);
    });
  }

  return {
    bindEvents,
    render,
    resetRowSelection,
    clearInvalidHighlights,
    clearInvalidHighlightsForCells,
    applyValidationIssues,
    selectedRowsForOperations,
    selectedChannelRows,
    hasRealChannels,
    reconcileLocations,
    sortRowsByLocation,
    insertRowsAtSelectionOrEnd,
    adoptPowerLevels,
    createBlankChannelRow,
    findEnumOption,
    buildRows,
    submitRowEdits,
    previewRowEdits,
    rowsRewritten,
    rowChecksSettled,
    channelShortcutsActive,
    moveSelectedChannelRows,
    refreshVisibleRows: renderRowWindow,
    recordUndoStep,
    resetUndoHistory,
    handleUndoKey,
  };
}
