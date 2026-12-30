// Optional Stripe webhook: credits a Checkout session even if the buyer
// closes the tab before returning to the app. Needs STRIPE_WEBHOOK_SECRET;
// without it the return-to-app claim (api/credits.js "claim") is the only
// path, which is enough. Idempotent with the claim path (payments table).
import { getDb } from "./_lib/db.js";
import { creditPayment, normalizeCode } from "./_lib/ledger.js";
import { verifyWebhook, paidFacts } from "./_lib/stripe.js";

async function rawBody(req) {
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString("utf8");
}

export default async function handler(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (req.method !== "POST" || !secret) {
    res.status(404).json({ error: "not configured" });
    return;
  }
  const raw = await rawBody(req);
  if (!verifyWebhook(raw, req.headers["stripe-signature"], secret)) {
    res.status(400).json({ error: "bad signature" });
    return;
  }
  const event = JSON.parse(raw);
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const facts = paidFacts(event.data?.object);
    const db = await getDb();
    if (facts && db) await creditPayment(db, { ...facts, code: normalizeCode(facts.code) });
  }
  res.status(200).json({ received: true });
}

export const config = { api: { bodyParser: false } };
