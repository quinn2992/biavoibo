// Stripe Checkout over the REST API (no SDK). Only STRIPE_SECRET_KEY is
// required: the purchase is confirmed by retrieving the Checkout Session
// when the buyer returns, and optionally by the webhook if
// STRIPE_WEBHOOK_SECRET is set. Live keys are refused unless
// STRIPE_LIVE_OK=1 (switching to live mode is Quinn's call).
import { createHmac, timingSafeEqual } from "node:crypto";

const API = "https://api.stripe.com/v1";

export const TOPUP_CENTS = Number(process.env.TOPUP_CENTS) || 500;
export const TOPUP_MINUTES = Number(process.env.TOPUP_MINUTES) || 80;

export function stripeKey() {
  const k = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_API_KEY || "";
  if (!k) return null;
  if (k.startsWith("sk_live_") && process.env.STRIPE_LIVE_OK !== "1") return null;
  return k;
}

// Why payments are off, without revealing the key: "no key" | "live key refused" | "unrecognized key type"
export function stripeStatus() {
  const k = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_API_KEY || "";
  if (!k) return "no key";
  if (k.startsWith("sk_live_") && process.env.STRIPE_LIVE_OK !== "1") return "live key refused";
  if (!/^(sk|rk)_(test|live)_/.test(k)) return "unrecognized key type";
  return "ok";
}

export function stripeMode() {
  const k = stripeKey();
  return k ? (k.startsWith("sk_live_") ? "live" : "test") : null;
}

function form(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call(method, path, params) {
  const key = stripeKey();
  if (!key) throw new Error("payments are not configured");
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: params ? form(params) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `stripe ${r.status}`);
  return data;
}

export function createCheckout({ origin, device, code }) {
  return call("POST", "/checkout/sessions", {
    mode: "payment",
    line_items: {
      0: {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: TOPUP_CENTS,
          product_data: {
            name: `Biavoibo: ${TOPUP_MINUTES} conversation minutes`,
            description: "Push-to-talk English ↔ Vietnamese translation. Minutes never expire.",
          },
        },
      },
    },
    success_url: `${origin}/?paid={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/?paid=cancel`,
    metadata: { device: device || "", code: code || "", minutes: TOPUP_MINUTES },
    customer_creation: "if_required",
  });
}

export function getCheckout(id) {
  return call("GET", `/checkout/sessions/${encodeURIComponent(id)}`);
}

// What a paid session is worth, read from the session itself so a client
// can't choose its own minutes.
export function paidFacts(s) {
  if (!s || s.object !== "checkout.session" || s.payment_status !== "paid") return null;
  const minutes = Number(s.metadata?.minutes) || TOPUP_MINUTES;
  return {
    sessionId: s.id,
    amountCents: s.amount_total,
    seconds: minutes * 60,
    code: s.metadata?.code || null,
    device: s.metadata?.device || null,
    email: s.customer_details?.email || null,
  };
}

// Stripe-Signature: t=<ts>,v1=<hex hmac of "<ts>.<raw body>">
export function verifyWebhook(raw, header, secret, toleranceS = 300) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    String(header)
      .split(",")
      .map((p) => p.split("="))
      .filter((p) => p.length === 2)
  );
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${raw}`).digest();
  const sigs = String(header)
    .split(",")
    .filter((p) => p.startsWith("v1="))
    .map((p) => Buffer.from(p.slice(3), "hex"));
  return sigs.some((s) => s.length === expected.length && timingSafeEqual(s, expected));
}
