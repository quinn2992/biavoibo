// Loads the whole front-end module graph in Node against a stub DOM.
// Catches missing exports, import cycles that break at evaluation, and
// top-level reference errors — without a browser. Run: node test/smoke-node.mjs
const listeners = {};
function el(id) {
  const cls = new Set(id === "screen-home" ? ["active"] : []);
  return {
    id, style: {}, dataset: {}, disabled: false, textContent: "", innerHTML: "", value: "",
    scrollTop: 0, scrollHeight: 0, children: [],
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) },
    addEventListener: (t, f) => ((listeners[id + ":" + t] ||= []).push(f)),
    querySelectorAll: () => [],
    append() {}, replaceChildren() {}, appendChild(c) { this.children.push(c); }, focus() {}, setPointerCapture() {},
  };
}
const els = {};
globalThis.document = {
  getElementById: (id) => (els[id] ||= el(id)),
  createElement: (t) => el(t),
  addEventListener: (t, f) => ((listeners["document:" + t] ||= []).push(f)),
  visibilityState: "visible",
  documentElement: { lang: "en" },
  body: el("body"),
};
globalThis.window = { addEventListener: (t, f) => ((listeners["window:" + t] ||= []).push(f)), matchMedia: () => ({ matches: false }) };
globalThis.location = { search: process.argv[2] || "", pathname: "/", hash: "", reload() {} };
const replaced = [];
globalThis.history = { replaceState: (_s, _t, url) => replaced.push(url) };
Object.defineProperty(globalThis, "navigator", { value: { language: "en-US", userAgent: "node" }, configurable: true });
const logs = [];
console.log = (...a) => logs.push(a.join(" "));

const root = new URL("../", import.meta.url);
await import(new URL("app.js", root));
const cfg = await import(new URL("src/config.js", root));
const { state } = await import(new URL("src/state.js", root));

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
if (!logs.some((l) => l.startsWith("boot"))) fail("no boot log");
for (const k of ["btnStart:click", "btnHost:click", "btnJoin:click", "btnCancel:click", "pttEn:pointerdown", "pttVi:lostpointercapture", "debugCopy:click", "window:pagehide"])
  if (!listeners[k]) fail("missing listener " + k);
if (state.dirs.en.button !== els.pttEn || state.dirs.vi.button !== els.pttVi) fail("buttons not bound");
// lang segment
listeners["langSeg:click"][0]({ target: { dataset: { lang: "vi" } } });
if (state.myLang !== "vi") fail("lang seg");
if (document.documentElement.lang !== "vi") fail("language buttons didn't switch the page language");
// bad code doesn't start anything
els.codeInput.value = "O0I1";
listeners["btnJoin:click"][0]();
if (els.btnJoin.disabled) fail("bad code started a join");
// pttDown without a track is a no-op
listeners["pttEn:pointerdown"][0]({ preventDefault() {}, pointerId: 1 });
if (state.holding) fail("ptt without session");
if ((process.argv[2] || "").includes("code=") && !replaced.some((u) => !u.includes("code="))) fail("code param not stripped from the address bar");
console.error("OK", cfg.BUILD, JSON.stringify(cfg.configSummary()), "codeRE ok:", cfg.CODE_RE.test("AB2Z"));
