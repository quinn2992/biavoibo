// Creates / looks up Daily rooms for two-phone sessions and mints the
// meeting tokens needed to join them. The room name is the 4-char pairing
// code. Rooms are PRIVATE: the Daily URL alone is not joinable, only a token
// minted here is, so guessing a code via the Daily domain gets nothing.
// Rooms expire on their own (4h) so nothing accumulates. DAILY_API_KEY never
// leaves the server.
//
// POST {code, device} → { code, url, token }        (host token)
// GET ?code=XXXX[&pass=…] → { code, url, token, pass }  (guest token) | 404 | 410 expired
//   (the QR / share link carries the pass: /?join=XXXX#p=<pass>&l=<host lang>)
//
// Credits gate (when the store is configured): creating a room needs a paid
// lease on the host's credit code; the guest gets a pass that draws on the
// host's minutes (bound to the first guest device). Lookups are rate-limited
// per IP so the 4-char code space can't be swept.
import { getDb } from "./_lib/db.js";
import { body as readBody, clientIpHash } from "./_lib/http.js";
import { requireLease } from "./_lib/gate.js";
import { createRoom, roomByName, countEvents, logEvent } from "./_lib/ledger.js";

const LOOKUPS_PER_IP_10MIN = 20;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars, no 0/O/1/I
const CODE_RE = /^[A-Z2-9]{4}$/;
const ROOM_TTL_S = 4 * 3600;
const DAILY = "https://api.daily.co/v1";

function makeCode() {
  // 32-char alphabet divides 2^32 evenly, so modulo introduces no bias.
  const words = new Uint32Array(4);
  globalThis.crypto.getRandomValues(words);
  let code = "";
  for (const w of words) code += CODE_ALPHABET[w % CODE_ALPHABET.length];
  return code;
}

async function daily(key, path, init = {}) {
  const r = await fetch(DAILY + path, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

function upstreamError(res, what) {
  const msg = res.data?.info || res.data?.error || `${what} failed (${res.status})`;
  return { status: res.status >= 500 ? 502 : res.status, body: { error: String(msg).slice(0, 200) } };
}

async function mintToken(key, roomName, exp, isOwner) {
  const r = await daily(key, "/meeting-tokens", {
    method: "POST",
    body: JSON.stringify({
      properties: { room_name: roomName, exp, is_owner: isOwner, eject_at_token_exp: true },
    }),
  });
  if (!r.ok || !r.data?.token) throw Object.assign(new Error("token mint failed"), { upstream: r });
  return r.data.token;
}

export default async function handler(req, res) {
  const KEY = process.env.DAILY_API_KEY;
  if (!KEY) {
    res.status(500).json({ error: "DAILY_API_KEY is not configured on the server" });
    return;
  }

  let db = null;
  try {
    db = await getDb();
  } catch (err) {
    res.status(503).json({ error: `credits store unavailable: ${String(err?.message || err).slice(0, 120)}` });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Biavoibo-Gate", db ? "on" : "off");

  try {
    if (req.method === "POST") {
      let host = null;
      if (db) {
        host = await requireLease(db, readBody(req));
        if (!host.ok) {
          res.status(host.status || 402).json({ error: host.error, credits: host.credits || null, needCode: !!host.needCode });
          return;
        }
      }
      const exp = Math.floor(Date.now() / 1000) + ROOM_TTL_S;
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = makeCode();
        const r = await daily(KEY, "/rooms", {
          method: "POST",
          body: JSON.stringify({
            name: code.toLowerCase(),
            privacy: "private",
            properties: {
              exp,
              max_participants: 2,
              start_video_off: true,
              enable_chat: false,
              enable_people_ui: false,
              enable_prejoin_ui: false,
              eject_at_room_exp: true,
            },
          }),
        });
        if (r.ok) {
          const token = await mintToken(KEY, r.data.name, exp, true);
          const pass = db ? await createRoom(db, { name: r.data.name, hostCode: host.code, expS: exp }) : null;
          res.status(200).json({ code, url: r.data.url, token, exp, ...(host ? { credits: host.credits, pass } : {}) });
          return;
        }
        // Only a name collision is worth retrying; everything else is reported as-is
        const text = JSON.stringify(r.data);
        if ((r.status === 400 || r.status === 409) && /exist|duplicate|already|taken/i.test(text)) continue;
        const e = upstreamError(r, "room create");
        res.status(e.status).json(e.body);
        return;
      }
      res.status(500).json({ error: "could not allocate a room code" });
      return;
    }

    if (req.method === "GET") {
      const code = String(req.query?.code || "").toUpperCase();
      if (!CODE_RE.test(code)) {
        res.status(400).json({ error: "bad code" });
        return;
      }
      let room = null;
      if (db) {
        const ipHash = clientIpHash(req);
        const pass = typeof req.query?.pass === "string" ? req.query.pass.slice(0, 64) : "";
        room = await roomByName(db, code.toLowerCase());
        // a QR/link invite carries the pass, so it skips the guessing limit
        if (!(room && pass && pass === room.guest_pass)) {
          if ((await countEvents(db, { kind: "room_lookup", ipHash, sinceS: 600 })) >= LOOKUPS_PER_IP_10MIN) {
            res.status(429).json({ error: "too many tries — wait a few minutes" });
            return;
          }
          await logEvent(db, "room_lookup", { ipHash });
        }
        if (!room) {
          res.status(404).json({ error: "room not found" });
          return;
        }
      }
      const r = await daily(KEY, `/rooms/${code.toLowerCase()}`);
      if (r.status === 404) {
        res.status(404).json({ error: "room not found" });
        return;
      }
      if (!r.ok) {
        const e = upstreamError(r, "room lookup");
        res.status(e.status).json(e.body);
        return;
      }
      const exp = Number(r.data?.config?.exp || 0);
      if (exp && exp * 1000 < Date.now()) {
        res.status(410).json({ error: "room expired" });
        return;
      }
      const token = await mintToken(KEY, r.data.name, exp || Math.floor(Date.now() / 1000) + ROOM_TTL_S, false);
      res.status(200).json({ code, url: r.data.url, token, ...(room ? { pass: room.guest_pass } : {}) });
      return;
    }

    res.status(405).json({ error: "method not allowed" });
  } catch (err) {
    if (err?.upstream) {
      const e = upstreamError(err.upstream, "token mint");
      res.status(e.status).json(e.body);
      return;
    }
    res.status(502).json({ error: `Daily unreachable: ${err?.message || err}` });
  }
}
