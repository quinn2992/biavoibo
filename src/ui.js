/* DOM: element lookups, screens, status line, transcript feed, labels. */
import { BUTTON_LABELS } from "./config.js";
import { state } from "./state.js";
import { log, attachLogView } from "./log.js";
import { track } from "./analytics.js";
import { recordUtterance } from "./convo.js";

const $ = (id) => document.getElementById(id);

export const els = {
  status: $("status"),
  home: $("screen-home"),
  wait: $("screen-wait"),
  session: $("screen-session"),
  creditsScreen: $("screen-credits"),
  askcode: $("screen-askcode"),
  noticeBox: $("noticeBox"),
  noticeText: $("noticeText"),
  noticeEmail: $("noticeEmail"),
  noticeSend: $("noticeSend"),
  noticeMsg: $("noticeMsg"),
  noticeClose: $("noticeClose"),
  homeTesterEmail: $("homeTesterEmail"),
  homeTesterBtn: $("homeTesterBtn"),
  homeTesterMsg: $("homeTesterMsg"),
  askTesterEmail: $("askTesterEmail"),
  askTesterBtn: $("askTesterBtn"),
  askTesterMsg: $("askTesterMsg"),
  audience: $("screen-audience"),
  audChip: $("audChip"),
  audLabel: $("audLabel"),
  audOptions: $("audOptions"),
  audSwitches: $("audSwitches"),
  audRegion: $("audRegion"),
  audNote: $("audNote"),
  audExample: $("audExample"),
  audHint: $("audHint"),
  audDone: $("audDone"),
  askCodeInput: $("askCodeInput"),
  askCodeBtn: $("askCodeBtn"),
  askCodeMsg: $("askCodeMsg"),
  askTrialBtn: $("askTrialBtn"),
  askBack: $("askBack"),
  help: $("screen-help"),
  helpLink: $("helpLink"),
  haveCodeLink: $("haveCodeLink"),
  homeCodeInput: $("homeCodeInput"),
  homeCodeBtn: $("homeCodeBtn"),
  homeCodeMsg: $("homeCodeMsg"),
  joinToggle: $("joinToggle"),
  joinRow: $("joinRow"),
  helpMinutesVi: $("helpMinutesVi"),
  helpDone: $("helpDone"),
  helpMinutes: $("helpMinutes"),
  installTip: $("installTip"),
  minutes: $("minutes"),
  creditsMsg: $("creditsMsg"),
  creditsBalance: $("creditsBalance"),
  creditsLeftLabel: $("creditsLeftLabel"),
  creditsCode: $("creditsCode"),
  btnBuy: $("btnBuy"),
  redeemInput: $("redeemInput"),
  btnRedeem: $("btnRedeem"),
  btnCreditsBack: $("btnCreditsBack"),
  btnStart: $("btnStart"),
  btnHost: $("btnHost"),
  btnJoin: $("btnJoin"),
  btnCancel: $("btnCancel"),
  codeInput: $("codeInput"),
  bigCode: $("bigCode"),
  qr: $("qr"),
  btnShare: $("btnShare"),
  waitHint: $("waitHint"),
  langSeg: $("langSeg"),
  feed: $("feed"),
  pttEn: $("pttEn"),
  pttVi: $("pttVi"),
  modeToggle: $("modeToggle"),
  btnEnd: $("btnEnd"),
  btnRepeat: $("btnRepeat"),
  modeLabel: $("modeLabel"),
  debug: $("debug"),
  debugToggle: $("debugToggle"),
  debugCopy: $("debugCopy"),
  reportBtn: $("reportBtn"),
};

state.dirs.en.button = els.pttEn;
state.dirs.vi.button = els.pttVi;
attachLogView(els.debug);

export function setStatus(text, connected = false) {
  els.status.textContent = text;
  els.status.classList.toggle("connected", connected);
}

export function showScreen(name) {
  for (const s of [els.home, els.wait, els.session, els.creditsScreen, els.help, els.askcode, els.audience]) s.classList.remove("active");
  (name === "credits" ? els.creditsScreen : els[name]).classList.add("active");
}

export function setButtonHolding(dir, holding) {
  const b = state.dirs[dir].button;
  b.classList.toggle("holding", holding);
  if (holding) b.textContent = BUTTON_LABELS[dir].hold;
  else b.innerHTML = BUTTON_LABELS[dir].idle;
}

// Two-phone mode shows only my own button.
export function showOnlyButton(dir) {
  for (const [lang, d] of Object.entries(state.dirs)) {
    d.button.style.display = lang === dir ? "" : "none";
  }
}

// Shows the page in my language (html[lang] hides the other half of each
// .t-en/.t-vi pair) and marks the EN/VI button. persist=false for the
// automatic two-phone collision switch.
export function applyLangSeg(persist = true) {
  document.documentElement.lang = state.myLang;
  for (const b of els.langSeg.querySelectorAll("button")) {
    b.classList.toggle("on", b.dataset.lang === state.myLang);
  }
  if (persist) {
    try {
      localStorage.setItem("biavoibo.lang", state.myLang);
    } catch {
      /* private mode */
    }
  }
}

// Text set from code, in my language.
export const t = (en, vi) => (state.myLang === "vi" ? vi : en);

/* ---------- transcript feed ---------- */

// Write the finished utterance's text to the debug log so a copied log
// shows what was said and what came back.
export function logUtterance(dir) {
  const u = state.dirs[dir].utt;
  if (!u || u.logged) return;
  const src = u.src.textContent.trim();
  const dst = u.dst.textContent.trim();
  if (!src && !dst) return;
  u.logged = true;
  log(`utt[${dir}] src: ${src.slice(0, 300)}`);
  log(`utt[${dir}] dst: ${dst.slice(0, 300)}`);
  state.utterances += 1;
  // lengths and timings only, never the text. ms_to_*: from button release
  // to the finished source transcript / first translated text (≈ first sound)
  track("utterance", {
    dir,
    src_chars: src.length,
    dst_chars: dst.length,
    two_phone: state.twoPhone,
    n: state.utterances,
    ms_to_src: u.msToSrc ?? null,
    ms_to_dst: u.msToDst ?? null,
  });
  recordUtterance({ dir, src, dst, ms_src: u.msToSrc ?? null, ms_dst: u.msToDst ?? null });
  if (u.msToDst != null) log(`utt[${dir}] timing: src ${u.msToSrc ?? "?"}ms, first translation ${u.msToDst}ms after release`);
}

export function newUtterance(dir) {
  logUtterance(dir);
  state.lastDir = dir; // what the Repeat button replays
  const wrap = document.createElement("div");
  wrap.className = "utt " + dir;
  const src = document.createElement("div");
  src.className = "src";
  const dst = document.createElement("div");
  dst.className = "dst";
  wrap.append(src, dst);
  els.feed.appendChild(wrap);
  state.dirs[dir].utt = { src, dst, logged: false };
  state.dirs[dir].srcDeltaSeen = false;
  els.feed.scrollTop = els.feed.scrollHeight;
}

export function appendTranscript(dir, kind, delta) {
  if (!state.dirs[dir].utt) newUtterance(dir);
  state.dirs[dir].utt[kind].textContent += delta;
  els.feed.scrollTop = els.feed.scrollHeight;
}
