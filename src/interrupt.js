/* Recovery from audio interruptions: a phone or video call (or another app)
 * takes the microphone and suspends audio playback. iOS ends or mutes our
 * mic track and puts the AudioContext into "interrupted"/"suspended"; before
 * this module nothing reclaimed them, so the translator stayed dead after the
 * call (field report #2, 12/1).
 *
 * Strategy: watch the mic track and the AudioContext; when the page is back
 * (visible, track unmuted, or the user presses a button), get a fresh mic,
 * swap it into every live OpenAI session with replaceTrack, and resume the
 * AudioContext. iOS may require a user gesture to resume audio, so pttDown
 * also calls ensureAudio(). */
import { LANGS, STREAM_GATING, STATUS } from "./config.js";
import { state } from "./state.js";
import { log } from "./log.js";
import { setStatus } from "./ui.js";
import { track } from "./analytics.js";

let recovering = null;
let interrupted = false;

const micTrack = () => state.mic?.getAudioTracks()[0] || null;

function micHealthy() {
  const t = micTrack();
  return !!t && t.readyState === "live" && !t.muted;
}

function markInterrupted(why) {
  if (!state.started || state.ended) return;
  if (!interrupted) {
    interrupted = true;
    log("audio interrupted:", why);
    track("audio_interrupted", { why });
    setStatus("audio paused (call or other app) — resumes when you return · âm thanh tạm dừng");
  }
}

// Get a new mic stream and swap it into every direction's session.
async function replaceMic(why) {
  log("mic: re-acquiring after", why);
  const fresh = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  const old = state.mic;
  state.mic = fresh;
  watchMic();
  for (const dir of LANGS) {
    const d = state.dirs[dir];
    if (!d.oai) continue;
    const clone = fresh.getAudioTracks()[0].clone();
    clone.enabled = state.holding === dir;
    const prev = d.track;
    d.track = clone;
    // with stream gating the sender is detached between turns; pttDown attaches d.track
    const attach = !STREAM_GATING || state.holding === dir;
    if (attach) await d.oai.sender.replaceTrack(clone);
    try {
      prev?.stop();
    } catch {
      /* already stopped */
    }
  }
  for (const t of old?.getTracks() || []) {
    try {
      t.stop();
    } catch {
      /* already stopped */
    }
  }
}

// Make audio usable again: fresh mic if the old one died, resume playback.
// Safe to call often; concurrent calls share one attempt.
export function ensureAudio(why = "check") {
  if (!state.started || state.ended) return Promise.resolve();
  if (recovering) return recovering;
  const needMic = !micHealthy();
  const needCtx = state.ctx && state.ctx.state !== "running";
  if (!needMic && !needCtx) {
    if (interrupted) {
      interrupted = false;
      setStatus(STATUS.ready, true);
    }
    return Promise.resolve();
  }
  recovering = (async () => {
    try {
      if (needMic) await replaceMic(why);
      if (state.ctx && state.ctx.state !== "running") await state.ctx.resume();
      if (state.ctx?.state === "running" && micHealthy()) {
        if (interrupted || needMic) {
          log("audio recovered (", why, ")");
          track("audio_recovered", { why, mic: needMic });
        }
        interrupted = false;
        setStatus(STATUS.ready, true);
      } else {
        // iOS: resume() may need a tap; pttDown calls ensureAudio again
        markInterrupted(`still ${state.ctx?.state || "no ctx"} after ${why}`);
        setStatus("tap a button to resume audio · chạm nút để tiếp tục");
      }
    } catch (err) {
      log("audio recovery failed:", err.message || String(err));
      setStatus("microphone unavailable — end any call, then tap a button · micro đang bận");
    } finally {
      recovering = null;
    }
  })();
  return recovering;
}

function watchMic() {
  const t = micTrack();
  if (!t || t.__biavoiboWatched) return;
  t.__biavoiboWatched = true;
  t.addEventListener("ended", () => {
    markInterrupted("mic ended");
    // try right away; if the call still holds the mic this fails and we retry on return
    if (document.visibilityState === "visible") ensureAudio("mic ended");
  });
  t.addEventListener("mute", () => markInterrupted("mic muted"));
  t.addEventListener("unmute", () => ensureAudio("mic unmuted"));
}

// Called once audio is set up and the session starts.
export function watchAudio() {
  watchMic();
  const ctx = state.ctx;
  if (ctx && !ctx.__biavoiboWatched) {
    ctx.__biavoiboWatched = true;
    ctx.addEventListener("statechange", () => {
      if (ctx.state === "running") ensureAudio("ctx running");
      else if (state.started && !state.ended) markInterrupted(`audio ${ctx.state}`);
    });
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") ensureAudio("page visible");
});
window.addEventListener("focus", () => ensureAudio("window focus"));
