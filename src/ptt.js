/* Push-to-talk: pointer handling with capture, mic tail, gating window. */
import { RELEASE_TAIL_MS, GATE_SILENCE_MS, STREAM_GATING, LANGS, otherOf } from "./config.js";
import { state } from "./state.js";
import { setButtonHolding, newUtterance } from "./ui.js";
import { playerCmd } from "./audio.js";
import { commitTurn, clearTurn, gate } from "./oai.js";
import { sendCtl } from "./daily.js";
import { touchActivity } from "./lifecycle.js";
import { ensureAudio } from "./interrupt.js";

function pttDown(dir, e) {
  e.preventDefault();
  const d = state.dirs[dir];
  if (d.button.disabled || state.holding || !d.track) return;
  // a press is a user gesture: iOS lets us resume audio / re-acquire the mic here
  if (d.track.readyState !== "live" || (state.ctx && state.ctx.state !== "running")) {
    ensureAudio("button press");
    return; // the next press uses the fresh mic
  }
  d.releasedAt = 0; // timing restarts at this turn's release
  try {
    d.button.setPointerCapture(e.pointerId);
  } catch {
    /* pointer capture unsupported */
  }
  clearTimeout(state.tailTimer);
  clearTimeout(d.gateTimer);
  touchActivity();
  // hard-mute the other direction in case its tail is still open
  const other = otherOf(dir);
  if (state.dirs[other].track) state.dirs[other].track.enabled = false;
  if (STREAM_GATING) {
    clearTimeout(state.dirs[other].gateTimer);
    gate(other, null);
  }

  state.holding = dir;
  setButtonHolding(dir, true);
  gate(dir, d.track);
  clearTurn(dir);
  d.track.enabled = true;
  newUtterance(dir);
  if (state.twoPhone) {
    sendCtl({ evt: "hold" }); // peer's phone buffers my incoming translation
  } else if (state.mode === "release") {
    playerCmd(dir, "hold");
  } else {
    playerCmd(dir, "mark"); // new turn for the Repeat button
  }
}

function pttUp(dir, e) {
  if (e) e.preventDefault();
  if (state.holding !== dir) return;
  const d = state.dirs[dir];
  state.holding = null;
  setButtonHolding(dir, false);
  d.releasedAt = performance.now(); // speed metric: release → text (see logUtterance)
  d.firstDstAt = 0;
  // keep the mic open briefly so final syllables aren't clipped
  state.tailTimer = setTimeout(() => {
    if (d.track) d.track.enabled = false; // streams silence from here on
    commitTurn(dir);
    if (STREAM_GATING) {
      // Both engines need trailing silence to finish the turn (server VAD
      // needs 800ms of it; the translate model flushes its last segment on
      // it). Detaching immediately starved them — the 8/4 field failure.
      clearTimeout(d.gateTimer);
      d.gateTimer = setTimeout(() => {
        if (state.holding !== dir) gate(dir, null);
      }, GATE_SILENCE_MS);
    }
  }, RELEASE_TAIL_MS);
  if (state.twoPhone) sendCtl({ evt: "release" });
  else playerCmd(dir, "drain");
}

export function wirePtt() {
  for (const dir of LANGS) {
    const btn = state.dirs[dir].button;
    btn.addEventListener("pointerdown", (e) => pttDown(dir, e));
    btn.addEventListener("pointerup", (e) => pttUp(dir, e));
    btn.addEventListener("pointercancel", (e) => pttUp(dir, e));
    btn.addEventListener("lostpointercapture", (e) => pttUp(dir, e));
    btn.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}
