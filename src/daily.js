/* Two-phone mode: a private Daily room carries each side's *translated*
 * audio; app messages carry transcripts, hold/release and language. */
import { STATUS, otherOf } from "./config.js";
import { state } from "./state.js";
import { log } from "./log.js";
import {
  els,
  setStatus,
  showScreen,
  showOnlyButton,
  applyLangSeg,
  t,
  newUtterance,
  appendTranscript,
} from "./ui.js";
import { setupAudio, playThroughWorklet, playerCmd, checkPlayback } from "./audio.js";
import { startDirection, stopDirection, disconnectPlayer } from "./oai.js";
import { fetchJson, errorMessage } from "./session.js";
import { touchActivity, acquireWakeLock } from "./lifecycle.js";
import { authBody, credits, ensureMinutes, endLease } from "./credits.js";
import { qrSvg } from "./qr.js";
import { track } from "./analytics.js";
import { watchAudio } from "./interrupt.js";
import { DEFAULT_AUDIENCE, getAudience } from "./audience.js";

const peerLang = () => otherOf(state.myLang);

export function sendCtl(msg) {
  try {
    state.call?.sendAppMessage(msg, "*");
  } catch {
    /* not joined yet */
  }
}

export async function swapRoomTrack(track) {
  await state.call?.setInputDevicesAsync({ audioSource: track });
}

export function leaveCall({ leave = true } = {}) {
  const call = state.call;
  state.call = null;
  if (!call) return;
  Promise.resolve()
    .then(() => (leave ? call.leave() : null))
    .catch(() => {})
    .then(() => call.destroy())
    .catch(() => {});
}

function handleCtl(msg) {
  if (!msg || typeof msg !== "object") return;
  const dir = peerLang();
  switch (msg.evt) {
    case "hold":
      touchActivity();
      newUtterance(dir);
      playerCmd(dir, state.mode === "release" ? "hold" : "mark");
      break;
    case "audience": // the host's 'Talking with' setting (audience.js)
      if (msg.a && typeof msg.a === "object") state.peerAudience = { ...DEFAULT_AUDIENCE, ...msg.a, note: String(msg.a.note || "").slice(0, 150) };
      break;
    case "replay": // the other person tapped Repeat on their own last turn
      playerCmd(dir, "replay");
      break;
    case "release":
      playerCmd(dir, "drain");
      break;
    case "src":
    case "dst":
      appendTranscript(dir, msg.evt, typeof msg.d === "string" ? msg.d : "");
      if (msg.evt === "dst") checkPlayback(dir);
      break;
    case "lang":
      if (msg.lang === state.myLang) {
        if (state.role === "guest") {
          log("language collision — guest switching to", peerLang());
          switchMyLang().catch((err) => {
            log("switch failed:", err.message || String(err));
            setStatus(STATUS.lost("language switch failed"));
            sendCtl({ evt: "lang-failed" });
          });
        } else {
          setStatus(STATUS.sameLangHost);
        }
      } else if (state.started && !state.ended) {
        setStatus(STATUS.ready, true);
      }
      break;
    case "lang-failed":
      setStatus(STATUS.lost("the other phone couldn't switch language"));
      break;
  }
}

// Guest side of a language collision: tear down my direction, start the
// other one, and swap the new translated track into the Daily room.
async function switchMyLang() {
  const oldLang = state.myLang;
  const newLang = peerLang();
  setStatus(STATUS.switching);
  state.dirs[oldLang].button.disabled = true;
  stopDirection(oldLang);
  // The incoming (peer) player is keyed by the peer's language, which was
  // newLang; it now belongs under oldLang. (Before 11/26 this disconnected
  // the peer player instead, silencing the partner after an auto-switch.)
  disconnectPlayer(oldLang);
  state.dirs[oldLang].player = state.dirs[newLang].player;
  state.dirs[newLang].player = null;
  state.myLang = newLang;
  applyLangSeg(false);
  const { track } = await startDirection(newLang, { playLocal: false });
  await swapRoomTrack(track);
  showOnlyButton(newLang);
  state.dirs[newLang].button.disabled = false;
  setStatus(STATUS.ready, true);
  sendCtl({ evt: "lang", lang: state.myLang });
}

function enterTwoPhoneSession() {
  if (state.started) return;
  state.started = true;
  state.startedAt = Date.now();
  watchAudio();
  track("session_ready", { mode: "two_phone", role: state.role, lang: state.myLang, via_invite: !!state.invitePass });
  showScreen("session");
  showOnlyButton(state.myLang);
  state.dirs[state.myLang].button.disabled = false;
  setStatus(STATUS.ready, true);
  sendCtl({ evt: "lang", lang: state.myLang });
  if (state.role === "host") sendCtl({ evt: "audience", a: getAudience() });
  touchActivity();
  acquireWakeLock();
}

async function getRoom(role, code) {
  if (role === "host") {
    const short = await ensureMinutes();
    if (short) throw Object.assign(new Error(short), { status: 402 });
    const r = await fetchJson("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(authBody()),
    });
    if (!r.ok) throw Object.assign(new Error(errorMessage(r.data, `room create failed (${r.status})`)), { status: r.status });
    return r.data;
  }
  const q = new URLSearchParams({ code });
  if (state.invitePass) q.set("pass", state.invitePass);
  const r = await fetchJson(`/api/room?${q}`);
  if (!r.ok) {
    if (r.status === 404) throw new Error("code not found · không tìm thấy mã");
    if (r.status === 410) throw new Error("code expired · mã đã hết hạn");
    throw new Error(errorMessage(r.data, `join failed (${r.status})`));
  }
  // the guest's session draws on the host's minutes through this pass
  credits.guestPass = r.data.pass || null;
  return r.data;
}

// Host's wait screen: a QR the guest scans with the camera (no install, no
// payment: the guest's minutes come from the host) plus a share link.
function inviteLink(room) {
  const u = new URL(location.origin + location.pathname);
  u.searchParams.set("join", room.code);
  const h = new URLSearchParams({ l: state.myLang });
  if (room.pass) h.set("p", room.pass);
  return `${u}#${h}`;
}

function showInvite(room) {
  const link = inviteLink(room);
  try {
    els.qr.innerHTML = qrSvg(link);
    els.qr.classList.add("show");
  } catch (err) {
    log("qr failed:", err.message);
  }
  els.btnShare.style.display = "";
  els.btnShare.onclick = async () => {
    try {
      if (navigator.share) await navigator.share({ title: "Biavoibo", text: "Join my conversation · Vào trò chuyện", url: link });
      else {
        await navigator.clipboard.writeText(link);
        els.btnShare.textContent = "Link copied ✓ · Đã chép";
      }
    } catch {
      /* share sheet dismissed */
    }
  };
}

export async function startTwoPhone(role, code) {
  const btn = role === "host" ? els.btnHost : els.btnJoin;
  btn.disabled = true;
  setStatus(STATUS.connecting);
  state.role = role;
  document.body.classList.toggle("guest-role", role === "guest"); // the host picks 'Talking with'
  try {
    await setupAudio();
    const room = await getRoom(role, code);
    if (!room.url || !room.token) throw new Error("room response incomplete");

    els.bigCode.textContent = room.code;
    if (role === "host") showInvite(room);
    els.waitHint.textContent =
      role === "host"
        ? t("Scan this with the other phone's camera, or type these 4 characters on it.", "Quét mã này bằng camera máy kia, hoặc nhập 4 ký tự này.")
        : t("Connecting…", "Đang kết nối…");
    showScreen("wait");

    state.twoPhone = true;
    track(role === "host" ? "room_created" : "room_joined", { lang: state.myLang, via_invite: !!state.invitePass });
    // My translation session — the translated track goes into the room, not local speakers
    const mine = await startDirection(state.myLang, { playLocal: false });

    const Daily = window.Daily || window.DailyIframe;
    if (!Daily) throw new Error("Daily library failed to load");
    const call = Daily.createCallObject({ audioSource: mine.track, videoSource: false });
    state.call = call;

    call.on("track-started", (ev) => {
      if (!ev.participant?.local && ev.track?.kind === "audio") {
        log("remote translated track received");
        playThroughWorklet(peerLang(), new MediaStream([ev.track]));
      }
    });
    call.on("app-message", (ev) => handleCtl(ev.data));
    call.on("participant-joined", () => enterTwoPhoneSession());
    call.on("participant-left", () => {
      setStatus(STATUS.partnerLeft);
      track("partner_left");
    });
    call.on("error", (ev) => {
      log("daily error:", ev.errorMsg || JSON.stringify(ev).slice(0, 200));
      setStatus("error: " + (ev.errorMsg || "call failed"));
    });
    call.on("left-meeting", () => {
      if (!state.ended) log("left meeting");
    });
    call.on("joined-meeting", () => {
      log("joined room", room.code);
      const others = Object.values(call.participants()).filter((p) => !p.local);
      if (others.length) enterTwoPhoneSession();
    });
    await call.join({ url: room.url, token: room.token });
  } catch (err) {
    log("two-phone error:", err.message || String(err));
    track("session_failed", { mode: "two_phone", role, status: err.status || null, error: String(err.message || err).slice(0, 120) });
    setStatus("error: " + (err.message || err));
    if (err.status === 402 && role === "host") document.dispatchEvent(new CustomEvent("biavoibo:out-of-minutes"));
    if (role === "host") endLease("connect failed");
    credits.guestPass = null;
    // undo whatever came up so nothing keeps billing, then back to home
    stopDirection(state.myLang);
    leaveCall({ leave: false });
    state.twoPhone = false;
    state.role = null;
    showScreen("home");
    btn.disabled = false;
  }
}
