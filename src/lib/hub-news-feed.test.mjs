import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { initNewsFeed, seedNewsSources, saveNewsSource, saveNewsMeta, makeNewsClient, newsAuth, newsAdminView,
  newsAdminAction, newsRequest, classifyNews, normalizeFacebookPost, facebookBatch, readFacebookPage, storeNewsPost, syncNewsSource, listNewsItems } from './hub-news-feed.mjs';
import { clearSettingsCache } from './thirtyda-settings.mjs';
import { syncNewsFeed } from '../../docs/examples/news-feed-consumer.mjs';

// Database double keeps transactions serialized and rolls back failures. HTTP provider responses are fixtures.
function database() {
  const maps = new Map(); let tail = Promise.resolve();
  const matches = (doc, q) => Object.entries(q).every(([k, v]) => k === '$or' ? v.some(x => matches(doc, x)) :
    v && typeof v === 'object' && !(v instanceof Date) ? Object.entries(v).every(([op, n]) => ({
      $gt: () => doc[k] > n, $lte: () => doc[k] <= n, $type: () => typeof doc[k] === n, $exists: () => (k in doc) === n,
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
async function fixture(fn) {
  const old = process.env.THIRTYDA_SECRET_KEY;
  process.env.THIRTYDA_SECRET_KEY = crypto.randomBytes(32).toString('hex'); clearSettingsCache();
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
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken });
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
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: true });
  const result = await syncNewsSource(d, source._id, { fetchImpl: async () => new Response(JSON.stringify({ data: [post] })) });
  assert.equal(result.changed, 1);
  const view = await newsAdminView(d);
  assert.equal(view.sources[0].status, 'working'); assert.equal(view.logs[0].ok, true);
  assert.ok(!JSON.stringify(view).includes(config.accessToken));
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: 'replacement-token' });
  assert.equal((await newsAdminView(d)).sources[0].status, 'untested');
}));
test('permission denial records failure; missing token and paused sources cannot be collected', () => fixture(async d => {
  await assert.rejects(syncNewsSource(d, 'missing'), { code: 'setup_required' });
  await saveNewsMeta(d, { appId: '1080305131671358', accessToken: config.accessToken });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: false });
  const fetchImpl = async () => new Response(JSON.stringify({ error: { code: 10, message: config.accessToken } }), { status: 400 });
  await assert.rejects(syncNewsSource(d, source._id, { fetchImpl }), { code: 'source_busy_or_off' });
  await saveNewsSource(d, source._id, { name: source.name, page_id: source.page_id, enabled: true });
  await assert.rejects(syncNewsSource(d, source._id, { fetchImpl }), { code: 'permission_required' });
  const view = await newsAdminView(d);
  assert.equal(view.sources[0].status, 'error'); assert.equal(view.logs[0].error, 'permission_required'); assert.equal(view.count, 0);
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
