import assert from "node:assert/strict";
import test from "node:test";

import { installIndexPage } from "../support/index-page.mjs";
import { withRadioSessions } from "../support/fake-runtime-api.mjs";

// The sidebar names the driver set the page loaded and offers the other one:
// the unofficial Quansheng set carries the bricking warning and a link back to
// CHIRP; CHIRP carries the standard warning and a link to the Quansheng set.
// A ?drivers= value the runtime does not know loads CHIRP, so the sidebar
// must say CHIRP too rather than warn about drivers that were never loaded.
async function bootWith(search) {
  const { document, restore } = installIndexPage({ url: search });
  const { createUiController } = await import("../../web/js/ui.ts");
  const ui = createUiController();
  ui.setRuntimeApi(withRadioSessions({
    listRadios: async () => ({ radios: [] }),
    getRuntimeInfo: async () => ({ chirpRevision: "test-revision" }),
    getDefaultSchema: async () => ({ headers: ["Location", "Name", "Frequency"] }),
  }));
  await ui.init(true);
  return { document, restore };
}

const CASES = [
  { search: "", unofficial: false },
  { search: "?drivers=chirp", unofficial: false },
  { search: "?drivers=", unofficial: false },
  { search: "?drivers=foo", unofficial: false },
  { search: "?drivers=quansheng", unofficial: false },
  { search: "?drivers=quansheng-unofficial", unofficial: true },
];

for (const { search, unofficial } of CASES) {
  test(`${search || "no query"} shows the ${unofficial ? "unofficial" : "CHIRP"} driver warning and one switch link`, async () => {
    const { document, restore } = await bootWith(search);
    try {
      const toQuansheng = document.querySelector("#use-quansheng-drivers");
      const toChirp = document.querySelector("#use-chirp-drivers");
      assert.equal(toQuansheng.hidden, unofficial, "the Quansheng link shows only on CHIRP drivers");
      assert.equal(toChirp.hidden, !unofficial, "the CHIRP link shows only on the unofficial drivers");
      assert.equal(document.querySelector("#unofficial-driver-warning").hidden, !unofficial);
      assert.equal(document.querySelector("#standard-driver-warning").hidden, unofficial);
      assert.equal(
        document.querySelector("#sidebar-warning").classList.contains("is-unofficial"),
        unofficial,
      );
    } finally {
      restore();
    }
  });
}
