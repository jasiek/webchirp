// How scripts/dev-server.ts maps a request URL onto a file under the directory
// it serves. Kept apart from the server so the mapping can be tested without
// starting one: importing dev-server.ts listens on a port.
import path from "node:path";

// The file a request names, or the status to answer it with instead.
export type ResolvedRequestPath = { filePath: string } | { status: 400 | 403 };

/**
 * The file under rootDir that a request URL names: the path before any query
 * string, percent-decoded, with a leading /web/ dropped (the pages are also
 * reachable as /web/...) and / meaning index.html. A path that is not valid
 * percent-encoding is a 400 -- decodeURIComponent throws on it, and a throw
 * here would end the server process -- and one that does not resolve to a path
 * below rootDir (the root itself included) is a 403. Containment compares whole
 * path segments, so a sibling directory whose name starts with the root's
 * (web-other beside web) stays out.
 * @param rootDir The directory being served.
 * @param url The request's URL as it arrived (req.url).
 */
export function resolveRequestPath(rootDir: string, url: string): ResolvedRequestPath {
  const root = path.resolve(rootDir);
  let cleanPath: string;
  try {
    cleanPath = decodeURIComponent(url.split("?")[0] || "/");
  } catch {
    return { status: 400 };
  }
  const normalizedPath = cleanPath.startsWith("/web/")
    ? cleanPath.slice("/web".length)
    : cleanPath;
  const requested = normalizedPath === "/" ? "/index.html" : normalizedPath;
  const filePath = path.resolve(root, `.${requested}`);
  // One startsWith test, so CodeQL's path-injection check sees the guard: the
  // root itself fails it too, which is the 403 a directory gets anyway.
  if (!filePath.startsWith(root + path.sep)) {
    return { status: 403 };
  }
  return { filePath };
}
