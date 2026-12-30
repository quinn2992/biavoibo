/* Session lifecycle shared by both modes: idle timer, wake lock, teardown. */
import { IDLE_MS, LANGS, STATUS } from "./config.js";
import { state } from "./state.js";
import { log } from "./log.js";
import { setStatus, logUtterance } from "./ui.js";
import { stopSinks } from "./audio.js";
import { stopDirection, disconnectPlayer } from "./oai.js";
import { leaveCall } from "./daily.js";
import { endLease } from "./credits.js";
import { track, flush } from "./analytics.js";
import { saveConversation } from "./convo.js";

// Credits: warn as minutes run low; stop the conversation when they're gone.
export const leaseHandlers = {
  onWarn: (min) => setStatus(`⏱ ${min} min left · còn ${min} phút`, true),
  onOut: () => {
    track("out_of_minutes", { during_session: true });
    teardown("out of minutes");
    setStatus("out of minutes · hết phút — tap the minutes button to add more");
    document.dispatchEvent(new CustomEvent("biavoibo:out-of-minutes"));
  },
};

// Closes every OpenAI session, stops cloned mic tracks and leaves the Daily
// room. Sessions otherwise stay open (and billing) until the tab dies.
export function teardown(reason) {
  if (state.ended) return;
  state.ended = true;
  log("teardown:", reason);
  if (state.started) {
    track("session_ended", {
      reason,
      two_phone: state.twoPhone,
      role: state.role,
      duration_s: Math.round((Date.now() - state.startedAt) / 1000),
      utterances: state.utterances,
    });
    flush(true); // beacon: the page often reloads or closes right after
  }
  endLease(reason);
  clearTimeout(state.tailTimer);
  clearTimeout(state.idleTimer);
  for (const dir of LANGS) {
    logUtterance(dir);
    stopDirection(dir);
    disconnectPlayer(dir);
    state.dirs[dir].button.disabled = true;
  }
  saveConversation(true); // after logUtterance above recorded the last turns
  stopSinks();
  leaveCall();
  try {
    state.wakeLock?.release();
  } catch {
    /* ignore */
  }
  state.wakeLock = null;
}

// Starting again relies on a reload for simplicity; teardown first so the
// sessions close before the page goes.
export function resetAndReload(reason) {
  teardown(reason);
  setTimeout(() => location.reload(), 150);
}

export function touchActivity() {
  clearTimeout(state.idleTimer);
  if (!state.started || state.ended) return;
  state.idleTimer = setTimeout(() => {
    teardown("idle");
    setStatus(STATUS.idleEnded());
  }, IDLE_MS);
}

export async function acquireWakeLock() {
  try {
    if ("wakeLock" in navigator) {
      state.wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch {
    /* non-fatal */
  }
}

window.addEventListener("pagehide", () => teardown("pagehide"));

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !state.started || state.ended) return;
  acquireWakeLock();
  // iOS suspends the AudioContext on app switch; resume or playback stays silent
  state.ctx?.resume().catch(() => {});
});
