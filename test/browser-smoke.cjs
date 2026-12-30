// Browser smoke against a deployed URL (written by the 11/26 cloud test run): tests 1 (load/CSP), 2 (one-phone real path), 4+5 (two-phone pairing + collision with OpenAI stubbed, Daily real). Needs Playwright + Chromium; not runnable on the VPS. BASE=https://… node test/browser-smoke.cjs 1 2 4
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'https://biavoibo.vercel.app';
const PROXY = process.env.PROXY || process.env.HTTPS_PROXY || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
async function newCtx() {
  browser ||= await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'], ...(PROXY ? { proxy: { server: PROXY } } : {}) });
  const ctx = await browser.newContext({ permissions: ['microphone'], locale: 'en-US' });
  await ctx.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.log('[CSP-violation]', e.effectiveDirective, e.blockedURI)));
  return ctx;
}
function instrument(page) {
  const ev = { console: [], errors: [], csp: [], requests: [], responses: [] };
  page.on('console', (m) => { const t = `[${m.type()}] ${m.text()}`; ev.console.push(t); if (m.type() === 'error') ev.errors.push(t); if (/CSP-violation|Content Security Policy/i.test(t)) ev.csp.push(t); });
  page.on('pageerror', (e) => ev.errors.push('[pageerror] ' + e.message));
  page.on('request', (r) => ev.requests.push(r.method() + ' ' + r.url()));
  page.on('response', (r) => ev.responses.push({ url: r.url(), status: r.status() }));
  return ev;
}
const openDebug = (p) => p.evaluate(() => { if (!debug.classList.contains('open')) debugToggle.click(); });
const logOf = (p) => p.evaluate(() => document.getElementById('debug').textContent);
const status = (p) => p.$eval('#status', (e) => e.textContent);
async function waitLog(p, re, ms = 25000) { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(await logOf(p))) return true; await sleep(250); } return false; }
const R = [];
const record = (n, v, why, ev = '') => { R.push(`${n} ${v} ${why}`); console.log(`== ${n}: ${v} — ${why}\n${ev}`); };

async function test1() {
  const ctx = await newCtx(); const p = await ctx.newPage(); const ev = instrument(p);
  const r1 = await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await openDebug(p); const log = await logOf(p);
  const src = ev.responses.filter((r) => /\/src\/[^/]+\.js/.test(r.url)), bad = src.filter((r) => r.status !== 200);
  const p2 = await ctx.newPage(); const ev2 = instrument(p2); const r2 = await p2.goto(BASE + '/privacy.html', { waitUntil: 'networkidle' });
  const errs = [...ev.errors, ...ev2.errors, ...ev.csp, ...ev2.csp];
  const ok = r1.status() === 200 && r2.status() === 200 && !errs.length && src.length >= 10 && !bad.length && /boot v5\./.test(log);
  record(1, ok ? 'PASS' : 'FAIL', `/ ${r1.status()} privacy ${r2.status()} src ${src.length} bad ${bad.length} errs ${errs.length}`, log + '\n' + errs.join('\n'));
  await ctx.close();
}
async function test2() {
  const ctx = await newCtx(); const p = await ctx.newPage(); const ev = instrument(p);
  await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await openDebug(p); await p.click('#btnStart');
  const failed = await waitLog(p, /start error:/, 30000); const atFail = await logOf(p);
  const enabled = await p.$eval('#btnStart', (b) => !b.disabled);
  await sleep(20000); const later = await logOf(p); const extra = later.slice(atFail.length).trim();
  const missing = [/device:/, /config:/, /dir\[en\] connecting \(translate/, /dir\[vi\] connecting \(realtime/].filter((re) => !re.test(atFail)).map(String);
  record(2, failed && !missing.length && enabled && !extra ? 'PASS' : 'FAIL', `failed=${failed} missing=${missing} enabled=${enabled} extra=${!!extra}`, later + '\n' + ev.errors.join('\n'));
  await ctx.close();
}
const STUB = `
export async function connectTranslation({ targetLanguage, engine, micStream }) {
  console.log('[stub] connectTranslation', targetLanguage, engine);
  const track = micStream.getAudioTracks()[0];
  return { pc: { connectionState: 'connected' }, dc: {}, sender: { replaceTrack: async () => {} },
    remoteTrack: Promise.resolve({ track, stream: micStream }), connected: Promise.resolve(), send: () => true, close() {} };
}`;
const stub = (ctx) => ctx.route('**/src/session.js', async (route) => {
  const real = await (await route.fetch()).text(); const cut = real.indexOf('export async function connectTranslation');
  if (cut < 0) throw new Error('connectTranslation not found');
  await route.fulfill({ status: 200, contentType: 'text/javascript', body: real.slice(0, cut) + STUB }); // real fetchJson/errorMessage kept
});
const btns = (p) => p.evaluate(() => { const s = (id) => { const b = document.getElementById(id); return { visible: b.offsetParent !== null, enabled: !b.disabled }; };
  return { en: s('pttEn'), vi: s('pttVi'), session: !!document.querySelector('#screen-session.active') }; });
async function test4() {
  const cA = await newCtx(), cB = await newCtx(); await stub(cA); await stub(cB);
  const A = await cA.newPage(), B = await cB.newPage(); const eA = instrument(A), eB = instrument(B);
  for (const p of [A, B]) { await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await openDebug(p); }
  await A.click('#langSeg button[data-lang="en"]'); await A.click('#btnHost');
  await A.waitForFunction(() => /^[A-Z2-9]{4}$/.test(bigCode.textContent.trim()), null, { timeout: 20000 }).catch(() => {});
  const code = (await A.$eval('#bigCode', (e) => e.textContent)).trim();
  if (!(await waitLog(A, /joined room/, 30000))) return record(4, 'BLOCKED', 'host did not join Daily', (await logOf(A)) + eA.errors.join('\n'));
  await B.click('#langSeg button[data-lang="en"]'); await B.fill('#codeInput', code); await B.click('#btnJoin');
  const sw = await waitLog(B, /language collision — guest switching to vi/, 40000);
  let aSt, b; const end = Date.now() + 20000;
  while (Date.now() < end) { aSt = await status(A); b = await btns(B); if (/^ready/.test(aSt) && b.vi.visible && b.vi.enabled && !b.en.visible) break; await sleep(500); }
  const a = await btns(A);
  const ok = a.session && b.session && sw && b.vi.visible && b.vi.enabled && !b.en.visible && /^ready/.test(aSt);
  record(4, ok ? 'PASS' : 'FAIL', `A=${JSON.stringify(a)} B=${JSON.stringify(b)} switch=${sw} Astatus=${aSt}`,
    `--A\n${await logOf(A)}\n--B\n${await logOf(B)}\n${[...eA.errors, ...eB.errors].join('\n')}`);
  // 5: Cancel only exists on the wait screen; otherwise close with unload handlers so pagehide's log is observable
  if (await A.isVisible('#btnCancel')) await A.click('#btnCancel'); else await A.close({ runBeforeUnload: true });
  await sleep(1500); const td = eA.console.find((m) => /teardown/.test(m)) || '';
  let left = false; const e2 = Date.now() + 20000; while (Date.now() < e2 && !(left = /partner left/.test(await status(B)))) await sleep(500);
  record(5, /teardown: (pagehide|cancel)/.test(td) ? 'PASS' : 'FAIL', `A: "${td}" B partner-left=${left}`);
  await B.close({ runBeforeUnload: true }); await cA.close(); await cB.close();
}
(async () => {
  const T = { 1: test1, 2: test2, 4: test4 };
  try { for (const n of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(T)) { try { await T[n](); } catch (e) { record(n, 'ERROR', e.message); } } }
  finally { await browser?.close(); console.log('SUMMARY\n' + R.join('\n')); }
})();
