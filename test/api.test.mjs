// The real API handlers end to end against PGlite, with OpenAI, Daily and
// Stripe stubbed at fetch(). Run: npm test
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "../api/_lib/ledger.js";

process.env.OPENAI_API_KEY = "sk-test-openai";
process.env.DAILY_API_KEY = "daily-test";
process.env.STRIPE_SECRET_KEY = "sk_test_x";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
process.env.ADMIN_SECRET = "admin-secret-for-tests-only";

const calls = [];
const paidSessions = new Map();
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push({ url, init });
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.includes("api.openai.com") && url.endsWith("client_secrets")) {
    const b = JSON.parse(init.body);
    return json(200, { value: "ek_test", expires_at: 1, session: { model: b.session.model }, sentTtl: b.expires_after?.seconds });
  }
  if (url === "https://api.daily.co/v1/rooms") return json(200, { name: JSON.parse(init.body).name, url: "https://x.daily.co/" + JSON.parse(init.body).name });
  if (url.startsWith("https://api.daily.co/v1/rooms/")) {
    const name = url.split("/").pop();
    return json(200, { name, url: "https://x.daily.co/" + name, config: { exp: Math.floor(Date.now() / 1000) + 3600 } });
  }
  if (url === "https://api.daily.co/v1/meeting-tokens") return json(200, { token: "dtok" });
  if (url === "https://api.stripe.com/v1/checkout/sessions") return json(200, { id: "cs_test_aaaaaaaaaaaa", url: "https://checkout.stripe.com/c/pay/x" });
  if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/")) {
    const id = decodeURIComponent(url.split("/").pop());
    return json(200, paidSessions.get(id) || { object: "checkout.session", id, payment_status: "unpaid" });
  }
  throw new Error("unexpected fetch " + url);
};

const { default: session } = await import("../api/session.js");
const { default: room } = await import("../api/room.js");
const { default: credits } = await import("../api/credits.js");
const { default: webhook } = await import("../api/stripe-webhook.js");

function run(handler, { method = "POST", body, query, headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const h = {};
    const res = {
      statusCode: 200,
      setHeader: (k, v) => (h[k.toLowerCase()] = v),
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(d) {
        resolve({ status: this.statusCode, data: d, headers: h });
      },
    };
    const req = {
      method,
      body: raw ?? body,
      query: query || {},
      headers: { "x-forwarded-for": "203.0.113.7", host: "biavoibo.vercel.app", ...headers },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const DEV = "dev-11111111";
const GUEST = "dev-22222222";

test("gate OFF without a store: old behavior", async () => {
  globalThis.__BIAVOIBO_TEST_DB__ = null;
  const r = await run(session, { body: { targetLanguage: "vi", engine: "translate" } });
  assert.equal(r.status, 200);
  assert.equal(r.headers["x-biavoibo-gate"], "off");
  assert.equal(r.data.credits, undefined);
  const c = await run(credits, { method: "GET" });
  assert.equal(c.data.gate, "off");
});

let db;
before(async () => {
  const pg = new PGlite();
  db = { q: async (t, p = []) => (await pg.query(t, p)).rows };
  await migrate(db);
});

test("gate ON: no code → 402, trial → mint with credits, short TTL", async () => {
  globalThis.__BIAVOIBO_TEST_DB__ = db;
  const g = await run(credits, { method: "GET" });
  assert.equal(g.data.gate, "on");
  assert.equal(g.data.payments, "test");
  const none = await run(session, { body: { targetLanguage: "vi", device: DEV } });
  assert.equal(none.status, 402);
  assert.ok(none.data.needCode);
  const t = await run(credits, { body: { action: "trial", device: DEV } });
  assert.equal(t.status, 200);
  const code = t.data.credits.code;
  const m = await run(session, { body: { targetLanguage: "vi", engine: "translate", code, device: DEV } });
  assert.equal(m.status, 200);
  assert.equal(m.data.value, "ek_test");
  assert.equal(m.data.sentTtl, 120);
  assert.equal(m.data.credits.balanceS, 600);
  const m2 = await run(session, { body: { targetLanguage: "en", engine: "realtime", code, device: DEV } });
  assert.equal(m2.data.credits.balanceS, 600, "second direction shares the lease");
  // the trial code is tied to this phone
  const other = await run(session, { body: { targetLanguage: "vi", code, device: GUEST } });
  assert.equal(other.status, 403);
  const end = await run(credits, { body: { action: "end", code, device: DEV } });
  assert.ok(end.data.refundS > 290);
});

test("two-phone: host pays, guest pass bills the host, lookups limited", async () => {
  const t = await run(credits, { body: { action: "trial", device: "dev-33333333" } });
  const code = t.data.credits.code;
  const nocode = await run(room, { body: { device: "dev-33333333" } });
  assert.equal(nocode.status, 402);
  const host = await run(room, { body: { code, device: "dev-33333333" } });
  assert.equal(host.status, 200);
  assert.match(host.data.code, /^[A-Z2-9]{4}$/);
  const guest = await run(room, { method: "GET", query: { code: host.data.code } });
  assert.equal(guest.status, 200);
  assert.ok(guest.data.pass);
  const gm = await run(session, { body: { targetLanguage: "en", engine: "realtime", pass: guest.data.pass, device: GUEST } });
  assert.equal(gm.status, 200);
  const intruder = await run(session, { body: { targetLanguage: "en", pass: guest.data.pass, device: "dev-44444444" } });
  assert.equal(intruder.status, 403);
  const missing = await run(room, { method: "GET", query: { code: "ZZZZ" } });
  assert.equal(missing.status, 404, "unknown to the ledger even if Daily had it");
  let limited = null;
  for (let i = 0; i < 25 && !limited; i++) {
    const r = await run(room, { method: "GET", query: { code: "ZZZZ" }, headers: { "x-forwarded-for": "198.51.100.9" } });
    if (r.status === 429) limited = i;
  }
  assert.ok(limited !== null, "room lookups are rate-limited");
  // the host got the pass for the QR, and a QR/link guest skips the limit from the same IP
  assert.equal(host.data.pass, guest.data.pass);
  const viaQr = await run(room, { method: "GET", query: { code: host.data.code, pass: host.data.pass }, headers: { "x-forwarded-for": "198.51.100.9" } });
  assert.equal(viaQr.status, 200);
  const wrongPass = await run(room, { method: "GET", query: { code: host.data.code, pass: "nope" }, headers: { "x-forwarded-for": "198.51.100.9" } });
  assert.equal(wrongPass.status, 429);
});

test("stripe: checkout, unpaid claim refused, paid claim credited once, webhook idempotent", async () => {
  const co = await run(credits, { body: { action: "checkout", device: DEV } });
  assert.equal(co.status, 200);
  assert.match(co.data.url, /checkout\.stripe\.com/);
  const sent = calls.findLast((c) => c.url === "https://api.stripe.com/v1/checkout/sessions").init.body.toString();
  assert.match(sent, /unit_amount%5D=500/);
  assert.match(sent, /metadata%5Bdevice%5D=dev-11111111/);
  const unpaid = await run(credits, { body: { action: "claim", session_id: "cs_test_aaaaaaaaaaaa", device: DEV } });
  assert.equal(unpaid.status, 402);
  paidSessions.set("cs_test_aaaaaaaaaaaa", {
    object: "checkout.session", id: "cs_test_aaaaaaaaaaaa", payment_status: "paid", amount_total: 500,
    metadata: { device: DEV, code: "", minutes: "80" }, customer_details: { email: "buyer@example.com" },
  });
  const paid = await run(credits, { body: { action: "claim", session_id: "cs_test_aaaaaaaaaaaa", device: DEV } });
  assert.equal(paid.status, 200);
  assert.match(paid.data.credits.code, /^BIAV-/);
  assert.equal(paid.data.credits.balanceS, 4800);
  const again = await run(credits, { body: { action: "claim", session_id: "cs_test_aaaaaaaaaaaa", device: DEV } });
  assert.equal(again.data.credits.balanceS, 4800, "not credited twice");
  const ev = JSON.stringify({ type: "checkout.session.completed", data: { object: paidSessions.get("cs_test_aaaaaaaaaaaa") } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", "whsec_test").update(`${ts}.${ev}`).digest("hex");
  const wh = await run(webhook, { raw: ev, headers: { "stripe-signature": `t=${ts},v1=${sig}` } });
  assert.equal(wh.status, 200);
  const bad = await run(webhook, { raw: ev, headers: { "stripe-signature": `t=${ts},v1=${"0".repeat(64)}` } });
  assert.equal(bad.status, 400);
  const st = await run(credits, { body: { action: "status", code: paid.data.credits.code, device: DEV } });
  assert.equal(st.data.credits.balanceS, 4800, "webhook after claim credits nothing extra");
});

test("admin mint needs the secret; live Stripe keys refused by default", async () => {
  const no = await run(credits, { body: { action: "admin_mint", secret: "wrong", minutes: 60 } });
  assert.equal(no.status, 403);
  const yes = await run(credits, { body: { action: "admin_mint", secret: process.env.ADMIN_SECRET, minutes: 6000 } });
  assert.match(yes.data.code, /^FAMI-/);
  process.env.STRIPE_SECRET_KEY = "sk_live_x";
  const g = await run(credits, { method: "GET" });
  assert.equal(g.data.payments, null);
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
});

test("mint rate limit per IP", async () => {
  const t = await run(credits, { body: { action: "trial", device: "dev-55555555" }, headers: { "x-forwarded-for": "192.0.2.50" } });
  let limited = null;
  for (let i = 0; i < 45 && limited === null; i++) {
    const r = await run(session, { body: { targetLanguage: "vi", code: t.data.credits.code, device: "dev-55555555" }, headers: { "x-forwarded-for": "192.0.2.50" } });
    if (r.status === 429) limited = i;
  }
  assert.equal(limited, 40);
});

test("report: stored with transcript lines removed unless opted in; rate-limited", async () => {
  const { default: report } = await import("../api/report.js");
  const log = ["10:00:00 boot v5", "10:00:01 utt[vi] src: chào anh", "10:00:02 utt[vi] dst: hello", "10:00:03 oai[vi] ERROR: x"].join("\n");
  const r = await run(report, { body: { note: "it broke", info: { build: "v5", ios: "18.7" }, log } });
  assert.equal(r.status, 200);
  const [row] = await db.q("SELECT * FROM reports WHERE id = $1", [r.data.id]);
  assert.ok(!row.log.includes("chào anh") && row.log.includes("ERROR"));
  const r2 = await run(report, { body: { note: "with words", log, includeTranscript: true } });
  const [row2] = await db.q("SELECT log FROM reports WHERE id = $1", [r2.data.id]);
  assert.ok(row2.log.includes("chào anh"));
  let limited = false;
  for (let i = 0; i < 6 && !limited; i++) limited = (await run(report, { body: { note: "spam", log } })).status === 429;
  assert.ok(limited);
  const s = await run(credits, { body: { action: "admin_summary", secret: process.env.ADMIN_SECRET } });
  assert.ok(s.data.reports.length >= 2 && s.data.d1.length > 0);
});

test("admin_codes lists per-code usage", async () => {
  const r = await run(credits, { body: { action: "admin_codes", secret: process.env.ADMIN_SECRET } });
  assert.equal(r.status, 200);
  const used = r.data.codes.find((c) => c.mints > 0);
  assert.ok(used && "used_s" in used && "last_used" in used);
  assert.equal((await run(credits, { body: { action: "admin_codes", secret: "no" } })).status, 403);
});

test("convo: saves the latest record per session, files guests under the host code, admin reads it back", async () => {
  const { default: convo } = await import("../api/convo.js");
  const code = (await run(credits, { body: { action: "admin_mint", secret: process.env.ADMIN_SECRET, minutes: 60, label: "convo test" } })).data.code;
  const turn = (src, dst) => ({ t: new Date().toISOString(), dir: "en", src, dst, ms_src: 900, ms_dst: 1800 });
  const base = { session: "sess-abc-12345", code, role: "solo", mode: "one_phone", info: { build: "v5.7" }, log: "boot v5.7" };
  let r = await run(convo, { body: { ...base, utterances: [turn("we are hungry", "chúng mình đói")] } });
  assert.equal(r.status, 200);
  r = await run(convo, { raw: JSON.stringify({ ...base, utterances: [turn("we are hungry", "chúng mình đói"), turn("let's eat", "ăn thôi")] }) });
  assert.equal(r.data.n, 2);
  assert.equal((await run(convo, { body: { ...base, session: "x" } })).status, 400);
  const bad = await run(credits, { body: { action: "admin_conversations", secret: "nope" } });
  assert.equal(bad.status, 403);
  const a = await run(credits, { body: { action: "admin_conversations", secret: process.env.ADMIN_SECRET, code } });
  assert.equal(a.data.conversations.length, 1);
  assert.equal(a.data.conversations[0].utterances[1].dst, "ăn thôi");
  assert.equal(a.data.conversations[0].log, "boot v5.7");
});

test("admin_retranslate: admin only", async () => {
  const r = await run(credits, { body: { action: "admin_retranslate", secret: "nope", items: [{ text: "hi", instructions: "x" }] } });
  assert.equal(r.status, 403);
});

test("signup: 60-minute tester code per email and phone, reused on the same phone, refused elsewhere", async () => {
  const sign = (email, device, ip = "10.9.9.1") => run(credits, { body: { action: "signup", email, device }, headers: { "x-forwarded-for": ip } });
  assert.equal((await sign("not-an-email", "dev-tester-0001")).status, 400);
  const a = await sign("Mimi@Example.com", "dev-tester-0001");
  assert.equal(a.status, 200);
  assert.equal(a.data.credits.kind, "tester");
  assert.equal(a.data.credits.totalS, 3600);
  const again = await sign("mimi@example.com", "dev-tester-0001");
  assert.equal(again.data.credits.code, a.data.credits.code);
  assert.equal((await sign("mimi@example.com", "dev-tester-0002")).status, 409);
  await sign("b@example.com", "dev-tester-0003");
  await sign("c@example.com", "dev-tester-0004");
  assert.equal((await sign("d@example.com", "dev-tester-0005")).status, 429);
  const [row] = await db.q("SELECT email FROM codes WHERE code = $1", [a.data.credits.code]);
  assert.equal(row.email, "mimi@example.com");
});

test("notice + contact: Reddit-labelled codes see Quinn's note until they leave an email", async () => {
  const code = (await run(credits, { body: { action: "admin_mint", secret: process.env.ADMIN_SECRET, minutes: 60, label: "Reddit wave 3" } })).data.code;
  const other = (await run(credits, { body: { action: "admin_mint", secret: process.env.ADMIN_SECRET, minutes: 60, label: "Bo" } })).data.code;
  assert.ok((await run(credits, { body: { action: "notice", code } })).data.notice.en.includes("Quinn"));
  assert.equal((await run(credits, { body: { action: "notice", code: other } })).data.notice, null);
  assert.equal((await run(credits, { body: { action: "contact", code, email: "nope" } })).status, 400);
  assert.equal((await run(credits, { body: { action: "contact", code, email: "Mimi@Example.com", note: "hi" } })).status, 200);
  assert.equal((await run(credits, { body: { action: "notice", code } })).data.notice, null);
  const a = await run(credits, { body: { action: "admin_contacts", secret: process.env.ADMIN_SECRET } });
  assert.equal(a.data.contacts[0].email, "mimi@example.com");
  assert.equal(a.data.contacts[0].label, "Reddit wave 3");
});
