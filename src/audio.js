/* Audio plumbing: AudioContext + worklet, the mic, and playback sinks. */
import { MAX_GAP_MS, configSummary } from "./config.js";
import { state } from "./state.js";
import { log, deviceInfo } from "./log.js";
import { track } from "./analytics.js";

export async function setupAudio() {
  if (!state.ctx) {
    state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await state.ctx.audioWorklet.addModule("buffered-player-worklet.js");
  }
  await state.ctx.resume();
  if (!state.mic) {
    state.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  }
  // first lines of every copied log: what device, what was running
  log("device:", deviceInfo());
  log("config:", configSummary());
}

// Safari: a remote track only flows while attached to a media element, so
// every incoming stream gets a muted <audio> sink whether or not it is
// played through the worklet locally.
export function attachSink(stream) {
  const sink = new Audio();
  sink.muted = true;
  sink.srcObject = stream;
  sink.play().catch(() => {});
  state.sinks.push(sink);
  return sink;
}

// Translations play through a gain boost and a soft limiter: testers at
// full phone volume still couldn't hear them (a tester with her mom,
// 12/10; another in a loud restaurant). The tanh curve is close to
// linear for normal speech and rounds off peaks instead of clipping them.
// One chain shared by every player.
const BOOST = 2.5;
// The shaper only reads inputs in [-1, 1], so the boosted signal is scaled
// down by RANGE going in and the curve scales it back up: out = tanh(in).
const RANGE = 4;
function softLimitCurve(n = 4096) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) c[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * RANGE);
  return c;
}
function speakerOut() {
  if (state.out?.context === state.ctx) return state.out;
  const gain = state.ctx.createGain();
  gain.gain.value = BOOST / RANGE;
  const limiter = state.ctx.createWaveShaper();
  limiter.curve = softLimitCurve();
  gain.connect(limiter).connect(state.ctx.destination);
  gain.limiter = limiter;
  state.out = gain;
  return gain;
}

export function playThroughWorklet(dir, stream) {
  const sink = attachSink(stream);
  try {
    const player = new AudioWorkletNode(state.ctx, "buffered-player", {
      processorOptions: { maxGapMs: MAX_GAP_MS },
    });
    player.connect(speakerOut());
    state.ctx.createMediaStreamSource(stream).connect(player);
    player.sink = sink;
    player.port.onmessage = ({ data }) => {
      if (data?.evt === "heard" && !player.heard) {
        player.heard = true;
        log(`audio[${dir}] sound reaching the player (context ${state.ctx.state}, ${state.ctx.sampleRate} Hz)`);
      }
    };
    state.dirs[dir].player = player;
    log(`audio[${dir}] player attached (context ${state.ctx.state})`);
  } catch (err) {
    // no buffered "on release" playback, but the person hears the translation
    log(`audio[${dir}] player failed: ${err.message || err}; playing directly`);
    track("audio_fallback", { why: "attach_failed", error: String(err.message || err).slice(0, 80) });
    playDirect(sink);
  }
}

function playDirect(sink) {
  sink.muted = false;
  sink.play().catch((err) => log("direct playback blocked:", err.message || String(err)));
}

// Called when translated text for `dir` arrives, so its audio should be
// arriving too. If no sound has reached the player within a few seconds
// (a tester on Firefox for Android, 12/8: text but no sound), switch this
// stream to plain playback through its media element.
const SILENT_FALLBACK_MS = 5000;
export function checkPlayback(dir) {
  const p = state.dirs[dir]?.player;
  if (!p || p.heard || p.direct || p.checking) return;
  p.checking = setTimeout(() => {
    p.checking = null;
    if (p.heard || p.direct) return;
    p.direct = true;
    log(`audio[${dir}] no sound reached the player in ${SILENT_FALLBACK_MS / 1000}s (context ${state.ctx?.state}); switching to direct playback`);
    track("audio_fallback", { why: "silent", ctx: state.ctx?.state || null });
    try {
      p.disconnect();
    } catch {
      /* already gone */
    }
    playDirect(p.sink);
  }, SILENT_FALLBACK_MS);
}

export function stopSinks() {
  for (const sink of state.sinks) {
    try {
      sink.pause();
      sink.srcObject = null;
    } catch {
      /* ignore */
    }
  }
  state.sinks = [];
}

// "hold" buffers incoming translation; "drain" plays what is buffered.
export function playerCmd(dir, cmd) {
  state.dirs[dir].player?.port.postMessage({ cmd });
}
