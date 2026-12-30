/* Product analytics → PostHog's capture API (no SDK). Off until the server
 * returns a project key (POSTHOG_KEY env var, via GET /api/credits).
 * Events carry counts and lengths, never transcript text or audio.
 * distinct_id is the random device id from src/credits.js. */
import { BUILD, configSummary } from "./config.js";

let cfg = null; // { key, host }
let distinctId = null;
let superProps = {};
const queue = [];
let timer = null;

export function initAnalytics({ key, host }, id, props = {}) {
  if (!key) return;
  cfg = { key, host: (host || "https://us.i.posthog.com").replace(/\/$/, "") };
  distinctId = id;
  const ua = navigator.userAgent || "";
  const ios = ua.match(/OS (\d+)[_.](\d+)/);
  superProps = {
    build: BUILD,
    ios: ios ? `${ios[1]}.${ios[2]}` : null,
    standalone: window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true,
    lang: navigator.language,
    flags: location.search ? configSummary() : undefined,
    ...props,
  };
  // events tracked before the key arrived
  for (const e of queue) e.properties.distinct_id = distinctId;
  schedule();
}

export function setAnalyticsProps(props) {
  Object.assign(superProps, props);
}

export function track(event, props = {}) {
  queue.push({
    event,
    timestamp: new Date().toISOString(),
    properties: { distinct_id: distinctId, $current_url: location.origin + location.pathname, ...superProps, ...props },
  });
  if (queue.length > 200) queue.splice(0, queue.length - 200);
  schedule();
}

function schedule() {
  if (!cfg || timer) return;
  timer = setTimeout(flush, 2000);
}

// leaving=true when the page is being hidden/closed: iOS Safari often drops
// a fetch at that moment, so use sendBeacon with a text/plain body (no CORS
// preflight; PostHog parses it as JSON).
export function flush(leaving = false) {
  clearTimeout(timer);
  timer = null;
  if (!cfg || !queue.length) return;
  const batch = queue.splice(0, queue.length).map((e) => ({
    ...e,
    properties: { ...superProps, ...e.properties, distinct_id: e.properties.distinct_id || distinctId },
  }));
  const body = JSON.stringify({ api_key: cfg.key, batch });
  if (leaving && navigator.sendBeacon?.(`${cfg.host}/batch/`, new Blob([body], { type: "text/plain" }))) return;
  fetch(`${cfg.host}/batch/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {
    /* analytics must never break the app */
  });
}

window.addEventListener("pagehide", () => flush(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flush(true);
});
