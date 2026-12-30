// "Report a problem": the app posts its debug log plus an optional note.
// Stored in the credits database (reports table) and, if NOTION_TOKEN is
// set, filed as an Inbox card on the Biavoibo Tracker (Source = Field test).
// Transcript lines are removed unless the user ticked "include what was
// said" (PRIVACY.md item 3). With neither store configured the client falls
// back to "copy log".
import { getDb } from "./_lib/db.js";
import { body as readBody, clientIpHash, send } from "./_lib/http.js";
import { saveReport, scrubLog, countEvents, logEvent, normalizeCode } from "./_lib/ledger.js";

const TRACKER_DB = process.env.NOTION_TRACKER_DB || "2eaa016d5779459183d038793822d7f6";
const REPORTS_PER_IP_HOUR = 6;

const text = (s) => [{ type: "text", text: { content: String(s).slice(0, 1900) } }];

async function fileNotionCard({ note, info, log, id }) {
  const token = process.env.NOTION_TOKEN;
  if (!token) return null;
  const chunks = [];
  for (let i = 0; i < log.length && chunks.length < 40; i += 1900) chunks.push(log.slice(i, i + 1900));
  const r = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
    body: JSON.stringify({
      parent: { database_id: TRACKER_DB },
      properties: {
        Name: { title: text(`Field report #${id}: ${note || "(no note)"}`.slice(0, 120)) },
        Status: { status: { name: "Inbox" } },
        Owner: { select: { name: "Claude" } },
        Type: { select: { name: "Bug" } },
        Source: { select: { name: "Field test" } },
        Priority: { select: { name: "P2" } },
        Device: { rich_text: text(`${info.build || ""} · iOS ${info.ios || "-"} · ${info.standalone ? "PWA" : "browser"} · ${info.ua || ""}`) },
        Notes: { rich_text: text(note || "") },
      },
      children: chunks.map((c) => ({ object: "block", type: "code", code: { language: "plain text", rich_text: text(c) } })),
    }),
  });
  const data = await r.json().catch(() => ({}));
  return r.ok ? data.url || null : null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  const b = readBody(req);
  const note = String(b.note || "").slice(0, 1000);
  const info = b.info && typeof b.info === "object" ? JSON.parse(JSON.stringify(b.info).slice(0, 2000)) : {};
  const log = scrubLog(b.log, b.includeTranscript === true);
  const code = normalizeCode(b.code);

  let db = null;
  try {
    db = await getDb();
  } catch {
    db = null;
  }
  if (!db && !process.env.NOTION_TOKEN) return send(res, 503, { error: "reporting isn't set up yet — use copy log" });

  const ipHash = clientIpHash(req);
  if (db) {
    if ((await countEvents(db, { kind: "report_ip", ipHash, sinceS: 3600 })) >= REPORTS_PER_IP_HOUR) {
      return send(res, 429, { error: "thanks — that's enough reports for now" });
    }
    await logEvent(db, "report_ip", { ipHash });
  }
  const id = db ? await saveReport(db, { note, info, log, code }) : Date.now();
  let notionUrl = null;
  try {
    notionUrl = await fileNotionCard({ note, info, log, id });
    if (notionUrl && db) await db.q("UPDATE reports SET notion_url = $2 WHERE id = $1", [id, notionUrl]);
  } catch {
    /* the DB copy is enough */
  }
  send(res, 200, { ok: true, id, filed: !!notionUrl });
}
