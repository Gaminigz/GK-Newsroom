import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { initNewsFeed, seedNewsSources, saveNewsSource, saveNewsMeta, makeNewsClient, newsAuth, newsAdminView,
  newsAdminAction, newsRequest, classifyNews, normalizeFacebookPost, facebookBatch, readFacebookPage, storeNewsPost, syncNewsSource, listNewsItems,
  inspectMetaToken, newsPageConfig, clearNewsPageTokens, syncNewsDue, decideNewsRun, handleNewsFeed } from './hub-news-feed.mjs';
import { clearSettingsCache, readFields, FIELD_SETTINGS } from './thirtyda-settings.mjs';
import { newsFeedPill, newsTokenLine, newsErrorText } from '../thirtyda-admin/news-feed.js';
import { syncNewsFeed } from '../../docs/examples/news-feed-consumer.mjs';

// No test may reach Meta or any other host: every Graph call goes through an injected fetchImpl.
globalThis.fetch = async () => { throw new Error('Network is disabled in these tests.'); };

// Database double keeps transactions serialized and rolls back failures. HTTP provider responses are fixtures.
function database() {
  const maps = new Map(); let tail = Promise.resolve();
  const matches = (doc, q) => Object.entries(q).every(([k, v]) => k === '$or' ? v.some(x => matches(doc, x)) :
    v && typeof v === 'object' && !(v instanceof Date) ? Object.entries(v).every(([op, n]) => ({
      $gt: () => doc[k] > n, $lte: () => doc[k] <= n, $type: () => typeof doc[k] === n, $exists: () => (k in doc) === n,
      $ne: () => doc[k] !== n, $in: () => n.includes(doc[k]),
    }[op]?.() ?? false)) : Array.isArray(doc[k]) ? doc[k].includes(v) : doc[k] === v);
  const apply = (row, update, inserted) => {
    Object.assign(row, structuredClone(update.$set || {}));
    if (inserted) Object.assign(row, structuredClone(update.$setOnInsert || {}));
    for (const [k, v] of Object.entries(update.$inc || {})) row[k] = (row[k] || 0) + v;
    for (const k of Object.keys(update.$unset || {})) delete row[k];
  };
  const db = { maps, client: { withSession: async f => f({ withTransaction: fn => {
    const run = tail.then(async () => { const backup = structuredClone(maps); try { return await fn(); } catch (e) { maps.clear(); for (const [k, v] of backup) maps.set(k, v); throw e; } });
    tail = run.catch(() => {}); return run;
  } }) }, collection(name) {
    if (!maps.has(name)) maps.set(name, new Map());
    const rows = () => maps.get(name);
    const update = async (q, u, options = {}) => {
      let row = [...rows().values()].find(d => matches(d, q)); const inserted = !row;
      if (!row && options.upsert) { row = { _id: q._id }; rows().set(row._id, row); }
      if (!row) return null;
      apply(row, u, inserted); return structuredClone(row);
    };
    return {
      createIndex: async () => {},
      findOne: async q => structuredClone([...rows().values()].find(d => matches(d, q)) || null),
      updateOne: update, findOneAndUpdate: update,
      async updateMany(q, u) { for (const row of rows().values()) if (matches(row, q)) apply(row, u, false); },
      async replaceOne(q, doc) { rows().set(q._id, structuredClone(doc)); },
      async insertOne(doc) { const id = doc._id || crypto.randomUUID(); if (rows().has(id)) throw Object.assign(new Error('duplicate'), { code: 11000 }); rows().set(id, { ...structuredClone(doc), _id: id }); },
      countDocuments: async q => [...rows().values()].filter(d => matches(d, q)).length,
      find(q, options = {}) { let data = [...rows().values()].filter(d => matches(d, q)).map(d => structuredClone(d));
        const cursor = { sort(sort) { data.sort((a, b) => { for (const [k, dir] of Object.entries(sort)) { if (a[k] < b[k]) return -dir; if (a[k] > b[k]) return dir; } return 0; }); return cursor; },
          limit(n) { data = data.slice(0, n); return cursor; }, async toArray() { return data.map(row => { for (const [k, v] of Object.entries(options.projection || {})) if (!v) delete row[k]; return row; }); } };
        return cursor;
      },
    };
  } };
  return db;
}
const source = { _id: 'test-page', name: 'Example Organisation', page_id: '12345', interval_minutes: 15, enabled: true };
const post = { id: '12345_67890', created_time: '2026-11-21T01:00:00Z', updated_time: '2026-11-21T01:00:00Z',
  message: 'Startup grants and hackathon expo: registration deadline soon.', permalink_url: 'https://www.facebook.com/example/posts/67890' };
const config = { accessToken: 'secret-test-token', version: 'v27.0' };
const APP = '1080305131671358';
// Meta double: answers by URL path ([regex, body | (url, options) => body, status]); every call is kept in .calls.
function meta(...routes) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    for (const [re, answer, status = 200] of routes) if (re.test(url.pathname)) {
      const body = typeof answer === 'function' ? await answer(url, options) : answer;
      return new Response(JSON.stringify(body), { status: body?.error ? status === 200 ? 400 : status : status });
    }
    return new Response(JSON.stringify({ error: { code: 803, message: 'unknown path' } }), { status: 404 });
  };
  return Object.assign(fetchImpl, { calls });
}
const debug = (data = {}) => [/\/debug_token$/, { data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0, data_access_expires_at: 0, ...data } }];
const metaOk = meta(debug());
const at = (s) => Math.floor(s / 1000);
async function fixture(fn) {
  const old = process.env.THIRTYDA_SECRET_KEY;
  process.env.THIRTYDA_SECRET_KEY = crypto.randomBytes(32).toString('hex'); clearSettingsCache(); clearNewsPageTokens();
  try { const d = database(); await initNewsFeed(d); return await fn(d); }
  finally { if (old === undefined) delete process.env.THIRTYDA_SECRET_KEY; else process.env.THIRTYDA_SECRET_KEY = old; clearSettingsCache(); }
}

test('topics support English and Khmer, without inventing dates or funding', () => {
  assert.deepEqual(classifyNews(post.message), ['expo', 'startup_funding', 'hackathon', 'event']);
  assert.deepEqual(classifyNews('ពិព័រណ៍ វិនិយោគ សិក្ខាសាលា'), ['expo', 'government_investment', 'event']);
  const item = normalizeFacebookPost(post, source);
  assert.equal(item.deadline, null); assert.equal(item.event_start, null); assert.equal(item.funding, null);
  assert.equal(normalizeFacebookPost({ ...post, id: '99999_67890' }, source), null);
  assert.equal(normalizeFacebookPost({ ...post, created_time: 'invalid' }, source), null);
  assert.equal(normalizeFacebookPost({ ...post, permalink_url: 'javascript:alert(1)', full_picture: 'https://evil.example/photo' }, source).image_url, null);
});
test('only graph.facebook.com is requested, token stays in header, provider paging URL is not followed', async () => {
  let seen;
  const result = await facebookBatch(config, source, '', async (url, options) => {
    seen = [url, options]; return new Response(JSON.stringify({ data: [post], paging: { next: 'https://evil.example/steal', cursors: { after: 'safe-cursor' } } }));
  });
  assert.equal(seen[0].origin, 'https://graph.facebook.com'); assert.ok(!seen[0].href.includes(config.accessToken));
  assert.equal(seen[1].headers.Authorization, 'Bearer ' + config.accessToken); assert.equal(seen[1].redirect, 'error');
  assert.equal(result.after, 'safe-cursor');
});
test('Meta errors are classified and cannot leak its token-containing error text', async () => {
  for (const [code, expected] of [[190, 'token_expired'], [10, 'permission_required'], [200, 'permission_required'], [4, 'rate_limited']]) {
    await assert.rejects(facebookBatch(config, source, '', async () => new Response(JSON.stringify({ error: { code, message: config.accessToken } }), { status: 400 })), e => e.code === expected && !e.message.includes(config.accessToken));
  }
});
test('Page information uses a GET and fixed public fields; unrequested provider credentials are discarded', async () => {
  const result = await readFacebookPage(config, '12345', async (url, options) => {
    assert.equal(url.pathname, '/v27.0/12345'); assert.equal(options.method, 'GET');
    assert.ok(!url.searchParams.get('fields').includes('access_token'));
    return new Response(JSON.stringify({ id: '12345', name: 'Ministry example', category: 'Government', access_token: 'never-return-this' }));
  });
  assert.equal(result.name, 'Ministry example'); assert.ok(!('access_token' in result));
});
test('separate Facebook Pages API is read only, requires a reader key and does not bypass missing Meta setup', () => fixture(async d => {
  const { token } = await makeNewsClient(d, 'page-reader', { name: 'Page reader' });
  const url = new URL('https://hub.example/30da/hub/facebook-pages/pages/12345');
  const headers = { authorization: 'Bearer ' + token };
  await assert.rejects(newsRequest(d, { method: 'GET', headers: {} }, url), { status: 401 });
  await assert.rejects(newsRequest(d, { method: 'POST', headers }, url), { status: 405 });
  await assert.rejects(newsRequest(d, { method: 'DELETE', headers }, url), { status: 405 });
  await assert.rejects(newsRequest(d, { method: 'GET', headers }, url), { status: 503 });
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken }, { fetchImpl: metaOk });
  const page = await newsRequest(d, { method: 'GET', headers }, url, { fetchImpl: async () => new Response(JSON.stringify({ id: '12345', name: 'Institute example' })) });
  assert.equal(page.data.name, 'Institute example');
  const posts = await newsRequest(d, { method: 'GET', headers }, new URL(url.href + '/posts'), { fetchImpl: async () => new Response(JSON.stringify({ data: [post] })) });
  assert.equal(posts.data[0].provider_id, post.id); assert.equal(posts.data[0].source_id, 'facebook-12345');
  assert.ok(!JSON.stringify(posts).includes(config.accessToken));
}));
test('unverified seed organisations stay paused and a seed retry preserves configuration', () => fixture(async d => {
  await seedNewsSources(d);
  const initial = await newsAdminView(d);
  assert.ok(initial.sources.length >= 20); assert.ok(initial.sources.every(s => !s.page_id && !s.enabled));
  await saveNewsSource(d, 'cadt', { name: 'CADT confirmed', page_id: '123456', enabled: true });
  await seedNewsSources(d);
  assert.equal((await newsAdminView(d)).sources.find(s => s.id === 'cadt').page_id, '123456');
}));
test('client keys are hashed, rotated, revoked, scoped and excluded from status', () => fixture(async d => {
  const first = await makeNewsClient(d, 'calendar', { name: 'Calendar' });
  assert.equal((await newsAuth(d, first.token))._id, 'calendar');
  await assert.rejects(newsAuth(d, first.token, true), { status: 403 });
  const worker = await makeNewsClient(d, 'collector', { name: 'Collector', role: 'worker' });
  assert.equal((await newsAuth(d, worker.token, true)).role, 'worker');
  const next = await makeNewsClient(d, 'calendar', { name: 'Calendar' });
  await assert.rejects(newsAuth(d, first.token), { status: 401 });
  const view = await newsAdminView(d);
  assert.ok(!JSON.stringify(view).includes(next.token)); assert.ok(!JSON.stringify(view).includes('"hash"'));
  await newsAdminAction(d, 'DELETE', '/clients/calendar', {});
  await assert.rejects(newsAuth(d, next.token), { status: 401 });
}));
test('post replay is idempotent, changed posts advance cursor, off-topic edits remain in the change stream', () => fixture(async d => {
  const item = normalizeFacebookPost(post, source);
  assert.equal(await storeNewsPost(d, item), true); assert.equal(await storeNewsPost(d, item), false);
  const first = await listNewsItems(d, new URLSearchParams('after=0&limit=1'));
  assert.equal(first.data.length, 1);
  await storeNewsPost(d, normalizeFacebookPost({ ...post, message: 'An unrelated revised announcement.' }, source));
  const next = await listNewsItems(d, new URLSearchParams('after=' + first.next_after));
  assert.equal(next.data.length, 1); assert.equal(next.data[0].id, item.id); assert.equal(next.data[0].relevant, false);
  assert.equal((await listNewsItems(d, new URLSearchParams('relevant=true'))).data.length, 0);
  assert.equal((await newsAdminView(d)).count, 1);
}));
test('concurrent posts publish in cursor order and stable pagination never skips entries', () => fixture(async d => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => storeNewsPost(d, normalizeFacebookPost({ ...post, id: `12345_${70000 + i}` }, source))));
  const seen = new Set(); let after = '0';
  for (;;) { const result = await listNewsItems(d, new URLSearchParams({ after, limit: '3' })); result.data.forEach(i => seen.add(i.id)); after = result.next_after; if (!result.has_more) break; }
  assert.equal(seen.size, 20);
  await assert.rejects(listNewsItems(d, new URLSearchParams('after=-1')), { status: 422 });
  await assert.rejects(listNewsItems(d, new URLSearchParams('limit=101')), { status: 422 });
}));
test('successful collection is recorded and secrets never enter status or logs', () => fixture(async d => {
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken }, { fetchImpl: metaOk });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: true });
  const result = await syncNewsSource(d, source._id, { fetchImpl: async () => new Response(JSON.stringify({ data: [post] })) });
  assert.equal(result.changed, 1);
  const view = await newsAdminView(d);
  assert.equal(view.sources[0].status, 'working'); assert.equal(view.logs[0].ok, true);
  assert.ok(!JSON.stringify(view).includes(config.accessToken));
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: 'replacement-token' }, { fetchImpl: metaOk });
  assert.equal((await newsAdminView(d)).sources[0].status, 'untested');
}));
test('permission denial records failure; missing token and paused sources cannot be collected', () => fixture(async d => {
  await assert.rejects(syncNewsSource(d, 'missing'), { code: 'setup_required' });
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken }, { fetchImpl: metaOk });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: false });
  const fetchImpl = async () => new Response(JSON.stringify({ error: { code: 10, message: config.accessToken } }), { status: 400 });
  await assert.rejects(syncNewsSource(d, source._id, { fetchImpl }), { code: 'source_busy_or_off' });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: true });
  await assert.rejects(syncNewsSource(d, source._id, { fetchImpl }), { code: 'permission_required' });
  const view = await newsAdminView(d);
  assert.equal(view.sources[0].status, 'needs_access'); assert.equal(view.logs[0].error, 'permission_required'); assert.equal(view.count, 0);
  assert.equal(view.status, 'needs_access'); assert.deepEqual(newsFeedPill(view), { pill: 'warn', text: 'Page access refused' });
}));
test('reader cannot start collection; successful app reads count as usage', () => fixture(async d => {
  const { token } = await makeNewsClient(d, 'calendar', { name: 'Calendar' });
  const headers = { authorization: 'Bearer ' + token };
  const result = await newsRequest(d, { method: 'GET', headers }, new URL('https://hub.example/30da/hub/news-feed/items'));
  assert.deepEqual(result.data, []);
  await assert.rejects(newsRequest(d, { method: 'POST', headers }, new URL('https://hub.example/30da/hub/news-feed/sync')), { status: 403 });
  assert.equal((await newsAdminView(d)).clients[0].calls, 1);
}));

test('calendar adapter commits checkpoint only after durable item processing and safely retries', async () => {
  let checkpoint = '0', failOnce = true; const seen = [];
  const options = { token: 'test-reader', loadCheckpoint: async () => checkpoint, saveCheckpoint: async n => { checkpoint = n; },
    upsertAnnouncement: async item => { seen.push(item.id); if (failOnce) { failOnce = false; throw new Error('Calendar database unavailable'); } },
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'facebook:12345_67890', change: 5 }], next_after: '5', has_more: false })) };
  await assert.rejects(syncNewsFeed(options), /Calendar database unavailable/); assert.equal(checkpoint, '0');
  assert.equal((await syncNewsFeed(options)).after, '5'); assert.equal(checkpoint, '5'); assert.equal(seen.length, 2);
});
test('News Feed admin routes require a session, same origin and JSON; audit excludes new reader key', () => fixture(async d => {
  const { handleThirtyDaAdmin, setAdminTestHooks } = await import('./thirtyda-admin.mjs');
  const session = 'f'.repeat(64), origin = 'https://ecom.ggmt.sg';
  await d.collection('thirtyda_admin_sessions').insertOne({ _id: session, expires: new Date(Date.now() + 600000) });
  setAdminTestHooks({ db: d });
  const request = async (method, headers, body = {}) => {
    const path = '/30da/admin/api/connections/news-feed/clients/test-calendar';
    const req = { method, headers: { host: 'ecom.ggmt.sg', ...headers }, resume() {}, on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify(body))); if (event === 'end') setImmediate(fn); } };
    const res = { writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); } };
    await handleThirtyDaAdmin(req, res, new URL(path, origin)); return res;
  };
  const headers = { cookie: 'thirtyda_admin=' + session, origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  try {
    assert.equal((await request('POST', { ...headers, cookie: '' }, { name: 'Calendar' })).status, 401);
    assert.equal((await request('POST', { ...headers, origin: 'https://evil.example' }, { name: 'Calendar' })).status, 403);
    assert.equal((await request('POST', { ...headers, 'content-type': 'text/plain' }, { name: 'Calendar' })).status, 415);
    const result = await request('POST', headers, { name: 'Calendar' });
    assert.equal(result.status, 200); assert.match(result.body.token, /^gkfeed_test-calendar\./);
    const audit = await d.collection('thirtyda_audit').find({}).toArray();
    assert.ok(!JSON.stringify(audit).includes(result.body.token));
    assert.ok(!JSON.stringify(result.body.view).includes(result.body.token));
  } finally { setAdminTestHooks(); }
}));

// ---------- token lifecycle, failure policy and the collector's exit ----------
const SECRET = 'a'.repeat(32);
const NOW = new Date('2026-12-15T08:00:00Z');
const feed = (url) => /\/feed$/.test(url.pathname);
const rejected = (subcode = 463) => ({ error: { code: 190, error_subcode: subcode, type: 'OAuthException', message: 'Error validating access token: ' + config.accessToken } });
async function sources(d, ...pages) {
  for (const [i, page] of pages.entries()) await saveNewsSource(d, `src-${i + 1}`, { name: `Source ${i + 1}`, page_id: page, enabled: true });
}
const row = (d, id) => d.maps.get('gk_feed_sources').get(id);

test('saving refuses invalid, wrong-app and short-lived tokens, or when Meta cannot be reached, and saves nothing', () => fixture(async d => {
  const save = (fetchImpl, extra = {}) => saveNewsMeta(d, { appId: APP, accessToken: config.accessToken, ...extra }, { fetchImpl, now: NOW });
  const invalid = meta([/\/debug_token$/, { data: { is_valid: false, app_id: APP, type: 'USER', expires_at: at(NOW - 1000), error: { code: 190, subcode: 463, message: 'expired' } } }]);
  await assert.rejects(save(invalid), e => e.status === 422 && e.code === 'token_invalid' && /expired/.test(e.message) && !e.message.includes(config.accessToken));
  // The token checks itself (no app secret): it is sent in the Authorization header, never with a secret.
  const { url, options } = invalid.calls[0];
  assert.equal(url.origin + url.pathname, 'https://graph.facebook.com/v27.0/debug_token'); assert.equal(url.searchParams.get('input_token'), config.accessToken);
  assert.equal(options.headers.Authorization, 'Bearer ' + config.accessToken); assert.equal(url.searchParams.get('appsecret_proof'), null);
  await assert.rejects(save(meta([/\/debug_token$/, rejected(467), 400])), { status: 422, code: 'token_invalid' });
  await assert.rejects(save(meta(debug({ app_id: '145634995501895' }))), e => e.code === 'token_wrong_app' && /145634995501895/.test(e.message));
  const explorer = meta(debug({ type: 'USER', expires_at: at(NOW.getTime() + 3600000) }));
  await assert.rejects(save(explorer), e => e.status === 422 && e.code === 'token_short_lived' && /2026-12-15 09:00 UTC/.test(e.message)
    && /system user token/.test(e.message) && /app secret/.test(e.message));
  assert.equal(explorer.calls.length, 1, 'no app secret, so no exchange is tried');
  await assert.rejects(save(async () => { throw new TypeError('fetch failed'); }), { status: 502, code: 'meta_unreachable' });
  await assert.rejects(save(meta([/\/debug_token$/, '<html>', 503])), { status: 502, code: 'meta_unreachable' });
  // With an app secret, the app token asks; Meta refusing that pair is the secret's fault, not the token's.
  await assert.rejects(save(meta([/\/debug_token$/, rejected(), 400]), { appSecret: SECRET }), e => e.code === 'app_secret_invalid' && !e.message.includes(SECRET));
  assert.equal(await readFields(d, 'newsfeed_meta'), null);
  assert.equal((await newsAdminView(d)).meta.set, false);
}));

test('a short-lived user token is extended with the app secret; its type and expiry are saved in plain view, never the token', () => fixture(async d => {
  const short = 'EAAshortlivedexplorertoken0001', long = 'EAAlonglivedusertoken000000002';
  const exchange = meta([/\/debug_token$/, (url) => ({ data: { is_valid: true, app_id: APP, type: 'USER',
    expires_at: at(NOW.getTime() + (url.searchParams.get('input_token') === long ? 60 : 0.05) * 86400000) } })],
  [/\/oauth\/access_token$/, { access_token: long, token_type: 'bearer', expires_in: 5183944 }]);
  const result = await saveNewsMeta(d, { appId: APP, accessToken: short, appSecret: SECRET }, { fetchImpl: exchange, now: NOW });
  assert.deepEqual(result, { ok: true, replaced: true, extended: true });
  const [check, swap, recheck] = exchange.calls;
  assert.equal(check.options.headers.Authorization, `Bearer ${APP}|${SECRET}`);
  assert.equal(swap.url.pathname, '/v27.0/oauth/access_token'); assert.equal(swap.url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(swap.url.searchParams.get('client_id'), APP); assert.equal(swap.url.searchParams.get('fb_exchange_token'), short);
  assert.equal(recheck.url.searchParams.get('input_token'), long);
  const saved = await readFields(d, 'newsfeed_meta');
  assert.equal(saved.accessToken, long);
  assert.deepEqual([saved.tokenType, saved.tokenExpiresAt, saved.tokenAppId, saved.tokenCheckedAt], ['USER', '2027-02-13T08:00:00.000Z', APP, NOW.toISOString()]);
  for (const f of ['tokenType', 'tokenExpiresAt', 'tokenAppId', 'tokenCheckedAt']) assert.ok(!FIELD_SETTINGS.newsfeed_meta[f].secret, f + ' is not secret');
  const view = await newsAdminView(d);
  assert.equal(view.meta.fields.tokenType, 'USER'); assert.equal(view.meta.fields.tokenExpiresAt, '2027-02-13T08:00:00.000Z');
  assert.deepEqual(Object.keys(view.meta.masks).sort(), ['accessToken', 'appSecret']);
  for (const secret of [short, long, SECRET]) assert.ok(!JSON.stringify(view).includes(secret));
  // A system user token: never expires, no exchange. A version-only change asks Meta nothing and keeps the check.
  const system = meta(debug());
  await saveNewsMeta(d, { appId: APP, accessToken: 'EAAsystemusertoken000000000003' }, { fetchImpl: system, now: NOW });
  assert.equal(system.calls.length, 1); assert.equal((await readFields(d, 'newsfeed_meta')).tokenExpiresAt, 'never');
  const none = meta();
  assert.deepEqual(await saveNewsMeta(d, { version: 'v26.0' }, { fetchImpl: none, now: NOW }), { ok: true, replaced: false, extended: false });
  assert.equal(none.calls.length, 0); assert.equal((await readFields(d, 'newsfeed_meta')).tokenType, 'SYSTEM_USER');
  // appSecret null removes the saved secret; a different App ID never inherits it.
  await saveNewsMeta(d, { appSecret: SECRET }, { fetchImpl: system, now: NOW });
  assert.equal((await readFields(d, 'newsfeed_meta')).appSecret, SECRET);
  await saveNewsMeta(d, { appSecret: null }, { fetchImpl: system, now: NOW });
  assert.equal((await readFields(d, 'newsfeed_meta')).appSecret, '');
  await saveNewsMeta(d, { appSecret: SECRET }, { fetchImpl: system, now: NOW });
  await saveNewsMeta(d, { appId: '2308149443337653', accessToken: 'EAAothertoken0000000000000004' }, { fetchImpl: meta(debug({ app_id: '2308149443337653' })), now: NOW });
  assert.equal((await readFields(d, 'newsfeed_meta')).appSecret, '');
}));

test('a Page token is derived per Page, used with its own appsecret_proof, cached in memory only, else the saved token reads', async () => {
  clearNewsPageTokens();
  const system = { ...config, accessToken: 'EAAsystemusertoken000000000005', appSecret: SECRET, tokenType: 'SYSTEM_USER' };
  const pageToken = 'EAApagetoken12345000000000006';
  const fetchImpl = meta([/^\/v27\.0\/12345$/, { id: '12345', access_token: pageToken }], [/^\/v27\.0\/67890$/, { error: { code: 100, error_subcode: 33 } }],
    [/\/feed$/, { data: [] }]);
  const page = await newsPageConfig(system, '12345', fetchImpl);
  assert.equal(page.accessToken, pageToken);
  assert.equal(fetchImpl.calls[0].url.searchParams.get('fields'), 'access_token');
  await facebookBatch(page, source, '', fetchImpl);
  const read = fetchImpl.calls.at(-1);
  assert.equal(read.options.headers.Authorization, 'Bearer ' + pageToken);
  assert.equal(read.url.searchParams.get('appsecret_proof'), crypto.createHmac('sha256', SECRET).update(pageToken).digest('hex'));
  assert.equal((await newsPageConfig(system, '12345', fetchImpl)).accessToken, pageToken); assert.equal(fetchImpl.calls.length, 2, 'cached');
  // Not a Page this token manages: the saved token reads, and Meta's answer is remembered.
  assert.equal((await newsPageConfig(system, '67890', fetchImpl)).accessToken, system.accessToken);
  await newsPageConfig(system, '67890', fetchImpl); assert.equal(fetchImpl.calls.length, 3);
  // A saved Page token is used as it is. Meta not reached, busy or rejecting the token: the lookup fails (never a fallback read) and is not remembered.
  const none = meta();
  assert.equal((await newsPageConfig({ ...system, tokenType: 'PAGE' }, '12345', none)).accessToken, system.accessToken); assert.equal(none.calls.length, 0);
  let tries = 0; const down = async () => { tries++; throw new TypeError('fetch failed'); };
  const other = { ...system, accessToken: 'EAAothertoken0000000000000007' };
  await assert.rejects(newsPageConfig(other, '12345', down)); await assert.rejects(newsPageConfig(other, '12345', down)); assert.equal(tries, 2);
  for (const [answer, code] of [[{ error: { code: 4 } }, 'rate_limited'], [{ error: { code: 80001 } }, 'rate_limited'], [{ error: { code: 2 } }, 'provider_error'], [{ error: { code: 190, error_subcode: 463 } }, 'token_expired']]) {
    const busy = meta([/^\/v27\.0\/12345$/, answer, 400]);
    await assert.rejects(newsPageConfig(other, '12345', busy), { code }); await assert.rejects(newsPageConfig(other, '12345', busy), { code });
    assert.equal(busy.calls.length, 2, 'not remembered');
  }
  clearNewsPageTokens();
});

test('collection reads with the derived Page token and never stores it', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '12345');
  const pageToken = 'EAApagetoken12345000000000008';
  const fetchImpl = meta([/^\/v27\.0\/12345$/, { id: '12345', access_token: pageToken }], [/\/feed$/, (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + pageToken); return { data: [post] }; }]);
  assert.equal((await syncNewsSource(d, 'src-1', { fetchImpl, now: NOW })).changed, 1);
  assert.ok(![...d.maps.values()].some(m => JSON.stringify([...m.values()]).includes(pageToken)));
}));

test('a rejected token parks every Page source once: needs_reauth, one alert, the loop stops, later runs stay quiet', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '11111', '22222', '33333');
  const fetchImpl = meta([/\/feed$/, rejected(463), 400], [/^\/v27\.0\/\d+$/, rejected(463), 400]);
  const first = await syncNewsDue(d, { fetchImpl, now: NOW });
  assert.deepEqual(first.results, [{ source_id: 'src-1', ok: false, error: 'token_expired', subcode: 463, alert: true }]);
  assert.equal(fetchImpl.calls.length, 1, 'one Page: its token lookup is rejected; no feed read, the others are not asked');
  for (const id of ['src-1', 'src-2', 'src-3']) {
    const s = row(d, id);
    assert.equal(s.status, 'needs_reauth'); assert.equal(s.last_error, 'token_expired'); assert.ok(s.next_poll_at > new Date('9999-01-01'));
    assert.deepEqual(s.last_error_detail, { code: 190, subcode: 463, type: 'OAuthException' }); assert.ok(!('lease' in s));
  }
  const log = [...d.maps.get('gk_feed_logs').values()].at(-1);
  assert.deepEqual(log.detail, { code: 190, subcode: 463, type: 'OAuthException' });
  assert.ok(!JSON.stringify([...d.maps.get('gk_feed_logs').values()]).includes(config.accessToken));
  const run = decideNewsRun({ result: first });
  assert.equal(run.exitCode, 1); assert.ok(run.lines.includes('src-1 token_expired 463 (alert)'));
  const view = await newsAdminView(d);
  assert.equal(view.status, 'needs_reauth');
  assert.deepEqual(newsFeedPill(view), { pill: 'warn', text: 'Needs new token' });
  // A day later nothing is due: no Graph call, exit 0. Collect now on a parked source fails again without a new alert.
  const later = await syncNewsDue(d, { fetchImpl, now: new Date(NOW.getTime() + 86400000) });
  assert.deepEqual(later.results, []); assert.equal(decideNewsRun({ result: later }).exitCode, 0); assert.equal(fetchImpl.calls.length, 1);
  await assert.rejects(syncNewsSource(d, 'src-2', { fetchImpl, now: NOW }), e => e.code === 'token_expired' && e.alert === false);
  // A new token resumes every source.
  await saveNewsMeta(d, { appId: APP, accessToken: 'EAAnewsystemusertoken00000009' }, { fetchImpl: metaOk, now: NOW });
  for (const id of ['src-1', 'src-2', 'src-3']) assert.deepEqual([row(d, id).status, row(d, id).failures, +row(d, id).next_poll_at], ['untested', 0, 0]);
}));

test('a Page permission refusal parks only that source; transient errors back off from 15 minutes, doubling to a day', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '11111', '22222');
  const refused = meta([/^\/v27\.0\/11111\/feed$/, { error: { code: 10 } }, 403], [/\/feed$/, { data: [] }], [/^\/v27\.0\/\d+$/, { id: 'x' }]);
  const run = await syncNewsDue(d, { fetchImpl: refused, now: NOW });
  assert.deepEqual(run.results.map(r => [r.source_id, r.ok, r.error, r.alert]), [['src-1', false, 'permission_required', true], ['src-2', true, undefined, undefined]]);
  assert.equal(row(d, 'src-1').status, 'needs_access'); assert.equal(row(d, 'src-2').status, 'working');
  const busy = meta([/\/feed$/, { error: { code: 80001 } }, 400], [/^\/v27\.0\/\d+$/, { id: 'x' }]);
  const waits = [];
  for (let n = 0, now = NOW; n < 9; n++) {
    await assert.rejects(syncNewsSource(d, 'src-2', { fetchImpl: busy, now }), e => e.code === 'rate_limited' && !e.alert);
    const s = row(d, 'src-2');
    waits.push((s.next_poll_at - now) / 60000); now = s.next_poll_at;
    assert.equal(s.status, 'error'); assert.equal(s.failures, n + 1);
  }
  assert.deepEqual(waits, [15, 30, 60, 120, 240, 480, 960, 1440, 1440]);
  assert.equal(decideNewsRun({ result: { results: [{ source_id: 'src-2', ok: false, error: 'rate_limited' }] } }).exitCode, 0);
  await syncNewsSource(d, 'src-2', { fetchImpl: refused, now: NOW });
  assert.deepEqual([row(d, 'src-2').status, row(d, 'src-2').failures, row(d, 'src-2').last_error_detail], ['working', 0, null]);
}));

test('missing or unreadable Meta settings are recorded on due sources with one alert, and clear once readable', () => fixture(async d => {
  await sources(d, '11111');
  const first = await syncNewsDue(d, { now: NOW });
  assert.deepEqual(first.results, [{ source_id: 'src-1', ok: false, error: 'setup_required', alert: true }]);
  assert.deepEqual([row(d, 'src-1').status, row(d, 'src-1').last_error], ['setup_required', 'setup_required']); assert.ok(row(d, 'src-1').next_poll_at > NOW);
  assert.equal([...d.maps.get('gk_feed_logs').values()].at(-1).error, 'setup_required');
  assert.equal(decideNewsRun({ result: first }).exitCode, 1);
  assert.deepEqual((await syncNewsDue(d, { now: NOW })).results, []);
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  const feedOk = meta([/\/feed$/, { data: [post] }], [/^\/v27\.0\/\d+$/, { id: 'x' }]);
  const key = process.env.THIRTYDA_SECRET_KEY;
  // The collector runs with another key: saved, but it cannot open the box.
  process.env.THIRTYDA_SECRET_KEY = crypto.randomBytes(32).toString('hex'); clearSettingsCache();
  const locked = await syncNewsDue(d, { fetchImpl: feedOk, now: NOW });
  assert.deepEqual(locked.results, [{ source_id: 'src-1', ok: false, error: 'meta_unreadable', alert: true }]);
  assert.equal(row(d, 'src-1').status, 'meta_unreadable'); assert.equal(feedOk.calls.length, 0);
  assert.deepEqual((await syncNewsDue(d, { fetchImpl: feedOk, now: NOW })).results, []);
  process.env.THIRTYDA_SECRET_KEY = key; clearSettingsCache();
  const back = await syncNewsDue(d, { fetchImpl: feedOk, now: NOW });
  assert.deepEqual(back.results.map(r => [r.source_id, r.ok]), [['src-1', true]]); assert.equal(row(d, 'src-1').status, 'working');
}));

test('a save during an in-flight run drops that run\'s failure, so the fresh reset survives', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '11111', '22222');
  let release, started;
  const gate = new Promise(r => { release = r; }), inFlight = new Promise(r => { started = r; });
  const fetchImpl = meta([/\/feed$/, async () => { started(); await gate; return rejected(463); }, 400], [/^\/v27\.0\/\d+$/, { error: { code: 100 } }, 400]);
  const run = syncNewsSource(d, 'src-1', { fetchImpl, now: NOW });
  await inFlight;
  assert.ok(row(d, 'src-1').lease);
  await saveNewsMeta(d, { appId: APP, accessToken: 'EAAnewsystemusertoken00000010' }, { fetchImpl: metaOk, now: NOW });
  release();
  await assert.rejects(run, e => e.code === 'token_expired' && e.alert === false);
  for (const id of ['src-1', 'src-2']) assert.deepEqual([row(d, id).status, +row(d, id).next_poll_at, 'lease' in row(d, id)], ['untested', 0, false]);
  // Saving a source drops its lease the same way.
  await d.collection('gk_feed_sources').updateOne({ _id: 'src-2' }, { $set: { lease: 'old-run', lease_until: new Date(NOW.getTime() + 600000), failures: 3 } });
  await saveNewsSource(d, 'src-2', { name: 'Source 2', page_id: '22222', enabled: true });
  assert.deepEqual(['lease' in row(d, 'src-2'), row(d, 'src-2').failures], [false, 0]);
}));

test('Meta error detail keeps numbers and a letters-only type; Page throttling codes are rate_limited', async () => {
  const fail = (error) => facebookBatch(config, source, '', async () => new Response(JSON.stringify({ error }), { status: 400 }));
  await assert.rejects(fail({ code: 190, error_subcode: 460, type: 'OAuthException', message: config.accessToken }),
    e => e.code === 'token_expired' && JSON.stringify(e.detail) === '{"code":190,"subcode":460,"type":"OAuthException"}' && !e.message.includes(config.accessToken));
  await assert.rejects(fail({ code: 190, error_subcode: '460; drop', type: 'Bad <type>' }), e => e.detail.subcode === null && e.detail.type === null);
  for (const [code, kind] of [[80001, 'rate_limited'], [80014, 'rate_limited'], [80015, 'provider_error'], [100, 'provider_error']]) await assert.rejects(fail({ code }), { code: kind });
  const info = await inspectMetaToken({ ...config, appId: APP }, meta(debug({ type: 'PAGE', profile_id: '12345', data_access_expires_at: 1797000000 })));
  assert.deepEqual(info, { valid: true, type: 'PAGE', appId: APP, expiresAt: null, dataAccessExpiresAt: new Date(1797000000000), profileId: '12345', detail: null });
});

test('collector exit: 0 for recorded or retried errors, 1 only for a first alert or a crash; lines carry ids and codes only', () => {
  assert.deepEqual(decideNewsRun({ result: { results: [] } }), { exitCode: 0, lines: ['News Feed run: 0 due, 0 collected.'] });
  const quiet = decideNewsRun({ result: { results: [{ source_id: 'a', ok: true, read: 1, changed: 0 }, { source_id: 'b', ok: false, error: 'rate_limited' },
    { source_id: 'c', ok: false, error: 'source_busy_or_off' }, { source_id: 'd', ok: false, error: 'token_expired', subcode: 463 }] } });
  assert.deepEqual(quiet, { exitCode: 0, lines: ['News Feed run: 4 due, 1 collected.', 'b rate_limited', 'c source_busy_or_off', 'd token_expired 463'] });
  assert.equal(decideNewsRun({ result: { results: [{ source_id: 'a', ok: false, error: 'meta_unreadable', alert: true }] } }).exitCode, 1);
  const crash = decideNewsRun({ error: Object.assign(new Error('connect failed mongodb://user:pw@db.example:27017'), { name: 'MongoServerSelectionError', code: 'ECONNREFUSED' }) });
  assert.equal(crash.exitCode, 1); assert.match(crash.lines[0], /MongoServerSelectionError ECONNREFUSED/); assert.ok(!crash.lines[0].includes('db.example'));
  assert.equal(decideNewsRun({ error: { name: 'x y', code: 'a b' } }).lines[0], 'News Feed worker failed: Error. Check the database and the encrypted Meta configuration.');
});

test('the admin preview can ask for the newest items first', () => fixture(async d => {
  for (let i = 0; i < 12; i++) await storeNewsPost(d, normalizeFacebookPost({ ...post, id: `12345_${80000 + i}` }, source));
  const newest = await listNewsItems(d, new URLSearchParams('order=newest&limit=10'));
  assert.deepEqual(newest.data.map(i => i.change), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]); assert.equal(newest.has_more, true);
  assert.deepEqual((await listNewsItems(d, new URLSearchParams('limit=2'))).data.map(i => i.change), [1, 2]);
  await assert.rejects(listNewsItems(d, new URLSearchParams('order=oldest')), { status: 422 });
}));

test('admin card: token line, pill and Meta rejection reasons in words', () => {
  const now = Date.parse('2026-12-15T08:00:00Z');
  const view = (fields, sources = []) => ({ meta: { set: true, readable: true, fields }, sources });
  assert.deepEqual(newsTokenLine(view({ tokenType: 'PAGE', tokenExpiresAt: 'never' }).meta, now), { text: 'Page token · never expires', warn: false });
  assert.equal(newsTokenLine(view({ tokenType: 'SYSTEM_USER', tokenExpiresAt: 'never' }).meta, now).text, 'System user token · never expires');
  const soon = newsTokenLine(view({ tokenType: 'USER', tokenExpiresAt: '2026-12-18T08:00:00.000Z' }).meta, now);
  assert.match(soon.text, /^User token · expires 18 Dec 2026 \d\d:\d\d$/); assert.equal(soon.warn, true);
  assert.equal(newsTokenLine(view({ tokenType: 'USER', tokenExpiresAt: '2027-02-13T08:00:00.000Z' }).meta, now).warn, false);
  assert.equal(newsTokenLine(view({}).meta, now).warn, true, 'a token saved before checks were added');
  assert.equal(newsTokenLine({ set: true, readable: false }).warn, true);
  const fresh = new Date().toISOString();
  assert.deepEqual(newsFeedPill(view({}, [{ enabled: true, status: 'working', last_success_at: fresh, interval_minutes: 15 }])), { pill: 'live', text: '1 sources working' });
  assert.deepEqual(newsFeedPill(view({}, [{ enabled: true, status: 'needs_reauth' }])), { pill: 'warn', text: 'Needs new token' });
  assert.deepEqual(newsFeedPill(view({}, [{ enabled: true, status: 'meta_unreadable' }])).pill, 'warn');
  assert.deepEqual(newsFeedPill({ meta: { set: false }, sources: [] }), { pill: 'off', text: 'Needs setup' });
  const words = (subcode) => newsErrorText({ last_error: 'token_expired', last_error_detail: { code: 190, subcode } });
  assert.match(words(463), /expired/); assert.match(words(460), /password/); assert.match(words(467), /logged out/); assert.match(words(458), /removed/);
  assert.equal(words(999), 'Meta rejected the token.');
});

test('a rejected derived Page token is dropped and retried later; the saved token is not blamed and other Pages go on', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '11111', '22222');
  clearNewsPageTokens();
  const fetchImpl = meta([/^\/v27\.0\/\d+$/, (url) => ({ id: url.pathname.split('/').pop(), access_token: 'EAApagetoken' + url.pathname.split('/').pop() + '0000000000' })],
    [/^\/v27\.0\/11111\/feed$/, rejected(463), 400], [/\/feed$/, { data: [] }]);
  const run = await syncNewsDue(d, { fetchImpl, now: NOW });
  assert.deepEqual(run.results.map(r => [r.source_id, r.ok, r.error, Boolean(r.alert)]), [['src-1', false, 'token_expired', false], ['src-2', true, undefined, false]]);
  assert.equal(row(d, 'src-1').status, 'error'); assert.ok(row(d, 'src-1').next_poll_at < new Date('9999-01-01'));
  assert.equal(row(d, 'src-2').status, 'working'); assert.equal(decideNewsRun({ result: run }).exitCode, 0);
  clearNewsPageTokens();
}));

test('a token saved during a run is not blamed: a later Page that fails with the old token waits for the new one, nothing is parked', () => fixture(async d => {
  await saveNewsMeta(d, { appId: APP, accessToken: config.accessToken }, { fetchImpl: metaOk, now: NOW });
  await sources(d, '11111', '22222');
  clearNewsPageTokens();
  const fetchImpl = meta([/^\/v27\.0\/11111\/feed$/, async () => {
    await new Promise(r => setTimeout(r, 5));
    await saveNewsMeta(d, { appId: APP, accessToken: 'EAAnewsystemusertoken00000010' }, { fetchImpl: metaOk, now: NOW });
    return { data: [] };
  }], [/\/feed$/, rejected(463), 400], [/^\/v27\.0\/\d+$/, { id: 'x' }]);
  const run = await syncNewsDue(d, { fetchImpl, now: NOW });
  assert.deepEqual(run.results.at(-1), { source_id: 'src-2', ok: false, error: 'token_expired', subcode: 463 });
  for (const id of ['src-1', 'src-2']) assert.deepEqual([row(d, id).status, +row(d, id).next_poll_at], ['untested', 0]);
  assert.equal(decideNewsRun({ result: run }).exitCode, 0);
  clearNewsPageTokens();
}));

test('initNewsFeed: set up once per client and database name, though the driver builds a new Db object per client.db() call; a failure is retried', async () => {
  const ops = [], client = {};
  let fail = false;
  const db = (databaseName) => ({ client, databaseName, collection: (name) => ({
    createIndex: async () => { ops.push(`${databaseName}.${name}.createIndex`); if (fail) throw new Error('down'); },
    updateOne: async () => { ops.push(`${databaseName}.${name}.updateOne`); return {}; },
  }) });
  await initNewsFeed(db('yaikh'));
  const once = ops.length;
  assert.equal(once, 7);
  await initNewsFeed(db('yaikh')); await initNewsFeed(db('yaikh'));
  assert.equal(ops.length, once, 'a new Db object for the same database does not rebuild indexes');
  fail = true;
  await assert.rejects(initNewsFeed(db('other')));
  fail = false;
  const before = ops.length;
  await initNewsFeed(db('other'));
  assert.equal(ops.length - before, 7, 'another database is set up, and retried after a failure');
});

test('handleNewsFeed: the bare Facebook Pages service path is its public about page (GET, no key, no database)', async () => {
  const oldUrl = process.env.MONGO_URL;
  delete process.env.MONGO_URL; // a wrong turn into the API path fails here instead of reaching a database
  try {
    for (const [path, heading] of [['/30da/hub/facebook-pages', 'Facebook Pages Read API'], ['/30da/hub/facebook-pages/', 'Facebook Pages Read API'],
      ['/30da/hub/facebook-pages/about', 'Facebook Pages Read API'], ['/30da/hub/facebook-pages/privacy', 'News Feed: data and privacy']]) {
      const res = { status: null, headers: null, body: '', writeHead(status, headers = {}) { this.status = status; this.headers = headers; }, end(body = '') { this.body = String(body); } };
      await handleNewsFeed({ method: 'GET', headers: {}, resume() {} }, res, new URL('https://ecom.ggmt.sg' + path));
      assert.equal(res.status, 200, path);
      assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8', path);
      assert.ok(res.body.includes(`<h1>${heading}</h1>`), path);
      assert.ok(!res.body.includes('unauthorized'), path);
    }
  } finally { if (oldUrl !== undefined) process.env.MONGO_URL = oldUrl; }
});
