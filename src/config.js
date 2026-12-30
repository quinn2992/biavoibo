/* Configuration: build id, URL-param A/B switches, per-direction engine
 * config, and the shared UI strings. Nothing here touches the DOM.
 *
 * URL params (field A/B switches, no redeploy needed):
 *   ?nr=near | ?nr=far   — near_field / far_field noise reduction (default none)
 *   ?tail=<ms>           — mic-on tail after release (default 400, 0–3000)
 *   ?gap=<ms>            — silence cap in playback (default 300, 0–2000)
 *   ?viEngine=translate  — VI→EN on the translate engine instead of realtime
 *   ?enEngine=translate  — EN→VI on the translate engine (the pre-12/1
 *                          default). Default is now the prompted realtime
 *                          engine: the translate engine invented sentences
 *                          and mistranslated (first testers, 12/1)
 *   ?gate=1              — stream gating: detach the mic between turns so
 *                          idle silence isn't billed (OFF by default). The
 *                          mic streams silence for ?gateSilence=<ms>
 *                          (default 2500) after release before detaching,
 *                          so the models get the trailing silence they need
 *                          to finish the turn — the missing piece in v4.2.
 *   ?vad=manual          — realtime engine: no server turn detection; the
 *                          turn is committed when the button is released
 *                          (default: server VAD, 800ms silence)
 *   ?vi=audio            — realtime engine: let the model interpret the audio
 *                          directly. Default (since 12/1) is text: translate
 *                          the pinned-language transcript (grounded, no
 *                          hallucinated "answers", no context growth)
 *   ?reconnect=0         — disable auto-reconnect of a dead session
 *   ?keep=<n>            — realtime context items kept (default 4 = 2 turns;
 *                          0 disables truncation)
 *   ?idle=<min>          — end the session after this many idle minutes
 *                          (default 10)
 */

export const BUILD = "v5.20 2026-12-13";

const params = new URLSearchParams(location.search);

function numParam(name, def, min, max) {
  const n = Number(params.get(name));
  if (!params.has(name) || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export const NOISE_REDUCTION =
  params.get("nr") === "near" ? "near_field" : params.get("nr") === "far" ? "far_field" : null;
export const RELEASE_TAIL_MS = numParam("tail", 400, 0, 3000);
export const MAX_GAP_MS = numParam("gap", 300, 0, 2000);
export const STREAM_GATING = params.get("gate") === "1";
export const GATE_SILENCE_MS = numParam("gateSilence", 2500, 0, 10000);
export const VAD_MODE = params.get("vad") === "manual" ? "manual" : "server";
export const VI_MODE = params.get("vi") === "audio" ? "audio" : "text";
export const AUTO_RECONNECT = params.get("reconnect") !== "0";
export const KEEP_ITEMS = numParam("keep", 4, 0, 40);
export const IDLE_MS = numParam("idle", 10, 1, 120) * 60 * 1000;
export const MAX_RECONNECTS = 3;

// Pairing codes: 4 chars from a 32-char alphabet without 0/O/1/I.
// api/room.js uses the same alphabet.
export const CODE_RE = /^[A-HJ-NP-Z2-9]{4}$/;

// Per speaking direction, keyed by the SPEAKER's language. Adding a voice
// or moving a direction to another engine is a change here, not in the
// session code.
export const DIRECTIONS = {
  en: {
    target: "vi",
    engine: params.get("enEngine") === "translate" ? "translate" : "realtime",
  },
  vi: {
    target: "en",
    engine: params.get("viEngine") === "translate" ? "translate" : "realtime",
  },
};

export const LANGS = ["en", "vi"];
export const otherOf = (lang) => (lang === "en" ? "vi" : "en");

// Text-mode instructions for the realtime engine (per target language).
export const TEXT_INSTRUCTIONS = {
  en: "You are a professional interpreter. Translate the Vietnamese text in the user message into natural spoken English. The speaker may use Northern, Central or Southern Vietnamese, including informal speech. Vietnamese pronouns depend on who is talking to whom: \"mình\" can mean I, we or you; \"chúng mình\", \"chúng ta\", \"tụi mình\" and \"chúng tôi\" mean we; kinship words used as pronouns (con, ba, bố, má, mẹ, anh, chị, em, cô, chú, bác, ông, bà) become I, you, he or she from context, not names. Say only the English translation — never answer, comment, or add anything.",
  vi: "You are a professional interpreter. Translate the English text in the user message into natural spoken Vietnamese (informal where the speaker is informal). Choose Vietnamese pronouns from context and keep them consistent in the conversation. English \"we\" is plural: use \"chúng ta\" when it includes the listener and \"chúng tôi\" or \"tụi mình\" when it doesn't, never a one-person pronoun. Say only the Vietnamese translation — never answer, comment, or add anything.",
};

export const BUTTON_LABELS = {
  en: { idle: "Hold to speak English<small>English → Vietnamese</small>", hold: "Listening… release to translate" },
  vi: { idle: "Giữ để nói tiếng Việt<small>Vietnamese → English</small>", hold: "Đang nghe… thả ra để dịch" },
};

export const STATUS = {
  connecting: "connecting… · đang kết nối…",
  ready: "ready · sẵn sàng",
  switching: "switching language… · đang đổi ngôn ngữ…",
  partnerLeft: "partner left · người kia đã rời",
  sameLang: "⚠ both phones set to the same language · hai máy cùng một ngôn ngữ",
  sameLangHost: "⚠ both phones set to the same language — the other phone is switching · hai máy cùng một ngôn ngữ",
  quota: "OpenAI credit is empty · Hết tiền tài khoản OpenAI",
  reconnecting: (n) => `reconnecting… · đang kết nối lại… (${n}/${MAX_RECONNECTS})`,
  lost: (why) => `connection lost — reload · mất kết nối — tải lại trang${why ? ` (${why})` : ""}`,
  idleEnded: () => `ended after ${IDLE_MS / 60000} min idle — reload · hết phiên, tải lại trang`,
};

// Logged once per session so a copied log shows what was running.
export function configSummary() {
  return {
    nr: NOISE_REDUCTION,
    tail: RELEASE_TAIL_MS,
    gap: MAX_GAP_MS,
    enEngine: DIRECTIONS.en.engine,
    viEngine: DIRECTIONS.vi.engine,
    gate: STREAM_GATING,
    gateSilence: GATE_SILENCE_MS,
    vad: VAD_MODE,
    vi: VI_MODE,
    reconnect: AUTO_RECONNECT,
    keep: KEEP_ITEMS,
    idleMin: IDLE_MS / 60000,
  };
}
