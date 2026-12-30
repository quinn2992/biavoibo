// Ledger SQL against an in-process Postgres (PGlite). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import * as L from "../api/_lib/ledger.js";

async function freshDb() {
  const pg = new PGlite();
  const db = { q: async (text, params = []) => (await pg.query(text, params)).rows };
  await L.migrate(db);
  await L.migrate(db); // idempotent
  return db;
}

const DEV = "dev-aaaaaaaa";
const DEV2 = "dev-bbbbbbbb";

test("trial: one per device, same code on repeat, IP and daily caps", async () => {
  const db = await freshDb();
  const a = await L.startTrial(db, { device: DEV, ipHash: "ip1" });
  assert.ok(a.ok && a.created);
  assert.equal(a.credits.balanceS, L.TRIAL_S);
  assert.match(a.credits.code, L.CODE_RE);
  const again = await L.startTrial(db, { device: DEV, ipHash: "ip1" });
  assert.equal(again.credits.code, a.credits.code);
  assert.ok(!again.created);
  await L.startTrial(db, { device: "dev-cccccccc", ipHash: "ip1" });
  await L.startTrial(db, { device: "dev-dddddddd", ipHash: "ip1" });
  const blocked = await L.startTrial(db, { device: "dev-eeeeeeee", ipHash: "ip1" });
  assert.equal(blocked.status, 429);
  const capped = await L.startTrial(db, { device: "dev-ffffffff", ipHash: "ip2", dailyCap: 3 });
  assert.equal(capped.status, 429);
});

test("lease: chunk debit, no double debit, renew near the end, refund on end", async () => {
  const db = await freshDb();
  const { credits } = await L.startTrial(db, { device: DEV, ipHash: null });
  const code = credits.code;
  const l1 = await L.acquireLease(db, code);
  assert.ok(l1.ok);
  assert.equal(l1.credits.balanceS, L.TRIAL_S - L.CHUNK_S);
  assert.ok(l1.credits.leaseS > L.CHUNK_S - 3);
  // second direction of the same conversation: no extra debit
  const l2 = await L.acquireLease(db, code);
  assert.equal(l2.credits.balanceS, L.TRIAL_S - L.CHUNK_S);
  // force the lease near its end, then renew
  await db.q("UPDATE codes SET lease_until = now() + interval '30 seconds' WHERE code = $1", [code]);
  const l3 = await L.acquireLease(db, code);
  assert.equal(l3.credits.balanceS, L.TRIAL_S - 2 * L.CHUNK_S);
  assert.ok(l3.credits.leaseS > L.CHUNK_S + 20);
  const end = await L.endLease(db, code);
  assert.ok(end.refundS > L.CHUNK_S + 20);
  assert.equal(end.credits.leaseS, 0);
  assert.ok(end.credits.balanceS > L.TRIAL_S - L.CHUNK_S - 15);
  // ending twice refunds nothing more
  const end2 = await L.endLease(db, code);
  assert.equal(end2.refundS, 0);
});

test("lease: runs out with a hard 402, partial last chunk", async () => {
  const db = await freshDb();
  const row = await L.createCode(db, { kind: "paid", seconds: 100 });
  const l1 = await L.acquireLease(db, row.code);
  assert.ok(l1.ok);
  assert.equal(l1.credits.balanceS, 0);
  assert.ok(l1.credits.leaseS <= 100 && l1.credits.leaseS > 95);
  await db.q("UPDATE codes SET lease_until = now() - interval '1 second' WHERE code = $1", [row.code]);
  const l2 = await L.acquireLease(db, row.code);
  assert.equal(l2.status, 402);
  const unknown = await L.acquireLease(db, "BIAV-ZZZZ-ZZZZ");
  assert.equal(unknown.status, 404);
});

test("devices: trial codes stay on one phone, paid codes allow three", async () => {
  const db = await freshDb();
  const t = await L.startTrial(db, { device: DEV, ipHash: null });
  const other = await L.status(db, t.credits.code, DEV2);
  assert.equal(other.status, 403);
  const p = await L.createCode(db, { kind: "paid", seconds: 600, device: DEV });
  for (const d of [DEV, DEV2, "dev-cccccccc"]) assert.ok((await L.status(db, p.code, d)).ok);
  assert.equal((await L.status(db, p.code, "dev-dddddddd")).status, 403);
});

test("payments: credited exactly once; trial codes get a fresh paid code", async () => {
  const db = await freshDb();
  const t = await L.startTrial(db, { device: DEV, ipHash: null });
  const r1 = await L.creditPayment(db, { sessionId: "cs_1", amountCents: 500, seconds: 4800, code: t.credits.code, device: DEV, email: "a@b.c" });
  assert.ok(r1.ok);
  assert.notEqual(r1.code, t.credits.code);
  assert.match(r1.code, /^BIAV-/);
  const r2 = await L.creditPayment(db, { sessionId: "cs_1", amountCents: 500, seconds: 4800, device: DEV });
  assert.ok(r2.already);
  assert.equal(r2.code, r1.code);
  assert.equal((await L.getCode(db, r1.code)).balance_s, 4800 + L.TRIAL_S, "trial minutes carried over");
  // top-up of an existing paid code
  await L.creditPayment(db, { sessionId: "cs_2", amountCents: 500, seconds: 4800, code: r1.code, device: DEV });
  assert.equal((await L.getCode(db, r1.code)).balance_s, 9600 + L.TRIAL_S);
  const sum = await L.dailySummary(db);
  assert.equal(sum.find((r) => r.kind === "purchase").n, 2);
});

test("rooms: guest pass bills the host and binds to the first guest device", async () => {
  const db = await freshDb();
  const host = await L.createCode(db, { kind: "paid", seconds: 600, device: DEV });
  const pass = await L.createRoom(db, { name: "abcd", hostCode: host.code, expS: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal((await L.roomByName(db, "abcd")).host_code, host.code);
  const g = await L.resolvePass(db, pass, DEV2);
  assert.ok(g.ok);
  assert.equal(g.hostCode, host.code);
  assert.ok((await L.resolvePass(db, pass, DEV2)).ok);
  assert.equal((await L.resolvePass(db, pass, "dev-cccccccc")).status, 403);
  assert.equal((await L.resolvePass(db, "nope", DEV2)).status, 403);
  await L.createRoom(db, { name: "zzzz", hostCode: host.code, expS: Math.floor(Date.now() / 1000) - 10 });
  assert.equal(await L.roomByName(db, "zzzz"), null);
});

test("input validation", () => {
  assert.equal(L.normalizeCode(" biav-abcd-ef23 "), "BIAV-ABCD-EF23");
  assert.equal(L.normalizeCode("BIAV-ABCD-EF2O"), null);
  assert.equal(L.normalizeCode("'; drop table codes;--"), null);
  assert.equal(L.normalizeDevice("short"), null);
  assert.ok(L.normalizeDevice("3f1c2b9e-1111-4222-8333-944445555666"));
});

test("buying on a trial carries the trial's balance and unused lease to the paid code", async () => {
  const db = await freshDb();
  const t = await L.startTrial(db, { device: DEV, ipHash: null });
  await L.acquireLease(db, t.credits.code); // 600 balance + ~300 lease
  const r = await L.creditPayment(db, { sessionId: "cs_carry", amountCents: 500, seconds: 4800, code: t.credits.code, device: DEV });
  const paid = await L.getCode(db, r.code);
  assert.ok(paid.balance_s >= 4800 + 600 + 290 && paid.balance_s <= 4800 + 900);
  const trial = await L.getCode(db, t.credits.code);
  assert.equal(trial.balance_s, 0);
  assert.equal(trial.lease_until, null);
  assert.equal(L.normalizeCode("biav abcd ef23"), "BIAV-ABCD-EF23");
  assert.equal(L.normalizeCode("FAMIABCDEF23"), "FAMI-ABCD-EF23");
});
