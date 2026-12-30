/* All mutable runtime state, declared in one place. */
import { DIRECTIONS } from "./config.js";

function newDir(lang) {
  return {
    target: DIRECTIONS[lang].target,
    button: null, // PTT button element, set by ui.js
    engine: null, // "translate" | "realtime", set when the session starts
    track: null, // cloned mic track feeding this session
    oai: null, // connectTranslation() handle
    gateTimer: null, // pending replaceTrack(null) after the silence window
    player: null, // buffered-player worklet node playing this direction's audio
    utt: null, // current transcript row { src, dst, logged }
    srcDeltaSeen: false, // realtime engine sent transcription deltas this turn
    recoverTimer: null, // grace timer for an ICE "disconnected" blip
    reconnecting: false,
    reconnects: 0,
    items: [], // realtime-engine conversation item ids (for truncation)
    gen: 0, // start generation this direction's in-flight connect belongs to
  };
}

function savedLang() {
  try {
    const l = localStorage.getItem("biavoibo.lang");
    return l === "en" || l === "vi" ? l : null;
  } catch {
    return null;
  }
}

export const state = {
  started: false, // session screen reached
  startedAt: 0, // ms timestamp the session screen was reached (analytics)
  utterances: 0, // finished utterances this session (analytics)
  lastDir: null, // direction of the latest turn (Repeat button)
  out: null, // shared boost + limiter in front of the speaker (audio.js)
  audience: null, // 'Talking with' setting (audience.js)
  peerAudience: null, // two-phone guest: the host's setting
  startGen: 0, // increments per direction connect; a stale connect closes itself on arrival
  ended: false, // teardown ran; the page must reload to start again
  mode: "release", // playback: "release" | "live"
  ctx: null, // AudioContext
  mic: null, // getUserMedia stream (cloned per direction)
  sinks: [], // muted <audio> elements keeping remote tracks flowing (Safari)
  holding: null, // "en" | "vi" | null — which button is held
  tailTimer: null, // mic-on tail after release
  idleTimer: null,
  wakeLock: null,
  // two-phone mode
  twoPhone: false,
  role: null, // "host" | "guest"
  // my language: the UI language (EN/VI buttons) and my side in two-phone mode
  myLang: savedLang() || (navigator.language?.toLowerCase().startsWith("vi") ? "vi" : "en"),
  call: null, // Daily call object
  invitePass: null, // guest pass from a QR / share link (/?join=CODE#p=…)
  // per speaking-direction runtime, keyed by the SPEAKER's language
  dirs: { en: newDir("en"), vi: newDir("vi") },
};
