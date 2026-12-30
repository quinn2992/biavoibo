// Credits ledger: codes, trial minutes, conversation leases, payments,
// two-phone rooms and the event log. Pure SQL over a `db.q(text, params)`
// that returns rows — Neon in production (api/_lib/db.js), PGlite in tests.
//
// Units are seconds. A code's `balance_s` is unleased time. A conversation
// holds a lease: `lease_until` is the time it is paid through. Each mint or
// renewal tops the lease up by one chunk (default 5 min) taken from the
// balance; ending the conversation refunds what is left of the lease. Both
// directions of a one-phone conversation, and both phones of a two-phone
// room, draw on the same lease, so a minute of conversation costs one
// minute however many sessions it uses.
//
// Privacy: nothing here ever sees audio or transcript text (PRIVACY.md).

import { createHash, randomBytes, randomInt } from "node:crypto";

export const CHUNK_S = 300; // lease top-up per renewal
export const RENEW_BEFORE_S = 90; // top up only when the lease has less than this left
export const TRIAL_S = 15 * 60;
export const MAX_DEVICES = { trial: 1, tester: 2, paid: 3, admin: 10 };

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS codes (
     code text PRIMARY KEY,
     kind text NOT NULL,
     balance_s integer NOT NULL DEFAULT 0 CHECK (balance_s >= 0),
     lease_until timestamptz,
     devices text[] NOT NULL DEFAULT '{}',
     email text,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS trials (
     device text PRIMARY KEY,
     code text NOT NULL,
     ip_hash text,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS payments (
     stripe_session text PRIMARY KEY,
     code text NOT NULL,
     amount_cents integer,
     seconds integer NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS rooms (
     name text PRIMARY KEY,
     host_code text NOT NULL,
     guest_pass text NOT NULL UNIQUE,
     guest_device text,
     exp timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (
     id bigserial PRIMARY KEY,
     ts timestamptz NOT NULL DEFAULT now(),
     kind text NOT NULL,
     code text,
     seconds integer,
     ip_hash text,
     meta jsonb)`,
  `CREATE TABLE IF NOT EXISTS reports (
     id bigserial PRIMARY KEY,
     ts timestamptz NOT NULL DEFAULT now(),
     note text,
     info jsonb,
     log text,
     code text,
     notion_url text)`,
  // conversation records (privacy page, 12/7): latest copy per app session
  `CREATE TABLE IF NOT EXISTS conversations (
     session text PRIMARY KEY,
     code text,
     device text,
     role text,
     mode text,
     build text,
     started_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     utterances jsonb,
     log text,
     info jsonb,
     ip_hash text)`,
  `CREATE INDEX IF NOT EXISTS conversations_code ON conversations (code, updated_at)`,
  // emails testers leave in reply to the in-app note (12/12)
  `CREATE TABLE IF NOT EXISTS contacts (
     id bigserial PRIMARY KEY,
     ts timestamptz NOT NULL DEFAULT now(),
     code text,
     email text NOT NULL,
     note text,
     notice text)`,
  `CREATE INDEX IF NOT EXISTS events_kind_ts ON events (kind, ts)`,
  `CREATE INDEX IF NOT EXISTS events_ip_ts ON events (ip_hash, ts)`,
];

export async function migrate(db) {
  for (const stmt of SCHEMA) await db.q(stmt);
}

export function newCode(prefix = "BIAV") {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${prefix}-${s.slice(0, 4)}-${s.slice(4)}`;
}

export const CODE_RE = /^(BIAV|TRYB|FAMI)-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const CODE_NODASH_RE = /^(BIAV|TRYB|FAMI)([A-HJ-NP-Z2-9]{4})([A-HJ-NP-Z2-9]{4})$/;
export const DEVICE_RE = /^[a-zA-Z0-9-]{8,64}$/;

export function normalizeCode(raw) {
  let c = String(raw || "").trim().toUpperCase().replace(/[\s-]+/g, "");
  const m = c.match(CODE_NODASH_RE); // typed with or without dashes
  if (m) c = `${m[1]}-${m[2]}-${m[3]}`;
  return CODE_RE.test(c) ? c : null;
}

export function normalizeDevice(raw) {
  const d = String(raw || "").trim();
  return DEVICE_RE.test(d) ? d : null;
}

// Salted so the log can count repeat IPs without storing them.
export function hashIp(ip, salt = "biavoibo") {
  if (!ip) return null;
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 16);
}

export async function logEvent(db, kind, { code = null, seconds = null, ipHash = null, meta = null } = {}) {
  await db.q("INSERT INTO events (kind, code, seconds, ip_hash, meta) VALUES ($1, $2, $3, $4, $5)", [
    kind,
    code,
    seconds,
    ipHash,
    meta ? JSON.stringify(meta) : null,
  ]);
}

export async function countEvents(db, { kind, ipHash = null, sinceS }) {
  const rows = await db.q(
    `SELECT count(*)::int AS n FROM events
      WHERE kind = $1 AND ts > now() - make_interval(secs => $2)
        AND ($3::text IS NULL OR ip_hash = $3)`,
    [kind, sinceS, ipHash]
  );
  return rows[0]?.n ?? 0;
}

function view(row) {
  if (!row) return null;
  const leaseS = row.lease_until ? Math.max(0, Math.floor((new Date(row.lease_until) - Date.now()) / 1000)) : 0;
  return { code: row.code, kind: row.kind, balanceS: row.balance_s, leaseS, totalS: row.balance_s + leaseS };
}

export async function getCode(db, code) {
  const rows = await db.q("SELECT * FROM codes WHERE code = $1", [code]);
  return rows[0] || null;
}

export async function createCode(db, { kind, seconds, device = null, email = null, prefix }) {
  for (let i = 0; i < 5; i++) {
    const code = newCode(prefix || (kind === "trial" ? "TRYB" : kind === "admin" ? "FAMI" : "BIAV"));
    const rows = await db.q(
      `INSERT INTO codes (code, kind, balance_s, devices, email)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (code) DO NOTHING RETURNING *`,
      [code, kind, seconds, device ? [device] : [], email]
    );
    if (rows[0]) return rows[0];
  }
  throw new Error("could not allocate a code");
}

// Binds the device to the code if there is room. Returns
// { ok, row } or { ok:false, error }.
export async function bindDevice(db, code, device) {
  const row = await getCode(db, code);
  if (!row) return { ok: false, status: 404, error: "unknown code · mã không đúng" };
  if (!device || row.devices.includes(device)) return { ok: true, row };
  const max = MAX_DEVICES[row.kind] ?? 1;
  const rows = await db.q(
    `UPDATE codes SET devices = array_append(devices, $2)
      WHERE code = $1 AND NOT ($2 = ANY(devices)) AND cardinality(devices) < $3 RETURNING *`,
    [code, device, max]
  );
  if (rows[0]) return { ok: true, row: rows[0] };
  const again = await getCode(db, code);
  if (again?.devices.includes(device)) return { ok: true, row: again };
  return {
    ok: false,
    status: 403,
    error: row.kind === "trial" ? "trial code is tied to another phone" : `code is already in use on ${max} phones`,
  };
}

export async function status(db, code, device) {
  const b = await bindDevice(db, code, device);
  if (!b.ok) return b;
  return { ok: true, credits: view(b.row) };
}

// Tester sign-up (12/11): an email gets a 60-minute code bound to this
// phone, so testers stay reachable outside Reddit. One per email and per
// phone; at most `perIp` per network per day and `dailyCap` overall.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export async function signupTester(db, { email, device, ipHash, seconds = 3600, perIp = 3, dailyCap = 25 }) {
  email = String(email || "").trim().toLowerCase().slice(0, 120);
  if (!EMAIL_RE.test(email)) return { ok: false, status: 400, error: "that email doesn't look right · email không hợp lệ" };
  const mine = await db.q(
    "SELECT code, devices FROM codes WHERE kind = 'tester' AND (email = $1 OR $2 = ANY(devices)) ORDER BY created_at LIMIT 1",
    [email, device]
  );
  if (mine[0]) {
    if (mine[0].devices.includes(device)) return { ...(await status(db, mine[0].code, device)), existing: true };
    return { ok: false, status: 409, error: "This email already has tester minutes on another phone. Use that phone, or reply to us for help." };
  }
  if ((await countEvents(db, { kind: "signup", ipHash, sinceS: 86400 })) >= perIp) {
    return { ok: false, status: 429, error: "Too many sign-ups from this network today. Try again tomorrow." };
  }
  if ((await countEvents(db, { kind: "signup", sinceS: 86400 })) >= dailyCap) {
    return { ok: false, status: 429, error: "Today's tester spots are full. Try again tomorrow." };
  }
  const row = await createCode(db, { kind: "tester", seconds, device, email });
  await logEvent(db, "signup", { code: row.code, ipHash, seconds });
  return { ...(await status(db, row.code, device)), created: true };
}

// One free trial per device, at most `perIp` per IP per day and `dailyCap`
// overall. Asking again from the same device returns the same code.
export async function startTrial(db, { device, ipHash, perIp = 3, dailyCap = 40 }) {
  const existing = await db.q("SELECT code FROM trials WHERE device = $1", [device]);
  if (existing[0]) return status(db, existing[0].code, device);
  if (ipHash && (await countEvents(db, { kind: "trial", ipHash, sinceS: 86400 })) >= perIp) {
    return { ok: false, status: 429, error: "Free trial limit reached on this network today · Hết lượt dùng thử hôm nay" };
  }
  if ((await countEvents(db, { kind: "trial", sinceS: 86400 })) >= dailyCap) {
    return { ok: false, status: 429, error: "Free trials are paused for today · Tạm dừng dùng thử hôm nay" };
  }
  const row = await createCode(db, { kind: "trial", seconds: TRIAL_S, device });
  const ins = await db.q(
    "INSERT INTO trials (device, code, ip_hash) VALUES ($1, $2, $3) ON CONFLICT (device) DO NOTHING RETURNING code",
    [device, row.code, ipHash]
  );
  if (!ins[0]) {
    // lost a race with another request from this device: keep theirs
    await db.q("DELETE FROM codes WHERE code = $1", [row.code]);
    const won = await db.q("SELECT code FROM trials WHERE device = $1", [device]);
    return status(db, won[0].code, device);
  }
  await logEvent(db, "trial", { code: row.code, seconds: TRIAL_S, ipHash });
  return { ok: true, credits: view(row), created: true };
}

// Tops the lease up by one chunk if it is running low. Returns
// { ok, credits } while the conversation is paid for, or a 402 when the
// balance and the lease are both used up.
export async function acquireLease(db, code, { chunkS = CHUNK_S, renewBeforeS = RENEW_BEFORE_S } = {}) {
  const rows = await db.q(
    `WITH cur AS (
       SELECT code, balance_s, lease_until FROM codes WHERE code = $1 FOR UPDATE
     ), d AS (
       SELECT LEAST(balance_s, $2) AS debit FROM cur
     )
     UPDATE codes c
        SET balance_s = cur.balance_s - d.debit,
            lease_until = GREATEST(COALESCE(cur.lease_until, now()), now()) + make_interval(secs => d.debit)
       FROM cur, d
      WHERE c.code = cur.code
        AND cur.balance_s > 0
        AND (cur.lease_until IS NULL OR cur.lease_until < now() + make_interval(secs => $3))
     RETURNING c.*, d.debit`,
    [code, chunkS, renewBeforeS]
  );
  const row = rows[0] || (await getCode(db, code));
  if (!row) return { ok: false, status: 404, error: "unknown code · mã không đúng" };
  if (rows[0]) await logEvent(db, "debit", { code, seconds: rows[0].debit });
  const credits = view(row);
  if (credits.leaseS < 5) return { ok: false, status: 402, error: "out of minutes · hết phút", credits };
  return { ok: true, credits };
}

// Conversation over: return the unused part of the lease to the balance.
export async function endLease(db, code) {
  const rows = await db.q(
    `WITH cur AS (
       SELECT code, lease_until FROM codes WHERE code = $1 FOR UPDATE
     ), r AS (
       SELECT GREATEST(0, floor(extract(epoch FROM (lease_until - now()))))::int AS refund FROM cur
     )
     UPDATE codes c
        SET balance_s = c.balance_s + COALESCE(r.refund, 0), lease_until = NULL
       FROM cur, r
      WHERE c.code = cur.code
     RETURNING c.*, r.refund`,
    [code]
  );
  if (!rows[0]) return { ok: false, status: 404, error: "unknown code" };
  if (rows[0].refund > 0) await logEvent(db, "refund", { code, seconds: rows[0].refund });
  return { ok: true, credits: view(rows[0]), refundS: rows[0].refund };
}

// Credits a paid Stripe Checkout session exactly once. Tops up `code` if
// given and valid, else issues a new paid code bound to `device`.
export async function creditPayment(db, { sessionId, amountCents, seconds, code, device, email }) {
  const done = await db.q("SELECT code FROM payments WHERE stripe_session = $1", [sessionId]);
  if (done[0]) return { ok: true, code: done[0].code, already: true };
  let target = code ? await getCode(db, code) : null;
  let carried = 0;
  if (!target || target.kind === "trial") {
    const trialCode = target?.code;
    target = await createCode(db, { kind: "paid", seconds: 0, device, email });
    if (trialCode) {
      // the trial's remaining minutes (balance + unused lease) move to the paid code
      const moved = await db.q(
        `WITH cur AS (SELECT code, balance_s, lease_until FROM codes WHERE code = $1 FOR UPDATE)
         UPDATE codes c SET balance_s = 0, lease_until = NULL FROM cur WHERE c.code = cur.code
         RETURNING cur.balance_s + GREATEST(0, floor(extract(epoch FROM (COALESCE(cur.lease_until, now()) - now()))))::int AS s`,
        [trialCode]
      );
      carried = moved[0]?.s || 0;
    }
  }
  const claim = await db.q(
    `INSERT INTO payments (stripe_session, code, amount_cents, seconds) VALUES ($1, $2, $3, $4)
     ON CONFLICT (stripe_session) DO NOTHING RETURNING code`,
    [sessionId, target.code, amountCents, seconds]
  );
  if (!claim[0]) {
    const won = await db.q("SELECT code FROM payments WHERE stripe_session = $1", [sessionId]);
    return { ok: true, code: won[0].code, already: true };
  }
  await db.q("UPDATE codes SET balance_s = balance_s + $2, email = COALESCE(email, $3) WHERE code = $1", [
    target.code,
    seconds + carried,
    email,
  ]);
  await logEvent(db, "purchase", { code: target.code, seconds, meta: { amountCents, carriedFromTrial: carried } });
  return { ok: true, code: target.code };
}

/* ---------- two-phone rooms ---------- */

export async function createRoom(db, { name, hostCode, expS }) {
  const pass = randomBytes(18).toString("base64url");
  await db.q(
    `INSERT INTO rooms (name, host_code, guest_pass, exp) VALUES ($1, $2, $3, to_timestamp($4))
     ON CONFLICT (name) DO UPDATE SET host_code = EXCLUDED.host_code, guest_pass = EXCLUDED.guest_pass,
       guest_device = NULL, exp = EXCLUDED.exp`,
    [name, hostCode, pass, expS]
  );
  await logEvent(db, "room", { code: hostCode });
  return pass;
}

export async function roomByName(db, name) {
  const rows = await db.q("SELECT * FROM rooms WHERE name = $1 AND exp > now()", [name]);
  return rows[0] || null;
}

// A guest pass draws on the host's code. The first device to use it owns
// it, so a leaked or guessed room code can't be reused from elsewhere.
export async function resolvePass(db, pass, device) {
  const rows = await db.q(
    `UPDATE rooms SET guest_device = COALESCE(guest_device, $2)
      WHERE guest_pass = $1 AND exp > now() RETURNING *`,
    [pass, device]
  );
  const room = rows[0];
  if (!room) return { ok: false, status: 403, error: "room pass expired · phiên đã hết hạn" };
  if (room.guest_device && device && room.guest_device !== device) {
    return { ok: false, status: 403, error: "this room already has a guest" };
  }
  return { ok: true, hostCode: room.host_code, room: room.name };
}

/* ---------- field reports ---------- */

// Debug-log lines that carry what was said; dropped unless the user opts in.
export const TRANSCRIPT_LINE = /\butt\[(en|vi)\] (src|dst):/;

export function scrubLog(log, keepTranscript) {
  const lines = String(log || "").split("\n").slice(-400);
  return (keepTranscript ? lines : lines.filter((l) => !TRANSCRIPT_LINE.test(l))).join("\n").slice(-60000);
}

export async function saveReport(db, { note, info, log, code }) {
  const rows = await db.q("INSERT INTO reports (note, info, log, code) VALUES ($1, $2, $3, $4) RETURNING id", [
    note,
    JSON.stringify(info || {}),
    log,
    code,
  ]);
  await logEvent(db, "report", { code });
  return rows[0].id;
}

export async function recentReports(db, limit = 20) {
  return db.q("SELECT id, ts, note, info, code, notion_url, left(log, 4000) AS log FROM reports ORDER BY id DESC LIMIT $1", [limit]);
}

/* ---------- reporting ---------- */

export async function dailySummary(db, sinceS = 86400) {
  return db.q(
    `SELECT kind, count(*)::int AS n, COALESCE(sum(seconds), 0)::int AS seconds
       FROM events WHERE ts > now() - make_interval(secs => $1) GROUP BY kind ORDER BY kind`,
    [sinceS]
  );
}

// In-app note from Quinn (12/12): Reddit locked his account, so testers who
// got their code there are asked for an email instead. Shown to codes whose
// label starts with "Reddit"; one id per note so a new note shows again.
export const NOTICE = {
  id: "reddit-locked-1",
  en: "Hi, it's Quinn, who made Biavoibo! Reddit locked my account, so I can't read or answer messages there right now. Leave your email and I'll reply to you there.",
  vi: "Chào bạn, mình là Quinn, người làm Biavoibo! Reddit khóa tài khoản của mình nên mình chưa đọc hay trả lời tin nhắn ở đó được. Để lại email, mình sẽ trả lời qua email nhé.",
};
export async function noticeFor(db, code) {
  if (!code) return null;
  const row = await getCode(db, code);
  if (!row || !/^reddit/i.test(row.email || "")) return null;
  const done = await db.q("SELECT 1 FROM contacts WHERE code = $1 AND notice = $2 LIMIT 1", [code, NOTICE.id]);
  return done[0] ? null : NOTICE;
}
export async function saveContact(db, { code, email, note }) {
  email = String(email || "").trim().toLowerCase().slice(0, 120);
  if (!EMAIL_RE.test(email)) return { ok: false, status: 400, error: "that email doesn't look right · email không hợp lệ" };
  await db.q("INSERT INTO contacts (code, email, note, notice) VALUES ($1, $2, $3, $4)", [code, email, String(note || "").slice(0, 500) || null, NOTICE.id]);
  return { ok: true };
}
