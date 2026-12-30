// Credits API. No accounts: a credit code (BIAV-XXXX-XXXX) bound to the
// phone's random device id is the identity (brief §5).
//
// GET                         → { gate, payments, topup, trialMinutes }
// POST { action: "trial",    device }              → free trial code (15 min, one per device)
// POST { action: "status",   code, device }        → balance; binds the device
// POST { action: "renew",    code|pass, device }   → keep the conversation paid (5-min chunks)
// POST { action: "end",      code, device }        → refund the unused lease
// POST { action: "checkout", device, code? }       → { url } Stripe Checkout
// POST { action: "claim",    session_id, device }  → credit a paid Checkout session, return the code
// POST { action: "admin_mint", secret, minutes }   → family/admin code (needs ADMIN_SECRET)
// POST { action: "admin_conversations", secret, code?, limit? } → saved conversation records, newest first
// POST { action: "notice", code } → Quinn's in-app note for this code, if any
// POST { action: "contact", code, email, note? } → email a tester leaves in reply
// POST { action: "admin_contacts", secret } → those emails, newest first
// POST { action: "signup", email, device } → a 60-minute tester code bound to this phone (one per email/phone)
// POST { action: "admin_retranslate", secret, items: [{ text, instructions }] } → the app's model's text output per item (≤ 12)
// POST { action: "admin_summary", secret }          → event counts for 1 / 7 / 30 days + recent reports
import { getDb } from "./_lib/db.js";
import { body, clientIpHash, origin, send } from "./_lib/http.js";
import { identify, requireLease } from "./_lib/gate.js";
import * as L from "./_lib/ledger.js";
import * as S from "./_lib/stripe.js";
import { retranslate } from "./_lib/retranslate.js";
import { timingSafeEqual } from "node:crypto";

function secretOk(given) {
  const want = process.env.ADMIN_SECRET || "";
  if (want.length < 16 || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  let db;
  try {
    db = await getDb();
  } catch (err) {
    send(res, 503, { error: `credits store unavailable: ${String(err?.message || err).slice(0, 120)}` });
    return;
  }

  if (req.method === "GET") {
    send(res, 200, {
      gate: db ? "on" : "off",
      payments: db ? S.stripeMode() : null,
      ...(db && !S.stripeMode() ? { paymentsStatus: S.stripeStatus() } : {}),
      topup: { cents: S.TOPUP_CENTS, minutes: S.TOPUP_MINUTES },
      trialMinutes: L.TRIAL_S / 60,
      // PostHog project keys are public by design (they only allow sending events)
      analytics: process.env.POSTHOG_KEY ? { key: process.env.POSTHOG_KEY, host: process.env.POSTHOG_HOST || "https://us.i.posthog.com" } : null,
    });
    return;
  }
  if (req.method !== "POST") {
    send(res, 405, { error: "GET or POST" });
    return;
  }
  if (!db) {
    send(res, 503, { gate: "off", error: "credits are not enabled yet" });
    return;
  }

  const b = body(req);
  const ipHash = clientIpHash(req);
  const device = L.normalizeDevice(b.device);
  const out = (r) => send(res, r.ok ? 200 : r.status || 400, r);

  try {
    switch (b.action) {
      case "trial": {
        if (!device) return out({ ok: false, status: 400, error: "missing device id" });
        return out(await L.startTrial(db, { device, ipHash, dailyCap: Number(process.env.TRIAL_DAILY_CAP) || 40 }));
      }
      case "notice": {
        return out({ ok: true, notice: await L.noticeFor(db, L.normalizeCode(b.code)) });
      }
      case "contact": {
        const code = L.normalizeCode(b.code);
        if (!code) return out({ ok: false, status: 400, error: "missing code" });
        if ((await L.countEvents(db, { kind: "contact", ipHash, sinceS: 3600 })) >= 5) return out({ ok: false, status: 429, error: "thanks, got it" });
        await L.logEvent(db, "contact", { code, ipHash });
        return out(await L.saveContact(db, { code, email: b.email, note: b.note }));
      }
      case "admin_contacts": {
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const rows = await db.q("SELECT c.ts, c.code, c.email, c.note, k.email AS label FROM contacts c LEFT JOIN codes k ON k.code = c.code ORDER BY c.ts DESC LIMIT 200");
        return out({ ok: true, contacts: rows });
      }
      case "signup": {
        if (!device) return out({ ok: false, status: 400, error: "missing device id" });
        return out(await L.signupTester(db, { email: b.email, device, ipHash, dailyCap: Number(process.env.SIGNUP_DAILY_CAP) || 25 }));
      }
      case "status": {
        const code = L.normalizeCode(b.code);
        if (!code || !device) return out({ ok: false, status: 400, error: "that doesn't look like a code · mã không hợp lệ" });
        return out(await L.status(db, code, device));
      }
      case "renew": {
        const r = await requireLease(db, b);
        return out(r.ok ? { ok: true, credits: r.credits, guest: r.guest } : r);
      }
      case "end": {
        const who = await identify(db, b);
        if (!who.ok) return out(who);
        if (who.guest) return out({ ok: true }); // only the host's phone ends the lease
        const r = await L.endLease(db, who.code);
        await L.logEvent(db, "end", { code: who.code, meta: { reason: String(b.reason || "").slice(0, 40) } });
        return out(r);
      }
      case "checkout": {
        if (!S.stripeKey()) return out({ ok: false, status: 503, error: "payments aren't set up yet" });
        if (!device) return out({ ok: false, status: 400, error: "missing device id" });
        const code = L.normalizeCode(b.code);
        const s = await S.createCheckout({ origin: origin(req), device, code });
        await L.logEvent(db, "checkout", { code, ipHash });
        return out({ ok: true, url: s.url });
      }
      case "claim": {
        if (!S.stripeKey()) return out({ ok: false, status: 503, error: "payments aren't set up yet" });
        const id = String(b.session_id || "");
        if (!/^cs_[a-zA-Z0-9_]{10,200}$/.test(id)) return out({ ok: false, status: 400, error: "bad session id" });
        const facts = S.paidFacts(await S.getCheckout(id));
        if (!facts) return out({ ok: false, status: 402, error: "Payment not completed · Chưa thanh toán xong" });
        const r = await L.creditPayment(db, { ...facts, code: L.normalizeCode(facts.code), device: facts.device || device });
        return out(await L.status(db, r.code, device));
      }
      case "admin_mint": {
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const minutes = Math.min(100000, Math.max(1, Number(b.minutes) || 600));
        const row = await L.createCode(db, { kind: "admin", seconds: minutes * 60, email: String(b.label || "").slice(0, 80) || null });
        await L.logEvent(db, "admin_mint", { code: row.code, seconds: minutes * 60 });
        return out({ ok: true, code: row.code, minutes });
      }
      case "admin_summary": {
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const [d1, d7, d30, reports, codes] = await Promise.all([
          L.dailySummary(db, 86400),
          L.dailySummary(db, 7 * 86400),
          L.dailySummary(db, 30 * 86400),
          L.recentReports(db, 20),
          db.q("SELECT kind, count(*)::int AS n, COALESCE(sum(balance_s),0)::int AS balance_s FROM codes GROUP BY kind ORDER BY kind"),
        ]);
        return out({ ok: true, d1, d7, d30, reports, codes, payments: S.stripeMode() });
      }
      case "admin_conversations": {
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const limit = Math.min(100, Math.max(1, Number(b.limit) || 20));
        const code = L.normalizeCode(b.code);
        const rows = await db.q(
          `SELECT session, code, role, mode, build, started_at, updated_at, utterances, log, info
             FROM conversations WHERE ($1::text IS NULL OR code = $1) ORDER BY updated_at DESC LIMIT $2`,
          [code, limit],
        );
        return out({ ok: true, conversations: rows });
      }
      case "admin_retranslate": {
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 12);
        if (!items.length) return out({ ok: false, status: 400, error: "no items" });
        return out({ ok: true, results: await retranslate(items) });
      }
      case "admin_codes": {
        // per-code usage: who has used their minutes, how much, and when last
        if (!secretOk(b.secret)) return out({ ok: false, status: 403, error: "forbidden" });
        const rows = await db.q(
          `SELECT c.code, c.kind, c.email AS label, c.balance_s, c.lease_until, cardinality(c.devices) AS devices, c.created_at,
                  (SELECT max(ts) FROM events e WHERE e.code = c.code AND e.kind IN ('mint','debit')) AS last_used,
                  (SELECT count(*)::int FROM events e WHERE e.code = c.code AND e.kind = 'mint') AS mints,
                  (SELECT COALESCE(sum(seconds),0)::int FROM events e WHERE e.code = c.code AND e.kind = 'debit')
                    - (SELECT COALESCE(sum(seconds),0)::int FROM events e WHERE e.code = c.code AND e.kind = 'refund') AS used_s
             FROM codes c ORDER BY c.created_at`
        );
        return out({ ok: true, codes: rows });
      }
      default:
        return out({ ok: false, status: 400, error: "unknown action" });
    }
  } catch (err) {
    send(res, 502, { error: String(err?.message || err).slice(0, 200) });
  }
}
