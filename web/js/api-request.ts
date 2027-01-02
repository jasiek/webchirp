import { traceApiRequest } from "./sentry.ts";

// Run every directory, city and callsign exchange through one body-aware path.
// The consumer owns HTTP validation and reading the body; telemetry ends only
// after that work settles. Injected fetches use the same path in headless tests.
export function apiRequest<T>(
  url: string,
  init: RequestInit,
  consume: (response: Response) => T | Promise<T>,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<T> {
  return traceApiRequest(url, async (traceHeaders) => {
    let options = init;
    try {
      const added = Object.entries(traceHeaders);
      if (added.length > 0) {
        const headers = new Headers(init.headers);
        for (const [name, value] of added) {
          headers.set(name, value);
        }
        options = { ...init, headers };
      }
    } catch {
      // Malformed telemetry must not affect the request's original options.
    }
    return consume(await fetchImpl(url, options));
  });
}
