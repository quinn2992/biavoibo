/* Debug log: a 300-line ring buffer shown in the session screen and copied
 * by the "copy log" button. Saved with the conversation record (convo.js)
 * and sent with problem reports. */
import { BUILD } from "./config.js";

const LOG_MAX = 300;
const lines = [];
let view = null; // <pre> element, set by attachLogView()

export function attachLogView(el) {
  view = el;
}

export function renderLog() {
  if (!view || !view.classList.contains("open")) return;
  view.textContent = lines.join("\n");
  view.scrollTop = view.scrollHeight;
}

export function log(...args) {
  const line =
    new Date().toISOString().slice(11, 19) +
    " " +
    args
      .map((a) => {
        if (typeof a === "string") return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");
  lines.push(line);
  if (lines.length > LOG_MAX) lines.splice(0, lines.length - LOG_MAX);
  renderLog();
  console.log(...args);
}

export function deviceInfo() {
  const ua = navigator.userAgent || "";
  const ios = ua.match(/OS (\d+)[_.](\d+)/);
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
  return {
    build: BUILD,
    ios: ios ? `${ios[1]}.${ios[2]}` : null,
    standalone,
    lang: navigator.language,
    params: location.search || "(none)",
    ua: ua.slice(0, 120),
  };
}

export function logText() {
  return [`Biavoibo ${BUILD}`, JSON.stringify(deviceInfo()), ...lines].join("\n");
}

// Browser extensions / in-app browsers inject scripts (wallets etc.) whose
// errors aren't ours: cross-origin "Script error." with no file, and
// window.ethereum. Skip them so they don't push real lines out of the log.
const foreignError = (e) =>
  (/^Script error\.?$/.test(e.message || "") && !e.filename) || /ethereum|solana|web3|firefox/i.test(e.message || "");
window.addEventListener("error", (e) => {
  if (!foreignError(e)) log("window error:", e.message, e.filename?.split("/").pop(), e.lineno);
});
window.addEventListener("unhandledrejection", (e) => log("unhandled rejection:", e.reason?.message || String(e.reason)));
document.addEventListener("securitypolicyviolation", (e) =>
  log("CSP:", e.effectiveDirective, e.blockedURI?.slice(0, 80), e.disposition)
);
