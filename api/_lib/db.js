// Store adapter. Production: Neon Postgres over HTTP (DATABASE_URL, set by
// the Vercel ↔ Neon integration). When no database is configured the gate
// is OFF: getDb() returns null and the endpoints behave as before credits
// existed. The live URL must stay unshared while the gate is off.
import { neon } from "@neondatabase/serverless";
import { migrate } from "./ledger.js";

let cached = null;
let migrated = null;

export function dbUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || null;
}

export async function getDb() {
  if (globalThis.__BIAVOIBO_TEST_DB__) return globalThis.__BIAVOIBO_TEST_DB__; // test/api.test.mjs
  const url = dbUrl();
  if (!url) return null;
  if (!cached) {
    const sql = neon(url);
    cached = { q: (text, params = []) => sql.query(text, params) };
  }
  // schema is created on first use per cold start (CREATE … IF NOT EXISTS)
  migrated ||= migrate(cached).catch((err) => {
    migrated = null;
    throw err;
  });
  await migrated;
  return cached;
}
