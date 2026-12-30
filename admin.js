/* Admin page logic (separate file: the site CSP blocks inline scripts). */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
try { $("secret").value = sessionStorage.getItem("biavoibo.admin") || ""; } catch {}

async function call(body) {
  const secret = $("secret").value.trim();
  try { sessionStorage.setItem("biavoibo.admin", secret); } catch {}
  const r = await fetch("/api/credits", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, secret }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

const table = (rows, cols) =>
  `<div class="scroll"><table><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>${rows
    .map((r) => `<tr>${cols.map((c) => `<td>${esc(typeof r[c] === "object" ? JSON.stringify(r[c]) : r[c])}</td>`).join("")}</tr>`)
    .join("")}</table></div>`;
const mins = (rows) => rows.map((r) => ({ ...r, minutes: Math.round(r.seconds / 60) }));

async function load() {
  $("msg").textContent = "loading…";
  try {
    const [d, c] = await Promise.all([call({ action: "admin_summary" }), call({ action: "admin_codes" })]);
    const perCode = c.codes
      .slice()
      .reverse()
      .map((r) => ({
        code: r.code,
        label: r.label || r.kind,
        used: `${Math.round((r.used_s || 0) / 60)}m`,
        left: `${Math.round(r.balance_s / 60)}m`,
        sessions: r.mints,
        phones: r.devices,
        last_used: r.last_used ? new Date(r.last_used).toLocaleString() : "never",
      }));
    $("msg").textContent = `payments: ${d.payments || "off"}`;
    $("stats").innerHTML = `
      <div class="card"><h2 style="margin-top:0">Per code (newest first)</h2>${table(perCode, ["code", "label", "used", "left", "sessions", "phones", "last_used"])}</div>
      <div class="card"><h2 style="margin-top:0">Codes by type</h2>${table(d.codes.map((r) => ({ ...r, minutes_left: Math.round(r.balance_s / 60) })), ["kind", "n", "minutes_left"])}</div>
      <div class="card"><h2 style="margin-top:0">Events · last 24 h</h2>${table(mins(d.d1), ["kind", "n", "minutes"])}</div>
      <div class="card"><h2 style="margin-top:0">Events · 7 days</h2>${table(mins(d.d7), ["kind", "n", "minutes"])}</div>
      <div class="card"><h2 style="margin-top:0">Events · 30 days</h2>${table(mins(d.d30), ["kind", "n", "minutes"])}</div>
      <div class="card"><h2 style="margin-top:0">Recent problem reports</h2>${
        d.reports.length
          ? d.reports.map((r) => `<div style="margin-bottom:12px"><b>#${esc(r.id)}</b> <span class="dim">${esc(new Date(r.ts).toLocaleString())} · ${esc(r.info?.build || "")} · iOS ${esc(r.info?.ios || "-")}</span>${r.notion_url ? ` · <a href="${esc(r.notion_url)}" style="color:var(--amber)">card</a>` : ""}<div>${esc(r.note || "(no note)")}</div><pre>${esc(r.log)}</pre></div>`).join("")
          : '<span class="dim">none</span>'
      }</div>`;
  } catch (err) {
    $("msg").innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
}

$("load").onclick = load;
$("mint").onclick = async () => {
  try {
    const d = await call({ action: "admin_mint", minutes: Number($("minutes").value), label: $("label").value });
    $("minted").innerHTML = `<div class="code">${esc(d.code)}</div><div class="dim">${esc(d.minutes)} minutes. On the phone: tap the minutes pill (or Start once), then "Have a code?". Works on up to 10 phones.</div>`;
  } catch (err) {
    $("minted").innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
};

const turn = (u) =>
  `<div style="margin:4px 0"><span class="dim">${esc((u.t || "").slice(11, 19))} ${esc(u.dir)}${u.ms_dst != null ? ` · ${esc(u.ms_dst)} ms` : ""}</span><br>${esc(u.src)}<br><span style="color:var(--amber)">→ ${esc(u.dst)}</span></div>`;
$("convoLoad").onclick = async () => {
  $("convos").textContent = "loading…";
  try {
    const d = await call({ action: "admin_conversations", code: $("convoCode").value.trim(), limit: 20 });
    $("convos").innerHTML = d.conversations.length
      ? d.conversations
          .map(
            (c) => `<div style="margin-bottom:14px"><b>${esc(c.code || "no code")}</b> <span class="dim">${esc(new Date(c.updated_at).toLocaleString())} · ${esc(c.mode)} · ${esc(c.role)} · ${esc(c.build)} · ${esc((c.utterances || []).length)} turns</span>${(c.utterances || []).map(turn).join("")}<details><summary class="dim">debug log</summary><pre>${esc(c.log)}</pre></details></div>`,
          )
          .join("")
      : '<span class="dim">none yet</span>';
  } catch (err) {
    $("convos").innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
};
