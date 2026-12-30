// Local full stack with the credits gate ON and no keys: static files +
// the real api/* handlers on an in-memory Postgres (PGlite). Upstream
// OpenAI / Daily / Stripe calls made by the handlers are stubbed, so a
// browser test can drive trial → gated mint → renew → cutoff → buy → claim.
//
//   node test/dev-server.mjs [port]          (default 8787)
//
// Test hooks (dev only):
//   GET /__test/set?code=…&balance=<s>&lease=<s>  set a code's balance / lease
//   GET /__test/pay?session=cs_…                  mark a stub Checkout session paid
//   GET /__test/events                            the event log
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "../api/_lib/ledger.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const port = Number(process.argv[2]) || 8787;

process.env.OPENAI_API_KEY ||= "sk-dev";
process.env.DAILY_API_KEY ||= "daily-dev";
process.env.STRIPE_SECRET_KEY ||= "sk_test_dev";
process.env.ADMIN_SECRET ||= "dev-admin-secret-0123456789";

const pg = new PGlite();
const db = { q: async (t, p = []) => (await pg.query(t, p)).rows };
await migrate(db);
globalThis.__BIAVOIBO_TEST_DB__ = db;

const realFetch = globalThis.fetch;
const paid = new Map();
let checkoutN = 0;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.includes("api.openai.com") && url.endsWith("client_secrets")) {
    const b = JSON.parse(init.body);
    return json(200, { value: "ek_dev_" + Date.now(), expires_at: Math.floor(Date.now() / 1000) + 120, session: { model: b.session.model } });
  }
  if (url === "https://api.daily.co/v1/rooms") {
    const name = JSON.parse(init.body).name;
    return json(200, { name, url: `https://dev.daily.co/${name}` });
  }
  if (url.startsWith("https://api.daily.co/v1/rooms/")) {
    const name = url.split("/").pop();
    return json(200, { name, url: `https://dev.daily.co/${name}`, config: { exp: Math.floor(Date.now() / 1000) + 3600 } });
  }
  if (url === "https://api.daily.co/v1/meeting-tokens") return json(200, { token: "dev-daily-token" });
  if (url === "https://api.stripe.com/v1/checkout/sessions") {
    const p = new URLSearchParams(String(init.body));
    const id = `cs_test_dev${String(++checkoutN).padStart(8, "0")}`;
    paid.set(id, {
      object: "checkout.session", id, payment_status: "unpaid", amount_total: Number(p.get("line_items[0][price_data][unit_amount]")),
      metadata: { device: p.get("metadata[device]"), code: p.get("metadata[code]") || "", minutes: p.get("metadata[minutes]") },
      customer_details: { email: "dev@example.com" }, success_url: p.get("success_url"),
    });
    // the "checkout page" is a dev hook that marks it paid and returns to the app
    return json(200, { id, url: `http://localhost:${port}/__test/pay?session=${id}&return=1` });
  }
  if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/")) {
    const id = decodeURIComponent(url.split("/").pop());
    return json(200, paid.get(id) || { object: "checkout.session", id, payment_status: "unpaid" });
  }
  return realFetch(url, init);
};

const handlers = {};
for (const name of ["session", "room", "credits", "stripe-webhook"]) {
  handlers[name] = (await import(new URL(`../api/${name}.js`, import.meta.url))).default;
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".css": "text/css" };

function wrapRes(res) {
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (d) => {
    if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(d));
  };
  return res;
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, `http://localhost:${port}`);
    wrapRes(res);
    try {
      if (u.pathname.startsWith("/__test/")) {
        if (u.pathname === "/__test/set") {
          const code = u.searchParams.get("code");
          if (u.searchParams.has("balance")) await db.q("UPDATE codes SET balance_s = $2 WHERE code = $1", [code, Number(u.searchParams.get("balance"))]);
          if (u.searchParams.has("lease")) await db.q("UPDATE codes SET lease_until = now() + make_interval(secs => $2) WHERE code = $1", [code, Number(u.searchParams.get("lease"))]);
          return res.json((await db.q("SELECT * FROM codes WHERE code = $1", [code]))[0] || null);
        }
        if (u.pathname === "/__test/pay") {
          const s = paid.get(u.searchParams.get("session"));
          if (!s) return res.status(404).json({ error: "no such session" });
          s.payment_status = "paid";
          if (u.searchParams.get("return")) {
            res.statusCode = 302;
            res.setHeader("location", s.success_url.replace("{CHECKOUT_SESSION_ID}", s.id).replace(/^https:\/\/[^/]+/, `http://localhost:${port}`));
            return res.end();
          }
          return res.json(s);
        }
        if (u.pathname === "/__test/events") return res.json(await db.q("SELECT kind, code, seconds, meta, ts FROM events ORDER BY id"));
      }
      const api = u.pathname.match(/^\/api\/([a-z-]+)$/);
      if (api && handlers[api[1]]) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString("utf8");
        req.query = Object.fromEntries(u.searchParams);
        req.body = api[1] === "stripe-webhook" ? raw : raw ? JSON.parse(raw) : {};
        return await handlers[api[1]](req, res);
      }
      const rel = normalize(decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname)).replace(/^(\.\.[/\\])+/, "");
      if (/^\/(api|test|node_modules)\b|\.md$|package/.test(rel)) return res.status(404).json({ error: "not found" });
      const data = await readFile(join(root, rel));
      res.setHeader("content-type", TYPES[extname(rel)] || "application/octet-stream");
      res.end(data);
    } catch (err) {
      if (err.code === "ENOENT") return res.status(404).json({ error: "not found" });
      res.status(500).json({ error: String(err.message || err) });
    }
  })
  .listen(port, () => console.log(`biavoibo dev server (gate ON, stubs) on http://localhost:${port}`));
