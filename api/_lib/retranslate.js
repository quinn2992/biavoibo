// Admin replay: run saved source lines through the same realtime model the
// app uses, text in / text out, with whatever instructions we're comparing
// (e.g. before vs after the 'Talking with' setting). One WebSocket for the
// batch, one response per line, conversation 'none' so lines don't leak
// into each other.
const MODEL = "gpt-realtime-2.1";

export async function retranslate(items, { timeoutMs = 50000 } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY not set");
  const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${MODEL}`, ["realtime", `openai-insecure-api-key.${key}`]);
  const results = items.map(() => ({ text: "", error: null }));
  let current = -1;
  let resolveTurn = null;
  const deadline = Date.now() + timeoutMs;

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("connect timeout")), 10000);
    ws.addEventListener("open", () => {
      clearTimeout(t);
      resolve();
    });
    ws.addEventListener("error", () => reject(new Error("websocket error")));
  });
  ws.addEventListener("message", (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (current < 0) return;
    if (m.type === "response.output_text.delta" || m.type === "response.text.delta") results[current].text += m.delta || "";
    else if (m.type === "error") results[current].error = m.error?.message || "error";
    if (m.type === "response.done" || m.type === "error") resolveTurn?.();
  });
  ws.send(JSON.stringify({ type: "session.update", session: { type: "realtime", output_modalities: ["text"] } }));

  for (let i = 0; i < items.length && Date.now() < deadline; i++) {
    current = i;
    const done = new Promise((r) => (resolveTurn = r));
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          conversation: "none",
          output_modalities: ["text"],
          instructions: String(items[i].instructions || "").slice(0, 6000),
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: String(items[i].text || "").slice(0, 2000) }] }],
        },
      }),
    );
    await Promise.race([done, new Promise((r) => setTimeout(r, Math.max(1000, deadline - Date.now())))]);
    results[i].text = results[i].text.trim();
  }
  try {
    ws.close();
  } catch {
    /* already closed */
  }
  return results;
}
