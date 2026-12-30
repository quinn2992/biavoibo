// Who is paying for this request? A credit code (bound to the device) or a
// two-phone guest pass (draws on the host's code).
import { normalizeCode, normalizeDevice, bindDevice, resolvePass, acquireLease } from "./ledger.js";

export async function identify(db, b) {
  const device = normalizeDevice(b.device);
  if (!device) return { ok: false, status: 400, error: "missing device id — reload the page" };
  if (typeof b.pass === "string" && b.pass) {
    const r = await resolvePass(db, b.pass.slice(0, 64), device);
    if (!r.ok) return r;
    return { ok: true, code: r.hostCode, device, guest: true };
  }
  const code = normalizeCode(b.code);
  if (!code) return { ok: false, status: 402, error: "no minutes yet · chưa có phút", needCode: true };
  const bound = await bindDevice(db, code, device);
  if (!bound.ok) return bound;
  return { ok: true, code, device, guest: false };
}

// identify + make sure the conversation is paid for right now
export async function requireLease(db, b) {
  const who = await identify(db, b);
  if (!who.ok) return who;
  const lease = await acquireLease(db, who.code);
  if (!lease.ok) return { ...lease, guest: who.guest };
  return { ok: true, ...who, credits: lease.credits };
}
