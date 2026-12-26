// Match parsed CHIRP image metadata against the radio catalog so the correct
// driver module can be imported before image detection runs. CHIRP's
// directory.get_radio_by_image only searches drivers that are already
// imported, so the caller must resolve module names from metadata up front.
//
// The governing constraint: a resolved-but-WRONG match is worse than no match,
// because it suppresses the all-drivers fallback that would have found the
// right driver. So this must be at least as precise as the detection it front-
// runs — which compares VENDOR/MODEL/VARIANT across `rclass.ALIASES + [rclass]`
// (chirp/chirp/directory.py) — and must report ambiguity rather than guessing.

import { isPythonError } from "./runtime-errors.ts";
import { errorFields } from "./error-details.ts";
import type { CatalogRadio, ImageMetadata } from "./runtime-rpc.ts";

type RadioIdentity = { vendor: string; model: string; variant?: string };

function identitiesFor(radio: CatalogRadio): RadioIdentity[] {
  if (Array.isArray(radio.aliases) && radio.aliases.length > 0) {
    return radio.aliases;
  }
  // Catalogs built before aliases were recorded still match on the class's own
  // identity.
  return [{ vendor: radio.vendor, model: radio.model, variant: radio.variant || "" }];
}

function matchesIdentity(radio: CatalogRadio, vendor: string, model: string, variant: string | null): boolean {
  const directMatch = identitiesFor(radio).some((identity) => {
    if (String(identity.vendor || "") !== vendor || String(identity.model || "") !== model) {
      return false;
    }
    // CHIRP skips the variant comparison when the image records none, but a
    // recorded variant must match exactly — that is what separates
    // uvk5_egzumer.UVK5RadioEgzumer ("egzumer") from the plain uvk5 drivers.
    return variant === null || String(identity.variant || "") === variant;
  });
  if (directMatch) {
    return true;
  }
  // CHIRP's @directory.model_compat populates directory.MODEL_COMPAT only once
  // a driver is imported, so the catalog records those former identities here.
  // A 2-tuple @model_compat(vendor, model) omits variant and matches any; a
  // 3-tuple records variant and matches that variant alone.
  return (radio.compat || []).some((entry) => {
    if (String(entry.vendor || "") !== vendor || String(entry.model || "") !== model) {
      return false;
    }
    return entry.variant === undefined || variant === String(entry.variant);
  });
}

export function findCatalogRadioForImageMetadata(
  radioCatalog: readonly CatalogRadio[] | null | undefined,
  metadata: ImageMetadata | null | undefined,
): CatalogRadio | null {
  if (!metadata?.hasMetadata) {
    return null;
  }
  const catalog = Array.isArray(radioCatalog) ? radioCatalog : [];
  const vendor = String(metadata.vendor || "");
  const model = String(metadata.model || "");
  // null means the trailer records no variant, which CHIRP treats as "any";
  // "" is an explicitly empty variant and must match one.
  const variant =
    metadata.variant === undefined || metadata.variant === null
      ? null
      : String(metadata.variant);

  // The metadata rclass is the concrete driver class name, so it is the most
  // precise selector when the class still exists in the catalog. It often does
  // not: CHIRP stamps the synthetic "DynamicRadioAlias" whenever detection went
  // through an alias, so vendor/model is the common path rather than a rare
  // fallback.
  const rclass = String(metadata.rclass || "");
  if (rclass && vendor && model) {
    // A class name is not unique across modules (TS480Radio exists in both
    // kenwood_live and ts480), and a class can be renamed out from under an
    // image, so a name match only counts when the recorded identity agrees.
    const byClass = catalog.filter(
      (radio) => radio.className === rclass && matchesIdentity(radio, vendor, model, variant),
    );
    if (byClass.length === 1) {
      return byClass[0];
    }
  }

  // Fall back to vendor/model/variant identity, which survives driver class
  // renames and is what CHIRP itself compares.
  if (!vendor || !model) {
    return null;
  }

  const matches = catalog.filter((radio) => matchesIdentity(radio, vendor, model, variant));
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    // Several drivers claim this identity (12 vendor/model pairs do, and
    // ('Quansheng','UV-K5') alone has four). Picking one would suppress the
    // sweep that can actually tell them apart, so decline to guess.
    return null;
  }
  return null;
}

// Only a detection failure is worth a retry. `ImageDetectionError`
// (web/python/webchirp_bridge/runtime_errors.py)
// means no imported driver claimed the image, which importing the rest can fix;
// every other failure (not a clone-mode image, a bad payload, a driver blowing
// up while reading memories) is about the image itself and would still fail
// after the sweep — so retrying would just cost ~20 s in the browser before
// surfacing the same error. The class is read off the RuntimeCallError the
// dispatcher throws (web/js/runtime-errors.ts), so the class name is the
// contract; see the Python docstring.
export function isImageDetectionFailure(error: unknown): boolean {
  return isPythonError(error, "ImageDetectionError");
}

// Detection after a fast-path resolve, with the all-drivers sweep as a
// backstop. Matching can be wrong in ways the catalog cannot see — a driver
// whose match_model rejects an image its metadata claims, a future CHIRP that
// records something new — and without this retry a wrong match is worse than
// no match at all, because it skips the sweep that would have succeeded.
// Injectable rather than inlined so it can be tested without a Pyodide runtime.
export async function loadImageWithDriverFallback<T>({
  resolvedDriver,
  loadImage,
  importAllDrivers,
  log,
}: {
  /** The catalog entry metadata resolved to, or null. */
  resolvedDriver: Pick<CatalogRadio, "module" | "className"> | null;
  loadImage: () => Promise<T>;
  importAllDrivers: () => Promise<unknown>;
  log?: ((message: string) => void) | null;
}): Promise<T> {
  if (!resolvedDriver) {
    await importAllDrivers();
    return loadImage();
  }
  try {
    return await loadImage();
  } catch (error) {
    if (!isImageDetectionFailure(error)) {
      throw error;
    }
    log?.(
      `IMAGE detection failed with ${resolvedDriver.module}.${resolvedDriver.className} `
      + `(${errorFields(error).message || error}); retrying against all drivers`,
    );
    await importAllDrivers();
    return loadImage();
  }
}
