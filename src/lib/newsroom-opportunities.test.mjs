import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { NEWS_TOPICS, readNewsFeedItems, NEWS_PUBLIC_FIELDS } from './hub-news-feed.mjs';
import { renderOpportunitiesPage, renderOpportunitiesUnavailable, loadOpportunities, handleOpportunities, safeUrl, parseTopic,
  formatDate, truncateText, esc, TOPIC_LABELS, PRIVACY_URL, SERVICE_URL, OPPORTUNITIES_LIMIT, OPPORTUNITIES_TEXT_LIMIT,
  OPPORTUNITIES_CSP } from './newsroom-opportunities.mjs';

// Nothing here may reach a network host.
globalThis.fetch = async () => { throw new Error('Network is disabled in these tests.'); };

const NOW = new Date('2026-12-15T07:05:00Z');
const item = (over = {}) => ({
  id: 'facebook:12345_67890', source_id: 'techo', source_name: 'Techo Startup Center', source_url: 'https://www.facebook.com/12345',
  original_url: 'https://www.facebook.com/techo/posts/67890', text: 'Startup grant call: apply by 20 Dec.\nWorkshop on 18 Dec.',
  text_truncated: false, topics: ['startup_funding', 'event'], published_at: '2026-12-12T03:00:00.000Z',
  provider_updated_at: '2026-12-12T03:00:00.000Z', image_url: 'https://scontent.xx.fbcdn.net/v/t39/abc.jpg?oe=1', ...over,
});
const render = (items, options = {}) => renderOpportunitiesPage(items, { now: NOW, ...options });
const hrefs = (html) => [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map(m => m[1]);

// A small Mongo double: find(query, { projection }) / sort / limit / toArray, and createIndex / updateOne for initNewsFeed.
function database(rows) {
  const calls = [];
  const collection = (name) => ({
    createIndex: async () => {}, updateOne: async () => ({}),
    find(query, options = {}) {
      calls.push({ name, query, options });
      let data = rows.filter(r => !query.topics || (r.topics || []).includes(query.topics)).map(r => structuredClone(r));
      const cursor = {
        sort(spec) { data.sort((a, b) => { for (const [k, dir] of Object.entries(spec)) { if (a[k] < b[k]) return -dir; if (a[k] > b[k]) return dir; } return 0; }); return cursor; },
        limit(n) { data = data.slice(0, n); return cursor; },
        async toArray() { return data; },
      };
      return cursor;
    },
  });
  return { calls, collection };
}

test('opportunities: title, intro, every NEWS_TOPICS key as a labelled filter chip, footer attribution and links', () => {
  const html = render([item()]);
  assert.match(html, /<h1>Opportunities from official Pages<\/h1>/);
  assert.match(html, /Funding calls, grants, hackathons, expos and events announced on the public Facebook Pages of Cambodian ministries, universities and support organisations\./);
  assert.match(html, /<a class="chip on" href="\/opportunities" aria-current="page">All<\/a>/);
  for (const key of Object.keys(NEWS_TOPICS)) {
    assert.ok(TOPIC_LABELS[key] && TOPIC_LABELS[key] !== key, `label for ${key}`);
    assert.ok(html.includes(`href="/opportunities?topic=${key}">${esc(TOPIC_LABELS[key])}</a>`), `chip for ${key}`);
  }
  assert.ok(html.includes("Collected from public Facebook Pages through Meta's official Graph API by GK News Feed (GGMT PTE. LTD.)."));
  assert.ok(html.includes(`href="${PRIVACY_URL}"`) && PRIVACY_URL === 'https://ecom.ggmt.sg/30da/hub/facebook-pages/privacy');
  assert.ok(html.includes(`href="${SERVICE_URL}"`) && SERVICE_URL === 'https://ecom.ggmt.sg/30da/hub/facebook-pages');
  assert.match(html, /<a class="back" href="\/">/);
});

test('opportunities: a card keeps source Page, badge, date, topics, text, image, original link and the eligibility note', () => {
  const html = render([item()]);
  assert.ok(html.includes('<a class="source" href="https://www.facebook.com/12345" target="_blank" rel="noopener">Techo Startup Center</a>'));
  assert.ok(html.includes('<span class="badge">Facebook Page</span>'));
  assert.ok(html.includes('<time datetime="2026-12-12T03:00:00.000Z">12 Dec 2026</time>'));
  assert.ok(html.includes(`<a class="tag" href="/opportunities?topic=startup_funding">${esc(TOPIC_LABELS.startup_funding)}</a>`));
  assert.ok(html.includes(`<a class="tag" href="/opportunities?topic=event">${esc(TOPIC_LABELS.event)}</a>`));
  assert.ok(html.includes('<p class="text">Startup grant call: apply by 20 Dec.<br>Workshop on 18 Dec.</p>'), 'newlines kept');
  assert.match(html, /<img src="https:\/\/scontent\.xx\.fbcdn\.net\/v\/t39\/abc\.jpg\?oe=1" alt="Techo Startup Center" loading="lazy"/);
  assert.ok(html.includes('<a class="original" href="https://www.facebook.com/techo/posts/67890" target="_blank" rel="noopener noreferrer">View original post on Facebook</a>'));
  assert.ok(html.includes('<p class="note">Check dates and eligibility in the original announcement.</p>'));
  assert.match(html, /Newest 1 post · updated 15 Dec 2026, 14:05 Cambodia time/);
});

test('opportunities: hostile text, names and URLs are escaped; javascript: and non-Facebook links and images are dropped', () => {
  const html = render([item({
    source_name: '<script>alert(1)</script>"\' onmouseover="x',
    text: '</p><script>alert("t")</script><img src=x onerror=alert(2)> & more',
    source_url: 'javascript:alert(1)',
    original_url: 'https://evil.example/facebook.com/posts/1',
    image_url: 'https://evil.example/pic.jpg',
    topics: ['expo', '<b>bad</b>', 'constructor'],
  }), item({ id: 'b', source_url: 'https://facebook.com.evil.example/x', original_url: 'java\nscript:alert(1)', image_url: 'data:image/png;base64,AAAA' }),
  item({ id: 'c', source_url: 'https://www.facebook.com@evil.example/', original_url: 'https://evilfacebook.com/p', image_url: 'https://fbcdn.net.evil.example/i.jpg' }),
  item({ id: 'd', original_url: 'ftp://www.facebook.com/p', image_url: 'http://scontent.fbcdn.net/i.jpg', source_url: 'https://www.facebook.com:8443/x' })]);
  assert.equal((html.match(/<script/gi) || []).length, 0, 'no raw <script>');
  // Real tags only (escaped text has no "<"): the one fixed onerror handler is the only event attribute.
  for (const tag of html.match(/<[a-z][^>]*>/gi)) {
    const events = [...tag.matchAll(/\son[a-z]+\s*=\s*("[^"]*"|\S+)/gi)].map(m => m[0].trim());
    assert.ok(events.every(e => e === 'onerror="this.parentNode.remove()"'), tag);
  }
  assert.ok(!/<img src=x/i.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39; onmouseover=&quot;x'));
  assert.ok(html.includes('&lt;/p&gt;&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt; &amp; more'));
  assert.ok(!html.includes('&lt;b&gt;bad') && !html.includes('topic=constructor'), 'unknown topics are not shown');
  for (const url of hrefs(html)) {
    assert.ok(!/^\s*(javascript|data|vbscript|ftp):/i.test(url), url);
    assert.ok(url.startsWith('/') || /^https:\/\/([a-z0-9-]+\.)*(facebook\.com|fbcdn\.net)\//.test(url) || url === PRIVACY_URL || url === SERVICE_URL, `allowed: ${url}`);
  }
  assert.ok(!html.includes('evil'), 'every non-Facebook URL is dropped');
  assert.equal((html.match(/View original post on Facebook/g) || []).length, 0);
  assert.ok(html.includes('src="https://scontent.fbcdn.net/i.jpg"'), 'an http Facebook CDN image is upgraded to https');
  assert.ok(html.includes('<span class="source">'), 'a dropped Page link leaves the name as text');
});

test('safeUrl / parseTopic: http(s) on the allowed hosts only; topics are NEWS_TOPICS keys', () => {
  assert.equal(safeUrl('https://m.facebook.com/story.php?id=1&a="b"', ['facebook.com']), 'https://m.facebook.com/story.php?id=1&a=%22b%22');
  assert.equal(safeUrl('http://www.facebook.com/1', ['facebook.com']), 'https://www.facebook.com/1');
  for (const bad of ['javascript:alert(1)', ' JAVASCRIPT:alert(1)', 'https://user:pw@www.facebook.com/', '//www.facebook.com/x', '/relative', 'https://notfacebook.com/', null, 42, 'https://' + 'a'.repeat(3000) + '.facebook.com/'])
    assert.equal(safeUrl(bad, ['facebook.com']), null, String(bad).slice(0, 40));
  assert.equal(parseTopic(null), null); assert.equal(parseTopic(''), null); assert.equal(parseTopic('all'), null);
  for (const key of Object.keys(NEWS_TOPICS)) assert.equal(parseTopic(key), key);
  for (const bad of ['constructor', '__proto__', 'toString', 'EXPO', 'expo ', '<x>']) assert.equal(parseTopic(bad), false, bad);
});

test('opportunities: the topic filter marks its chip, labels the count, and an unknown topic renders as All', () => {
  const html = render([item()], { topic: 'hackathon' });
  assert.ok(html.includes(`<a class="chip on" href="/opportunities?topic=hackathon" aria-current="page">${esc(TOPIC_LABELS.hackathon)}</a>`));
  assert.ok(html.includes('<a class="chip" href="/opportunities">All</a>'));
  assert.ok(html.includes(`Newest 1 post in ${esc(TOPIC_LABELS.hackathon)}`));
  const unknown = render([item()], { topic: '"><script>' });
  assert.ok(unknown.includes('<a class="chip on" href="/opportunities" aria-current="page">All</a>') && !unknown.includes('<script>'));
});

test('truncateText: about 600 characters with an ellipsis, on a word break when near; whole code points; short text untouched', () => {
  assert.equal(OPPORTUNITIES_TEXT_LIMIT, 600);
  assert.equal(truncateText('  short  '), 'short');
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const cut = truncateText(words);
  assert.ok(cut.endsWith('…') && Array.from(cut).length <= 601 && Array.from(cut).length > 480, String(cut.length));
  assert.ok(/word\d+…$/.test(cut), 'cut at a word break');
  const khmer = 'ព'.repeat(700);
  assert.equal(truncateText(khmer), 'ព'.repeat(600) + '…');
  const emoji = '😀'.repeat(700);
  assert.equal(truncateText(emoji), '😀'.repeat(600) + '…', 'no split surrogate pair');
  const html = render([item({ text: 'x'.repeat(5000) })]);
  assert.ok(html.includes('x'.repeat(600) + '…') && !html.includes('x'.repeat(601)));
  assert.equal(truncateText(undefined), '');
});

test('formatDate: "12 Dec 2026" in Cambodia time (UTC+7); not a date → empty, and a card shows no date', () => {
  assert.equal(formatDate('2026-12-12T03:00:00Z'), '12 Dec 2026');
  assert.equal(formatDate('2026-12-12T17:30:00Z'), '13 Dec 2026', 'after 17:00 UTC it is the next day in Phnom Penh');
  assert.equal(formatDate('2027-01-01T00:00:00Z'), '1 Jan 2027');
  assert.equal(formatDate(new Date('2026-05-31T16:59:59Z')), '31 May 2026');
  for (const bad of [null, undefined, '', 'not a date', {}, [], 8.64e15]) assert.equal(formatDate(bad), '', String(bad));
  const html = render([item({ published_at: 'garbage' })]);
  assert.ok(!html.includes('<time'));
});

test('opportunities: empty states for all topics and for one topic; no cards, no count', () => {
  const all = render([]);
  assert.match(all, /No posts have been collected yet\./);
  assert.ok(!all.includes('<ol class="posts">') && !all.includes('class="count"'));
  const one = render([], { topic: 'expo' });
  assert.ok(one.includes(`No recent posts in ${esc(TOPIC_LABELS.expo)}.`) && one.includes('<a href="/opportunities">Show all topics</a>'));
  assert.match(render(null), /No posts have been collected yet\./);
  assert.match(render([null, 'x', 7]), /No posts have been collected yet\./);
});

test('readNewsFeedItems: newest by published_at, topic filter, limit, public fields only', async () => {
  const rows = [
    { _id: 'facebook:1', ...item({ id: 'facebook:1', published_at: '2026-12-10T00:00:00.000Z', topics: ['expo'] }), fingerprint: 'f', change: 1, collected_at: new Date(), first_seen_at: new Date(), lease: 'x', lease_until: new Date(), relevant: true, provider: 'facebook' },
    { _id: 'facebook:2', ...item({ id: 'facebook:2', published_at: '2026-12-12T00:00:00.000Z', topics: ['event'] }), fingerprint: 'g', change: 2 },
    { _id: 'facebook:3', ...item({ id: 'facebook:3', published_at: '2026-12-11T00:00:00.000Z', topics: ['expo', 'event'] }), change: 3 },
  ];
  const d = database(rows);
  const newest = await readNewsFeedItems(d);
  assert.deepEqual(newest.map(r => r.id), ['facebook:2', 'facebook:3', 'facebook:1']);
  for (const r of newest) assert.deepEqual(Object.keys(r).filter(k => !NEWS_PUBLIC_FIELDS.includes(k)), []);
  assert.ok(!('fingerprint' in newest[2]) && !('lease' in newest[2]) && !('change' in newest[2]) && !('_id' in newest[2]));
  const call = d.calls.at(-1);
  assert.equal(call.name, 'gk_feed_items'); assert.equal(call.options.projection._id, 0); assert.equal(call.options.projection.fingerprint, undefined);
  assert.deepEqual((await readNewsFeedItems(d, { topic: 'expo' })).map(r => r.id), ['facebook:3', 'facebook:1']);
  assert.deepEqual(d.calls.at(-1).query, { topics: 'expo' });
  assert.equal((await readNewsFeedItems(d, { limit: 1 })).length, 1);
  await assert.rejects(readNewsFeedItems(d, { topic: 'constructor' }), { code: 'invalid' });
  await assert.rejects(readNewsFeedItems(d, { limit: 500 }), { code: 'invalid' });
});

test('loadOpportunities: newest 60 through the read helper, cached 60 s per topic; a failed read is not cached', async () => {
  const d = {}, calls = [];
  let fail = false;
  const read = async (db, options) => { calls.push(options); if (fail) throw new Error('down'); return [{ id: String(calls.length) }]; };
  const t0 = Date.parse('2026-12-15T00:00:00Z');
  const a = await loadOpportunities(d, { now: t0, read });
  assert.deepEqual(calls, [{ topic: null, limit: OPPORTUNITIES_LIMIT }]); assert.equal(OPPORTUNITIES_LIMIT, 60);
  assert.equal(await loadOpportunities(d, { now: t0 + 59_000, read }), a, 'cached');
  await loadOpportunities(d, { topic: 'expo', now: t0 + 1000, read });
  assert.deepEqual(calls.at(-1), { topic: 'expo', limit: 60 }, 'cached separately per topic');
  const b = await loadOpportunities(d, { now: t0 + 60_000, read });
  assert.notEqual(b, a); assert.equal(calls.length, 3, 'expired after 60 s');
  await Promise.all([loadOpportunities(d, { topic: 'event', now: t0, read }), loadOpportunities(d, { topic: 'event', now: t0, read })]);
  assert.equal(calls.length, 4, 'concurrent visitors share one read');
  fail = true;
  await assert.rejects(loadOpportunities(d, { topic: 'hackathon', now: t0, read }));
  fail = false;
  assert.deepEqual(await loadOpportunities(d, { topic: 'hackathon', now: t0 + 1, read }), [{ id: '6' }], 'retried at once after a failure');
  await assert.rejects(loadOpportunities(d, { topic: 'nope', now: t0, read }), { code: 'invalid' });
});

function response() {
  const res = { status: null, headers: null, body: '', writeHead(status, headers = {}) { this.status = status; this.headers = headers; return this; }, end(body = '') { this.body = String(body); } };
  return res;
}
const req = (method = 'GET') => ({ method, headers: {}, resume() {} });

test('handleOpportunities: 200 HTML with caching headers and CSP; topic filter; unknown topic → redirect; 405; DB down → friendly 503', async () => {
  const rows = [{ _id: 'facebook:1', ...item({ id: 'facebook:1' }) }, { _id: 'facebook:2', ...item({ id: 'facebook:2', topics: ['hackathon'], text: 'Hackathon' }) }];
  const d = database(rows), getDb = async () => d;
  let res = response();
  await handleOpportunities(req(), res, new URL('http://x/opportunities'), { getDb, now: () => NOW });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], 'public, max-age=60');
  assert.equal(res.headers['Content-Security-Policy'], OPPORTUNITIES_CSP);
  assert.match(OPPORTUNITIES_CSP, /default-src 'none'/); assert.doesNotMatch(OPPORTUNITIES_CSP, /script-src[^;]*unsafe-inline/);
  // The only script allowed is the image's fixed onerror handler, by its hash.
  const handler = /<img [^>]*onerror="([^"]+)"/.exec(res.body)?.[1];
  assert.equal(handler, 'this.parentNode.remove()');
  assert.ok(OPPORTUNITIES_CSP.includes(`script-src 'unsafe-hashes' 'sha256-${crypto.createHash('sha256').update(handler).digest('base64')}'`));
  assert.equal((res.body.match(/<li class="post">/g) || []).length, 2);
  res = response();
  await handleOpportunities(req(), res, new URL('http://x/opportunities?topic=hackathon'), { getDb, now: () => NOW });
  assert.equal(res.status, 200); assert.equal((res.body.match(/<li class="post">/g) || []).length, 1);
  assert.deepEqual(d.calls.at(-1).query, { topics: 'hackathon' });
  res = response();
  await handleOpportunities(req(), res, new URL('http://x/opportunities?topic=%3Cscript%3E'), { getDb, now: () => NOW });
  assert.equal(res.status, 302); assert.equal(res.headers.Location, '/opportunities');
  res = response();
  await handleOpportunities(req('POST'), res, new URL('http://x/opportunities'), { getDb });
  assert.equal(res.status, 405); assert.equal(res.headers.Allow, 'GET, HEAD');
  const logged = [];
  res = response();
  await handleOpportunities(req(), res, new URL('http://x/opportunities?topic=expo'), {
    getDb: async () => { throw Object.assign(new Error('connect ECONNREFUSED secret-db-host.internal:27017'), { name: 'MongoServerSelectionError' }); },
    now: () => NOW, log: (line) => logged.push(line) });
  assert.equal(res.status, 503);
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8'); assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body, renderOpportunitiesUnavailable());
  assert.match(res.body, /temporarily unavailable/); assert.ok(!res.body.includes('ECONNREFUSED') && !res.body.includes(' at '));
  assert.deepEqual(logged, ['[opportunities] feed unavailable: MongoServerSelectionError'], 'no driver message (database host) in the log');
});

test('serve-web: /opportunities is routed and listed in PREFIX_ROUTES (ggmt.sg/newsfeed/opportunities); the home page links it', async () => {
  const src = await readFile(new URL('../scripts/serve-web.mjs', import.meta.url), 'utf8');
  const routes = /const PREFIX_ROUTES = "([^"]+)"/.exec(src)?.[1].split('|');
  assert.ok(routes?.includes('opportunities'));
  assert.match(src, /path === "\/opportunities" \|\| path === "\/opportunities\/"\) \{\s*await handleOpportunities\(req, res, url, \{ getDb \}\)/);
  assert.match(src, /<a class="tile t-opp" href="\/opportunities">/);
  assert.match(src, /import \{ handleOpportunities \} from "\.\.\/lib\/newsroom-opportunities\.mjs";/);
});

// Like serve-web's getDb (mongo.ts): one shared client, but a NEW Db object on every call, as client.db(name) builds.
// Every collection call is recorded, so any index build or write by a page view shows up.
function driverLike(rows, { client = {}, databaseName = 'yaikh', delays = [] } = {}) {
  const ops = [], base = database(rows);
  const getDb = async () => {
    const wait = delays.shift();
    if (wait !== undefined) await new Promise(r => setTimeout(r, wait));
    return { client, databaseName, collection(name) {
      const c = base.collection(name);
      return new Proxy(c, { get(target, prop) { ops.push(`${name}.${String(prop)}`); return target[prop] ?? (async () => ({})); } });
    } };
  };
  return { ops, getDb };
}

test('loadOpportunities: the cache is kept per client and database name, though the driver builds a new Db on every client.db() call', async () => {
  const calls = [], read = async (db, options) => { calls.push([db.databaseName, options.topic]); return [{ id: String(calls.length) }]; };
  const t0 = Date.parse('2026-12-15T01:00:00Z');
  // The real driver, never connected (no host is contacted): client.db() returns a different object each time.
  const client = new MongoClient('mongodb://127.0.0.1:9/');
  assert.notEqual(client.db('yaikh'), client.db('yaikh'));
  const first = await loadOpportunities(client.db('yaikh'), { now: t0, read });
  assert.equal(await loadOpportunities(client.db('yaikh'), { now: t0 + 1, read }), first);
  assert.deepEqual(calls, [['yaikh', null]], 'two Db objects for the same database: exactly 1 read');
  await Promise.all([1, 2, 3, 4, 5].map(ms => loadOpportunities(client.db('yaikh'), { topic: 'expo', now: t0 + ms, read })));
  assert.equal(calls.length, 2, '5 visitors 1 ms apart: 1 read');
  // Plain Db-like objects that share a client and a database name share the cache too.
  const shared = {};
  await loadOpportunities({ client: shared, databaseName: 'yaikh' }, { now: t0, read });
  await loadOpportunities({ client: shared, databaseName: 'yaikh' }, { now: t0 + 10, read });
  assert.equal(calls.length, 3);
  // Another database or another client is read on its own.
  await loadOpportunities(client.db('other'), { now: t0 + 2, read });
  await loadOpportunities(new MongoClient('mongodb://127.0.0.1:9/').db('yaikh'), { now: t0 + 2, read });
  assert.deepEqual(calls.slice(3), [['other', null], ['yaikh', null]]);
});

test('handleOpportunities: with a new Db per request, 10 views send 1 find and no index builds or writes; 5 concurrent views share 1 find', async () => {
  const rows = [{ _id: 'facebook:1', ...item({ id: 'facebook:1' }) }];
  const t0 = NOW.getTime();
  const one = driverLike(rows);
  for (let i = 0; i < 10; i++) {
    const res = response();
    await handleOpportunities(req(), res, new URL('http://x/opportunities'), { getDb: one.getDb, now: () => new Date(t0 + i * 1000) });
    assert.equal(res.status, 200); assert.equal((res.body.match(/<li class="post">/g) || []).length, 1);
  }
  assert.deepEqual(one.ops, ['gk_feed_items.find']);
  // The visitor that asked first gets its Db last (an older clock reading than the cached read): still 1 find.
  let tick = 0;
  const many = driverLike(rows, { client: {}, delays: [10, 8, 6, 4, 2] });
  const pages = await Promise.all([0, 1, 2, 3, 4].map(async () => {
    const res = response();
    await handleOpportunities(req(), res, new URL('http://x/opportunities?topic=event'), { getDb: many.getDb, now: () => new Date(t0 + tick++) });
    return res;
  }));
  assert.deepEqual(pages.map(r => r.status), [200, 200, 200, 200, 200]);
  assert.deepEqual(many.ops, ['gk_feed_items.find']);
});

test('readNewsFeedItems: one find, no index builds or writes', async () => {
  const { ops, getDb } = driverLike([{ _id: 'facebook:1', ...item({ id: 'facebook:1' }) }], { client: {} });
  assert.equal((await readNewsFeedItems(await getDb())).length, 1);
  assert.deepEqual(ops, ['gk_feed_items.find']);
});
