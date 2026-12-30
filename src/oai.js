/* OpenAI session lifecycle per speaking direction: connect, event handling,
 * text-mode and manual-VAD turns, context pruning, bounded reconnect. */
import {
  DIRECTIONS,
  NOISE_REDUCTION,
  STREAM_GATING,
  VAD_MODE,
  VI_MODE,
  KEEP_ITEMS,
  AUTO_RECONNECT,
  MAX_RECONNECTS,
  TEXT_INSTRUCTIONS,
  STATUS,
} from "./config.js";
import { state } from "./state.js";
import { log } from "./log.js";
import { setStatus, appendTranscript, logUtterance } from "./ui.js";
import { attachSink, playThroughWorklet, checkPlayback } from "./audio.js";
import { audienceInstructions } from "./audience.js";
import { connectTranslation } from "./session.js";
import { sendCtl, swapRoomTrack } from "./daily.js";
import { authBody, trackLease } from "./credits.js";
import { leaseHandlers } from "./lifecycle.js";

// Closes a direction's OpenAI session and releases its mic clone and
// player. Safe to call on a direction that never started.
export function stopDirection(dir) {
  const d = state.dirs[dir];
  d.gen = -1; // a connect still in flight for this direction closes itself on arrival
  clearTimeout(d.recoverTimer);
  clearTimeout(d.gateTimer);
  try {
    d.oai?.close();
  } catch {
    /* already closed */
  }
  d.oai = null;
  try {
    d.track?.stop();
  } catch {
    /* already stopped */
  }
  d.track = null;
}

export function disconnectPlayer(dir) {
  const d = state.dirs[dir];
  try {
    d.player?.disconnect();
  } catch {
    /* already disconnected */
  }
  d.player = null;
}

export async function startDirection(dir, { playLocal = true } = {}) {
  const d = state.dirs[dir];
  const gen = (d.gen = ++state.startGen);
  // a previous attempt may still own a session; never leave one open
  try {
    d.oai?.close();
  } catch {
    /* already closed */
  }
  d.oai = null;
  d.track?.stop();
  d.track = state.mic.getAudioTracks()[0].clone();
  d.track.enabled = false;
  d.items = [];
  const engine = DIRECTIONS[dir].engine;
  d.engine = engine;
  log(
    `dir[${dir}] connecting (${engine}${STREAM_GATING ? ", gated" : ""}${
      engine === "realtime" ? `, vad=${VAD_MODE}, vi=${VI_MODE}` : ""
    })`
  );
  let handle = null; // set once connected; callbacks from an older handle are ignored
  const stale = () => handle && d.oai !== handle;
  handle = await connectTranslation({
    targetLanguage: d.target,
    engine,
    noiseReduction: NOISE_REDUCTION,
    vad: VAD_MODE,
    viMode: VI_MODE,
    auth: authBody(),
    micTrack: d.track,
    micStream: new MediaStream([d.track]),
    onEvent: (event) => {
      if (!stale()) handleOaiEvent(dir, event);
    },
    onDead: (why) => {
      if (stale()) return;
      log(`oai[${dir}] dead: ${why}`);
      if (state.started && !state.ended) recoverDirection(dir, why);
    },
    onStateChange: (s) => {
      if (stale()) return;
      log(`oai[${dir}] pc:`, s);
      if (!state.started || state.ended) return;
      clearTimeout(d.recoverTimer);
      if (s === "failed" || s === "closed") {
        recoverDirection(dir, s);
      } else if (s === "disconnected") {
        // cellular ICE blips recover on their own — only act if still
        // disconnected after a grace period
        d.recoverTimer = setTimeout(() => {
          if (d.oai && d.oai.pc.connectionState === "disconnected") recoverDirection(dir, "disconnected");
        }, 4000);
      }
    },
  });
  if (state.ended || d.gen !== gen) {
    // Cancel / idle / a failed sibling direction while this connect was in flight
    handle.close();
    throw new Error("session ended");
  }
  d.oai = handle;
  trackLease(handle.credits, leaseHandlers);
  if (STREAM_GATING) {
    // Mic starts detached — while no button is held, no packets stream, so
    // input transcription (billed on wall-clock streamed audio) costs nothing.
    d.oai.sender.replaceTrack(null).catch((e) => log(`gate[${dir}] detach failed:`, e.message));
  }
  // "ready" means media can actually flow: wait for ICE connected, not just
  // the track announcement (which arrives at SDP time, ~12s before ICE
  // fails on a bad network).
  const [{ track, stream }] = await Promise.all([d.oai.remoteTrack, d.oai.connected]);
  if (playLocal) playThroughWorklet(dir, stream);
  else attachSink(stream);
  return { track, stream };
}

function disableDirection(dir, why) {
  setStatus(STATUS.lost(why));
  state.dirs[dir].button.disabled = true;
}

// Rebuilds one direction's OpenAI session after it drops. Bounded: after
// MAX_RECONNECTS failures the button is disabled and the user reloads.
export async function recoverDirection(dir, why) {
  const d = state.dirs[dir];
  if (d.reconnecting || state.ended) return;
  if (!AUTO_RECONNECT || d.reconnects >= MAX_RECONNECTS) {
    disableDirection(dir, why);
    return;
  }
  d.reconnecting = true;
  d.reconnects += 1;
  d.button.disabled = true;
  setStatus(STATUS.reconnecting(d.reconnects));
  try {
    await new Promise((r) => setTimeout(r, 1000 * d.reconnects));
    stopDirection(dir);
    disconnectPlayer(dir);
    const mine = state.twoPhone && dir === state.myLang;
    const { track } = await startDirection(dir, { playLocal: !mine });
    // my translated audio feeds the Daily room — swap in the new track
    if (mine) await swapRoomTrack(track);
    log(`oai[${dir}] reconnected`);
    d.button.disabled = false;
    setStatus(STATUS.ready, true);
    d.reconnecting = false;
  } catch (err) {
    log(`reconnect[${dir}] failed:`, err.message || String(err));
    d.reconnecting = false;
    if (d.reconnects >= MAX_RECONNECTS) disableDirection(dir, "gave up");
    else recoverDirection(dir, why);
  }
}

// A turn can hold several transcription items / responses; without a space
// they ran together ("...thứ hai.Cháu nội"). Prefix one when a new segment
// starts after text that doesn't already end in whitespace.
function spaced(d, kind, segId, text) {
  const key = kind === "src" ? "segSrc" : "segDst";
  const prev = d.utt?.[kind]?.textContent || "";
  const fresh = segId && d[key] !== segId;
  if (segId) d[key] = segId;
  return fresh && prev && !/\s$/.test(prev) && !/^\s/.test(text) ? " " + text : text;
}

function handleOaiEvent(dir, event) {
  const d = state.dirs[dir];
  const seg = event.item_id || event.response_id || null;
  const src = (text) => {
    if (!text) return;
    text = spaced(d, "src", seg, text);
    appendTranscript(dir, "src", text);
    if (state.twoPhone) sendCtl({ evt: "src", d: text });
  };
  const dst = (text) => {
    if (!text) return;
    if (d.releasedAt && !d.firstDstAt) {
      d.firstDstAt = performance.now();
      if (d.utt) d.utt.msToDst = Math.round(d.firstDstAt - d.releasedAt);
    }
    text = spaced(d, "dst", seg, text);
    appendTranscript(dir, "dst", text);
    if (!state.twoPhone) checkPlayback(dir);
    if (state.twoPhone) sendCtl({ evt: "dst", d: text });
  };
  switch (event.type) {
    // translate engine
    case "session.input_transcript.delta":
      src(event.delta);
      break;
    case "session.output_transcript.delta":
      dst(event.delta);
      break;
    // general realtime engine (both GA and older event names)
    case "conversation.item.input_audio_transcription.delta":
      d.srcDeltaSeen = true;
      src(event.delta);
      break;
    case "conversation.item.input_audio_transcription.completed":
      if (d.releasedAt && d.utt && d.utt.msToSrc == null) d.utt.msToSrc = Math.round(performance.now() - d.releasedAt);
      if (!d.srcDeltaSeen) src(event.transcript);
      if (VI_MODE === "text" && d.engine === "realtime") requestTextTranslation(dir, event.transcript);
      break;
    case "response.output_audio_transcript.delta":
    case "response.audio_transcript.delta":
      dst(event.delta);
      break;
    case "conversation.item.created":
    case "conversation.item.added":
      if (event.item?.id && event.item?.type === "message" && !d.items.includes(event.item.id)) {
        d.items.push(event.item.id);
      }
      break;
    case "response.done": {
      const r = event.response || {};
      if (r.status && r.status !== "completed") {
        log(`oai[${dir}] response ${r.status}:`, JSON.stringify(r.status_details || {}).slice(0, 200));
      }
      pruneContext(dir);
      break;
    }
    case "conversation.item.deleted":
    case "conversation.item.done":
    case "response.output_item.added":
    case "response.output_item.done":
    case "response.content_part.added":
    case "response.content_part.done":
    case "response.output_audio.done":
    case "response.output_audio_transcript.done":
    case "rate_limits.updated":
      break;
    case "output_audio_buffer.stopped":
      log(`oai[${dir}]:`, event.type);
      logUtterance(dir);
      break;
    case "session.created":
    case "session.updated":
      log(
        `oai[${dir}] ${event.type}`,
        event.session?.model || "",
        `voice=${event.session?.audio?.output?.voice || event.session?.voice || "-"}`,
        event.session?.expires_at || ""
      );
      break;
    case "error": {
      const e = event.error || {};
      const detail = `${e.type || ""} ${e.code || ""} ${e.message || ""}`.trim();
      log(`oai[${dir}] ERROR:`, detail || JSON.stringify(event).slice(0, 300));
      if (/insufficient_quota|billing/i.test(detail)) {
        setStatus(STATUS.quota);
      } else if (/expired|timeout|timed.?out|session.{0,10}(end|clos)|max.?duration/i.test(detail)) {
        // an expired/ended session won't recover on its own — rebuild it
        if (state.started && !state.ended) recoverDirection(dir, e.code || "expired");
      }
      break;
    }
    default:
      if (/^session\.(expired|ended|closed)/.test(event.type) && state.started && !state.ended) {
        log(`oai[${dir}] session ended by server:`, event.type);
        recoverDirection(dir, event.type);
        break;
      }
      log(`oai[${dir}]:`, event.type);
  }
}

// Text mode: the model never answers the audio itself; once the pinned-
// language transcript is in, ask for an out-of-band translation of that
// text (conversation:"none" → nothing accumulates, nothing drifts).
function requestTextTranslation(dir, transcript) {
  const d = state.dirs[dir];
  const text = (transcript || "").trim();
  if (!text || !d.oai) return;
  const ok = d.oai.send({
    type: "response.create",
    response: {
      conversation: "none",
      output_modalities: ["audio"],
      instructions: d.target === "vi" ? TEXT_INSTRUCTIONS.vi + audienceInstructions() : TEXT_INSTRUCTIONS.en,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    },
  });
  if (!ok) log(`oai[${dir}] text-mode response.create failed: channel not open`);
}

// Manual VAD: the button release is the end of the turn.
export function commitTurn(dir) {
  const d = state.dirs[dir];
  if (d.engine !== "realtime" || VAD_MODE !== "manual" || !d.oai) return;
  d.oai.send({ type: "input_audio_buffer.commit" });
  if (VI_MODE !== "text") d.oai.send({ type: "response.create" });
}

// Manual VAD: drop whatever silence accumulated since the last turn.
export function clearTurn(dir) {
  const d = state.dirs[dir];
  if (d.engine === "realtime" && VAD_MODE === "manual") d.oai?.send({ type: "input_audio_buffer.clear" });
}

// Drift fix: the realtime model's context grows every turn and it
// eventually starts *answering* instead of translating. Delete old items
// after each response so only the last KEEP_ITEMS remain (the interpreter
// prompt lives in session instructions, so it survives).
function pruneContext(dir) {
  const d = state.dirs[dir];
  if (!KEEP_ITEMS || !d.oai) return;
  while (d.items.length > KEEP_ITEMS) {
    const id = d.items.shift();
    if (!d.oai.send({ type: "conversation.item.delete", item_id: id })) break;
  }
}

// Stream gating: attach (track) or detach (null) the mic on the sender.
export function gate(dir, track) {
  const d = state.dirs[dir];
  if (!STREAM_GATING || !d.oai) return;
  d.oai.sender.replaceTrack(track).catch((err) => {
    if (track) log(`gate[${dir}] attach failed:`, err.message);
  });
}
