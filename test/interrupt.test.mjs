// src/interrupt.js: after a call takes the mic (track ends / audio suspends),
// the app re-acquires the mic, swaps it into live sessions, resumes audio.
import { test } from "node:test";
import assert from "node:assert/strict";

const listeners = {};
const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, querySelectorAll: () => [], textContent: "" });
globalThis.document = { getElementById: () => el(), createElement: el, addEventListener: (t, f) => ((listeners["doc:" + t] ||= []).push(f)), visibilityState: "visible" };
globalThis.window = { addEventListener: (t, f) => ((listeners["win:" + t] ||= []).push(f)), matchMedia: () => ({ matches: false }) };
globalThis.location = { search: "", origin: "https://x", pathname: "/" };

class FakeTrack extends EventTarget {
  constructor(id) { super(); this.id = id; this.readyState = "live"; this.muted = false; this.enabled = true; }
  clone() { return new FakeTrack(this.id + "-clone"); }
  stop() { this.readyState = "ended"; }
}
const stream = (id) => { const t = new FakeTrack(id); return { getAudioTracks: () => [t], getTracks: () => [t] }; };
let gumCalls = 0;
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node", language: "en", mediaDevices: { getUserMedia: async () => stream("mic" + ++gumCalls) } },
  configurable: true,
});

const { state } = await import("../src/state.js");
const ui = await import("../src/ui.js");
const { watchAudio, ensureAudio } = await import("../src/interrupt.js");

test("mic taken by a call: re-acquired, swapped into sessions, audio resumed", async () => {
  const replaced = [];
  const ctx = Object.assign(new EventTarget(), { state: "running", resume: async () => { ctx.state = "running"; } });
  state.ctx = ctx;
  state.mic = stream("mic0");
  state.started = true;
  state.ended = false;
  for (const dir of ["en", "vi"]) {
    state.dirs[dir].track = state.mic.getAudioTracks()[0].clone();
    state.dirs[dir].oai = { sender: { replaceTrack: async (t) => replaced.push([dir, t.id]) } };
  }
  watchAudio();

  // the call starts: iOS ends our mic track and suspends audio
  const old = state.mic.getAudioTracks()[0];
  old.readyState = "ended";
  ctx.state = "interrupted";
  ctx.dispatchEvent(new Event("statechange"));
  old.dispatchEvent(new Event("ended"));
  await ensureAudio("test"); // in-flight recovery

  assert.equal(gumCalls, 1, "asked for a fresh mic");
  assert.equal(state.mic.getAudioTracks()[0].id, "mic1");
  assert.deepEqual(replaced.map((r) => r[0]).sort(), ["en", "vi"], "both sessions got the new mic");
  assert.ok(replaced.every((r) => r[1] === "mic1-clone"));
  assert.equal(state.dirs.en.track.enabled, false, "not live until a button is held");
  assert.equal(ctx.state, "running", "audio resumed");
  assert.equal(old.readyState, "ended");
  assert.equal(state.dirs.vi.track.id, "mic1-clone");
});

test("nothing to do when audio is healthy; no extra mic requests", async () => {
  const before = gumCalls;
  await ensureAudio("page visible");
  assert.equal(gumCalls, before);
});

test("recovery waits for a tap if iOS refuses to resume without one", async () => {
  state.ctx.resume = async () => {}; // stays suspended
  state.ctx.state = "suspended";
  await ensureAudio("page visible");
  assert.equal(state.ctx.state, "suspended");
  // a button press is a gesture: resume now succeeds
  state.ctx.resume = async () => { state.ctx.state = "running"; };
  await ensureAudio("button press");
  assert.equal(state.ctx.state, "running");
});
