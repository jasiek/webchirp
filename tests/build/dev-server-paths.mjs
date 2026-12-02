// The dev server maps a request URL onto a file under the directory it serves
// (scripts/dev-server-paths.ts). A request it cannot decode must be answered
// 400 rather than throw out of the request handler and take the server down,
// and a path that leaves the root must be refused 403 -- including one into a
// sibling directory whose name merely starts with the root's.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { resolveRequestPath } from "../../scripts/dev-server-paths.ts";
import { repoRoot } from "../support/repo-paths.mjs";

const ROOT = path.join(repoRoot, "web");

test("a request names the file under the root, with / as index.html and /web/ as the root", () => {
  assert.deepEqual(resolveRequestPath(ROOT, "/"), { filePath: path.join(ROOT, "index.html") });
  assert.deepEqual(resolveRequestPath(ROOT, "/app.ts"), { filePath: path.join(ROOT, "app.ts") });
  assert.deepEqual(resolveRequestPath(ROOT, "/web/app.ts"), { filePath: path.join(ROOT, "app.ts") });
  assert.deepEqual(
    resolveRequestPath(ROOT, "/js/a%20b.ts?v=1"),
    { filePath: path.join(ROOT, "js", "a b.ts") },
  );
});

test("the query string is not decoded, so a stray % there is harmless", () => {
  assert.deepEqual(resolveRequestPath(ROOT, "/app.ts?x=%"), { filePath: path.join(ROOT, "app.ts") });
});

for (const url of ["/%", "/%E0%A4%A", "/js/%zz.ts"]) {
  test(`malformed percent-encoding ${url} is a 400, not a thrown URIError`, () => {
    assert.deepEqual(resolveRequestPath(ROOT, url), { status: 400 });
  });
}

for (const url of [
  "/../web-other/secret.txt",
  "/%2e%2e/web-other/secret.txt",
  "/web/../web-other/secret.txt",
  "/../etc/passwd",
  "/%2e%2e/%2e%2e/etc/passwd",
  "/.",
  "/web/..",
]) {
  test(`${url} is outside the files under the root and is a 403`, () => {
    assert.deepEqual(resolveRequestPath(ROOT, url), { status: 403 });
  });
}
