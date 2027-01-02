import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ANALYTICS_HOSTS,
  CONSENT_KEY,
  MEASUREMENT_ID,
  REPLAY_LIMIT,
  bindInstallTracking,
  deferAnalytics,
  detectDisplayMode,
  initAnalytics,
  isAnalyticsHost,
  replayDeferredAnalytics,
  setAnalyticsConsent,
  trackEvent,
  urlWithoutQuery,
} from "../../web/js/analytics.ts";
import { makeWindow } from "../support/fake-window.mjs";
import { htmlPages, repoRoot, webDir } from "../support/repo-paths.mjs";

// Analytics fails silently by design — a dropped event looks exactly like a
// quiet day in the GA console — so the wiring is only ever checked here. The
// PWA install events matter most: they fire once per user, in a standalone
// window nobody is watching a debug log in. The host gate is checked just as
// hard: a dev server or a fork's Pages site reporting into the shared property
// is silent when it happens and unfixable afterwards, since GA4 does not let
// you delete events you wish you had not collected.
const ANALYTICS_MODULE = fs.readFileSync(path.join(webDir, "js", "analytics.ts"), "utf8");

// dataLayer holds arguments objects, not arrays.
function calls(win) {
  return (win.dataLayer || []).map((entry) => Array.from(entry));
}

function eventsNamed(win, name) {
  return calls(win).filter((call) => call[0] === "event" && call[1] === name);
}

// A fake window whose visitor accepted analytics on an earlier page, which is
// the state every test below the consent gate starts from. The gate itself is
// tested on the real pages in analytics-consent.mjs.
function consentedWindow(options) {
  const win = makeWindow(options);
  win.localStorage.setItem(CONSENT_KEY, "granted");
  return win;
}

test("display mode reports the most app-like match", () => {
  assert.equal(detectDisplayMode(makeWindow({ displayModes: ["standalone"] })), "standalone");
  assert.equal(detectDisplayMode(makeWindow({ displayModes: ["minimal-ui"] })), "minimal-ui");
  assert.equal(detectDisplayMode(makeWindow({ displayModes: ["browser"] })), "browser");
  assert.equal(detectDisplayMode(makeWindow()), "browser");
  // A window-controls-overlay window matches standalone too; the more specific
  // mode has to win or every desktop install looks the same.
  assert.equal(
    detectDisplayMode(makeWindow({ displayModes: ["window-controls-overlay", "standalone"] })),
    "window-controls-overlay",
  );
  // iOS home-screen launches never match the media query.
  assert.equal(detectDisplayMode(makeWindow({ standalone: true })), "standalone");
  assert.equal(detectDisplayMode({}), "browser");
});

test("init attaches the launch context to config, never to a bare set", () => {
  const win = consentedWindow({ displayModes: ["standalone"] });
  initAnalytics(win);

  const commands = calls(win).map((call) => call[0]);
  assert.deepEqual(commands, ["consent", "consent", "js", "config"]);

  const [, id, params] = calls(win).find((call) => call[0] === "config");
  assert.equal(id, MEASUREMENT_ID);
  // The automatic page_view is sent by config and carries its parameters.
  assert.equal(params.display_mode, "standalone");

  // Regression guard. gtag("set", {...}) reads like it sets a global parameter
  // for later hits, but GA4 does not carry custom parameters from it onto
  // events: display_mode set that way never appeared as ep.display_mode in a
  // real collect payload, verified on-device. Nothing here can observe that,
  // so the shape is pinned instead.
  assert.ok(!commands.includes("set"), 'display_mode must not be sent via gtag("set")');
});

test("config reports the page and referrer without their query strings", () => {
  // A link's query is where user data lands (a linked CSV's address, a
  // repeater search's coordinates), and gtag reports the full URL on every hit
  // unless config overrides it.
  const win = consentedWindow({
    hostname: "codeplug.org",
    href: "https://codeplug.org/?radio=uvk5&csv_url=https%3A%2F%2Fexample.com%2Fclub.csv#sha256=ab",
    referrer: "https://codeplug.org/models/quansheng-uv-k5.html?q=secret",
  });
  initAnalytics(win);

  const [, , params] = calls(win).find((call) => call[0] === "config");
  assert.equal(params.page_location, "https://codeplug.org/");
  assert.equal(params.page_referrer, "https://codeplug.org/models/quansheng-uv-k5.html");
  assert.ok(params.display_mode, "the launch context still rides along");
});

test("config leaves out a referrer the page does not have", () => {
  const win = consentedWindow({ hostname: "codeplug.org" });
  initAnalytics(win);

  const [, , params] = calls(win).find((call) => call[0] === "config");
  assert.equal(params.page_location, "https://codeplug.org/");
  // "" would be recorded by GA as a referrer value of its own.
  assert.ok(!("page_referrer" in params));
});

test("urlWithoutQuery keeps origin and path only", () => {
  assert.equal(urlWithoutQuery("https://codeplug.org/a/b.html?x=1#y"), "https://codeplug.org/a/b.html");
  assert.equal(urlWithoutQuery("https://codeplug.org"), "https://codeplug.org/");
  assert.equal(urlWithoutQuery(""), undefined);
  assert.equal(urlWithoutQuery(undefined), undefined);
  assert.equal(urlWithoutQuery("not a url"), undefined);
});

test("config keeps the app's own launch markers and nothing else from the query", () => {
  // The start_url of each install is what tells its traffic apart; a marker's
  // name with any other value is a link's text, not the app's.
  const { start_url: startUrl } = JSON.parse(fs.readFileSync(path.join(webDir, "manifest.webmanifest"), "utf8"));
  const { startUrl: androidUrl } = JSON.parse(fs.readFileSync(path.join(repoRoot, "android/twa-manifest.json"), "utf8"));
  for (const launch of [startUrl, `${androidUrl}&android_app_first_open=true`]) {
    const href = new URL(launch, "https://webchirp.org/").href;
    const win = consentedWindow({ href: `${href}&radio=uvk5&lat=51.5074` });
    initAnalytics(win);
    const [, , params] = calls(win).find((call) => call[0] === "config");
    assert.equal(params.page_location, href);
  }
  assert.equal(
    urlWithoutQuery("https://webchirp.org/?utm_source=GB3IC&android_app_first_open=51.5&utm_medium=twa"),
    "https://webchirp.org/?utm_medium=twa",
  );
});

test("only the production deployment reports", () => {
  assert.deepEqual([...ANALYTICS_HOSTS].sort(), [
    "codeplug.org",
    "webchirp.org",
  ]);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "codeplug.org" })), true);
  // The second production name for the same deployment. Apex only: neither
  // www name resolves, so no hit can ever carry one.
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "webchirp.org" })), true);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "www.webchirp.org" })), false);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "www.codeplug.org" })), false);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "localhost" })), false);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "jasiek.github.io" })), false);
  // Not a suffix match: a lookalike domain must not inherit the property.
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "evil-codeplug.org" })), false);
  assert.equal(isAnalyticsHost(makeWindow({ hostname: "evil-webchirp.org" })), false);
  assert.equal(isAnalyticsHost({}), false);
});

test("the allowlist covers the domain the site is actually served from", () => {
  // CNAME is the domain the app is served on (webchirp-hosting points the same
  // name at Cloudflare Pages). If the domain ever moves and the allowlist is not moved with it, analytics goes silent — the failure
  // that would otherwise take months to notice.
  const cname = fs.readFileSync(path.join(repoRoot, "CNAME"), "utf8").trim();
  assert.ok(ANALYTICS_HOSTS.includes(cname), `CNAME is ${cname}, which ANALYTICS_HOSTS does not include`);
});

test("nothing at all happens off the production host", () => {
  const win = makeWindow({ hostname: "localhost" });
  assert.equal(initAnalytics(win), null);
  // No vendor request, no gtag, and so no event any caller sends can escape.
  assert.deepEqual(win.injected, []);
  assert.equal(win.gtag, undefined);
  assert.deepEqual(win.dataLayer, undefined);
  assert.equal(trackEvent("radio_download", {}, win), false);
  assert.equal(win.listenerCount("appinstalled"), 0);
});

test("a first visit requests nothing until the visitor accepts", () => {
  const win = makeWindow();
  assert.equal(initAnalytics(win), null);
  assert.deepEqual(win.injected, []);
  assert.equal(win.gtag, undefined);
  setAnalyticsConsent("granted", win);
  assert.equal(win.injected.length, 1);
  assert.equal(win.localStorage.getItem(CONSENT_KEY), "granted");
});

test("the vendor tag is requested by the module, once, on the production host", () => {
  const win = consentedWindow();
  initAnalytics(win);
  assert.equal(win.injected.length, 1);
  assert.equal(win.injected[0].src, `https://www.googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}`);
  assert.equal(win.injected[0].async, true);
});

test("init is inert without a window and keeps an existing gtag", () => {
  assert.equal(initAnalytics(null), null);

  const win = consentedWindow();
  const seen = [];
  win.gtag = (...args) => seen.push(args);
  initAnalytics(win);
  // A gtag already on the page (a manually pasted snippet, say) must not be
  // replaced, or its dataLayer and ours diverge.
  assert.deepEqual(seen.map((call) => call[0]), ["consent", "consent", "js", "config"]);
});

test("trackEvent forwards params and reports when analytics is absent", () => {
  const win = consentedWindow({ displayModes: ["standalone"] });
  initAnalytics(win);
  assert.equal(trackEvent("radio_download", { radio: "Baofeng UV-5R" }, win), true);
  // Every event carries the launch context, since config parameters cannot be
  // relied on to reach events the way a bare set() cannot.
  assert.deepEqual(eventsNamed(win, "radio_download")[0][2], {
    display_mode: "standalone",
    radio: "Baofeng UV-5R",
  });

  // An explicit value still wins over the automatic one.
  trackEvent("radio_upload", { display_mode: "browser" }, win);
  assert.equal(eventsNamed(win, "radio_upload")[0][2].display_mode, "browser");

  // Blocked or stripped analytics: callers must not have to guard.
  assert.equal(trackEvent("radio_download", {}, {}), false);
  assert.equal(trackEvent("radio_download", {}, null), false);

  // Content blockers commonly leave a gtag behind that throws. A clone must not
  // fail because of what reports on it.
  const blocked = makeWindow();
  blocked.gtag = () => {
    throw new Error("blocked");
  };
  assert.equal(trackEvent("radio_download", {}, blocked), false);
});

test("an install prompt is measured without suppressing the browser's own", () => {
  const win = consentedWindow({ displayModes: ["browser"] });
  initAnalytics(win);

  let prevented = false;
  win.dispatch("beforeinstallprompt", {
    preventDefault() {
      prevented = true;
    },
  });

  const [prompt] = eventsNamed(win, "pwa_install_prompt");
  assert.ok(prompt, "beforeinstallprompt sent no event");
  assert.equal(prompt[2].display_mode, "browser");
  // Cancelling belongs to web/js/install-prompt.ts, which index.html loads and
  // about.html does not. If this module started cancelling too, about.html
  // would lose the browser's install UI with nothing to replace it.
  assert.equal(prevented, false);
});

test("the install choice is measured once the user answers", async () => {
  const win = consentedWindow();
  initAnalytics(win);

  win.dispatch("beforeinstallprompt", {
    preventDefault() {},
    userChoice: Promise.resolve({ outcome: "accepted" }),
  });
  await Promise.resolve();
  await Promise.resolve();

  const [choice] = eventsNamed(win, "pwa_install_choice");
  assert.ok(choice, "userChoice sent no event");
  assert.equal(choice[2].install_outcome, "accepted");
});

test("a prompt event without userChoice is survivable", () => {
  const win = consentedWindow();
  initAnalytics(win);
  assert.doesNotThrow(() => win.dispatch("beforeinstallprompt", { preventDefault() {} }));
  assert.doesNotThrow(() => win.dispatch("beforeinstallprompt", undefined));
  assert.equal(eventsNamed(win, "pwa_install_prompt").length, 2);
});

test("appinstalled reports the mode the install happened from", () => {
  const win = consentedWindow({ displayModes: ["browser"] });
  initAnalytics(win);
  win.dispatch("appinstalled", {});

  const [installed] = eventsNamed(win, "pwa_installed");
  assert.ok(installed, "appinstalled sent no event");
  assert.equal(installed[2].display_mode, "browser");
});

test("install tracking binds nothing on a window that cannot listen", () => {
  assert.doesNotThrow(() => bindInstallTracking({}));
  assert.doesNotThrow(() => bindInstallTracking(null));
});

test("every page loads analytics exactly once, and only through the module", () => {
  for (const page of htmlPages) {
    const html = fs.readFileSync(path.join(webDir, page), "utf8");

    const modules = html.match(/<script type="module" src="\.\/js\/analytics\.ts"><\/script>/g) || [];
    assert.equal(modules.length, 1, `${page} should load the analytics module once`);

    // A static loader tag would fetch the vendor script on every fork and dev
    // server regardless of what the host gate in the module decides.
    assert.doesNotMatch(html, /googletagmanager\.com/, `${page} requests gtag.js outside the host gate`);

    // An inline snippet left behind next to the module would config the same
    // property twice and double every page_view.
    assert.doesNotMatch(html, /gtag\(\s*['"]config['"]/, `${page} still configs gtag inline`);
  }

  const loaders = ANALYTICS_MODULE.match(/googletagmanager\.com\/gtag\/js\?id=\$\{MEASUREMENT_ID\}/g) || [];
  assert.equal(loaders.length, 1, "the module should have exactly one loader URL, built from MEASUREMENT_ID");
});

test("the encoding declaration stays inside the first 1024 bytes", () => {
  // HTML requires it there. The analytics comment above it is long enough, and
  // non-ASCII enough, to push it out if it ever moves back below.
  for (const page of htmlPages) {
    const html = fs.readFileSync(path.join(webDir, page));
    const at = html.indexOf("charset");
    assert.ok(at >= 0 && at < 1024, `${page} declares its encoding at byte ${at}`);
  }
});

// --- offline replay ----------------------------------------------------------

// Two pages of one browser: an offline one and a later online one, sharing
// localStorage the way two loads of the same origin do.
function offlineThenOnline() {
  const offline = consentedWindow({ displayModes: ["standalone"] });
  initAnalytics(offline);
  const online = makeWindow();
  online.localStorage = offline.localStorage;
  initAnalytics(online);
  return { offline, online };
}

test("an offline page's events are queued, those tracked before it knew included", () => {
  const { offline } = offlineThenOnline();
  trackEvent("app_ready", {}, offline);
  assert.equal(deferAnalytics(offline), true);
  assert.equal(trackEvent("radio_upload_success", { radio: "Baofeng UV-5R" }, offline), false, "not sent");
  assert.deepEqual(eventsNamed(offline, "app_ready"), [], "moved out, so gtag.js cannot send it too");
  assert.deepEqual(eventsNamed(offline, "radio_upload_success"), []);
  assert.ok(calls(offline).some((call) => call[0] === "config"), "only events move; the config stays");
  const queue = JSON.parse(offline.localStorage.getItem("webchirp-analytics-replay"));
  assert.deepEqual(queue.events.map((event) => event.name), ["app_ready", "radio_upload_success"]);
  assert.equal(queue.events[1].params.display_mode, "standalone", "the launch context is kept as it was");
});

test("the next online page replays them in order, marked, with a summary, once", () => {
  const { offline, online } = offlineThenOnline();
  deferAnalytics(offline);
  trackEvent("radio_download_success", { radio: "Baofeng UV-5R" }, offline);
  trackEvent("radio_upload_success", { radio: "Baofeng UV-5R" }, offline);

  assert.equal(replayDeferredAnalytics(online), 2);
  const sent = calls(online).filter((call) => call[0] === "event");
  assert.deepEqual(sent.map((call) => call[1]), ["radio_download_success", "radio_upload_success", "offline_replay"]);
  assert.deepEqual(sent[1][2], {
    display_mode: "standalone",
    radio: "Baofeng UV-5R",
    delivery: "offline_replay",
  });
  assert.deepEqual(sent[2][2], { display_mode: "browser", event_count: 2, dropped_count: 0 });
  assert.equal(replayDeferredAnalytics(online), 0, "a queue is sent once");
});

test("past the limit the oldest events go, and the summary says how many", () => {
  const { offline, online } = offlineThenOnline();
  deferAnalytics(offline);
  for (let i = 0; i < REPLAY_LIMIT + 10; i++) {
    trackEvent("channel_extra_opened", { channel_count: i }, offline);
  }
  assert.equal(replayDeferredAnalytics(online), REPLAY_LIMIT);
  const sent = eventsNamed(online, "channel_extra_opened");
  assert.equal(sent[0][2].channel_count, 10, "the newest are kept");
  assert.deepEqual(eventsNamed(online, "offline_replay")[0][2].dropped_count, 10);
});

test("an offline page does not replay, and off the production host nothing queues", () => {
  const { offline } = offlineThenOnline();
  deferAnalytics(offline);
  trackEvent("radio_selected", {}, offline);
  assert.equal(replayDeferredAnalytics(offline), 0);

  const fork = makeWindow({ hostname: "someone.github.io" });
  initAnalytics(fork);
  assert.equal(deferAnalytics(fork), false);
  assert.equal(fork.localStorage.getItem("webchirp-analytics-replay"), null);
});

test("without storage the page reports live, and a corrupt queue is ignored", () => {
  // Without storage the answer holds for the page it was given on.
  const bare = makeWindow({ storage: false });
  initAnalytics(bare);
  setAnalyticsConsent("granted", bare);
  assert.equal(deferAnalytics(bare), false);
  assert.equal(trackEvent("app_ready", {}, bare), true);

  const { online } = offlineThenOnline();
  online.localStorage.setItem("webchirp-analytics-replay", "{not json");
  assert.equal(replayDeferredAnalytics(online), 0);
  online.localStorage.setItem("webchirp-analytics-replay", JSON.stringify({ events: [{ name: 7 }, { name: "ok", params: {} }] }));
  assert.equal(replayDeferredAnalytics(online), 1, "only well-formed entries are replayed");
});
