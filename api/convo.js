// Conversation records (privacy page, updated 12/7): what each person said,
// its translation, per-turn timings and the debug log, so a tester's "it got
// X wrong" can be looked up by their code. The app posts the whole record
// every few turns and at the end; the latest copy per session wins.
import { getDb } from "./_lib/db.js";
import { body as readBody, clientIpHash, send } from "./_lib/http.js";
import { countEvents, logEvent, normalizeCode, normalizeDevice } from "./_lib/ledger.js";

const SAVES_PER_IP_HOUR = 240;
const MAX_UTTERANCES = 500;
const str = (v, n) => String(v ?? "").slice(0, n);
const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  const b = readBody(req);
  const session = str(b.session, 64);
  if (!/^[\w-]{8,64}$/.test(session)) return send(res, 400, { error: "bad session id" });

  let db = null;
  try {
    db = await getDb();
  } catch {
    db = null;
  }
  if (!db) return send(res, 503, { error: "store unavailable" });

  const ipHash = clientIpHash(req);
  if ((await countEvents(db, { kind: "convo_ip", ipHash, sinceS: 3600 })) >= SAVES_PER_IP_HOUR) {
    return send(res, 429, { error: "too many saves" });
  }
  await logEvent(db, "convo_ip", { ipHash });

  // guests have no code of their own: file them under the host's code
  let code = normalizeCode(b.code);
  if (!code && typeof b.pass === "string" && b.pass) {
    const rows = await db.q("SELECT host_code FROM rooms WHERE guest_pass = $1", [b.pass.slice(0, 100)]);
    code = rows[0]?.host_code || null;
  }
  const utterances = (Array.isArray(b.utterances) ? b.utterances : []).slice(-MAX_UTTERANCES).map((u) => ({
    t: str(u?.t, 30),
    dir: str(u?.dir, 5),
    src: str(u?.src, 2000),
    dst: str(u?.dst, 2000),
    ms_src: num(u?.ms_src),
    ms_dst: num(u?.ms_dst),
  }));
  const info = b.info && typeof b.info === "object" ? JSON.parse(JSON.stringify(b.info).slice(0, 2000)) : {};
  const startedAt = typeof b.startedAt === "string" && !Number.isNaN(Date.parse(b.startedAt)) ? b.startedAt : null;

  await db.q(
    `INSERT INTO conversations (session, code, device, role, mode, build, started_at, utterances, log, info, ip_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11)
     ON CONFLICT (session) DO UPDATE SET
       utterances = EXCLUDED.utterances, log = EXCLUDED.log, info = EXCLUDED.info,
       code = COALESCE(conversations.code, EXCLUDED.code), updated_at = now()`,
    [
      session,
      code,
      normalizeDevice(b.device),
      str(b.role, 10) || null,
      str(b.mode, 12) || null,
      str(info.build, 40) || null,
      startedAt,
      JSON.stringify(utterances),
      str(b.log, 60000),
      JSON.stringify(info),
      ipHash,
    ],
  );
  send(res, 200, { ok: true, n: utterances.length });
}
