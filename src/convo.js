/* Conversation records (privacy page, 12/7): every finished turn's text and
 * translation, its timings and the debug log go to /api/convo, filed under
 * the code (a guest's under the host's). The whole record is re-sent a few
 * seconds after each turn and at teardown; the server keeps the latest. */
import { state } from "./state.js";
import { logText, deviceInfo } from "./log.js";
import { authBody } from "./credits.js";
import { activeAudience } from "./audience.js";

const MAX_TURNS = 500;
const MAX_BODY = 60000; // sendBeacon / keepalive bodies cap out around 64 KB
const SAVE_AFTER_MS = 5000;

const session =
  (crypto.randomUUID && crypto.randomUUID()) || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const turns = [];
let timer = null;

export function recordUtterance(turn) {
  turns.push({ t: new Date().toISOString(), ...turn });
  if (turns.length > MAX_TURNS) turns.shift();
  clearTimeout(timer);
  timer = setTimeout(() => saveConversation(false), SAVE_AFTER_MS);
}

function payload() {
  const base = {
    ...authBody(),
    session,
    role: state.role || "solo",
    mode: state.twoPhone ? "two_phone" : "one_phone",
    startedAt: state.startedAt ? new Date(state.startedAt).toISOString() : null,
    info: { ...deviceInfo(), audience: activeAudience() },
    utterances: turns,
  };
  // the log is the first thing to give up when the record gets big
  let log = logText();
  let body = JSON.stringify({ ...base, log });
  while (body.length > MAX_BODY && log.length > 0) {
    log = log.slice(Math.floor(log.length / 2));
    body = JSON.stringify({ ...base, log });
  }
  return body;
}

// leaving=true from teardown: the page may be closing, so prefer a beacon
export function saveConversation(leaving = false) {
  clearTimeout(timer);
  timer = null;
  // a started session with no finished turn still saves its log, so a
  // tester who gives up after a minute leaves something to diagnose (12/12)
  if (!turns.length && !state.started) return;
  const body = payload();
  try {
    if (leaving && navigator.sendBeacon?.("/api/convo", new Blob([body], { type: "text/plain" }))) return;
  } catch {
    /* fall through to fetch */
  }
  fetch("/api/convo", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {
    /* saving must never break the conversation */
  });
}

// backgrounding often ends in iOS killing the tab, with no teardown
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveConversation(true);
});
