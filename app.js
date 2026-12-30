/* Biavoibo — push-to-talk EN↔VI translation (v5).
 *
 * One-phone mode: the phone sits on the table between the two speakers;
 * each person holds their own button and the translation plays out loud
 * from the same phone.
 *
 * Two-phone mode: each person uses their own phone (any network — Daily
 * provides signaling + TURN relay). Each phone runs one translation session
 * for its owner's speech and publishes the *translated* track into a
 * private Daily room; the other phone plays it.
 *
 * Engines: one OpenAI realtime session per speaking direction, because the
 * output language is fixed per session (see src/config.js DIRECTIONS and
 * api/session.js). The mic track is cloned per session and only the held
 * button's clone is live, so each session only ever hears its own speaker.
 *
 * Modules (src/): config (params, strings), state, log, ui, audio,
 * oai (OpenAI session per direction), daily (two-phone), ptt, lifecycle
 * (teardown/idle/wake lock), session (WebRTC + fetch helpers).
 * URL A/B switches are documented at the top of src/config.js.
 */
import { BUILD, CODE_RE, LANGS, STATUS } from "./src/config.js";
import { state } from "./src/state.js";
import { log, renderLog, logText, deviceInfo } from "./src/log.js";
import { fetchJson, errorMessage } from "./src/session.js";
import { els, setStatus, showScreen, applyLangSeg, t } from "./src/ui.js";
import { setupAudio, playerCmd } from "./src/audio.js";
import { startDirection, stopDirection } from "./src/oai.js";
import { startTwoPhone, sendCtl } from "./src/daily.js";
import { wirePtt } from "./src/ptt.js";
import { watchAudio } from "./src/interrupt.js";
import { initAudienceUI, refreshAudienceLabel } from "./src/audience-ui.js";
import { resetAndReload, touchActivity, acquireWakeLock } from "./src/lifecycle.js";
import { initAnalytics, track, setAnalyticsProps } from "./src/analytics.js";
import {
  deviceId,
  credits,
  loadCredits,
  onCreditsChange,
  ensureMinutes,
  redeemCode,
  signupTester,
  fetchNotice,
  sendContact,
  startCheckout,
  claimReturn,
  endLease,
  fmtMinutes,
} from "./src/credits.js";

/* ---------- one-phone mode ---------- */

async function start() {
  els.btnStart.disabled = true;
  track("start_clicked", { mode: "one_phone" });
  setStatus(STATUS.connecting);
  try {
    const short = await ensureMinutes();
    if (short) {
      setStatus("");
      els.btnStart.disabled = false;
      openCredits(short);
      return;
    }
    await setupAudio();
    await Promise.all(LANGS.map((dir) => startDirection(dir)));

    state.started = true;
    state.startedAt = Date.now();
    watchAudio();
    track("session_ready", { mode: "one_phone" });
    showScreen("session");
    for (const dir of LANGS) state.dirs[dir].button.disabled = false;
    setStatus(STATUS.ready, true);
    touchActivity();
    acquireWakeLock();
  } catch (err) {
    log("start error:", err.message || String(err));
    track("session_failed", { mode: "one_phone", status: err.status || null, error: String(err.message || err).slice(0, 120) });
    setStatus("error: " + (err.message || err));
    // close whichever direction did come up so nothing keeps billing
    for (const dir of LANGS) stopDirection(dir);
    endLease("start failed");
    els.btnStart.disabled = false;
    if (err.status === 402) openCredits(err.message);
  }
}

/* ---------- credits ---------- */

let creditsReturn = "home";

function renderCredits() {
  const on = credits.gate === "on";
  const info = credits.info;
  els.minutes.classList.toggle("show", on && !!info);
  if (info) {
    els.minutes.textContent = `⏱ ${fmtMinutes(info.totalS)}`;
    els.minutes.classList.toggle("low", info.totalS < 300);
  }
  document.body.classList.toggle("gate-on", on);
  document.body.classList.toggle("no-code", !credits.code);
  document.body.classList.toggle("trial-code", credits.info?.kind === "trial");
  els.creditsBalance.textContent = info ? fmtMinutes(info.totalS) : t("No minutes yet", "Chưa có phút");
  els.creditsBalance.style.fontSize = info ? "" : "22px";
  els.creditsLeftLabel.style.display = info ? "" : "none";
  els.creditsCode.innerHTML = "";
  if (info?.code) {
    els.creditsCode.append(t("Your code", "Mã của bạn"));
    const b = document.createElement("b");
    b.textContent = info.code;
    const copy = document.createElement("button");
    copy.textContent = t("copy", "chép");
    copy.onclick = () => navigator.clipboard?.writeText(info.code).then(() => (copy.textContent = "copied ✓"), () => {});
    els.creditsCode.append(b, copy);
  }
  els.btnBuy.style.display = credits.payments ? "" : "none";
  const price = `$${(credits.topup.cents / 100).toFixed(2)}${credits.payments === "test" ? " (test)" : ""}`;
  els.btnBuy.textContent = t(`Buy ${credits.topup.minutes} minutes · ${price}`, `Mua ${credits.topup.minutes} phút · ${price}`);
}

function openCredits(message = "") {
  track("credits_opened", { message: message.slice(0, 60), total_s: credits.info?.totalS ?? null });
  creditsReturn = state.started && !state.ended ? "session" : "home";
  els.creditsMsg.textContent = message;
  renderCredits();
  showScreen("credits");
}

onCreditsChange(renderCredits);
els.minutes.addEventListener("click", () => openCredits());
els.haveCodeLink.addEventListener("click", (e) => {
  e.preventDefault();
  openCredits();
});
els.btnCreditsBack.addEventListener("click", () => showScreen(creditsReturn));
els.btnBuy.addEventListener("click", async () => {
  track("buy_clicked", { had_code: !!credits.code, kind: credits.info?.kind || null });
  els.btnBuy.disabled = true;
  const err = await startCheckout();
  els.btnBuy.disabled = false;
  if (err) els.creditsMsg.textContent = err;
});
els.btnRedeem.addEventListener("click", async () => {
  // a code entered mid-conversation applies to the next one; the running
  // lease (and its refund) stays on the code it was taken from
  const err = await redeemCode(els.redeemInput.value);
  track("code_redeemed", { ok: !err, kind: credits.info?.kind || null });
  els.creditsMsg.textContent = err || t("Code added ✓", "Đã thêm mã ✓");
  if (!err) els.redeemInput.value = "";
});
document.addEventListener("biavoibo:out-of-minutes", () => openCredits("Out of minutes · Hết phút"));

/* ---------- invite links (/?join=CODE#p=<pass>&l=<host lang>) ---------- */

function readInvite() {
  const q = new URLSearchParams(location.search);
  const code = (q.get("join") || "").toUpperCase();
  if (!CODE_RE.test(code)) return;
  const h = new URLSearchParams(location.hash.slice(1));
  state.invitePass = h.get("p") || null;
  if (LANGS.includes(h.get("l"))) state.myLang = h.get("l") === "en" ? "vi" : "en";
  applyLangSeg();
  els.codeInput.value = code;
  document.body.classList.add("invited");
  // keep the pass out of the address bar and history
  history.replaceState(null, "", location.pathname);
}
readInvite();

/* ---------- first-run "how it works" ---------- */

function openHelp() {
  track("help_opened");
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
  els.installTip.classList.toggle("show", ios && !standalone);
  if (credits.gate !== "on") {
    els.helpMinutes.textContent = "Free during the test period.";
    els.helpMinutesVi.textContent = "Miễn phí trong thời gian thử nghiệm.";
  }
  showScreen("help");
}
els.helpLink.addEventListener("click", (e) => {
  e.preventDefault();
  openHelp();
});
els.helpDone.addEventListener("click", () => {
  try {
    localStorage.setItem("biavoibo.seenHelp", "1");
  } catch {
    /* private mode */
  }
  showScreen("home");
});
let seenHelp = true;
try {
  seenHelp = !!localStorage.getItem("biavoibo.seenHelp");
} catch {
  /* private mode: don't nag */
}
// invited guests go straight to the join button
if (!seenHelp && !document.body.classList.contains("invited")) openHelp();

// Invite codes: the home-screen box (shown with no code or only a trial) and
// links that carry the code (/?code=FAMI-XXXX-XXXX) so nobody has to type it.
async function useCode(raw, via) {
  els.homeCodeMsg.textContent = "…";
  const err = await redeemCode(raw);
  track("code_redeemed", { ok: !err, via, kind: credits.info?.kind || null });
  els.homeCodeMsg.textContent = err
    ? err
    : t(`Code added ✓ ${fmtMinutes(credits.info?.totalS)}`, `Đã thêm mã ✓ ${fmtMinutes(credits.info?.totalS)}`);
  if (!err) els.homeCodeInput.value = "";
  return err;
}
els.homeCodeBtn.addEventListener("click", () => useCode(els.homeCodeInput.value, "home box"));

function codeFromLink() {
  const q = new URLSearchParams(location.search);
  const code = q.get("code");
  if (!code) return null;
  q.delete("code");
  try {
    history.replaceState(null, "", location.pathname + (q.toString() ? `?${q}` : "") + location.hash);
  } catch {
    /* keep the param; harmless */
  }
  return code;
}
const linkCode = codeFromLink();

// Stale-version guard: a phone can reopen a saved tab from its cache and run
// an old build for days (a tester on v5.12 after v5.17 shipped, 12/11).
// When the page opens or comes back and no conversation is running, compare
// with the live build and reload once if it differs.
async function checkForUpdate(why) {
  if (state.started && !state.ended) return;
  try {
    const r = await fetch(`src/config.js?v=${Date.now()}`, { cache: "no-store" });
    const live = (await r.text()).match(/export const BUILD = "([^"]+)"/)?.[1];
    if (!live || live === BUILD) return;
    const key = "biavoibo.reloadedFor";
    if (sessionStorage.getItem(key) === live) return; // never loop
    sessionStorage.setItem(key, live);
    log(`update: ${BUILD} → ${live} (${why}); reloading`);
    track("stale_reload", { from: BUILD, to: live, why });
    location.reload();
  } catch {
    /* offline or storage blocked: keep running this version */
  }
}
checkForUpdate("open");

// Quinn's in-app note (Reddit locked his account, 12/12): asks testers who
// came from Reddit for an email. Checked on open and on return.
let noticeShownFor = null;
async function showNotice() {
  try {
    if (state.started && !state.ended) return;
    const n = await fetchNotice();
    if (!n || sessionStorage.getItem("biavoibo.noticeClosed") === n.id) return;
    els.noticeText.textContent = t(n.en, n.vi);
    els.noticeBox.hidden = false;
    if (noticeShownFor !== n.id) track("notice_shown", { id: n.id });
    noticeShownFor = n.id;
  } catch {
    /* the note is optional */
  }
}
els.noticeSend.addEventListener("click", async () => {
  els.noticeMsg.textContent = "…";
  const err = await sendContact(els.noticeEmail.value);
  track("notice_reply", { ok: !err, id: noticeShownFor });
  if (err) {
    els.noticeMsg.textContent = err;
    return;
  }
  els.noticeText.textContent = t("Thank you! I'll email you soon.", "Cảm ơn bạn! Mình sẽ email sớm nhé.");
  els.noticeEmail.parentElement.hidden = true;
  els.noticeClose.hidden = true;
  els.noticeMsg.textContent = "";
});
els.noticeClose.addEventListener("click", () => {
  els.noticeBox.hidden = true;
  try {
    sessionStorage.setItem("biavoibo.noticeClosed", noticeShownFor || "");
  } catch {
    /* fine */
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") showNotice();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkForUpdate("resume");
});

loadCredits()
  .then(() => {
    if (credits.analytics) initAnalytics(credits.analytics, deviceId(), { gate: credits.gate });
    setAnalyticsProps({ code_kind: credits.info?.kind || null });
    track("$pageview", { invited: document.body.classList.contains("invited"), via_code_link: !!linkCode });
    showNotice();
  })
  .then(async () => {
    if (linkCode && credits.gate === "on" && credits.info?.code !== linkCode.trim().toUpperCase()) {
      const err = await useCode(linkCode, "link");
      if (err) openCredits(err);
    }
  })
  .then(claimReturn)
  .then((r) => {
    if (r?.ok) track("purchase_completed", { minutes: credits.topup.minutes });
    if (r) openCredits(r.message);
  })
  .catch((err) => log("credits:", err.message || String(err)));

/* ---------- UI wiring ---------- */

wirePtt();

// A phone with no code would otherwise drop straight into the free trial,
// which is how testers who added the app to their Home Screen (separate
// storage on iPhone) lost their invite minutes. Ask first, once per page.
let pendingStart = null;
let trialChosen = false;
function beforeStart(action, mode) {
  if (credits.gate !== "on" || credits.code || trialChosen) return action();
  pendingStart = action;
  els.askCodeMsg.textContent = "";
  track("code_asked", { mode });
  showScreen("askcode");
  els.askCodeInput.focus();
}
els.askCodeBtn.addEventListener("click", async () => {
  els.askCodeMsg.textContent = "…";
  const err = await redeemCode(els.askCodeInput.value);
  track("code_redeemed", { ok: !err, via: "before start", kind: credits.info?.kind || null });
  if (err) {
    els.askCodeMsg.textContent = err;
    return;
  }
  els.askCodeInput.value = "";
  showScreen("home");
  pendingStart?.();
});
els.askTrialBtn.addEventListener("click", () => {
  trialChosen = true;
  track("trial_chosen");
  showScreen("home");
  pendingStart?.();
});
els.askBack.addEventListener("click", () => showScreen("home"));

// Tester sign-up (email → 60-minute code on this phone). From the 'Got an
// invite code?' screen it goes straight on to the conversation.
async function signUp(input, msg, via, then) {
  msg.textContent = "…";
  const err = await signupTester(input.value);
  track("tester_signup", { ok: !err, via });
  if (err) {
    msg.textContent = err;
    return;
  }
  input.value = "";
  msg.textContent = t(`You're in ✓ ${fmtMinutes(credits.info?.totalS)}`, `Đã đăng ký ✓ ${fmtMinutes(credits.info?.totalS)}`);
  then?.();
}
els.homeTesterBtn.addEventListener("click", () => signUp(els.homeTesterEmail, els.homeTesterMsg, "home"));
els.askTesterBtn.addEventListener("click", () =>
  signUp(els.askTesterEmail, els.askTesterMsg, "before start", () => {
    showScreen("home");
    pendingStart?.();
  }),
);

initAudienceUI();
els.btnStart.addEventListener("click", () => beforeStart(start, "one_phone"));
els.btnHost.addEventListener("click", () => beforeStart(() => startTwoPhone("host"), "two_phone"));
els.btnJoin.addEventListener("click", () => {
  const code = els.codeInput.value.trim().toUpperCase();
  if (CODE_RE.test(code)) startTwoPhone("guest", code);
  else els.codeInput.focus();
});
els.btnCancel.addEventListener("click", () => resetAndReload("cancel"));
// ends the conversation now: closes the sessions, refunds the unused minutes
els.btnEnd.addEventListener("click", () => resetAndReload("ended by user"));

// Repeat the latest translation. Two phones: if the latest turn was mine,
// its translation played on the other phone, so ask that phone to replay.
els.btnRepeat.addEventListener("click", () => {
  const dir = state.lastDir;
  if (!dir) return;
  const mine = state.twoPhone && dir === state.myLang;
  if (mine) sendCtl({ evt: "replay" });
  else playerCmd(dir, "replay");
  track("repeat_tapped", { two_phone: state.twoPhone, mine });
  touchActivity();
});

els.langSeg.addEventListener("click", (e) => {
  const lang = e.target?.dataset?.lang;
  if (!LANGS.includes(lang)) return;
  state.myLang = lang;
  applyLangSeg();
  renderCredits();
  refreshAudienceLabel();
  track("language_changed", { lang });
});
applyLangSeg();

// "Can't scan? Type the 4 characters…": reveals the join-by-characters row
els.joinToggle.addEventListener("click", (e) => {
  e.preventDefault();
  els.joinRow.classList.toggle("open");
  if (els.joinRow.classList.contains("open")) els.codeInput.focus();
});

els.modeToggle.addEventListener("click", () => {
  state.mode = state.mode === "release" ? "live" : "release";
  els.modeLabel.textContent = state.mode === "release" ? "On release · Khi thả nút" : "Live · Trực tiếp";
  if (state.mode === "live") for (const dir of LANGS) playerCmd(dir, "drain");
});

els.debugToggle.addEventListener("click", () => {
  els.debug.classList.toggle("open");
  renderLog();
});

els.debugCopy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(logText());
    els.debugCopy.textContent = "copied ✓";
  } catch {
    els.debug.classList.add("open");
    renderLog();
    els.debugCopy.textContent = "select & copy";
  }
  setTimeout(() => (els.debugCopy.textContent = "copy log"), 2000);
});

// "Report a problem": the log (without what was said, unless allowed) goes
// to /api/report, which files it for Claude/Quinn; falls back to copy log.
els.reportBtn.addEventListener("click", async () => {
  const note = window.prompt("What went wrong? · Có vấn đề gì?", "");
  if (note === null) return;
  const includeTranscript = window.confirm(
    "Include what was said (the transcript lines)? Cancel = no · Gửi kèm nội dung cuộc nói chuyện? Hủy = không"
  );
  els.reportBtn.textContent = "sending… · đang gửi…";
  const r = await fetchJson("/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note, includeTranscript, info: deviceInfo(), log: logText(), code: credits.code }),
  }).catch((err) => ({ ok: false, data: { error: err.message } }));
  els.reportBtn.textContent = r.ok ? "sent ✓ thanks · đã gửi" : "report a problem · báo lỗi";
  track("report_sent", { ok: r.ok, with_transcript: includeTranscript });
  if (!r.ok) {
    log("report failed:", errorMessage(r.data, "unknown"));
    els.debugCopy.click(); // fall back to copying the log
    window.alert("Couldn't send — the log was copied instead; paste it in a message. · Không gửi được — đã chép nhật ký.");
  }
});

log("boot", BUILD);
