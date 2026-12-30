// Small helpers shared by the API functions.
import { hashIp } from "./ledger.js";

export function body(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return {};
}

export function clientIpHash(req) {
  const fwd = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  return hashIp(fwd || req.socket?.remoteAddress || "");
}

export function origin(req) {
  const host = req.headers?.["x-forwarded-host"] || req.headers?.host || "biavoibo.vercel.app";
  return `https://${host}`;
}

export function send(res, status, data) {
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json(data);
}
