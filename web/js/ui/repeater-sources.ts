import {
  parsePrzemiennikiMetaJson,
} from "../datasources.ts";
import { buildRepeaterRows } from "../repeater-rows.ts";
import {
  RSGB_BANDS,
  RSGB_COUNTRY_CODE,
  RSGB_COUNTRY_LABEL,
  RSGB_DEFAULT_BANDS,
  RSGB_DEFAULT_MODES,
  RSGB_DEFAULT_RADIUS_KM,
  RSGB_MODES,
  dedupeRsgbRecords,
  fetchRsgbRecords,
  filterRsgbRecords,
  haversineKm,
  rsgbPreferredModes,
  rsgbToRepeaterRecord,
  squaresForRadius,
} from "../rsgb.ts";
import { parseRxfRecords, rxfPreferredModes } from "../rxf.ts";
import type { RxfRecords } from "../rxf.ts";
import { withRequestTimeout } from "../request-timeout.ts";
import { TURNSTILE_TOKEN_HEADER } from "../turnstile.ts";
import { countryDisplayName, flagEmojiFromCountryCode, rememberBounded } from "./format.ts";
import { trackEvent } from "./analytics.ts";
import type { RepeaterEndpoints } from "../datasources.ts";
import type { RepeaterMode, RepeaterRecord } from "../repeater-record.ts";
import type { RsgbEntry, RsgbRecord } from "../rsgb.ts";
import type { UiContext } from "../types/ui-context.js";
import type { FieldOption } from "./query-fields.ts";
import type { MapMarker } from "./static-map-view.ts";
import type { SkippedRepeater } from "../row-power.ts";
import type { UiDom } from "./dom.ts";

// The repeater directories the shared query modal (web/js/ui/repeater-query.ts)
// can search, one RepeaterDirectoryAdapter each. An adapter declares its form
// fields, how its filter options are obtained, and a query() that fetches and
// returns RepeaterRecords (web/js/repeater-record.ts) -- the fetching differs
// at the root and stays per adapter: przemienniki.net, RepeaterBook and IRTS
// take the filter as query parameters (via the configured API base) and hand
// back a filtered set, while RSGB filtering happens client-side over a
// locator-square fan-out and needs no proxy. Everything after the records is
// shared (sourceFromAdapter below): the preview map's pins and counts, the
// rows (buildRepeaterRows, web/js/repeater-rows.ts), the skip report and the
// status line.
//
// Not a create<Area> sibling module: this is a helper imported solely by
// repeater-query.ts, which passes it the constructed ctx.
// A query rejected by this module's own checks, before any request is made --
// an unset location, a distance that is not a positive number. Marked as its
// own type so the one catch in web/js/ui/repeater-query.ts can tell it from a
// directory that is actually down: both reach the user the same way, but
// counting form input the user can fix as a service failure inflates the rate
// an alert would watch, and does it most on the sources with the most fields.
//
// A subclass rather than a flag on the error: nothing is added to the object,
// so the marker cannot ride along into a Sentry payload the way a property
// would, and instanceof survives the plain rethrow that carries it to the
// caller.
export class RepeaterInputError extends Error {}

/** A position the form has validated. */
export interface QueryPosition {
  latitude: number;
  longitude: number;
}

/**
 * The query form's values by field key, as web/js/ui/repeater-query.ts reads
 * them off the fields a source declares. Every source declares bands, modes,
 * the only-working flag, a radius and a position; the remote directories add
 * a country.
 */
export interface QueryValues {
  country?: string;
  bands: string[];
  modes: string[];
  only: boolean;
  /** NaN when the field is blank. */
  radius: number;
  position: QueryPosition | null;
  [key: string]: unknown;
}

/** What the preview map draws for a search, and the caption's counts. */
export interface PreviewSummary {
  points: MapMarker[];
  truncated?: boolean;
  /** Repeaters the query would insert that the map cannot place. */
  unmapped?: number;
  /** In-range repeaters the selected radio cannot express. */
  unsupported?: number;
}

/** A filter requirement: any one of keys holding a value satisfies it. */
export interface QueryRequirement {
  keys: string[];
  message: string;
}

/**
 * One field of a source's form. city and position have fields of their own;
 * every other kind is built by the factory web/js/ui/repeater-query.ts names
 * for it from these same options, with options looked up by optionsKey when
 * the source loads them.
 */
export type FieldConfig =
  | { kind: "city"; key: string; label: string; placeholder: string }
  | { kind: "position"; locatorPlaceholder: string }
  | { kind: "turnstile"; key: string; siteKey: string }
  | {
    kind: "select" | "fixed" | "checkboxGroup" | "checkbox" | "number";
    key: string;
    label: string;
    optionsKey?: string;
    options?: FieldOption[];
    /** Shares the previous field's row, after its control, instead of taking its own. */
    sameRow?: boolean;
    [option: string]: unknown;
  };

/** The names of the dom members that are buttons, such as a source's toolbar button. */
type ToolbarButtonName = { [K in keyof UiDom]: UiDom[K] extends HTMLButtonElement ? K : never }[keyof UiDom];

/** A repeater directory the query modal can search. */
/** A link crediting a directory for its data. */
export interface SourceAttribution {
  text: string;
  url: string;
}

export interface RepeaterSource {
  key: string;
  /** The toolbar button that opens this source's modal. */
  toolbarButton: ToolbarButtonName;
  /** False when the deployment configures no endpoint for it. */
  available: boolean;
  requires: QueryRequirement[];
  title: string;
  label: string;
  actionLabel: string;
  insertLabel: string;
  /** The credit the directory asks for, shown beside the modal's buttons. */
  attribution?: SourceAttribution;
  fields: FieldConfig[];
  /** The filter dictionaries, by optionsKey; null when every option is static. */
  loadOptions: (() => Promise<Record<string, FieldOption[]>>) | null;
  previewQuery: (values: QueryValues) => Promise<PreviewSummary | null>;
  /**
   * Fetch and insert what the values select. Inserts nothing once `signal`
   * aborts: the modal shell aborts it when the user closes the modal on the
   * query, and the answer must not land after that.
   */
  runQuery: (values: QueryValues, signal: AbortSignal) => Promise<void>;
  /**
   * What would answer Query API for these values now: "cached" a preview
   * already fetched, "pending" one still in flight, "request" a request of the
   * import's own. Absent for a directory whose import always asks.
   */
  importCoverage?: (values: QueryValues) => ImportCoverage;
}

/** See RepeaterSource.importCoverage. */
export type ImportCoverage = "cached" | "pending" | "request";

/**
 * Why a directory is being asked: "preview" feeds the map while the form is
 * edited (an adapter may widen the area and answer from its cache); "import"
 * is the Query API button, whose records become rows.
 */
export type QueryPurpose = "preview" | "import";

/** What a directory query answers with. */
export interface DirectoryAnswer {
  /** Every repeater the query found, in the order the map and grid get them. */
  records: RepeaterRecord[];
  /**
   * Entries the directory sent that are not repeaters the grid could hold.
   * The preview caption counts every one as in range, so a preview that
   * fetched more ground than the radius cuts these to it.
   */
  unusable: SkippedRepeater[];
  /** The query's mode selection, for a repeater that offers several. */
  preferredModes?: RepeaterMode[];
  /** The query covered less ground than asked (RSGB clips its square plan). */
  truncated?: boolean;
  /**
   * Called once an import's rows are in the grid, with how many went in: the
   * adapter's own telemetry and closing debug lines, because what its
   * repeater_import event counts is the adapter's to say.
   */
  onImported?: (inserted: number) => void;
}

/**
 * One repeater directory: what its form looks like and how it is queried.
 * The form side is what web/js/ui/repeater-query.ts consumes (through
 * sourceFromAdapter); query() is the only directory-specific behaviour.
 */
export interface RepeaterDirectoryAdapter extends Omit<RepeaterSource, "key" | "previewQuery" | "runQuery"> {
  /** Stable key, also the repeater_source analytics value. */
  id: string;
  /** What starts this directory's debug lines ("RSGB SKIPPED ..."). */
  logPrefix: string;
  /**
   * Fetch what the form describes and read it into records. Null means there
   * is nothing to ask the directory for, and the adapter has said why.
   * Throws RepeaterInputError for a form the user can fix. `signal` aborts
   * the requests an import is waiting on, once the user has closed the modal
   * on it.
   */
  query: (values: QueryValues, purpose: QueryPurpose, signal?: AbortSignal) => Promise<DirectoryAnswer | null>;
}

// What a source says when the form has not narrowed the search enough to run
// it. Exported because two places say each sentence: the shared modal
// (web/js/ui/repeater-query.ts) puts it on the disabled Query API button
// before the click, and the backstop check in runQuery throws it if a query
// ever reaches there anyway. One sentence each, so the button's explanation
// and the error can never drift apart.
export const POSITION_REQUIRED_MESSAGE =
  "Set a location first: use the \u{1F6F0}\u{FE0F} button or type a latitude and longitude.";
export const COUNTRY_OR_POSITION_REQUIRED_MESSAGE =
  "Choose a country or set a location: an unfiltered search downloads the whole directory.";
export const RANGE_OR_COUNTRY_REQUIRED_MESSAGE =
  "Set a range or choose a country: a location without a range downloads the whole directory.";

// The first filter requirement the form has not met, as the sentence to show
// for it, or "" when the query can run. Each requirement names the keys that
// satisfy it together -- any one of them holding a value is enough -- because
// the rule is not "fill in this field" but "narrow the search somehow".
export function unmetRequirement(
  source: Pick<RepeaterSource, "requires"> | null | undefined,
  values: Partial<QueryValues> | null | undefined,
): string {
  for (const requirement of source?.requires || []) {
    if (!requirement.keys.some((key) => holdsFilter(values?.[key]))) {
      return requirement.message;
    }
  }
  return "";
}

// Whether a form value narrows the search. A parsed position does when it is
// there at all. A string does when anything is left of it trimmed, as that is
// all the query URL sends. The one number filter is a distance, which a blank
// box reads as NaN and which bounds nothing unless it is positive.
function holdsFilter(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return Boolean(value);
}

/** Deployment settings the directories are built from. */
export interface RepeaterSourceOptions {
  endpoints: RepeaterEndpoints;
  /**
   * The Cloudflare Turnstile site key the RepeaterBook query is checked with
   * (web/js/turnstile.ts); blank or absent leaves the check off.
   */
  turnstileSiteKey?: string;
  /**
   * The dev server's stand-in for a Turnstile token (web/js/turnstile.ts);
   * when set, it replaces the check.
   */
  turnstileBypassToken?: string;
}

export function createRepeaterSources(
  ctx: UiContext,
  options: RepeaterSourceOptions,
): RepeaterSource[] {
  const { log } = ctx;

  // The row builder and the parsers return `skipped` entries tagged with why
  // the selected radio could not express the repeater. One phrasing for every
  // source, so the status line reads the same whichever directory was queried.
  function skippedDetail(skipped: readonly SkippedRepeater[]): string {
    const counts = {
      frequency: skipped.filter((entry) => entry.reason === "frequency").length,
      mode: skipped.filter((entry) => entry.reason === "mode").length,
      tone: skipped.filter((entry) => entry.reason === "tone").length,
    };
    return [
      counts.frequency > 0 ? `${counts.frequency} outside its frequency range` : "",
      counts.mode > 0 ? `${counts.mode} in a mode it cannot use` : "",
      counts.tone > 0 ? `${counts.tone} needing a tone it cannot send` : "",
    ].filter((part) => part.length > 0).join(", ");
  }

  // The debug line spells out what the status line only counts. Tone carries
  // the frequency the directory published, because "141.3 not in the radio's
  // tone table" is the whole diagnosis.
  function skippedReason(entry: SkippedRepeater): string | undefined {
    if (entry.reason === "frequency") {
      return "frequency not supported by the selected radio";
    }
    if (entry.reason === "tone") {
      return `${entry.tone || "access"} Hz tone not in the selected radio's tone table`;
    }
    // A record listing several modes (RSGB) carries no single spelling, so
    // the word "mode" stands in for the one the RXF sources report.
    return `${entry.mode || entry.reason} not supported by the selected radio`;
  }

  // Every position a preview can draw, whether or not the query would keep it.
  // `inRange` is what the ring is for: a station just outside it is the answer
  // to "would a wider search find me anything", which the numbers in the form
  // cannot say on their own.
  function previewPoint(
    latitude: number,
    longitude: number,
    { inRange = true, approximate = false }: { inRange?: boolean; approximate?: boolean } = {},
  ): MapMarker | null {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }
    return { latitude, longitude, inRange, approximate };
  }

  // Turn a preview's records into what the map and its caption need. Which
  // side of the ring each station falls on is computed here from the form's
  // position and radius, so an adapter can answer a narrower search from a
  // body it fetched for a wider one. The map's numbers must agree with the
  // button under it, and two things pull them apart: a repeater published
  // without coordinates (inserted, not plottable) and one the selected radio
  // cannot express (plottable, not inserted). Both are counted. Only in-range
  // repeaters go through the row builder, which allocates rows but inserts
  // nothing; an entry that is no repeater at all counts as unsupported, and
  // the adapter has already cut those to the radius (DirectoryAnswer.unusable).
  async function summarizePreview(
    answer: DirectoryAnswer,
    position: QueryPosition,
    radiusKm: number,
  ): Promise<PreviewSummary> {
    const points: MapMarker[] = [];
    const importable: RepeaterRecord[] = [];
    let unmapped = 0;
    for (const record of answer.records) {
      const point = record.latitude === null || record.longitude === null
        ? null
        : previewPoint(record.latitude, record.longitude, {
          inRange: haversineKm(position.latitude, position.longitude, record.latitude, record.longitude) <= radiusKm,
          // A 4-character locator is a box some 111 km across, so the position
          // drawn is the middle of a guess. The map says so rather than
          // presenting it as surveyed.
          approximate: record.positionApproximate,
        });
      if (!point) {
        // The query inserts this one; only the map cannot place it. Counted
        // rather than dropped, or the caption would undercount what pressing
        // Query API is about to do.
        unmapped += 1;
        importable.push(record);
        continue;
      }
      points.push(point);
      if (point.inRange) {
        importable.push(record);
      }
    }
    const { skipped } = await ctx.table.buildRows((hooks) => buildRepeaterRows(importable, hooks, {
      preferredModes: answer.preferredModes,
    }));
    return {
      points,
      truncated: answer.truncated,
      unmapped,
      unsupported: skipped.length + answer.unusable.length,
    };
  }

  // The modal's view of an adapter. What happens after the records arrive is
  // the same for every directory: the preview draws them, and an import builds
  // rows, says what it skipped and why, and inserts the rest.
  function sourceFromAdapter(adapter: RepeaterDirectoryAdapter): RepeaterSource {
    const { id, logPrefix, query, ...form } = adapter;
    return {
      ...form,
      key: id,
      // A preview that cannot be drawn is a map without squares on it, not a
      // reason to stop the user filling in the form; the shell reports a
      // failure in the debug panel.
      previewQuery: async (values) => {
        const radiusKm = Number(values.radius);
        if (!values.position || !Number.isFinite(radiusKm) || radiusKm <= 0) {
          return null;
        }
        const answer = await query(values, "preview");
        return answer ? summarizePreview(answer, values.position, radiusKm) : { points: [] };
      },
      runQuery: async (values, signal) => {
        const answer = await query(values, "import", signal);
        if (!answer || signal.aborted) {
          return;
        }
        const built = await ctx.table.buildRows((hooks) => buildRepeaterRows(answer.records, hooks, {
          preferredModes: answer.preferredModes,
        }));
        if (signal.aborted) {
          return;
        }
        const skipped = [...answer.unusable, ...built.skipped];
        // Repeaters the radio cannot express are dropped rather than written
        // as something they are not; a shorter list than the match count needs
        // saying out loud, or it reads as results going missing.
        for (const entry of skipped) {
          log.logDebug(`${logPrefix} SKIPPED ${entry.repeater} (${skippedReason(entry)})`);
        }
        ctx.table.insertRowsAtSelectionOrEnd(built.rows, form.insertLabel);
        answer.onImported?.(built.rows.length);
        if (skipped.length > 0) {
          log.setStatus(`Inserted ${built.rows.length} channel(s); skipped ${skippedDetail(skipped)}.`);
        }
      },
    };
  }

  return createRepeaterAdapters(ctx, options).map(sourceFromAdapter);
}

// The registered repeater directories, in toolbar order. Separate from
// createRepeaterSources so each adapter can be held to the RepeaterRecord
// invariants on its own (tests/channels/repeater-adapters.mjs).
export function createRepeaterAdapters(
  ctx: UiContext,
  { endpoints, turnstileSiteKey = "", turnstileBypassToken = "" }: RepeaterSourceOptions,
): RepeaterDirectoryAdapter[] {
  const { log } = ctx;

  /** A remote directory's preview response, kept for reuse at smaller radii. */
  interface RemotePreviewBody {
    records: RepeaterRecord[];
    unusable: SkippedRepeater[];
    unusablePositions: RxfRecords["unusablePositions"];
    /** The radius the request covered. */
    rangeKm: number;
  }

  /** A preview request not yet answered, which an import may wait for instead of asking again. */
  interface RemotePreviewFlight {
    rangeKm: number;
    body: Promise<RemotePreviewBody>;
  }

  function countryOptions(codes: Iterable<string> | null | undefined): FieldOption[] {
    return Array.from(codes || [])
      .map((code) => {
        const name = countryDisplayName(code);
        const flag = flagEmojiFromCountryCode(code);
        return {
          value: code,
          label: `${flag} ${name}`.trim(),
          title: name,
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  function bandOptions(bands: Iterable<string> | null | undefined): FieldOption[] {
    return Array.from(bands || [])
      .map((band) => ({ value: band, label: band, title: band }))
      .sort((a, b) => a.value.localeCompare(b.value));
  }

  // A preview repeats the query the Query API button would run, so the fetched
  // bodies are cached per source and the common edits -- nudging the radius,
  // dragging a little, ticking a band -- redraw from memory. Per source rather
  // than per open, so a reopened modal reuses what the last one paid for.
  const PREVIEW_CACHE_LIMIT = 24;

  // The request identity minus its range, so one fetched body can answer every
  // radius it covers. Everything else -- country, bands, modes, the only-working
  // flag, the position -- still separates one cached answer from another.
  function keyWithoutRange(url: URL): string {
    const key = new URL(url.toString());
    key.searchParams.delete("range");
    return key.toString();
  }

  // The key of the Turnstile field in a form that has one; its value is the
  // function that hands out the next token.
  const TURNSTILE_FIELD_KEY = "turnstile";

  // The headers a directory request carries: a fresh Turnstile token when the
  // source's form has the check, nothing otherwise. Awaited before the request
  // deadline starts, because a token can wait on the user (see
  // TURNSTILE_TOKEN_TIMEOUT_MS) and that is not the directory being slow.
  async function turnstileHeaders(values: QueryValues): Promise<Record<string, string>> {
    const nextToken = values[TURNSTILE_FIELD_KEY];
    if (typeof nextToken !== "function") {
      return {};
    }
    return { [TURNSTILE_TOKEN_HEADER]: String(await nextToken()) };
  }

  function normalized(values: Iterable<unknown> | null | undefined): string[] {
    return Array.from(values || [])
      .map((value) => String(value || "").trim().toLowerCase())
      .filter((value) => value.length > 0);
  }

  // Modes a channel row can actually express. Everything else a directory
  // dictionary advertises is shown disabled rather than hidden, so its
  // absence reads as a decision and not a gap — the same presentation RSGB
  // uses for dmr/p25/nxdn/m17. The tooltip is shared so every modal says
  // the same thing.
  const SUPPORTED_DIRECTORY_MODES = new Set(["fm", "dstar"]);
  const UNSUPPORTED_MODE_TOOLTIP = "Only analogue modes and dstar are supported fully";

  // Tag dictionary modes the import cannot offer. `parsed.modes` is already
  // `{ value, label, title }` (web/js/datasources.ts); disabled ones keep
  // their label and swap their title for the shared tooltip.
  function markUnsupportedModes(modes: Iterable<FieldOption> | null | undefined): FieldOption[] {
    return Array.from(modes || []).map((mode) => {
      const value = String(mode.value || "").trim().toLowerCase();
      if (SUPPORTED_DIRECTORY_MODES.has(value)) {
        return mode;
      }
      return { ...mode, disabled: true, title: UNSUPPORTED_MODE_TOOLTIP };
    });
  }

  // przemienniki.net, RepeaterBook and IRTS share everything but their labels
  // and endpoints: same field set, same /meta dictionary shape, same
  // query-parameter API, same XML response format -- so one adapter factory,
  // registered three times below.
  function remoteDirectoryAdapter({
    key,
    label,
    actionLabel,
    insertLabel,
    toolbarButton,
    sourceEndpoints,
    turnstileSiteKey = "",
    turnstileBypassToken: bypassToken = "",
    attribution,
  }: {
    key: string;
    label: string;
    actionLabel: string;
    insertLabel: string;
    toolbarButton: ToolbarButtonName;
    sourceEndpoints: { apiUrl: string; metaUrl: string } | null | undefined;
    /** Puts a Turnstile check on the form when set. */
    turnstileSiteKey?: string;
    /** Sent in place of a Turnstile token when set, so the form has no check. */
    turnstileBypassToken?: string;
    attribution?: SourceAttribution;
  }): RepeaterDirectoryAdapter {
    // The preview below names its cache key "key", so the id is held apart.
    const adapterId = key;
    const apiUrl = sourceEndpoints?.apiUrl || "";
    const metaUrl = sourceEndpoints?.metaUrl || "";
    const siteKey = bypassToken ? "" : turnstileSiteKey;

    // What a directory request carries to get past the API's Turnstile check:
    // the bypass token when there is one, otherwise a token from the form's
    // widget, if it has one.
    async function requestHeaders(values: QueryValues): Promise<Record<string, string>> {
      if (bypassToken) {
        return { Authorization: `Bearer ${bypassToken}` };
      }
      return turnstileHeaders(values);
    }

    // The dictionary is fetched once and cached for the session; a failed
    // fetch clears the cache so the next open retries instead of staying
    // bricked behind a rejected promise.
    let optionsPromise: Promise<Record<string, FieldOption[]>> | null = null;

    // The query URL for one set of form values, with the range taken as an
    // argument so the preview can ask for a wider area than the query will keep
    // (see previewRemote).
    function buildQueryUrl(values: QueryValues, rangeKm: number): URL {
      const url = new URL(apiUrl);
      const country = String(values.country || "").trim().toLowerCase();
      if (country) {
        url.searchParams.set("country", country);
      }
      const bands = normalized(values.bands);
      if (bands.length > 0) {
        url.searchParams.set("band", bands.join(","));
      }
      // An empty selection must not fall through to the directory's "any
      // mode" behaviour: the form presents every digital mode as unavailable,
      // and "any" would admit them on a radio that advertises DMR/DN. No
      // selection means analogue only -- the same fallback the RSGB flow
      // applies below. Several modes go as one comma-joined value, as bands
      // already do: the API reads a single mode parameter, so repeated
      // mode= keys would silently keep only the last one.
      url.searchParams.set("mode", queriedModes(values).join(","));
      if (values.only) {
        url.searchParams.set("onlyworking", "true");
      }
      // Only a validated position is sent — out-of-range coordinate text no
      // longer leaks upstream as raw query parameters.
      if (values.position) {
        url.searchParams.set("latitude", String(values.position.latitude));
        url.searchParams.set("longitude", String(values.position.longitude));
      }
      if (Number.isFinite(rangeKm)) {
        url.searchParams.set("range", String(rangeKm));
      }
      return url;
    }

    // The modes a query asks the directory for. A multi-mode RXF record can
    // carry several (przemienniki.net's FM+DSTAR repeaters), and the row
    // builder takes this selection as preferredModes, so the row is written
    // in the mode that was searched for rather than the record's first.
    function queriedModes(values: QueryValues): string[] {
      const modes = normalized(values.modes);
      return modes.length > 0 ? modes : ["fm"];
    }

    const previewCache = new Map<string, RemotePreviewBody>();

    // These directories filter by distance upstream, so a preview asking for
    // exactly the chosen radius could only ever draw stations inside the ring —
    // and the one thing the form cannot tell you is whether a slightly wider
    // search would find anything. So the preview asks for half again the
    // radius and dims what falls outside it. The extra ground costs one larger
    // body on the same single request, not a second one.
    const PREVIEW_RANGE_FACTOR = 1.5;

    // What the current filters would return, for the map. The caller
    // (sourceFromAdapter) has checked the position and radius.
    async function previewRemote(values: QueryValues): Promise<DirectoryAnswer> {
      const radiusKm = Number(values.radius);
      const url = buildQueryUrl(values, radiusKm * PREVIEW_RANGE_FACTOR);
      const preferredModes = rxfPreferredModes(queriedModes(values));
      // Every record goes to the map, which dims those beyond the ring; the
      // unusable entries are only counted, all of them as in range, so they
      // are cut to the radius here as the import cuts them (withinRadius).
      const answerFrom = (body: RemotePreviewBody): DirectoryAnswer => ({
        records: body.records,
        unusable: values.position ? unusableWithin(body, values.position, radiusKm) : body.unusable,
        preferredModes,
      });
      // Keyed without the range, since nudging the range is the commonest edit:
      // a cached body serves any search whose widened area it covers, and only
      // the in-range flags are recomputed. The test is against the widened
      // area, not the radius -- a body fetched for 20 km reaches 30, and reused
      // for a 30 km search it would have nothing beyond the ring to dim.
      const key = keyWithoutRange(url);
      const cached = previewCache.get(key);
      if (cached && cached.rangeKm >= radiusKm * PREVIEW_RANGE_FACTOR) {
        return answerFrom(cached);
      }
      // Registered before the first await, so the moment the shell has asked
      // for this preview an import of the same search knows it is coming.
      const flight: RemotePreviewFlight = {
        // The radius this body actually covers, not the one asked for: a later,
        // narrower search may reuse it, a wider one may not.
        rangeKm: radiusKm * PREVIEW_RANGE_FACTOR,
        body: fetchPreviewBody(url, values, radiusKm * PREVIEW_RANGE_FACTOR),
      };
      previewFlights.set(key, flight);
      try {
        const body = await flight.body;
        // Cached before the flight is forgotten, so the search is never
        // covered by neither.
        rememberBounded(previewCache, key, body, PREVIEW_CACHE_LIMIT);
        return answerFrom(body);
      } finally {
        if (previewFlights.get(key) === flight) {
          previewFlights.delete(key);
        }
      }
    }

    async function fetchPreviewBody(url: URL, values: QueryValues, rangeKm: number): Promise<RemotePreviewBody> {
      const headers = await requestHeaders(values);
      const text = await withRequestTimeout(`${label} preview`, async (signal) => {
        const response = await fetch(url.toString(), { headers, signal });
        if (!response.ok) {
          throw new Error(`${actionLabel} preview failed: HTTP ${response.status}`);
        }
        return response.text();
      });
      const parsed = parseRxfRecords(text, { source: adapterId });
      return { records: parsed.records, unusable: parsed.unusable, unusablePositions: parsed.unusablePositions, rangeKm };
    }

    // Previews asked for and not yet answered, by the same key as the cache.
    const previewFlights = new Map<string, RemotePreviewFlight>();

    // These directories filter upstream and accept a country on its own, so
    // a query with no position is a whole-country search rather than an
    // unfilled form -- which is what the located dimension on repeater_import
    // below measures. A query with neither is not a search at all: measured
    // live, RepeaterBook answers one with its entire directory, 18.4 MB
    // (see FINDINGS.md). Either filter clears the first requirement. A
    // position bounds nothing without its range, though -- only the range
    // does (FINDINGS.md again) -- so with no country the range is required
    // too, or clearing the Range box is the unfiltered query by another route.
    const requires: QueryRequirement[] = [
      { keys: ["country", "position"], message: COUNTRY_OR_POSITION_REQUIRED_MESSAGE },
      { keys: ["country", "radius"], message: RANGE_OR_COUNTRY_REQUIRED_MESSAGE },
    ];

    // The preview, fetched or on its way, that already holds everything Query
    // API would get for these values: the same filters and position, over at
    // least the radius. The map shows a preview before the button is pressed,
    // so asking the directory again -- and, for RepeaterBook, waiting out a
    // second bot check for it -- would only fetch what is already here.
    function coveringPreview(values: QueryValues):
      { cached: RemotePreviewBody } | { pending: Promise<RemotePreviewBody> } | null {
      const radiusKm = Number(values.radius);
      if (!values.position || !Number.isFinite(radiusKm) || radiusKm <= 0) {
        return null;
      }
      const key = keyWithoutRange(buildQueryUrl(values, radiusKm));
      const cached = previewCache.get(key);
      if (cached && cached.rangeKm >= radiusKm) {
        return { cached };
      }
      const flight = previewFlights.get(key);
      return flight && flight.rangeKm >= radiusKm ? { pending: flight.body } : null;
    }

    // What the directory would have sent for exactly `radiusKm` around
    // `position`, cut from a body fetched for more. The directory keeps a
    // repeater by great-circle distance (haversine, as here; its 6371 km Earth
    // and this one's 6371.0088 km differ by centimetres at these ranges), so a
    // narrower search is a subset of a wider one. One with no position is
    // kept, as the preview caption counts it among what Query API inserts.
    function keptWithin(position: QueryPosition, radiusKm: number) {
      return (latitude: number | null, longitude: number | null) => latitude === null
        || longitude === null
        || haversineKm(position.latitude, position.longitude, latitude, longitude) <= radiusKm;
    }

    function withinRadius(body: RemotePreviewBody, position: QueryPosition, radiusKm: number):
      { records: RepeaterRecord[]; unusable: SkippedRepeater[] } {
      const kept = keptWithin(position, radiusKm);
      return {
        records: body.records.filter((record) => kept(record.latitude, record.longitude)),
        unusable: unusableWithin(body, position, radiusKm),
      };
    }

    // The body's unusable entries within `radiusKm`, by the same rule.
    function unusableWithin(body: RemotePreviewBody, position: QueryPosition, radiusKm: number): SkippedRepeater[] {
      const kept = keptWithin(position, radiusKm);
      return body.unusable.filter((entry) => {
        const at = body.unusablePositions.get(entry) || null;
        return kept(at?.latitude ?? null, at?.longitude ?? null);
      });
    }

    // The covering preview's body, waiting for it if it is still on its way.
    // A preview that fails leaves the import to ask for itself.
    async function previewBodyFor(values: QueryValues): Promise<RemotePreviewBody | null> {
      const covering = coveringPreview(values);
      if (!covering) {
        return null;
      }
      if ("cached" in covering) {
        return covering.cached;
      }
      return covering.pending.catch(() => null);
    }

    return {
      id: key,
      logPrefix: actionLabel.toUpperCase(),
      toolbarButton,
      // Proxy-dependent sources have null endpoints when the configured base
      // is blank. IRTS always receives its default api.webchirp.org endpoints.
      available: Boolean(apiUrl && metaUrl),
      requires,
      importCoverage: (values) => {
        const covering = coveringPreview(values);
        return !covering ? "request" : "cached" in covering ? "cached" : "pending";
      },
      title: `Query ${label}`,
      label,
      actionLabel,
      insertLabel,
      attribution,
      fields: [
        { kind: "select", key: "country", label: "Country", placeholder: "Any country", optionsKey: "country" },
        // The same starting selection as RSGB: the two bands a handheld can
        // work, on FM. The values are the dictionary's own (lowercase); a
        // dictionary that lacks one simply leaves it unticked.
        { kind: "checkboxGroup", key: "bands", label: "Band", name: "band", optionsKey: "bands", defaults: ["2m", "70cm"] },
        { kind: "checkboxGroup", key: "modes", label: "Mode", name: "mode", optionsKey: "modes", defaults: ["fm"] },
        { kind: "checkbox", key: "only", label: "Only working", checked: true },
        // A short number, so it shares the checkbox's row rather than taking
        // one of its own.
        { kind: "number", key: "radius", label: "Range (km)", min: 1, step: 1, value: 30, sameRow: true },
        // Above the coordinates because it is how most people know where they
        // are: picking a place fills latitude, longitude and the locator and
        // recentres the preview, so the two rows below read as the result of
        // this one rather than as something to fill in by hand.
        { kind: "city", key: "city", label: "Place name", placeholder: "e.g. Warszawa" },
        { kind: "position", locatorPlaceholder: "e.g. JO91GG" },
        ...(siteKey ? [{ kind: "turnstile" as const, key: TURNSTILE_FIELD_KEY, siteKey }] : []),
      ],
      loadOptions: () => {
        if (!optionsPromise) {
          optionsPromise = (async () => {
            // The whole exchange runs under one deadline, body read included:
            // this fetch is what the modal blocks on while it opens, so a
            // stalled proxy would otherwise leave the toolbar click doing nothing
            // visible for minutes.
            const text = await withRequestTimeout(`${label} dictionary request`, async (signal) => {
              const response = await fetch(metaUrl, { signal });
              if (!response.ok) {
                throw new Error(`Dictionary request failed: HTTP ${response.status}`);
              }
              return response.text();
            });
            const parsed = parsePrzemiennikiMetaJson(text);
            log.logDebug(`Loaded ${label} filter options from /meta.`);
            return {
              country: countryOptions(parsed.countries),
              bands: bandOptions(parsed.bands),
              modes: markUnsupportedModes(parsed.modes),
            };
          })().catch((error) => {
            optionsPromise = null;
            throw error;
          });
        }
        return optionsPromise;
      },
      query: async (values, purpose, signal) => {
        if (purpose === "preview") {
          return previewRemote(values);
        }
        // The query the Query API button runs: exactly the radius asked for.
        const country = String(values.country || "").trim().toLowerCase();
        // The backstop behind the modal's gate, and the one that matters most:
        // a query no filter bounds is answered in full, so reaching the
        // network here costs the user an 18 MB download and a codeplug with
        // every repeater on the continent in it.
        const unmet = unmetRequirement({ requires }, values);
        if (unmet) {
          throw new RepeaterInputError(unmet);
        }
        const url = buildQueryUrl(values, values.radius);
        log.setStatus(`Querying ${label}...`);
        const preview = await previewBodyFor(values);
        let found: { records: RepeaterRecord[]; unusable: SkippedRepeater[] };
        if (preview && values.position) {
          found = withinRadius(preview, values.position, Number(values.radius));
        } else {
          // Both the request and the body read sit inside the deadline: the
          // error-path read of a failed response can stall exactly as the success
          // path can, and either one strands the submit button on "Querying...".
          const headers = await requestHeaders(values);
          const text = await withRequestTimeout(`${label} query`, async (requestSignal) => {
            const response = await fetch(url.toString(), { headers, signal: requestSignal });
            if (!response.ok) {
              const body = await response.text();
              throw new Error(`${actionLabel} query failed: HTTP ${response.status}\n${body.slice(0, 800)}`);
            }
            return response.text();
          }, undefined, signal);
          found = parseRxfRecords(text, { source: adapterId });
        }
        const fetched = found.records.length + found.unusable.length;
        return {
          records: found.records,
          unusable: found.unusable,
          preferredModes: rxfPreferredModes(queriedModes(values)),
          onImported: (inserted) => {
            // result_count is the point of this event: a query that returns
            // nothing means the filters or the proxy are wrong, and today
            // that is invisible. It counts what the directory sent, inserted
            // or not. The country code is a filter the user picked from a
            // fixed list; the coordinates are never reported.
            trackEvent("repeater_import", {
              repeater_source: key,
              country: country || "any",
              located: values.position ? "yes" : "no",
              result_count: fetched,
            });
            log.logDebug(`${actionLabel.toUpperCase()} QUERY ${url.toString()}${preview ? " (answered from the map preview)" : ""}`);
            log.logDebug(`${actionLabel.toUpperCase()} RESULTS ${fetched} fetched, ${inserted} inserted`);
          },
        };
      },
    };
  }

  // Display names follow the other sources' dictionary casing ("2m", "fm",
  // "dstar"), so band and mode lists read the same in every modal; the values
  // behind them stay the API's own flags and band codes.
  const RSGB_MODE_LABELS: Readonly<Record<string, string>> = { A: "fm", D: "dstar" };

  // Modes the directory carries but the import does not offer, because a
  // channel row cannot express them usefully (see RSGB_MODES in web/js/rsgb.ts).
  // Shown disabled rather than hidden, so their absence reads as a decision
  // and not a gap; the values are the API's mode flags.
  const RSGB_UNSUPPORTED_MODES = [
    { value: "M", label: "dmr" },
    { value: "P", label: "p25" },
    { value: "N", label: "nxdn" },
    { value: "7", label: "m17" },
  ];

  // RSGB/ETCC: the API only knows how to return a locator square, so distance,
  // band and mode are all applied client-side after a square fan-out. It also
  // needs no CORS proxy, so it stays available on deployments where the other
  // two are disabled. Filter options are static — the API's documented flag
  // table and its observed band values, not a dictionary endpoint (the API has
  // none) — so the modal opens without a network round trip.
  function rsgbAdapter(): RepeaterDirectoryAdapter {
    const actionLabel = "RSGB ETCC";
    // Records keyed by locator square. RSGB costs one ~75 kB request per
    // square and a radius spans several, so only stepping into a new square
    // costs a request.
    const squareCache = new Map<string, RsgbRecord[]>();

    // Fetch only the squares not already held, then answer from the union.
    //
    // The cached squares are read out *before* the fetch is awaited. A second
    // call can run during that await -- the submitted query starting while a
    // superseded preview is still downloading -- and its eviction must not be
    // able to empty a square this call has already classified as cached. With
    // the records in hand up front, nothing that happens to the cache
    // afterwards can change this plan's answer, so eviction needs no notion
    // of in-flight plans.
    //
    // `onSquare` is called once per square of the plan, whether it was fetched
    // now or served from the cache, and says which, so the debug panel keeps a
    // line per square however little of the plan cost a request this time.
    async function recordsForSquares(
      squares: string[],
      { onSquare, signal }: {
        onSquare?: (square: { locator: string; count: number; cached: boolean }) => void;
        signal?: AbortSignal;
      } = {},
    ) {
      const held = new Map<string, RsgbRecord[]>();
      const missing: string[] = [];
      for (const locator of squares) {
        const cached = squareCache.get(locator);
        if (cached) {
          held.set(locator, cached);
        } else {
          missing.push(locator);
        }
      }
      if (missing.length > 0) {
        const fetched = await fetchRsgbRecords({ squares: missing, signal });
        // fetchRsgbRecords returns one flat list, so the records are put back
        // under the square they came from. A square that legitimately holds no
        // repeaters caches as an empty list, which is what stops it being
        // re-requested on every redraw. A record whose locator names a square
        // outside the request is filed under the first square asked for rather
        // than dropped on an assumption about the API nothing here verifies;
        // it is outside the radius either way, so the distance filter drops it.
        const buckets: Map<string, RsgbRecord[]> = new Map(missing.map((locator) => [locator, []]));
        // missing is non-empty in this branch, so its first square has a bucket.
        const firstBucket = buckets.get(missing[0]) as RsgbRecord[];
        for (const record of fetched) {
          const locator = String(record?.locator || "").slice(0, 4).toUpperCase();
          (buckets.get(locator) || firstBucket).push(record);
        }
        for (const [locator, records] of buckets) {
          held.set(locator, records);
          rememberBounded(squareCache, locator, records, PREVIEW_CACHE_LIMIT);
        }
      }
      if (typeof onSquare === "function") {
        for (const locator of squares) {
          onSquare({
            locator,
            // Every square asked for is held by now: cached, or filed above.
            count: held.get(locator)?.length ?? 0,
            cached: !missing.includes(locator),
          });
        }
      }
      return squares.flatMap((locator) => held.get(locator) ?? []);
    }

    // Filtered entries as records, with the query's mode selection. An entry
    // filterRsgbRecords() let through has a frequency, but not necessarily
    // one in whole hertz; one without is reported, not dropped, when it is
    // within `radiusKm` (DirectoryAnswer.unusable), as the preview's entries
    // reach past it.
    function answerFrom(entries: readonly RsgbEntry[], modes: readonly string[], radiusKm: number): DirectoryAnswer {
      const records: RepeaterRecord[] = [];
      const unusable: SkippedRepeater[] = [];
      for (const entry of entries) {
        const record = rsgbToRepeaterRecord(entry);
        if (record) {
          records.push(record);
        } else if (entry.distanceKm <= radiusKm) {
          unusable.push({ repeater: String(entry.record?.repeater || "").trim(), reason: "frequency" });
        }
      }
      // The mode selection goes to the builder as well as the filter, so a
      // D-STAR query gets the DV side of a mixed-mode repeater, not its FM one.
      return { records, unusable, preferredModes: rsgbPreferredModes(modes) };
    }

    // RSGB filters client-side, so the preview is the real filter run over the
    // squares in reach -- no widened request needed. Everything the fan-out
    // covers is offered to the map, and sourceFromAdapter dims what the radius
    // excludes. The caller has checked the position and radius.
    async function previewRsgb(values: QueryValues, position: QueryPosition): Promise<DirectoryAnswer> {
      const radiusKm = Number(values.radius);
      const plan = squaresForRadius(position.latitude, position.longitude, radiusKm);
      if (plan.squares.length === 0) {
        return { records: [], unusable: [] };
      }
      const deduped = dedupeRsgbRecords(await recordsForSquares(plan.squares));
      const modes = values.modes.length > 0 ? values.modes : ["A"];
      // No radius: the distance filter is what the ring already draws, and
      // applying it here would throw away the out-of-range stations that are
      // the most useful thing on the map.
      const entries = filterRsgbRecords(deduped, {
        latitude: position.latitude,
        longitude: position.longitude,
        bands: values.bands,
        modes,
        onlyOperational: values.only,
      });
      return { ...answerFrom(entries, modes, radiusKm), truncated: plan.truncated };
    }

    // The query the Query API button runs.
    async function importRsgb(values: QueryValues, signal?: AbortSignal): Promise<DirectoryAnswer | null> {
      const position = values.position;
      if (!position) {
        throw new RepeaterInputError(POSITION_REQUIRED_MESSAGE);
      }
      const radiusKm = values.radius;
      if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
        throw new RepeaterInputError("Distance must be a positive number of kilometres.");
      }

      const plan = squaresForRadius(position.latitude, position.longitude, radiusKm);
      if (plan.squares.length === 0) {
        log.setStatus("No locator squares fall within that distance.");
        return null;
      }
      if (plan.truncated) {
        // A clipped plan queries a subset of the area, so say so rather than
        // letting a short result read as "that is everything nearby".
        log.logDebug(`RSGB PLAN truncated to ${plan.squares.length} of ${plan.considered} squares`);
        log.setStatus(`Distance spans ${plan.considered} squares; querying the ${plan.squares.length} nearest.`);
      }

      log.setStatus(`Querying RSGB ETCC for ${plan.squares.length} locator square(s)...`);
      log.logDebug(`RSGB QUERY ${plan.squares.join(", ")} r=${radiusKm}km`);

      // Through the cache the preview fills, so pressing Query API after
      // watching the preview does not download every square a second time.
      const records = await recordsForSquares(plan.squares, {
        signal,
        onSquare: ({ locator, count, cached }) => log.logDebug(
          `RSGB SQUARE ${locator} -> ${count}${cached ? " (cached)" : ""}`,
        ),
      });
      const deduped = dedupeRsgbRecords(records);
      // An empty selection must not fall through to filterRsgbRecords()'s
      // "any mode" convention: the form presents dmr/p25/nxdn/m17 as
      // unavailable, and "any" would let those records through on a radio
      // that advertises them. No selection means analogue only.
      const modes = values.modes.length > 0 ? values.modes : ["A"];
      const entries = filterRsgbRecords(deduped, {
        latitude: position.latitude,
        longitude: position.longitude,
        radiusKm,
        bands: values.bands,
        modes,
        onlyOperational: values.only,
      });

      log.logDebug(`RSGB RESULTS ${records.length} fetched, ${deduped.length} unique, ${entries.length} matched`);

      return {
        ...answerFrom(entries, modes, radiusKm),
        onImported: (inserted) => {
          // result_count is the point of this event: a query that returns
          // nothing means the filters, the radius or the API are wrong, and
          // that is invisible otherwise. Here it counts the rows inserted. The
          // band and mode filters and the position are never reported.
          trackEvent("repeater_import", {
            repeater_source: "rsgb",
            located: "yes",
            result_count: inserted,
          });
        },
      };
    }

    return {
      id: "rsgb",
      logPrefix: "RSGB",
      toolbarButton: "channelImportRsgbEl",
      available: true,
      // The one source with no second way to narrow a search: the fan-out is
      // over the locator squares around a point, so with nothing to centre on
      // there is no request to make. The shared modal
      // (web/js/ui/repeater-query.ts) reads this and keeps Query API disabled
      // until the form has one, which is why the guard in importRsgb above is
      // now only a backstop.
      requires: [{ keys: ["position"], message: POSITION_REQUIRED_MESSAGE }],
      title: "Query RSGB ETCC API",
      label: "RSGB ETCC",
      actionLabel,
      insertLabel: "RSGB ETCC",
      fields: [
        // The directory is UK-only, so the country is fixed rather than
        // chosen: a picker with one entry is a control that cannot do
        // anything. Its value is what keeps the Place name lookup in the UK.
        {
          kind: "fixed",
          key: "country",
          label: "Country",
          text: `${flagEmojiFromCountryCode(RSGB_COUNTRY_CODE)} ${RSGB_COUNTRY_LABEL}`,
          value: RSGB_COUNTRY_CODE,
        },
        {
          kind: "checkboxGroup",
          key: "bands",
          label: "Band",
          name: "band",
          options: RSGB_BANDS.map((band) => ({ value: band, label: band.toLowerCase(), title: band.toLowerCase() })),
          defaults: RSGB_DEFAULT_BANDS,
        },
        {
          kind: "checkboxGroup",
          key: "modes",
          label: "Mode",
          name: "mode",
          options: [
            ...RSGB_MODES.map((mode) => ({
              value: mode.value,
              label: RSGB_MODE_LABELS[mode.value] || mode.label,
              title: `${mode.label} (${mode.value})`,
            })),
            ...RSGB_UNSUPPORTED_MODES.map((mode) => ({
              ...mode,
              disabled: true,
              title: UNSUPPORTED_MODE_TOOLTIP,
            })),
          ],
          defaults: RSGB_DEFAULT_MODES,
        },
        { kind: "checkbox", key: "only", label: "Only operational", checked: true },
        {
          kind: "number",
          key: "radius",
          label: "Distance (km)",
          min: 1,
          max: 500,
          step: 1,
          value: RSGB_DEFAULT_RADIUS_KM,
          sameRow: true,
        },
        // Above the coordinates because it is how most people know where they
        // are: picking a place fills latitude, longitude and the locator and
        // recentres the preview, so the two rows below read as the result of
        // this one rather than as something to fill in by hand.
        { kind: "city", key: "city", label: "Place name", placeholder: "e.g. Manchester" },
        { kind: "position", locatorPlaceholder: "e.g. IO91WM" },
      ],
      loadOptions: null,
      query: (values, purpose, signal) => {
        if (purpose === "preview" && values.position) {
          return previewRsgb(values, values.position);
        }
        return importRsgb(values, signal);
      },
    };
  }

  // The registered directories, in toolbar order. Adding one is a parser into
  // RepeaterRecord plus an adapter here (see web/js/repeater-record.ts).
  const adapters: RepeaterDirectoryAdapter[] = [
    remoteDirectoryAdapter({
      key: "przemienniki",
      label: "przemienniki.net",
      actionLabel: "Przemienniki",
      insertLabel: "przemienniki",
      toolbarButton: "channelImportPrzemiennikiEl",
      sourceEndpoints: endpoints?.przemienniki,
    }),
    remoteDirectoryAdapter({
      key: "repeaterbook",
      label: "repeaterbook.com",
      actionLabel: "RepeaterBook",
      insertLabel: "repeaterbook",
      toolbarButton: "channelImportRepeaterbookEl",
      sourceEndpoints: endpoints?.repeaterbook,
      // The only directory whose API asks for a Turnstile token.
      turnstileSiteKey,
      turnstileBypassToken,
      // RepeaterBook's terms ask that its data be credited where it is shown.
      attribution: { text: "Data courtesy of RepeaterBook.com", url: "https://www.repeaterbook.com/" },
    }),
    remoteDirectoryAdapter({
      key: "irts",
      label: "IRTS",
      actionLabel: "IRTS",
      insertLabel: "IRTS",
      toolbarButton: "channelImportIrtsEl",
      sourceEndpoints: endpoints?.irts,
    }),
    rsgbAdapter(),
  ];
  return adapters;
}
