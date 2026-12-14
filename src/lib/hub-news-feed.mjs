/** Shared News Feed. Official Facebook Graph API only; consumers get no Meta credentials.
 * Collection runs in src/scripts/run-news-feed.mjs (a separate scheduled worker).
 */
import crypto from 'node:crypto';
import { fieldsStatus, readFields, saveFields } from './thirtyda-settings.mjs';
import { newsFeedPublicPage } from './hub-news-feed-public.mjs';

export const NEWS_BASE = '/30da/hub/news-feed';
export const FACEBOOK_PAGES_BASE = '/30da/hub/facebook-pages';
export const NEWS_ITEM_CAP = 5000;
export const NEWS_COLLECTIONS = Object.freeze({ sources: 'gk_feed_sources', items: 'gk_feed_items', clients: 'gk_feed_clients', logs: 'gk_feed_logs', state: 'gk_feed_state' });
const col = (d, name) => d.collection(NEWS_COLLECTIONS[name]);
const bad = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const slug = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(s);
const clean = (s, max) => typeof s === 'string' ? s.trim().slice(0, max) : '';
const iso = (s) => s && Number.isFinite(new Date(s).getTime()) ? new Date(s).toISOString() : null;
const ready = new WeakMap();
// Railway's bundled Mongo service may run as a standalone server, while Atlas
// supports replica-set transactions. Keep the transactional path for Atlas,
// but remember when the server cannot start a transaction and serialize the
// small fallback write path for a single worker process.
let transactionsSupported = true;
let standaloneWriteTail = Promise.resolve();

const transactionUnsupported = (error) => {
  const message = String(error?.message || '');
  return error?.code === 20 || error?.code === 303 ||
    /transaction numbers are only allowed|transaction(?:s)? (?:are )?not supported|replica set member|mongos|snapshot.*not supported/i.test(message);
};

async function storeNewsPostStandalone(d, item, now) {
  const old = await col(d, 'items').findOne({ _id: item.id });
  if (old?.fingerprint === hash(JSON.stringify(item))) return false;
  if (!old && await col(d, 'items').countDocuments({}) >= NEWS_ITEM_CAP) {
    throw bad(507, 'storage_limit', 'News Feed storage limit reached. Archive or reduce the source history before collecting more.');
  }
  const counter = await col(d, 'state').findOneAndUpdate(
    { _id: 'sequence' }, { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  await col(d, 'items').updateOne(
    { _id: item.id },
    { $set: { ...item, fingerprint: hash(JSON.stringify(item)), change: counter.value, collected_at: now }, $setOnInsert: { first_seen_at: now } },
    { upsert: true },
  );
  return true;
}

function serializedStandaloneWrite(d, item, now) {
  const run = standaloneWriteTail.then(() => storeNewsPostStandalone(d, item, now));
  standaloneWriteTail = run.catch(() => {});
  return run;
}
export async function initNewsFeed(d) {
  if (!ready.has(d)) ready.set(d, Promise.all([
    col(d, 'items').createIndex({ change: 1 }, { unique: true }),
    col(d, 'items').createIndex({ source_id: 1, published_at: -1 }),
    col(d, 'items').createIndex({ topics: 1, change: 1 }),
    col(d, 'items').createIndex({ collected_at: 1 }, { expireAfterSeconds: 90 * 86400 }),
    col(d, 'sources').createIndex({ page_id: 1 }, { unique: true, partialFilterExpression: { page_id: { $type: 'string' } } }),
    col(d, 'logs').createIndex({ at: 1 }, { expireAfterSeconds: 30 * 86400 }),
    col(d, 'state').updateOne({ _id: 'sequence' }, { $setOnInsert: { value: 0 } }, { upsert: true }),
  ]).catch((e) => { ready.delete(d); throw e; }));
  await ready.get(d);
}

export const NEWS_TOPICS = Object.freeze({
  expo: /\b(expo\w*|exhibition\w*|trade\s+fair\w*|trade\s+mission\w*|business\s+matching)\b|ពិព័រណ៍/iu,
  startup_funding: /\b(start[ -]?up\w*|funding|grant\w*|accelerator\w*|incubator\w*|venture\s+capital|pitch\w*|seed\s+fund\w*)\b|ធុរកិច្ចថ្មី|មូលនិធិ|ជំនួយឥតសំណង/iu,
  hackathon: /\b(hackathon\w*|innovation\s+challenge\w*|coding\s+competition\w*)\b|ហេកាតុន/iu,
  government_investment: /\b(invest\w*|incentive\w*|tender\w*|procurement|sme\w*|public.private|government\s+(?:fund\w*|support|program\w*))\b|វិនិយោគ|លទ្ធកម្ម|សហគ្រាសធុនតូច/iu,
  event: /\b(event\w*|conference\w*|workshop\w*|seminar\w*|webinar\w*|summit\w*|networking|training|register|registration|deadline\w*)\b|ព្រឹត្តិការណ៍|សិក្ខាសាលា|សន្និសីទ|ចុះឈ្មោះ/iu,
});
export const classifyNews = (text) => Object.entries(NEWS_TOPICS).filter(([, re]) => re.test(text)).map(([topic]) => topic);

// Names transcribed from the supplied source slide. IDs are deliberately unverified until matched to official Pages.
export const NEWS_SOURCE_SEEDS = [
  ['mef', 'Ministry of Economy and Finance'], ['misti', 'Ministry of Industry, Science, Technology and Innovation'],
  ['commerce', 'Ministry of Commerce'], ['edf', 'Entrepreneurship Development Fund'],
  ['government-source-confirm', 'Government organisation — green plant logo (name to confirm)'],
  ['khmer-enterprise', 'Khmer Enterprise'], ['techo', 'Techo Startup Center'], ['sme-bank', 'SME Bank Cambodia'],
  ['sdf', 'Skills Development Fund'], ['cgcc', 'Credit Guarantee Corporation of Cambodia'],
  ['swisscontact', 'Swisscontact'], ['giz', 'GIZ Cambodia'], ['impact-hub', 'Impact Hub Phnom Penh'],
  ['supporting-source-confirm', 'Supporting organisation — blue geometric logo (name to confirm)'],
  ['sunwah', 'Sunwah Innovation Center'], ['cjcc', 'Cambodia-Japan Cooperation Center'], ['plug-and-play', 'Plug and Play'],
  ['oxfam', 'Oxfam Cambodia'], ['asip', 'Angkor Social Innovation Park'], ['prestige', 'Prestige'],
  ['itc', 'Institute of Technology of Cambodia'], ['aupp', 'American University of Phnom Penh'], ['cadt', 'Cambodia Academy of Digital Technology'],
  ['rule', 'Royal University of Law and Economics'],
  ['obor', 'OBOR'], ['dichi', 'Dichi Academy'], ['nicc', 'NICC'], ['tech-for-kids', 'Tech for Kids Academy'],
];
export async function seedNewsSources(d) {
  for (const [id, name] of NEWS_SOURCE_SEEDS) await col(d, 'sources').updateOne({ _id: id }, { $setOnInsert: {
    name, provider: 'facebook', enabled: false, interval_minutes: 15, created_at: new Date(), status: 'needs_page_id',
  } }, { upsert: true });
}
export async function saveNewsMeta(d, input) {
  const old = await readFields(d, 'newsfeed_meta') || {};
  const values = { appId: clean(input.appId ?? old.appId, 30), version: clean(input.version ?? old.version ?? 'v27.0', 10),
    accessToken: clean(input.accessToken || old.accessToken, 4096), appSecret: clean(input.appSecret || old.appSecret, 256) };
  if (!/^\d{5,30}$/.test(values.appId) || !/^v\d{2}\.0$/.test(values.version)) throw bad(422, 'invalid', 'Enter a numeric Meta App ID and Graph version such as v27.0.');
  if (!values.accessToken || /\s/.test(values.accessToken)) throw bad(422, 'invalid', 'Enter the Meta access token authorized for Page content.');
  if (values.appSecret && !/^[a-f0-9]{32}$/i.test(values.appSecret)) throw bad(422, 'invalid', 'The optional Meta app secret must be 32 hexadecimal characters.');
  try { await saveFields(d, 'newsfeed_meta', values, { by: 'superadmin' }); }
  catch (e) { if (e.code === 'no_key') throw bad(503, 'encryption_key_missing', 'The Hub encryption key must be configured before saving Meta credentials.'); throw e; }
  // A replacement token must be tested again; old successful checks cannot represent new access.
  await col(d, 'sources').updateMany({ page_id: { $type: 'string' } }, { $set: { status: 'untested', last_error: null, next_poll_at: new Date(0) } });
  return { ok: true };
}
export async function saveNewsSource(d, id, input) {
  if (!slug(id)) throw bad(422, 'invalid', 'Use a 2–64 character source ID: lowercase letters, numbers, hyphens or underscores.');
  const name = clean(input.name, 120), page = clean(input.page_id, 30);
  if (!name || !/^\d{3,30}$/.test(page)) throw bad(422, 'invalid', 'Enter a source name and the verified numeric Facebook Page ID.');
  const interval = Number(input.interval_minutes ?? 15);
  if (!Number.isInteger(interval) || interval < 5 || interval > 1440 || typeof input.enabled !== 'boolean') throw bad(422, 'invalid', 'Choose an interval from 5 to 1440 minutes and an enabled flag.');
  const previous = await col(d, 'sources').findOne({ _id: id });
  if (previous?.page_id && previous.page_id !== page) throw bad(409, 'page_changed', 'Create a new source ID for a different Page; old posts retain their original source.');
  try { await col(d, 'sources').updateOne({ _id: id }, { $set: { name, page_id: page, provider: 'facebook', enabled: input.enabled,
    interval_minutes: interval, updated_at: new Date(), next_poll_at: new Date(0), status: 'untested', last_error: null },
    $setOnInsert: { created_at: new Date() } }, { upsert: true }); }
  catch (e) { if (e.code === 11000) throw bad(409, 'duplicate_page', 'This Facebook Page already has a source.'); throw e; }
  return { ok: true };
}

export async function makeNewsClient(d, id, input) {
  if (!slug(id)) throw bad(422, 'invalid', 'Choose a 2–64 character application ID.');
  const name = clean(input.name, 120), role = input.role === 'worker' ? 'worker' : 'reader';
  if (!name) throw bad(422, 'invalid', 'Enter the application name.');
  const token = `gkfeed_${id}.${crypto.randomBytes(32).toString('base64url')}`;
  await col(d, 'clients').updateOne({ _id: id }, { $set: { name, role, hash: hash(token), last4: token.slice(-4), enabled: true,
    made_at: new Date() } }, { upsert: true });
  return { token, app: id, role };
}
export async function newsAuth(d, token, worker = false) {
  const match = /^gkfeed_([a-z0-9][a-z0-9_-]{1,63})\.[A-Za-z0-9_-]{43}$/.exec(token || '');
  const doc = match && await col(d, 'clients').findOne({ _id: match[1], enabled: true });
  if (!doc?.hash || !/^[a-f0-9]{64}$/.test(doc.hash) || !crypto.timingSafeEqual(Buffer.from(hash(token), 'hex'), Buffer.from(doc.hash, 'hex'))) throw bad(401, 'unauthorized', 'Send the current application key as Authorization: Bearer <key>.');
  if (worker && doc.role !== 'worker') throw bad(403, 'worker_required', 'Only a collection worker may synchronize sources.');
  return doc;
}

function safeLink(raw, hosts = null) {
  try { const u = new URL(raw); return u.protocol === 'https:' && !u.username && !u.password && (!hosts || hosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) ? u.href : null; } catch { return null; }
}
export function normalizeFacebookPost(post, source) {
  if (!/^\d+_\d+$/.test(post?.id || '') || !post.id.startsWith(source.page_id + '_') || !iso(post.created_time)) return null;
  const text = clean(post.message, 8000), topics = classifyNews(text);
  return { id: `facebook:${post.id}`, provider: 'facebook', provider_id: post.id, source_id: source._id, source_name: source.name,
    source_url: `https://www.facebook.com/${source.page_id}`, original_url: safeLink(post.permalink_url, ['facebook.com']) || `https://www.facebook.com/${post.id}`,
    text, text_truncated: typeof post.message === 'string' && post.message.trim().length > 8000,
    topics, relevant: topics.length > 0, published_at: iso(post.created_time), provider_updated_at: iso(post.updated_time),
    image_url: safeLink(post.full_picture, ['fbcdn.net', 'facebook.com']),
    // Dates, location and funding need extraction/review by consuming apps. Never infer these from post publication time.
    event_start: null, event_end: null, deadline: null, location: null, funding: null,
  };
}

/** Internal GET-only transport. Callers cannot choose the host, HTTP method or arbitrary Graph fields. */
async function facebookRead(config, path, params, fetchImpl) {
  if (!/^v\d{2}\.0$/.test(config.version)) throw bad(422, 'invalid', 'Invalid Graph version.');
  const url = new URL(`https://graph.facebook.com/${config.version}/${path}`);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  if (config.appSecret) url.searchParams.set('appsecret_proof', crypto.createHmac('sha256', config.appSecret).update(config.accessToken).digest('hex'));
  const r = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  let bytes = 0; const chunks = [];
  for await (const chunk of r.body) { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) { await r.body.cancel?.().catch(() => {}); throw bad(502, 'provider_response', 'Meta response exceeded the collection limit.'); } chunks.push(Buffer.from(chunk)); }
  let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad(502, 'provider_response', 'Meta returned an unreadable response.'); }
  if (!r.ok || data.error) {
    const code = Number(data.error?.code);
    // Never store provider messages: they can contain the token or request URL.
    const kind = code === 190 ? 'token_expired' : [10, 200].includes(code) ? 'permission_required' : [4, 17, 32, 613].includes(code) || r.status === 429 ? 'rate_limited' : 'provider_error';
    throw bad(502, kind, kind === 'permission_required' ? 'Meta refused Page content access. Check Page permissions or Page Public Content Access approval.' : kind === 'token_expired' ? 'Meta rejected the access token. Reauthorize this connection.' : 'Meta could not return this Page feed.');
  }
  return data;
}

export async function readFacebookPage(config, pageId, fetchImpl = fetch) {
  if (!/^\d{3,30}$/.test(pageId)) throw bad(422, 'invalid', 'Use a numeric Facebook Page ID.');
  const fields = ['id', 'name', 'link', 'about', 'description', 'category', 'website', 'phone', 'emails', 'location', 'verification_status'];
  const data = await facebookRead(config, pageId, { fields: fields.join(',') }, fetchImpl);
  if (data.id !== pageId) throw bad(502, 'provider_response', 'Meta did not return the requested Page.');
  return Object.fromEntries(fields.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
}

/** Only a constructed Graph URL is requested. Provider paging URLs are never followed. */
export async function facebookBatch(config, source, after = '', fetchImpl = fetch, limit = 100) {
  if (!/^\d{3,30}$/.test(source.page_id)) throw bad(422, 'invalid', 'Invalid Page ID.');
  const data = await facebookRead(config, `${source.page_id}/feed`, {
    fields: 'id,message,created_time,updated_time,permalink_url,full_picture,is_published', limit: String(limit), after,
  }, fetchImpl);
  if (!Array.isArray(data.data)) throw bad(502, 'provider_response', 'Meta returned no feed array.');
  const cursor = data.paging?.next && data.paging?.cursors?.after;
  return { posts: data.data.filter(p => p.is_published !== false), after: typeof cursor === 'string' && cursor.length <= 4000 ? cursor : null };
}

export async function storeNewsPost(d, item, now = new Date()) {
  const fingerprint = hash(JSON.stringify(item));
  if (!transactionsSupported) return serializedStandaloneWrite(d, item, now);
  // Increment + publish commit together. Concurrent collectors serialize on this counter:
  // a consumer can never advance past a smaller change that has not been committed yet.
  try {
    return await d.client.withSession(session => session.withTransaction(async () => {
      const old = await col(d, 'items').findOne({ _id: item.id }, { session });
      if (old?.fingerprint === fingerprint) return false;
      if (!old && await col(d, 'items').countDocuments({}, { session }) >= NEWS_ITEM_CAP) throw bad(507, 'storage_limit', 'News Feed storage limit reached. Archive or reduce the source history before collecting more.');
      const counter = await col(d, 'state').findOneAndUpdate({ _id: 'sequence' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after', session });
      await col(d, 'items').updateOne({ _id: item.id }, { $set: { ...item, fingerprint, change: counter.value, collected_at: now }, $setOnInsert: { first_seen_at: now } }, { upsert: true, session });
      return true;
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
  } catch (error) {
    if (!transactionUnsupported(error)) throw error;
    transactionsSupported = false;
    return serializedStandaloneWrite(d, item, now);
  }
}

export async function syncNewsSource(d, id, { fetchImpl = fetch, now = new Date() } = {}) {
  const config = await readFields(d, 'newsfeed_meta');
  if (!config?.accessToken) throw bad(503, 'setup_required', 'Save the News Feed Meta access token first.');
  const lease = crypto.randomUUID();
  const source = await col(d, 'sources').findOneAndUpdate({ _id: id, enabled: true, page_id: { $type: 'string' },
    $or: [{ lease_until: { $exists: false } }, { lease_until: { $lte: now } }] },
  { $set: { lease, lease_until: new Date(now.getTime() + 600000), last_attempt_at: now } }, { returnDocument: 'after' });
  if (!source) throw bad(409, 'source_busy_or_off', 'This source is disabled, unconfigured or already being collected.');
  let changed = 0, read = 0, after = source.backfill_cursor || '';
  try {
    // Always refresh the newest batch to detect recent edits. Continue initial backfill separately, up to 500 posts per run.
    let batch = await facebookBatch(config, source, '', fetchImpl);
    const process = async (posts) => { for (const post of posts) { const item = normalizeFacebookPost(post, source); if (item) { read++; if (await storeNewsPost(d, item, now)) changed++; } } };
    await process(batch.posts);
    if (!source.backfill_done) {
      after ||= batch.after;
      for (let n = 0; after && n < 4; n++) { batch = await facebookBatch(config, source, after, fetchImpl); await process(batch.posts); after = batch.after; }
    } else after = null;
    await col(d, 'sources').updateOne({ _id: id, lease }, { $set: { status: 'working', last_success_at: now, last_error: null,
      next_poll_at: new Date(now.getTime() + source.interval_minutes * 60000), backfill_cursor: after, backfill_done: !after }, $unset: { lease: '', lease_until: '' } });
    await col(d, 'logs').insertOne({ at: now, source_id: id, ok: true, read, changed });
    return { source_id: id, read, changed };
  } catch (err) {
    const code = err.code && typeof err.code === 'string' && /^[a-z_]+$/.test(err.code) ? err.code : 'collection_failed';
    await col(d, 'sources').updateOne({ _id: id, lease }, { $set: { status: 'error', last_error: code,
      next_poll_at: new Date(now.getTime() + Math.max(source.interval_minutes, 15) * 60000) }, $unset: { lease: '', lease_until: '' } });
    await col(d, 'logs').insertOne({ at: now, source_id: id, ok: false, error: code });
    if (err.status) throw err;
    throw bad(502, 'collection_failed', 'Collection failed; see the source status.');
  }
}
export async function syncNewsDue(d, options = {}) {
  const now = options.now || new Date();
  const sources = await col(d, 'sources').find({ enabled: true, page_id: { $type: 'string' }, next_poll_at: { $lte: now } }).sort({ next_poll_at: 1, _id: 1 }).limit(10).toArray();
  const results = [];
  for (const source of sources) {
    try { results.push({ ok: true, ...await syncNewsSource(d, source._id, { ...options, now }) }); }
    catch (e) { results.push({ source_id: source._id, ok: false, error: e.code || 'collection_failed' }); }
  }
  return { results };
}

export async function listNewsItems(d, params) {
  const raw = params.get('after') || '0', limitRaw = params.get('limit') || '50';
  if (!/^\d{1,15}$/.test(raw) || !/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 100) throw bad(422, 'invalid', 'Use a nonnegative after cursor and a limit from 1 to 100.');
  const query = { change: { $gt: Number(raw) } };
  // Incremental consumers need off-topic edits too, to withdraw an old calendar suggestion.
  if (params.get('relevant') === 'true') query.relevant = true;
  if (params.has('topic')) { if (!Object.hasOwn(NEWS_TOPICS, params.get('topic'))) throw bad(422, 'invalid', 'Unknown topic.'); query.topics = params.get('topic'); }
  if (params.has('source')) { if (!slug(params.get('source'))) throw bad(422, 'invalid', 'Invalid source ID.'); query.source_id = params.get('source'); }
  const rows = await col(d, 'items').find(query).sort({ change: 1 }).limit(Number(limitRaw) + 1).toArray();
  const data = rows.slice(0, Number(limitRaw)).map(({ _id, fingerprint, ...item }) => item);
  return { data, next_after: String(data.at(-1)?.change ?? raw), has_more: rows.length > Number(limitRaw) };
}

const sourceView = ({ _id, lease, lease_until, backfill_cursor, ...s }) => ({ id: _id, ...s });
export async function newsAdminView(d) {
  await initNewsFeed(d);
  const [meta, sources, clients, logs, count] = await Promise.all([
    fieldsStatus(d, 'newsfeed_meta'), col(d, 'sources').find({}).sort({ name: 1 }).limit(500).toArray(),
    col(d, 'clients').find({}, { projection: { hash: 0 } }).sort({ name: 1 }).limit(100).toArray(),
    col(d, 'logs').find({}).sort({ at: -1 }).limit(12).toArray(), col(d, 'items').countDocuments({}),
  ]);
  return { base: NEWS_BASE, pages_base: FACEBOOK_PAGES_BASE, meta, sources: sources.map(sourceView), clients: clients.map(({ _id, ...c }) => ({ id: _id, ...c })), logs,
    count, item_cap: NEWS_ITEM_CAP, retention_days: 90, topics: Object.keys(NEWS_TOPICS), status: !meta.set ? 'needs_setup' : sources.some(s => s.enabled && s.status === 'working' && Date.now() - new Date(s.last_success_at).getTime() < Math.max(s.interval_minutes * 3, 30) * 60000) ? 'collecting' : 'unverified' };
}
export async function newsAdminAction(d, method, path, input) {
  await initNewsFeed(d);
  if (method === 'PUT' && path === '/meta') return saveNewsMeta(d, input);
  if (method === 'POST' && path === '/seed') { await seedNewsSources(d); return { ok: true }; }
  const s = /^\/sources\/([a-z0-9_-]+)(\/sync)?$/.exec(path);
  if (s && method === 'PUT' && !s[2]) return saveNewsSource(d, s[1], input);
  if (s && method === 'POST' && s[2]) return syncNewsSource(d, s[1]);
  if (method === 'POST' && path === '/sync') return syncNewsDue(d);
  const c = /^\/clients\/([a-z0-9_-]+)$/.exec(path);
  if (c && method === 'POST') return makeNewsClient(d, c[1], input);
  if (c && method === 'DELETE') { await col(d, 'clients').updateOne({ _id: c[1] }, { $set: { enabled: false }, $unset: { hash: '' } }); return { ok: true }; }
  throw bad(404, 'not_found', 'No such News Feed action.');
}

const rate = new Map();
export async function newsRequest(d, req, url, { fetchImpl = fetch } = {}) {
  const pagesOnly = url.pathname === FACEBOOK_PAGES_BASE || url.pathname.startsWith(FACEBOOK_PAGES_BASE + '/');
  if (pagesOnly && req.method !== 'GET') throw bad(405, 'read_only', 'Facebook Pages service accepts GET requests only.');
  const path = url.pathname.slice((pagesOnly ? FACEBOOK_PAGES_BASE : NEWS_BASE).length).replace(/\/+$/, '') || '/';
  const client = await newsAuth(d, /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1], req.method === 'POST');
  const now = Date.now(), previous = rate.get(client._id);
  const entry = previous && now - previous.at < 60000 ? previous : { at: now, n: 0 };
  rate.set(client._id, entry);
  if (++entry.n > 120) throw bad(429, 'rate_limited', 'Limit: 120 requests per application per minute.');
  if (rate.size > 1000) for (const [id, item] of rate) if (now - item.at > 60000) rate.delete(id);
  await initNewsFeed(d);
  let response;
  const page = /^\/pages\/(\d{3,30})(\/posts)?$/.exec(path);
  if (req.method === 'GET' && page) {
    const config = await readFields(d, 'newsfeed_meta');
    if (!config?.accessToken) throw bad(503, 'setup_required', 'Facebook Pages access is not configured yet.');
    if (!page[2]) response = { data: await readFacebookPage(config, page[1], fetchImpl) };
    else {
      const after = url.searchParams.get('after') || '', limit = Number(url.searchParams.get('limit') || 25);
      if (after.length > 4000 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw bad(422, 'invalid', 'Use a limit of 1–100 and the provider cursor returned by the previous request.');
      const source = await col(d, 'sources').findOne({ page_id: page[1] }) || { _id: `facebook-${page[1]}`, name: page[1], page_id: page[1] };
      const batch = await facebookBatch(config, source, after, fetchImpl, limit);
      response = { data: batch.posts.map(p => normalizeFacebookPost(p, source)).filter(Boolean), next_after: batch.after, has_more: Boolean(batch.after) };
    }
  }
  else if (req.method === 'GET' && path === '/items') response = await listNewsItems(d, url.searchParams);
  else if (req.method === 'GET' && path === '/sources') response = { data: (await col(d, 'sources').find({}).sort({ name: 1 }).limit(500).toArray()).map(sourceView) };
  else if (req.method === 'GET' && path === '/status') response = { name: 'Facebook Pages Read API', read_only: true, collection_base: NEWS_BASE, pages_base: FACEBOOK_PAGES_BASE,
    meta_configured: Boolean((await readFields(d, 'newsfeed_meta'))?.accessToken),
    items: await col(d, 'items').countDocuments({}), retention_days: 90, item_cap: NEWS_ITEM_CAP, topics: Object.keys(NEWS_TOPICS) };
  else if (req.method === 'POST' && path === '/sync') response = await syncNewsDue(d);
  else throw bad(404, 'not_found', 'No such News Feed endpoint.');
  await col(d, 'clients').updateOne({ _id: client._id }, { $set: { last_seen_at: new Date() }, $inc: { calls: 1 } });
  return response;
}
export async function handleNewsFeed(req, res, url) {
  const publicPage = /^\/30da\/hub\/facebook-pages\/(about|privacy)\/?$/.exec(url.pathname);
  if (publicPage && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" });
    res.end(newsFeedPublicPage(publicPage[1])); req.resume(); return;
  }
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
  try { const { getDb } = await import('./mongo.ts'); send(200, await newsRequest(await getDb(), req, url)); }
  catch (e) { send(e.status || 500, { error: e.status ? e.code : 'server_error', message: e.status ? e.message : 'News Feed is temporarily unavailable.' }); }
  finally { req.resume(); }
}
