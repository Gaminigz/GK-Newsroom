// Run: npm run 30da:test (or node --test src/lib/thirtyda-admin-signin.test.mjs)
// The admin sign-in limit (POST /30da/admin/api/signin): a try is counted before its body is read, so parallel requests
// that hold their bodies back can't all reach the code check; the global cap stops only IPs that already got a code
// wrong, so a flood can't lock the real admin out; a refused try writes no audit row; the per-IP map is pruned.
// A fake request stream and an in-memory audit: no database, no network. The code below is a test value, not a secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';

const CODE = 'test-only-30da-admin-code-not-real';
process.env.THIRTYDA_ADMIN_CODE = CODE;
const { handleThirtyDaAdmin, setAdminTestHooks, signinLimiter } = await import('./thirtyda-admin.mjs');

const HOST = 'ecom.ggmt.sg';
const rows = { thirtyda_audit: [], thirtyda_admin_sessions: [] };
setAdminTestHooks({
  db: { collection: (name) => ({ async insertOne(doc) { (rows[name] ??= []).push(doc); return { insertedId: doc._id }; } }) },
});
const audits = (action) => rows.thirtyda_audit.filter((r) => r.action === action);

/** One sign-in whose body arrives only when send() is called (a client holding it back) → { res, send }. */
function signin(code, ip) {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST', url: '/30da/admin/api/signin', socket: { remoteAddress: ip }, resume() {},
    headers: { host: HOST, 'content-type': 'application/json', origin: `https://${HOST}`, 'sec-fetch-site': 'same-origin' },
  });
  const res = { status: null, headers: {}, body: undefined };
  res.writeHead = (s, h = {}) => { res.status = s; res.headers = h; return res; };
  res.end = (b) => { res.body = b === undefined ? undefined : String(b); return res; };
  const done = handleThirtyDaAdmin(req, res, new URL(req.url, `https://${HOST}`)).then(() => res);
  const send = () => { req.emit('data', Buffer.from(JSON.stringify({ code }))); req.emit('end'); return done; };
  return { res, send };
}
const signinNow = (code, ip) => signin(code, ip).send();
const tally = (list) => list.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});

// The tests share the module's limit and run in order: each uses its own IPs (TEST-NET addresses).

test('200 parallel wrong codes from one IP, bodies held back: 5 reach the code check, the rest are refused at once', async () => {
  const calls = Array.from({ length: 200 }, (_, i) => signin(`guess-${i}`, '203.0.113.1'));
  // Refused before any body arrived; the 5 let through are still waiting for theirs.
  assert.deepEqual(tally(calls.map((c) => c.res)), { 429: 195, null: 5 });
  const answers = await Promise.all(calls.map((c) => c.send()));
  assert.deepEqual(tally(answers), { 401: 5, 429: 195 });
  assert.equal(audits('signin_failed').length, 5, 'one row per code checked');
  assert.equal(rows.thirtyda_audit.length, 5, 'no row for a refused try');
  assert.equal((await signinNow(CODE, '203.0.113.1')).status, 429, 'that IP waits out its window, right code or not');
  assert.equal(rows.thirtyda_audit.length, 5);
});

test('the right code while wrong ones from the same IP are still being read: signed in, the others still 401 (no 500)', async () => {
  const [w1, ok, w2] = [signin('nope-1', '203.0.113.2'), signin(CODE, '203.0.113.2'), signin('nope-2', '203.0.113.2')];
  const r = await ok.send();
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { ok: true, next: '/30da/admin/modules' });
  assert.match(r.headers['Set-Cookie'], /^thirtyda_admin=[a-f0-9]{64}; HttpOnly; Secure; SameSite=Strict;/);
  assert.equal((await w1.send()).status, 401);
  assert.equal((await w2.send()).status, 401);
});

test('a flood of wrong codes from several IPs: an IP that already failed is stopped, the real admin from a clean IP gets in', async () => {
  assert.equal((await signinNow('once-wrong', '203.0.113.3')).status, 401);
  // 6 more IPs, 10 held tries each: past 20 wrong codes in the window a fresh IP gets one try, not 5.
  const ips = [10, 11, 12, 13, 14, 15].map((n) => `198.51.100.${n}`);
  const calls = ips.flatMap((ip) => Array.from({ length: 10 }, (_, i) => ({ ip, ...signin(`flood-${i}`, ip) })));
  await Promise.all(calls.map((c) => c.send()));
  const checked = Object.fromEntries(ips.map((ip) => [ip, calls.filter((c) => c.ip === ip && c.res.status === 401).length]));
  assert.ok(Object.values(checked).every((n) => n >= 1 && n <= 5), JSON.stringify(checked));
  assert.deepEqual([checked[ips[4]], checked[ips[5]]], [1, 1], 'past the global cap: one try for a fresh IP');
  assert.equal(calls.filter((c) => c.res.status !== 401 && c.res.status !== 429).length, 0);
  // 203.0.113.3 got one code wrong: the global cap stops it now, even with the right code.
  assert.equal((await signinNow(CODE, '203.0.113.3')).status, 429);
  // The real admin from an IP with nothing in the window: in, and a session saved.
  const [sessions, signins] = [rows.thirtyda_admin_sessions.length, audits('signin').length];
  const r = await signinNow(CODE, '192.0.2.50');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { ok: true, next: '/30da/admin/modules' });
  assert.equal(rows.thirtyda_admin_sessions.length, sessions + 1);
  assert.equal(audits('signin').length, signins + 1);
  assert.ok(!rows.thirtyda_audit.some((x) => x.action === 'signin_blocked'), 'never a row for a refused try');
});

test('the limit itself: counted at once, the global cap only for IPs that failed, a right code taken back, the window', () => {
  const L = signinLimiter({ maxAttempts: 2, maxFailures: 3, windowMs: 1000, maxIps: 100 });
  assert.ok(L.reserve('a', 0) !== null);
  assert.ok(L.reserve('a', 1) !== null);
  assert.equal(L.reserve('a', 2), null, 'per IP: 2 in the window');
  assert.ok(L.reserve('b', 3) !== null); // 3 wrong codes in the window now
  assert.equal(L.reserve('b', 4), null, 'b already failed: the global cap stops it');
  const mark = L.reserve('c', 5);
  assert.ok(mark !== null, 'c is clean: it still gets its try');
  L.clear('c', mark); // c's code was right: it no longer counts
  assert.ok(L.reserve('c', 6) !== null, 'c starts clean');
  assert.equal(L.reserve('a', 999), null, 'still in the window');
  assert.equal(L.reserve('a', 999), null);
  assert.ok(L.reserve('a', 1001) !== null, 'a window after its tries (the refused ones never counted): a may try again');
});

test('the per-IP map is pruned: IPs with nothing in the window go, and it never holds more than maxIps', () => {
  const L = signinLimiter({ maxAttempts: 5, maxFailures: 1e6, windowMs: 1000, maxIps: 50 });
  for (let i = 0; i < 40; i++) L.reserve(`10.0.0.${i}`, 0);
  assert.equal(L.size(), 40);
  L.reserve('10.0.1.1', 1000); // a window later: the 40 old IPs are swept
  assert.equal(L.size(), 1);
  for (let i = 0; i < 500; i++) L.reserve(`10.0.2.${i}`, 1001);
  assert.equal(L.size(), 50, 'capped');
  // The least recently seen go first: a blocked IP that keeps trying stays blocked.
  for (let i = 0; i < 5; i++) L.reserve('blocked', 1002);
  for (let i = 0; i < 200; i++) { assert.equal(L.reserve('blocked', 1003), null); L.reserve(`10.0.3.${i}`, 1003); }
  assert.equal(L.size(), 50);
});

test('a short admin code: one warning at start, never the code; sign-in still works with it', () => {
  const script = `
    const { handleThirtyDaAdmin, setAdminTestHooks } = await import(${JSON.stringify(new URL('./thirtyda-admin.mjs', import.meta.url).href)});
    setAdminTestHooks({ db: { collection: () => ({ insertOne: async () => ({}) }) } });
    const req = { method: 'POST', url: '/30da/admin/api/signin', socket: { remoteAddress: '203.0.113.9' }, resume() {},
      headers: { host: 'a.test', 'content-type': 'application/json' },
      on(ev, fn) { if (ev === 'data') fn(Buffer.from(JSON.stringify({ code: process.env.THIRTYDA_ADMIN_CODE }))); if (ev === 'end') setImmediate(fn); } };
    const res = { writeHead(s) { res.status = s; }, end() {} };
    await handleThirtyDaAdmin(req, res, new URL(req.url, 'https://a.test'));
    console.log('status', res.status);
    process.exit(0);`;
  const run = (code) => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, THIRTYDA_ADMIN_CODE: code }, encoding: 'utf8', timeout: 60_000,
  });
  const short = 'qz7-shortcode';
  const out = run(short);
  assert.match(out.stdout, /status 200/, 'a short code still signs in');
  assert.equal(out.stderr.match(/THIRTYDA_ADMIN_CODE is short/g)?.length, 1, 'warned once');
  assert.ok(!out.stderr.includes(short) && !out.stdout.includes(short), 'the code is never printed');
  const long = run(CODE);
  assert.match(long.stdout, /status 200/);
  assert.ok(!long.stderr.includes('is short'), 'a long code: no warning');
});
