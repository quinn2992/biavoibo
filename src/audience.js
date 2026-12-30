/* "Talking with": who the English speaker is talking to, and which
 * Vietnamese they speak. It sets the pronouns, register and dialect of the
 * English → Vietnamese translation (12/11; testers' translations called a
 * mother "bạn", two testers asked for Southern/Northern).
 * Remembered per phone. On two phones only the host picks; its choice is
 * sent to the guest so whichever phone translates into Vietnamese uses it. */
import { state } from "./state.js";
import { track } from "./analytics.js";

const KEY = "biavoibo.audience";
export const DEFAULT_AUDIENCE = { rel: "new", gender: "unsure", age: "parents", self: "anh", role: "dad", region: "south", note: "" };

function load() {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) || "null");
    if (a && typeof a === "object") return { ...DEFAULT_AUDIENCE, ...a };
  } catch {
    /* storage blocked or bad JSON: defaults */
  }
  return { ...DEFAULT_AUDIENCE };
}

export function getAudience() {
  if (!state.audience) state.audience = load();
  return state.audience;
}

export function setAudience(patch) {
  state.audience = { ...getAudience(), ...patch };
  state.audience.note = String(state.audience.note || "").slice(0, 150);
  try {
    localStorage.setItem(KEY, JSON.stringify(state.audience));
  } catch {
    /* fine: this session only */
  }
  return state.audience;
}

// The setting that applies on this phone: a two-phone guest uses the host's.
export function activeAudience() {
  return state.role === "guest" && state.peerAudience ? state.peerAudience : getAudience();
}

// Words for each setting: what the other person is called, what the speaker
// calls themself, and a "Thank you" example in Southern and Northern.
export function describe(a) {
  const s = a.region !== "north";
  const g = a.rel === "new" ? a.gender : a.gender === "unsure" ? "m" : a.gender;
  if (a.rel === "parent") {
    const w = g === "f" ? (s ? "má" : "mẹ") : s ? "ba" : "bố";
    return { them: w, me: "con", who: `their ${g === "f" ? "mother or mother-in-law" : "father or father-in-law"}`, example: s ? `Dạ, con cảm ơn ${w}.` : `Vâng, con cảm ơn ${w} ạ.` };
  }
  if (a.rel === "elder") {
    const w = a.age === "grand" ? (g === "f" ? "bà" : "ông") : a.age === "older" ? "bác" : g === "f" ? "cô" : "chú";
    const me = s ? "con" : "cháu";
    const age = a.age === "grand" ? "of grandparent age" : a.age === "older" ? "older than the speaker's parents" : "about the speaker's parents' age";
    return { them: w, me, who: `an older ${g === "f" ? "woman" : "man"} ${age} (a relative, neighbour or shopkeeper)`, example: s ? `Dạ, con cảm ơn ${w}.` : `Cháu cảm ơn ${w} ạ.` };
  }
  if (a.rel === "partner") {
    const me = a.self === "em" ? "em" : "anh";
    const them = me === "anh" ? "em" : "anh";
    return { them, me, who: "their romantic partner", example: `${me === "anh" ? "Anh" : "Em"} cảm ơn ${them}${s ? " nha." : " nhé."}` };
  }
  if (a.rel === "child") {
    const me = { dad: s ? "ba" : "bố", mom: "mẹ", uncle: "chú", aunt: "cô" }[a.role] || "ba";
    const them = a.role === "dad" || a.role === "mom" || s ? "con" : "cháu";
    const rel = a.role === "dad" || a.role === "mom" ? "their own child" : "their niece or nephew";
    return { them, me, who: rel, example: `${me[0].toUpperCase() + me.slice(1)} cảm ơn ${them}${s ? " nha." : " nhé."}` };
  }
  // someone new
  const them = g === "m" ? "anh" : g === "f" ? "chị" : "";
  return {
    them,
    me: "",
    who: them ? `a ${g === "m" ? "man" : "woman"} they don't know well` : "someone they don't know well",
    example: them ? (s ? `Dạ, cảm ơn ${them}.` : `Vâng, cảm ơn ${them} ạ.`) : s ? "Cảm ơn bạn nha." : "Cảm ơn bạn nhé.",
  };
}

// Extra interpreter instructions for English → Vietnamese.
export function audienceInstructions(a = activeAudience()) {
  const s = a.region !== "north";
  const d = describe(a);
  const parts = [
    s
      ? "Use Southern Vietnamese (Saigon) words and particles, such as ba, má, dạ, nha, tụi mình, and speak with a Southern accent."
      : "Use Northern Vietnamese (Hanoi) words and particles, such as bố, mẹ, vâng, nhé, chúng mình, and speak with a Northern accent.",
    `The English speaker is talking with ${d.who}.`,
  ];
  if (d.them && d.me) parts.push(`Address the listener as "${d.them}" and have the speaker refer to themself as "${d.me}".`);
  else if (d.them) parts.push(`Address the listener as "${d.them}"; for "I" use "tôi", or "em" if the speaker is clearly younger.`);
  else parts.push('For "you" use "bạn" (neutral and polite enough for anyone); leave it out only where the sentence is clearly more natural without it. For "I" use "tôi". Never say "anh chị" to one person.');
  if (a.rel === "parent" || a.rel === "elder") parts.push(`Be respectful, but use "${s ? "dạ" : "vâng"}" only when the speaker is answering or agreeing, never to open a question or every sentence. When "we" includes the listener use "mình" or "chúng ta"; when it doesn't, use "tụi ${d.me}" or "chúng ${d.me}".`);
  if (a.note) parts.push(`More context from the speaker (only for choosing pronouns and tone, not to translate): ${a.note}`);
  return " " + parts.join(" ");
}

export function trackAudience(a) {
  track("audience_set", { rel: a.rel, region: a.region, gender: a.gender, age: a.age, self: a.self, role: a.role, has_note: !!a.note });
}
