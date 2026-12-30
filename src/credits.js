/* Client side of credits (brief §5): a random device id and the credit
 * code live in localStorage; the server holds the balance. While the
 * server reports gate "off" (no credits store yet) none of this shows. */
import { state } from "./state.js";
import { log } from "./log.js";
import { fetchJson, errorMessage } from "./session.js";
import { track } from "./analytics.js";

const K_DEVICE = "biavoibo.device";
const K_CODE = "biavoibo.code";
const RENEW_LEAD_S = 60; // renew this long before the paid lease runs out
const WARN_AT_S = [600, 300, 60];

function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode: works for this page only */
  }
  return value;
}

const mem = {}; // fallback when localStorage is unavailable

export function deviceId() {
  let id = store(K_DEVICE) || mem.device;
  if (!id) {
    id = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    mem.device = id;
    store(K_DEVICE, id);
  }
  return id;
}

export const credits = {
  gate: "off", // "on" | "off" — from GET /api/credits
  payments: null, // "test" | "live" | null
  topup: { cents: 500, minutes: 80 },
  trialMinutes: 15,
  code: null,
  info: null, // { code, kind, balanceS, leaseS, totalS }
  guestPass: null, // two-phone guest: draws on the host's code
  leaseCode: null, // code the running conversation's lease is on (survives a code change mid-session)
  renewTimer: null,
  warned: new Set(),
  listeners: new Set(),
};

export function onCreditsChange(fn) {
  credits.listeners.add(fn);
}

function changed() {
  for (const fn of credits.listeners) fn(credits);
}

export function setCode(code) {
  credits.code = code;
  mem.code = code;
  store(K_CODE, code);
}

function apply(info) {
  if (!info) return;
  // renewals of a lease on a code the user has since replaced: not shown
  if (credits.leaseCode && info.code && credits.code && info.code !== credits.code) return;
  credits.info = info;
  if (info.code && info.code !== credits.code) setCode(info.code);
  changed();
}

// What every gated request carries.
export function authBody() {
  const b = { device: deviceId() };
  if (credits.guestPass) b.pass = credits.guestPass;
  else if (credits.leaseCode || credits.code) b.code = credits.leaseCode || credits.code;
  return b;
}

async function post(body) {
  return fetchJson("/api/credits", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, device: deviceId() }),
  });
}

export async function loadCredits() {
  deviceId();
  credits.code = store(K_CODE) || mem.code || null;
  try {
    const r = await fetchJson("/api/credits");
    if (r.ok) {
      Object.assign(credits, { gate: r.data.gate, payments: r.data.payments, topup: r.data.topup, trialMinutes: r.data.trialMinutes });
      credits.analytics = r.data.analytics || null;
    }
  } catch {
    /* offline: treat as gate off; the mint will say otherwise */
  }
  if (credits.gate === "on" && credits.code) await refresh();
  changed();
}

export async function refresh() {
  if (credits.gate !== "on" || !credits.code) return null;
  const r = await post({ action: "status", code: credits.code });
  if (r.ok) apply(r.data.credits);
  else if (r.status === 404) {
    setCode(null);
    credits.info = null;
    changed();
  }
  return r;
}

// Make sure this phone has minutes before starting as the paying side.
// Returns null when OK, or a message for the credits screen.
export async function ensureMinutes() {
  if (credits.gate !== "on") return null;
  if (!credits.code) {
    const r = await post({ action: "trial" });
    if (!r.ok) return errorMessage(r.data, "Couldn't start the free trial · Không bắt đầu được dùng thử");
    apply(r.data.credits);
    log("credits: free trial", credits.info?.code, `${credits.info?.totalS}s`);
    track("trial_started", { created: !!r.data.created });
  } else {
    await refresh();
  }
  if (!credits.info || credits.info.totalS < 5) return "Out of minutes · Hết phút";
  credits.leaseCode = credits.code; // the coming mints lease on this code; teardown refunds it
  return null;
}

// Quinn's in-app note for this code (null when none), and the reply email.
export async function fetchNotice() {
  if (credits.gate !== "on" || !credits.code) return null;
  const r = await post({ action: "notice", code: credits.code });
  return r.ok ? r.data.notice || null : null;
}
export async function sendContact(email) {
  const r = await post({ action: "contact", code: credits.code, email: String(email || "").trim() });
  return r.ok ? null : errorMessage(r.data, "Couldn't send · Gửi lỗi");
}

// Tester sign-up: an email gets a 60-minute code bound to this phone.
export async function signupTester(email) {
  const r = await post({ action: "signup", email: String(email || "").trim() });
  if (!r.ok) return errorMessage(r.data, "Sign-up failed · Đăng ký lỗi");
  setCode(r.data.credits.code);
  apply(r.data.credits);
  return null;
}

export async function redeemCode(raw) {
  const code = String(raw || "").trim().toUpperCase();
  const r = await post({ action: "status", code });
  if (!r.ok) return errorMessage(r.data, "that code didn't work · mã không đúng");
  setCode(r.data.credits.code);
  apply(r.data.credits);
  return null;
}

export async function startCheckout() {
  const r = await post({ action: "checkout", code: credits.code || undefined });
  if (!r.ok || !r.data.url) return errorMessage(r.data, "Checkout failed · Thanh toán lỗi");
  location.href = r.data.url;
  return null;
}

// Back from Stripe: ?paid=cs_… → credit it, then clean the URL.
export async function claimReturn() {
  const p = new URLSearchParams(location.search);
  const id = p.get("paid");
  if (!id) return null;
  p.delete("paid");
  history.replaceState(null, "", location.pathname + (p.toString() ? `?${p}` : ""));
  if (id === "cancel") return { message: "Payment cancelled · Đã hủy thanh toán" };
  const r = await post({ action: "claim", session_id: id });
  if (!r.ok) return { message: errorMessage(r.data, "couldn't confirm the payment yet — reload in a minute") };
  setCode(r.data.credits.code);
  apply(r.data.credits);
  return { message: `Added ${credits.topup.minutes} minutes ✓ · Đã thêm ${credits.topup.minutes} phút`, ok: true };
}

/* ---------- during a conversation ---------- */

// Called with the credits a mint returned. Keeps the lease topped up and
// fires onOut when the minutes are gone (the hard cutoff).
export function trackLease(info, { onOut, onWarn }) {
  if (credits.gate !== "on" || !info) return;
  apply(info);
  if (credits.guestPass) return; // the host's phone keeps the lease
  credits.leaseCode ||= credits.code;
  clearTimeout(credits.renewTimer);
  if (info.balanceS <= 0) {
    // nothing left to renew with: play out the lease, then stop (no polling)
    credits.renewTimer = setTimeout(() => onOut?.(), Math.max(0, info.leaseS) * 1000);
    return;
  }
  const waitS = Math.max(5, info.leaseS - RENEW_LEAD_S);
  credits.renewTimer = setTimeout(async () => {
    if (state.ended) return;
    const r = await post({ action: "renew", ...authBody() }).catch((err) => ({ ok: false, status: 0, data: { error: err.message } }));
    if (r.ok) {
      const c = r.data.credits;
      const crossed = WARN_AT_S.filter((at) => c.totalS <= at && !credits.warned.has(at));
      if (crossed.length) {
        for (const at of crossed) credits.warned.add(at);
        onWarn?.(Math.ceil(c.totalS / 60));
      }
      trackLease(c, { onOut, onWarn });
    } else if (r.status === 402) {
      apply(r.data.credits);
      // what's left of the lease still plays out, then stop
      const left = Math.max(0, r.data.credits?.leaseS ?? 0);
      log("credits: out of minutes, stopping in", left, "s");
      credits.renewTimer = setTimeout(() => onOut?.(), left * 1000);
    } else {
      log("credits: renew failed", r.status, errorMessage(r.data, ""));
      credits.renewTimer = setTimeout(() => trackLease(credits.info, { onOut, onWarn }), 15000);
    }
  }, waitS * 1000);
}

// Conversation over: refund the unused lease (beacon survives page close).
export function endLease(reason) {
  clearTimeout(credits.renewTimer);
  const code = credits.leaseCode;
  credits.leaseCode = null;
  if (credits.gate !== "on" || credits.guestPass || !code) return;
  const payload = JSON.stringify({ action: "end", code, device: deviceId(), reason });
  try {
    if (navigator.sendBeacon?.("/api/credits", new Blob([payload], { type: "application/json" }))) return;
  } catch {
    /* fall through */
  }
  fetch("/api/credits", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(() => {});
}

export function fmtMinutes(s) {
  const m = Math.floor((s || 0) / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`;
}
