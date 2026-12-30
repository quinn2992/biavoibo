// Opens an OpenAI Realtime WebRTC session for one translation direction.
//   engine "translate" → gpt-realtime-translate (translations endpoint)
//   engine "realtime"  → general realtime model with an interpreter prompt
// Returns { pc, dc, sender, credits, remoteTrack, connected, send(), close() }.
// A refused mint throws an Error with .status (402 = out of minutes).
// `connected` resolves once ICE reports "connected" (the app waits for
// both it and remoteTrack before saying "ready"). Server events
// stream to onEvent; onStateChange gets pc.connectionState; onDead fires
// when the server ends the session at the application layer (data channel
// closed) while the peer connection may still report "connected".

const CONNECT_TIMEOUT_MS = 15000;

// fetch that never throws on a non-JSON body: { ok, status, data }
export async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text().catch(() => "");
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.replace(/<[^>]+>/g, " ").trim().slice(0, 160) || `HTTP ${res.status}` };
  }
  return { ok: res.ok, status: res.status, data };
}

export function errorMessage(data, fallback) {
  const e = data?.error;
  if (!e) return fallback;
  if (typeof e === "string") return e;
  return e.message || fallback;
}

export async function connectTranslation({
  targetLanguage,
  engine = "translate",
  noiseReduction,
  vad = "server",
  viMode = "audio",
  auth = {},
  micTrack,
  micStream,
  onEvent,
  onStateChange,
  onDead,
}) {
  const token = await fetchJson("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetLanguage, engine, noiseReduction, vad, viMode, ...auth }),
  });
  if (!token.ok) {
    throw Object.assign(new Error(errorMessage(token.data, `token ${token.status}`)), {
      status: token.status,
      credits: token.data.credits || null,
    });
  }
  const clientSecret = token.data.value || token.data.client_secret?.value;
  if (!clientSecret) throw new Error("No client secret in response");

  const pc = new RTCPeerConnection();
  // Keep the sender so the app can detach the mic between turns
  // (replaceTrack(null), stream gating) — input transcription bills on
  // streamed wall-clock audio, so idle silence packets cost real money.
  const sender = pc.addTrack(micTrack, micStream);

  let closedByUs = false;
  let settled = false;
  let resolveTrack;
  let rejectTrack;
  const remoteTrack = new Promise((resolve, reject) => {
    resolveTrack = resolve;
    rejectTrack = reject;
  });
  remoteTrack.catch(() => {}); // the app awaits it; this just silences "unhandled" if it doesn't
  const settle = (err, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (err) rejectTrack(err);
    else resolveTrack(value);
  };
  const timer = setTimeout(
    () => settle(new Error("no audio from OpenAI after 15s · không nhận được âm thanh từ OpenAI")),
    CONNECT_TIMEOUT_MS
  );
  pc.ontrack = ({ track, streams }) => settle(null, { track, stream: streams[0] || new MediaStream([track]) });

  // ICE "connected" — ontrack fires at setRemoteDescription, long before
  // media can flow, so "ready" must wait for this too.
  let resolveConnected;
  let rejectConnected;
  let connectedSettled = false;
  const connected = new Promise((resolve, reject) => {
    resolveConnected = resolve;
    rejectConnected = reject;
  });
  connected.catch(() => {});
  const settleConnected = (err) => {
    if (connectedSettled) return;
    connectedSettled = true;
    clearTimeout(connectTimer);
    if (err) rejectConnected(err);
    else resolveConnected();
  };
  const connectTimer = setTimeout(
    () => settleConnected(new Error("could not reach OpenAI in 15s · không kết nối được OpenAI")),
    CONNECT_TIMEOUT_MS
  );

  const dc = pc.createDataChannel("oai-events");
  dc.onmessage = ({ data }) => {
    try {
      onEvent(JSON.parse(data));
    } catch {
      /* ignore non-JSON */
    }
  };
  dc.onclose = () => {
    if (!closedByUs) onDead?.("data channel closed");
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === "connected") settleConnected(null);
    if (s === "failed" || s === "closed") {
      settle(new Error(`connection ${s}`));
      settleConnected(new Error(`connection ${s}`));
    }
    onStateChange?.(s);
  };

  const close = () => {
    closedByUs = true;
    settle(new Error("closed"));
    settleConnected(new Error("closed"));
    try {
      dc.close();
    } catch {
      /* already closed */
    }
    try {
      pc.close();
    } catch {
      /* already closed */
    }
  };

  const callsUrl =
    engine === "realtime"
      ? "https://api.openai.com/v1/realtime/calls"
      : "https://api.openai.com/v1/realtime/translations/calls";
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdpRes = await fetch(callsUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientSecret}`,
        "Content-Type": "application/sdp",
      },
      body: offer.sdp,
    });
    if (!sdpRes.ok) {
      const body = await sdpRes.text().catch(() => "");
      if (body.includes("insufficient_quota")) {
        throw new Error(
          "OpenAI credit is empty — add funds at platform.openai.com/settings (Billing). · Hết tiền tài khoản OpenAI."
        );
      }
      throw new Error(`SDP exchange failed: ${sdpRes.status} ${body.slice(0, 160)}`);
    }
    await pc.setRemoteDescription({ type: "answer", sdp: await sdpRes.text() });
  } catch (err) {
    close();
    throw err;
  }

  return {
    pc,
    dc,
    sender,
    credits: token.data.credits || null, // set when the credits gate is on
    remoteTrack,
    connected,
    // Send a client event (e.g. conversation.item.delete). False if the
    // channel isn't open.
    send(obj) {
      if (dc.readyState !== "open") return false;
      dc.send(JSON.stringify(obj));
      return true;
    },
    close,
  };
}
