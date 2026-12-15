/**
 * GK Newsroom · Opportunities (GET /opportunities, ggmt.sg/newsfeed/opportunities).
 *
 * The reader page of the GK News Feed: public posts of the official Facebook Pages chosen by operators (ministries,
 * agencies, universities, startup-support organisations, funding programmes, event organisers), read through
 * Meta's Graph API by src/lib/hub-news-feed.mjs. Every card keeps its source Page, publication time, text and a
 * link to the original post, because dates and eligibility must be checked against the original announcement.
 *
 * Everything shown comes from third parties: every value is escaped, and links and images are kept only when they
 * are http(s) URLs on Facebook's own hosts.
 */
import crypto from 'node:crypto';
import { NEWS_TOPICS, readNewsFeedItems, perDatabase } from './hub-news-feed.mjs';

export const OPPORTUNITIES_PATH = '/opportunities';
export const OPPORTUNITIES_LIMIT = 60;
export const OPPORTUNITIES_TTL_MS = 60_000;
export const OPPORTUNITIES_TEXT_LIMIT = 600;
export const PRIVACY_URL = 'https://ecom.ggmt.sg/30da/hub/facebook-pages/privacy';
export const SERVICE_URL = 'https://ecom.ggmt.sg/30da/hub/facebook-pages';
export const TITLE = 'Opportunities from official Pages';
export const INTRO = 'Funding calls, grants, hackathons, expos and events announced on the public Facebook Pages of Cambodian ministries, universities and support organisations.';
export const LINK_HOSTS = Object.freeze(['facebook.com']);
export const IMAGE_HOSTS = Object.freeze(['fbcdn.net', 'facebook.com']);

const LABELS = { expo: 'Expos & trade fairs', startup_funding: 'Startup funding & grants', hackathon: 'Hackathons',
  government_investment: 'Government & investment', event: 'Events & training' };
/** A human label for every NEWS_TOPICS key (a new topic gets its key, spaced and capitalised, until it is named here). */
export const TOPIC_LABELS = Object.freeze(Object.fromEntries(Object.keys(NEWS_TOPICS).map(k =>
  [k, LABELS[k] || k.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())])));

// A broken (expired) Facebook CDN image removes its own figure. The page runs no other script: the CSP allows this
// one handler by its hash only.
const IMG_ONERROR = 'this.parentNode.remove()';
const ONERROR_HASH = crypto.createHash('sha256').update(IMG_ONERROR).digest('base64');
export const OPPORTUNITIES_CSP = ["default-src 'none'", 'img-src https://*.fbcdn.net https://*.facebook.com https://facebook.com',
  "style-src 'unsafe-inline'", `script-src 'unsafe-hashes' 'sha256-${ONERROR_HASH}'`, "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'none'"].join('; ');

export function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** An http(s) URL on one of hosts (or a subdomain), returned as https; anything else → null. */
export function safeUrl(raw, hosts) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!hosts.some(h => host === h || host.endsWith('.' + h))) return null;
  u.protocol = 'https:';
  return u.href;
}

/** The topic query value: null for all, a NEWS_TOPICS key, or false when it is not one. */
export function parseTopic(raw) {
  if (raw == null || raw === '' || raw === 'all') return null;
  return typeof raw === 'string' && Object.hasOwn(NEWS_TOPICS, raw) ? raw : false;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CAMBODIA_MS = 7 * 3600_000; // Cambodia keeps UTC+7 all year
const instant = (value) => {
  if (!(typeof value === 'string' || value instanceof Date || typeof value === 'number')) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
};
const when = (value) => { const t = instant(value), d = t === null ? null : new Date(t + CAMBODIA_MS); return d && Number.isFinite(d.getTime()) ? d : null; };
/** "12 Dec 2026", in Cambodia time; '' when not a date. */
export function formatDate(value) {
  const d = when(value);
  return d ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : '';
}
const formatTime = (value) => {
  const d = when(value);
  return d ? `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` : '';
};

/** At most max characters (whole code points), cut at a word break when one is near the end, then "…". */
export function truncateText(text, max = OPPORTUNITIES_TEXT_LIMIT) {
  const s = typeof text === 'string' ? text.trim() : '';
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  let cut = chars.slice(0, max).join('');
  const space = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  if (space > cut.length * 0.8) cut = cut.slice(0, space);
  return cut.trimEnd() + '…';
}
// Escaped first; newlines then become <br> (at most one blank line in a row).
const textHtml = (s) => esc(s).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/\n/g, '<br>');
const topicHref = (topic) => topic ? `${OPPORTUNITIES_PATH}?topic=${encodeURIComponent(topic)}` : OPPORTUNITIES_PATH;

function card(item) {
  const name = typeof item.source_name === 'string' && item.source_name.trim() ? item.source_name.trim().slice(0, 200) : 'Facebook Page';
  const sourceUrl = safeUrl(item.source_url, LINK_HOSTS), originalUrl = safeUrl(item.original_url, LINK_HOSTS);
  const imageUrl = safeUrl(item.image_url, IMAGE_HOSTS);
  const date = formatDate(item.published_at), published = instant(item.published_at);
  const topics = [...new Set(Array.isArray(item.topics) ? item.topics : [])].filter(k => typeof k === 'string' && Object.hasOwn(TOPIC_LABELS, k));
  const text = truncateText(item.text);
  return `<li class="post">
  <article class="card">
    <div class="meta">
      ${sourceUrl ? `<a class="source" href="${esc(sourceUrl)}" target="_blank" rel="noopener">${esc(name)}</a>` : `<span class="source">${esc(name)}</span>`}
      <span class="badge">Facebook Page</span>
      ${date ? `<time datetime="${esc(new Date(published).toISOString())}">${esc(date)}</time>` : ''}
    </div>
    ${topics.length ? `<div class="tags">${topics.map(k => `<a class="tag" href="${esc(topicHref(k))}">${esc(TOPIC_LABELS[k])}</a>`).join('')}</div>` : ''}
    ${text ? `<p class="text">${textHtml(text)}</p>` : ''}
    ${imageUrl ? `<figure class="image"><img src="${esc(imageUrl)}" alt="${esc(name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="${esc(IMG_ONERROR)}"></figure>` : ''}
    ${originalUrl ? `<a class="original" href="${esc(originalUrl)}" target="_blank" rel="noopener noreferrer">View original post on Facebook</a>` : ''}
  </article>
  <p class="note">Check dates and eligibility in the original announcement.</p>
</li>`;
}

const STYLE = `
  * { box-sizing:border-box; margin:0; }
  body { background:#0d1117; color:#e6edf3; font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  a { color:#e3b341; }
  .wrap { max-width:720px; margin:0 auto; padding:16px 14px 48px; }
  .back { display:inline-block; margin-bottom:10px; color:#8b949e; text-decoration:none; font-size:14px; }
  .back:hover, .back:active { color:#e3b341; }
  .eyebrow { color:#e3b341; font-size:13px; font-weight:600; letter-spacing:.02em; }
  h1 { font-size:26px; line-height:1.25; letter-spacing:-.02em; margin-top:2px; }
  .sub { color:#8b949e; font-size:15px; margin-top:6px; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 6px; }
  .chip { flex:0 0 auto; background:#161b22; color:#c9d1d9; border:1px solid #30363d; border-radius:999px; padding:6px 14px; font-size:13px; text-decoration:none; }
  .chip:hover { border-color:#e3b341; }
  .chip.on { color:#0d1117; background:#e3b341; border-color:#e3b341; font-weight:600; }
  .count { color:#8b949e; font-size:13px; margin-top:6px; }
  .posts { list-style:none; padding:0; }
  .post { margin-top:14px; }
  .card { background:#161b22; border:1px solid #30363d; border-radius:14px; padding:14px; }
  .meta { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; }
  .source { color:#e6edf3; font-weight:700; text-decoration:none; overflow-wrap:anywhere; }
  a.source:hover { color:#e3b341; text-decoration:underline; }
  .badge { font-size:11px; color:#9cc3ff; border:1px solid #1877f266; background:#1877f21a; border-radius:999px; padding:1px 8px; }
  time { color:#8b949e; font-size:13px; margin-left:auto; }
  .tags { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .tag { font-size:12px; color:#e3b341; border:1px solid #e3b34155; border-radius:999px; padding:1px 9px; text-decoration:none; }
  .text { margin-top:10px; color:#c9d1d9; font-size:15px; overflow-wrap:anywhere; }
  .image { margin-top:12px; }
  .image img { display:block; width:100%; max-height:480px; object-fit:contain; background:#0d1117; border-radius:10px; }
  .original { display:inline-block; margin-top:14px; background:#1877f2; color:#fff; font-weight:600; font-size:14px;
              text-decoration:none; border-radius:10px; padding:10px 16px; }
  .original:hover, .original:focus { background:#166fe0; }
  .note { color:#8b949e; font-size:12.5px; margin:6px 4px 0; }
  .empty { background:#161b22; border:1px solid #30363d; border-radius:14px; padding:26px 18px; margin-top:16px; text-align:center; color:#c9d1d9; }
  .empty p + p { margin-top:8px; font-size:14px; color:#8b949e; }
  footer { color:#8b949e; font-size:12.5px; text-align:center; margin-top:36px; line-height:1.6; }
  footer a { color:#c9d1d9; }
  @media (max-width:480px) { h1 { font-size:22px; } time { margin-left:0; width:100%; } }
`;

function shell(body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(TITLE)} · GK Newsroom</title>
<meta name="description" content="${esc(INTRO)}">
<meta property="og:title" content="${esc(TITLE)} · GK Newsroom">
<meta property="og:description" content="${esc(INTRO)}">
<meta property="og:type" content="website">
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
  <a class="back" href="/">← GK Newsroom</a>
${body}
  <footer>
    <p>Collected from public Facebook Pages through Meta's official Graph API by GK News Feed (GGMT PTE. LTD.).</p>
    <p><a href="${esc(PRIVACY_URL)}">Data and privacy</a> · <a href="${esc(SERVICE_URL)}">Facebook Pages Read API service</a></p>
  </footer>
</div>
</body>
</html>`;
}

/** The page for items (newest first), as the loader returns them. Pure: same input, same HTML. */
export function renderOpportunitiesPage(items, { topic = null, now = new Date() } = {}) {
  const active = parseTopic(topic) || null;
  const list = (Array.isArray(items) ? items : []).filter(it => it && typeof it === 'object');
  const chips = [[null, 'All'], ...Object.entries(TOPIC_LABELS)].map(([key, label]) =>
    `<a class="chip${key === active ? ' on' : ''}" href="${esc(topicHref(key))}"${key === active ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('');
  const updated = formatDate(now) ? `updated ${esc(formatDate(now))}, ${esc(formatTime(now))} Cambodia time` : '';
  const main = list.length
    ? `<p class="count">Newest ${list.length} post${list.length === 1 ? '' : 's'}${active ? ` in ${esc(TOPIC_LABELS[active])}` : ''}${updated ? ` · ${updated}` : ''}</p>
  <ol class="posts">
${list.map(card).join('\n')}
  </ol>`
    : `<div class="empty">
    <p><strong>${active ? `No recent posts in ${esc(TOPIC_LABELS[active])}.` : 'No posts have been collected yet.'}</strong></p>
    <p>${active ? `<a href="${esc(OPPORTUNITIES_PATH)}">Show all topics</a>` : 'New announcements from the selected official Pages appear here after the next collection run.'}</p>
  </div>`;
  return shell(`  <header>
    <p class="eyebrow">GK Newsroom · GK News Feed</p>
    <h1>${esc(TITLE)}</h1>
    <p class="sub">${esc(INTRO)}</p>
  </header>
  <nav class="chips" aria-label="Filter by topic">${chips}</nav>
  <main>
  ${main}
  </main>`);
}

/** Shown with status 503 when the feed database cannot be read. No error details. */
export function renderOpportunitiesUnavailable() {
  return shell(`  <header>
    <p class="eyebrow">GK Newsroom · GK News Feed</p>
    <h1>${esc(TITLE)}</h1>
  </header>
  <main>
  <div class="empty">
    <p><strong>Opportunities are temporarily unavailable.</strong></p>
    <p>Please try again in a few minutes.</p>
  </div>
  </main>`);
}

// Newest posts per database and topic for OPPORTUNITIES_TTL_MS, kept on the MongoClient and database name (getDb
// returns a new Db object on every request). The promise is kept, so concurrent visitors share one query; a failed
// read is forgotten at once and the next visitor tries again.
const caches = new WeakMap();
export async function loadOpportunities(d, { topic = null, now = Date.now(), read = readNewsFeedItems, ttlMs = OPPORTUNITIES_TTL_MS } = {}) {
  if (topic !== null && parseTopic(topic) !== topic) throw Object.assign(new Error('Unknown topic.'), { status: 422, code: 'invalid' });
  const t = now instanceof Date ? now.getTime() : Number(now);
  const { entries: cache, name } = perDatabase(caches, d);
  const key = `${name}|${topic || '*'}`, hit = cache.get(key);
  // A visitor whose clock reading is a little older than the cached read (it waited longer for getDb) still shares it.
  if (hit && Math.abs(t - hit.at) < ttlMs) return hit.items;
  const items = Promise.resolve().then(() => read(d, { topic, limit: OPPORTUNITIES_LIMIT }));
  cache.set(key, { at: t, items });
  items.catch(() => { if (cache.get(key)?.items === items) cache.delete(key); });
  return items;
}

const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin', 'Content-Security-Policy': OPPORTUNITIES_CSP };

/** GET/HEAD /opportunities[?topic=<NEWS_TOPICS key>]. getDb is injected (serve-web's Mongo connection). */
export async function handleOpportunities(req, res, url, { getDb, now = () => new Date(), log = console.error } = {}) {
  req.resume?.();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Method not allowed');
    return;
  }
  const topic = parseTopic(url.searchParams.get('topic'));
  if (topic === false) {
    res.writeHead(302, { Location: OPPORTUNITIES_PATH, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  let items;
  const at = now();
  try { items = await loadOpportunities(await getDb(), { topic, now: at }); }
  catch (err) {
    // Name and code only: a driver message can carry the database host.
    const name = /^[A-Za-z]{1,60}$/.test(err?.name || '') ? err.name : 'Error', code = /^[A-Za-z0-9_]{1,40}$/.test(String(err?.code ?? '')) ? ` ${err.code}` : '';
    log(`[opportunities] feed unavailable: ${name}${code}`);
    res.writeHead(503, { ...HTML_HEADERS, 'Cache-Control': 'no-store', 'Retry-After': '60' });
    res.end(renderOpportunitiesUnavailable());
    return;
  }
  res.writeHead(200, { ...HTML_HEADERS, 'Cache-Control': 'public, max-age=60' });
  res.end(renderOpportunitiesPage(items, { topic, now: at }));
}
