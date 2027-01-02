import assert from "node:assert/strict";
import test from "node:test";

import {
  RepeaterInputError,
  createRepeaterSources,
  unmetRequirement,
} from "../../web/js/ui/repeater-sources.ts";

// Telling a form the user can fix from a directory that is down. Both surface
// the same way in the UI, so the distinction exists only for telemetry: the one
// catch in web/js/ui/repeater-query.ts records an input error as "blocked" and
// everything else as "failed", and without the type they are the same string in
// the same Error and every missing location inflates the service failure rate an
// alert would watch.

// Minimal ctx for building the sources. The validation branches under test throw
// before any of these are reached; they exist so the factory can be called at
// all, and a real query would need the whole UI controller.
function stubContext() {
  return {
    log: { setStatus() {}, logDebug() {} },
    state: {},
    table: { buildRows: async (build) => build({}), insertRowsAtSelectionOrEnd() {} },
  };
}

function sourceNamed(key) {
  const sources = createRepeaterSources(stubContext(), {
    endpoints: {
      rsgb: "https://api.example.test/rsgb",
      przemienniki: { apiUrl: "https://api.example.test/przemienniki", metaUrl: "https://api.example.test/przemienniki/meta" },
      repeaterbook: { apiUrl: "https://api.example.test/repeaterbook", metaUrl: "https://api.example.test/repeaterbook/meta" },
    },
  });
  const source = sources.find((entry) => entry.key === key);
  assert.ok(source, `the ${key} source is missing, so the rest of this file proves nothing`);
  return source;
}

function rsgbSource() {
  return sourceNamed("rsgb");
}

test("a query with no location is an input error, not a directory failure", async () => {
  await assert.rejects(
    () => rsgbSource().runQuery({ position: null, radius: 25 }),
    RepeaterInputError,
  );
});

test("a query with a non-positive distance is an input error", async () => {
  const rsgb = rsgbSource();
  const position = { latitude: 53.4, longitude: -2.9 };
  await assert.rejects(() => rsgb.runQuery({ position, radius: 0 }), RepeaterInputError);
  await assert.rejects(() => rsgb.runQuery({ position, radius: -5 }), RepeaterInputError);
  await assert.rejects(() => rsgb.runQuery({ position, radius: Number.NaN }), RepeaterInputError);
});

test("a directory that answers with an error is not an input error", async (t) => {
  // The half that matters: if a real service failure also came back as a
  // RepeaterInputError, every outage would be filed as "blocked" and the metric
  // would report the directories as healthy while nobody could query them.
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => "upstream down" });
  t.after(() => {
    globalThis.fetch = previous;
  });

  await assert.rejects(
    () => rsgbSource().runQuery({ position: { latitude: 53.4, longitude: -2.9 }, radius: 25 }),
    (error) => error instanceof Error && !(error instanceof RepeaterInputError),
  );
});

test("a country-filtered query with no filter at all is an input error", async () => {
  // Measured live: repeaterbook.com answers a query with neither a country nor
  // a position by sending its entire directory, 18.4 MB (FINDINGS.md). The
  // modal keeps the button disabled, and this is the check behind it -- the
  // one place that stops the request rather than reporting it afterwards.
  const repeaterbook = sourceNamed("repeaterbook");
  await assert.rejects(
    () => repeaterbook.runQuery({ country: "", position: null, radius: 30 }),
    RepeaterInputError,
  );
});

test("either filter on its own satisfies a country-filtered source", () => {
  // The rule the modal reads off the source, rather than the rule the modal
  // hard-codes: a source that gains a filter declares it here and the button
  // follows.
  const repeaterbook = sourceNamed("repeaterbook");
  const position = { latitude: 52.2297, longitude: 21.0122 };
  assert.match(unmetRequirement(repeaterbook, { country: "", position: null }), /Choose a country/);
  assert.equal(unmetRequirement(repeaterbook, { country: "pl", position: null }), "");
  assert.equal(unmetRequirement(repeaterbook, { country: "", position, radius: 30 }), "");

  // RSGB has no second way in: it fans out over the squares around a point.
  const rsgb = rsgbSource();
  assert.match(unmetRequirement(rsgb, { country: "gb", position: null }), /Set a location first/);
  assert.equal(unmetRequirement(rsgb, { position }), "");
});

test("a located country-filtered query with no range is an input error", async (t) => {
  // Coordinates alone bound nothing: only the range does (FINDINGS.md,
  // only-the-range-bounds-an-rxf-query), so a location with the Range box
  // cleared is the unfiltered 18 MB query again. A country still bounds the
  // search on its own, so choosing one clears this as it clears the other.
  const repeaterbook = sourceNamed("repeaterbook");
  const position = { latitude: 52.2297, longitude: 21.0122 };
  for (const radius of [Number.NaN, 0, -5]) {
    assert.match(unmetRequirement(repeaterbook, { country: "", position, radius }), /Set a range/, `radius ${radius}`);
  }
  assert.equal(unmetRequirement(repeaterbook, { country: "pl", position, radius: Number.NaN }), "");

  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, text: async () => "<rxf><perspective>repeater</perspective></rxf>" };
  };
  t.after(() => {
    globalThis.fetch = previous;
  });
  await assert.rejects(
    () => repeaterbook.runQuery(
      { country: "", position, radius: Number.NaN, bands: [], modes: [], only: true },
      new AbortController().signal,
    ),
    (error) => error instanceof RepeaterInputError && /Set a range/.test(error.message),
  );
  assert.deepEqual(calls, [], "the query never reached the network");
});

test("a country of nothing but spaces is no filter", async (t) => {
  // The query URL trims the country and leaves out one that is then empty, so
  // the check that guards it must not count it either: the modal's select
  // never holds such a value, but runQuery has callers other than the modal.
  const repeaterbook = sourceNamed("repeaterbook");
  const position = { latitude: 52.2297, longitude: 21.0122 };
  assert.match(unmetRequirement(repeaterbook, { country: " ", position: null }), /Choose a country/);
  assert.match(unmetRequirement(repeaterbook, { country: " ", position, radius: Number.NaN }), /Set a range/);

  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, text: async () => "<rxf><perspective>repeater</perspective></rxf>" };
  };
  t.after(() => {
    globalThis.fetch = previous;
  });
  await assert.rejects(
    () => repeaterbook.runQuery(
      { country: " ", position: null, radius: 30, bands: [], modes: [], only: true },
      new AbortController().signal,
    ),
    (error) => error instanceof RepeaterInputError && /Choose a country/.test(error.message),
  );
  assert.deepEqual(calls, [], "the query never reached the network");
});
