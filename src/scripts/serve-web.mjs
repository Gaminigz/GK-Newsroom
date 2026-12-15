/**
 * GK Ai Newsroom — public reader page.
 *
 * A tiny zero-dependency HTTP server (node http + the mongodb driver we
 * already ship) that renders the daily feed straight from Mongo:
 *
 *   GET /                      landing page — three topic tiles, stacked
 *                              mobile-first: 3una5aha (Sri Lankan food),
 *                              Ai News, GK SMART Accounting
 *   GET /ai                    the Ai feed (news + History/Timeline series
 *                              + Winamp-style podcast player), server-rendered
 *   GET /food                  3una5aha — Sri Lankan food (coming soon)
 *   GET /accounting            GK SMART Accounting (coming soon)
 *   GET /opportunities         posts of official Facebook Pages from the GK
 *                              News Feed (?topic=<NEWS_TOPICS key> filters)
 *   GET /podcast/latest.wav    latest ready episode audio
 *   GET /podcast/<date>.wav    a specific episode ("YYYY-MM-DD")
 *   GET /healthz               JSON liveness probe for Railway
 *
 * The player lists EVERY ready episode from `ai_feed_podcast` (they live in
 * Mongo forever once generated, so the back-catalog streams instantly) —
 * numbered Episode 1 = the oldest, with a dropdown to jump between days.
 *
 * Runs as the second Railway service in the gk-newsroom project (config in
 * railway.web.json). The cron worker writes Mongo; this reads it. Renders
 * are cached in-memory for 5 minutes so a social-media spike costs one
 * Mongo query per window, not one per visitor.
 *
 * Usage:  npm run web     (PORT env override, defaults 8080)
 */

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getDb } from "../lib/mongo.ts";
import { getEpisodeAudio, listEpisodes } from "../lib/podcast.ts";
import { handleAdmin } from "../lib/admin.mjs";
import { handleLeads, hasLeadsSession } from "../lib/leads.mjs";
import { handleGarments } from "../lib/garment-directory.mjs";
import { handleAssociations } from "../lib/garment-associations.mjs";
import { handleApp } from "../lib/app.mjs";
import { handleThirtyDaAdmin } from "../lib/thirtyda-admin.mjs";
import { handleThirtyDaApp } from "../lib/thirtyda-app.mjs";
import { handleThirtyDaHub } from "../lib/thirtyda-hub-wan.mjs";
import { handleOpportunities } from "../lib/newsroom-opportunities.mjs";
import { getSpiceAudio, listSpiceEpisodes } from "../lib/spice-podcast.ts";
import { getGovAudio, listGovEpisodes } from "../lib/gov-podcast.ts";
import { SPICES } from "../data/spices.ts";
import { GOV_SOURCES } from "../data/gov-sources.ts";
import { LANKA_SPICES_FLAT_ENTRIES } from "../data/lanka-spices.mjs";
import { LANKA_DISHES_FLAT_ENTRIES } from "../data/lanka-dishes-150.mjs";
import { LANKA_BAKERY_FLAT_ENTRIES } from "../data/lanka-bakery.mjs";
import { isoToFlag } from "../lib/ai-country-fetch.ts";

const PORT = Number(process.env.PORT || 8080);
const CACHE_MS = 5 * 60 * 1000;

function hasCalendarFeedToken(req) {
  const expected = process.env.CALENDAR_FEED_TOKEN;
  const supplied = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!expected || !supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function calendarFeedDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

async function loadCalendarFeed() {
  const db = await getDb();
  const fields = { title: 1, url: 1, source: 1, publishedAt: 1, createdAt: 1 };
  const [funding, brands, garments] = await Promise.all([
    db.collection("ai_country_items")
      .find({ relevant: { $ne: false } }, { projection: { ...fields, country: 1, topic: 1 } })
      .sort({ publishedAt: -1 }).limit(300).toArray(),
    db.collection("brand_signals")
      .find({ signal: true }, { projection: { ...fields, brand: 1 } })
      .sort({ publishedAt: -1 }).limit(300).toArray(),
    db.collection("garment_press_items")
      .find({}, { projection: fields })
      .sort({ publishedAt: -1 }).limit(300).toArray(),
  ]);

  const rows = [
    ...funding.map((doc) => ({ ...doc, category: "AI FUNDING", detail: doc.country, topic: doc.topic })),
    ...brands.map((doc) => ({ ...doc, category: "BRAND AI", detail: doc.brand })),
    ...garments.map((doc) => ({ ...doc, category: "GARMENTS" })),
  ];
  const seen = new Set();
  return rows.flatMap((doc) => {
    const url = typeof doc.url === "string" ? doc.url : "";
    const publishedAt = calendarFeedDate(doc.publishedAt ?? doc.createdAt);
    if (!doc.title || !publishedAt || !/^https:\/\//i.test(url) || seen.has(url)) return [];
    seen.add(url);
    return [{
      title: String(doc.title), url, publishedAt,
      source: String(doc.source ?? ""), category: doc.category,
      detail: String(doc.detail ?? ""), topic: String(doc.topic ?? ""),
    }];
  }).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

/* ---------------------------------------------------------------- data */

async function loadFeed() {
  const db = await getDb();
  const col = db.collection("ai_feed_items");

  const [news, history, timeline, episodes] = await Promise.all([
    col
      .find({ series: { $exists: false } })
      .sort({ publishedAt: -1 })
      .limit(40)
      .toArray(),
    col.find({ series: "history" }).sort({ seriesEpisode: 1 }).toArray(),
    col.find({ series: "timeline" }).sort({ seriesReleased: -1 }).toArray(),
    // Full back-catalog, newest first. Episode 1 = the oldest ready one.
    listEpisodes(366).catch(() => []),
  ]);

  return { news, history, timeline, episodes };
}

/* ---- country-by-country AI activity (ai_country_items) ---------------- */

/** One row per country that has news, newest activity first. Auto-grows. */
async function loadCountryIndex() {
  const db = await getDb();
  const rows = await db.collection("ai_country_items").aggregate([
    { $match: { relevant: { $ne: false } } },
    { $group: {
        _id: "$iso",
        country: { $first: "$country" },
        count: { $sum: 1 },
        latest: { $max: "$publishedAt" },
    } },
    { $sort: { count: -1, latest: -1 } },
  ]).toArray();
  return rows.filter((r) => r._id);
}

/** All items for one country, split into funding vs government, newest first. */
async function loadCountry(iso) {
  const db = await getDb();
  const items = await db.collection("ai_country_items")
    .find({ iso, relevant: { $ne: false } }).sort({ publishedAt: -1 }).limit(120).toArray();
  const country = items[0]?.country || iso;
  return {
    iso, country,
    funding: items.filter((i) => i.topic === "funding"),
    government: items.filter((i) => i.topic === "government"),
  };
}

/* ------------------------------------------------------------- helpers */

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function timeAgo(ms) {
  if (!ms) return "";
  const diff = Date.now() - ms;
  const h = Math.floor(diff / 3_600_000);
  if (h < 1) return "just now";
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d}d ago`;
}

/** "YYYY-MM-DD" → "DD.MM.YYYY" for the player display. */
function fmtDate(key) {
  const [y, m, d] = String(key).split("-");
  return d && m && y ? `${d}.${m}.${y}` : String(key);
}

function fmtDur(sec) {
  if (!sec || !Number.isFinite(sec)) return "–:––";
  const m = Math.floor(sec / 60);
  const s = String(Math.round(sec % 60)).padStart(2, "0");
  return `${m}:${s}`;
}

/** Only real http(s) images qualify for og:image (data-URI SVGs do not). */
function firstShareImage(news) {
  for (const it of news) {
    if (it.image && /^https?:\/\//.test(it.image)) return it.image;
  }
  return null;
}

/* -------------------------------------------------------------- render */

function card(it, id) {
  const kind = it.series === "history" ? "history" : it.series === "timeline" ? "timeline" : "news";
  const seriesPill =
    it.series === "history"
      ? `<span class="pill series">\u{1F4DA} Yai History · EP${esc(it.seriesEpisode)}</span>`
      : it.series === "timeline"
        ? `<span class="pill series">\u{1F570} Timeline · ${esc(it.seriesBrand ?? "")}</span>`
        : `<span class="pill src">${esc(it.source ?? "")}</span>`;
  const tags = [...(it.brands ?? []), ...(it.topics ?? [])]
    .slice(0, 4)
    .map((t) => `<span class="pill tag">${esc(t)}</span>`)
    .join("");
  const img = it.image
    ? `<img class="thumb" src="${esc(it.image)}" alt="" loading="lazy" onerror="this.remove()">`
    : "";
  const when = it.series ? "" : `<span class="when">${timeAgo(it.publishedAt)}</span>`;
  const href = it.url && /^https?:\/\//.test(it.url) ? esc(it.url) : null;
  const title = href
    ? `<a href="${href}" target="_blank" rel="noopener">${esc(it.title)}</a>`
    : esc(it.title);

  return `<article class="card"${id ? ` id="${id}"` : ""} data-kind="${kind}">
    ${img}
    <div class="body">
      <div class="meta">${seriesPill}${when}</div>
      <h2>${title}</h2>
      <p>${esc(it.summary ?? "")}</p>
      <div class="tags">${tags}</div>
    </div>
  </article>`;
}

/**
 * The "streamer" — one Winamp-style radio player pinned to the top of
 * every channel. items: [{ k(audio key), t(LCD title), row(list label),
 * d(duration str), card?(CSS selector to pull under the player when
 * picked), subs?(lines shown in the pull-under panel) }]. base is the
 * audio URL prefix; k + ".wav" is appended.
 */
function streamer({ items, base }) {
  if (!items?.length) return "";
  const cur = items[0];
  const rows = items
    .map(
      (e, i) =>
        `<li data-i="${i}"${i === 0 ? ' class="on"' : ""}><span class="n">${esc(e.row)}</span><span class="t">${esc(e.d)}</span></li>`,
    )
    .join("");
  return `<section class="wa" id="wa">
    <div class="wa-row">
      <button class="wa-b" id="waPrev" aria-label="Previous">⏮</button>
      <button class="wa-b wa-main" id="waPlay" aria-label="Play">▶</button>
      <button class="wa-b" id="waNext" aria-label="Next">⏭</button>
      <div class="wa-lcd">
        <div class="wa-lcd-top" id="waTitle">${esc(cur.t)}</div>
        <div class="wa-lcd-sub"><span id="waCur">0:00</span> / <span id="waDur">${esc(cur.d)}</span></div>
      </div>
      <button class="wa-b wa-drop" id="waDrop" aria-label="Topics">▾</button>
    </div>
    <div class="wa-seek" id="waSeek"><div class="wa-fill" id="waFill"></div></div>
    <ol class="wa-list" id="waList" hidden>${rows}</ol>
    <audio id="waAudio" preload="none"></audio>
    <script id="waData" type="application/json">${JSON.stringify({ base, items })}</script>
  </section>
  <div class="wa-sub" id="waSub" hidden></div>`;
}

/** Streamer CSS — shared by all three channels (sticky at top). */
const WA_CSS = `
  .wa { position:sticky; top:8px; z-index:40; margin:16px 0 6px; border:1px solid #14161b; border-radius:10px;
        background:linear-gradient(#343a46,#20242c); box-shadow:0 4px 14px #000a; overflow:hidden; }
  .wa-row { display:flex; align-items:center; gap:8px; padding:8px 10px 6px; }
  .wa-b { flex:0 0 auto; width:34px; height:30px; border-radius:6px; cursor:pointer; color:#cdd3dd;
          background:linear-gradient(#4a5160,#2b303a); border:1px solid #171a20;
          box-shadow:inset 0 1px 0 #ffffff22; font-size:13px; line-height:1; }
  .wa-b:active { background:linear-gradient(#2b303a,#4a5160); }
  .wa-main { width:42px; font-size:15px; color:#e3b341; }
  .wa-lcd { flex:1 1 auto; min-width:0; background:#080d09; border:1px solid #000;
            border-radius:5px; padding:4px 10px 5px; box-shadow:inset 0 2px 6px #000c; }
  .wa-lcd-top { color:#39ff88; font:600 12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;
                letter-spacing:.06em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                text-shadow:0 0 6px #39ff8877; }
  .wa-lcd-sub { color:#2bcf6e; font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace; opacity:.9; }
  .wa-drop { font-size:15px; transition:transform .18s; }
  .wa-drop.open { transform:rotate(180deg); }
  .wa-seek { height:8px; margin:0 10px 9px; border-radius:4px; background:#12151b;
             box-shadow:inset 0 1px 3px #000a; cursor:pointer; }
  .wa-fill { height:100%; width:0%; border-radius:4px;
             background:linear-gradient(90deg,#e3b341,#f37021); box-shadow:0 0 6px #f3702188; }
  .wa-list { list-style:none; max-height:224px; overflow-y:auto; border-top:1px solid #14161b;
             background:#101318; padding:4px 0; margin:0; }
  .wa-list li { display:flex; gap:10px; align-items:baseline; padding:8px 14px; cursor:pointer;
                font:12.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace; color:#aab3bf; }
  .wa-list li:hover { background:#181d25; }
  .wa-list li.on { color:#39ff88; }
  .wa-list li.on .n::before { content:"▸ "; }
  .wa-list .n { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .wa-list .t { width:44px; text-align:right; color:#6b7480; }
  .wa-sub { border:1px solid #14161b; border-radius:10px; margin:8px 0 4px; background:#0c1015; padding:9px 14px;
            font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace; color:#8fe0b2; }
  .wa-sub div::before { content:"· "; color:#4a7c60; }
  .playing-card { outline:2px solid #e3b341; outline-offset:-1px; }
`;

/** Streamer behavior — pick a topic → play + pull its visual under the player. */
const WA_JS = `
  window.waPick = null;
  (() => {
    const data = document.getElementById("waData");
    if (!data) return;
    const { base, items } = JSON.parse(data.textContent);
    const audio = document.getElementById("waAudio");
    const play = document.getElementById("waPlay");
    const prev = document.getElementById("waPrev");
    const next = document.getElementById("waNext");
    const drop = document.getElementById("waDrop");
    const listEl = document.getElementById("waList");
    const sub = document.getElementById("waSub");
    const title = document.getElementById("waTitle");
    const cur = document.getElementById("waCur");
    const dur = document.getElementById("waDur");
    const seek = document.getElementById("waSeek");
    const fill = document.getElementById("waFill");
    let i = 0, loaded = false;
    const mmss = (s) => isFinite(s) ? Math.floor(s/60) + ":" + String(Math.floor(s%60)).padStart(2,"0") : "–:––";

    function show(idx, pull) {
      i = idx; loaded = false;
      const e = items[i];
      title.textContent = e.t;
      dur.textContent = e.d; cur.textContent = "0:00"; fill.style.width = "0%";
      listEl.querySelectorAll("li").forEach((li, k) => li.classList.toggle("on", k === i));
      sub.hidden = !(e.subs && e.subs.length);
      if (!sub.hidden) sub.innerHTML = [...new Set(e.subs)].map((s) => "<div>" + s.replace(/</g,"&lt;") + "</div>").join("");
      document.querySelectorAll(".playing-card").forEach((el) => el.classList.remove("playing-card"));
      if (pull && e.card) {
        const el = document.querySelector(e.card);
        if (el) { el.classList.add("playing-card"); el.scrollIntoView({ behavior: "smooth", block: "start" }); }
      }
    }
    function start(idx) {
      show(idx, true);
      audio.src = base + items[i].k + ".wav"; loaded = true;
      listEl.hidden = true; drop.classList.remove("open");
      audio.play();
    }
    window.waPick = (k) => { const idx = items.findIndex((e) => e.k === k); if (idx > -1) start(idx); };

    play.addEventListener("click", () => {
      if (!loaded) { start(i); return; }
      if (audio.paused) audio.play(); else audio.pause();
    });
    audio.addEventListener("play",  () => { play.textContent = "⏸"; });
    audio.addEventListener("pause", () => { play.textContent = "▶"; });
    audio.addEventListener("ended", () => { if (i < items.length - 1) start(i + 1); });
    audio.addEventListener("loadedmetadata", () => { dur.textContent = mmss(audio.duration); });
    audio.addEventListener("timeupdate", () => {
      cur.textContent = mmss(audio.currentTime);
      if (audio.duration) fill.style.width = (audio.currentTime / audio.duration * 100) + "%";
    });
    prev.addEventListener("click", () => { if (i > 0) start(i - 1); });
    next.addEventListener("click", () => { if (i < items.length - 1) start(i + 1); });
    seek.addEventListener("click", (ev) => {
      if (!audio.duration) return;
      const r = seek.getBoundingClientRect();
      audio.currentTime = ((ev.clientX - r.left) / r.width) * audio.duration;
    });
    drop.addEventListener("click", () => { listEl.hidden = !listEl.hidden; drop.classList.toggle("open", !listEl.hidden); });
    listEl.addEventListener("click", (ev) => { const li = ev.target.closest("li"); if (li) start(Number(li.dataset.i)); });
    show(0, false);
  })();
`;

/** Shared page skeleton for landing + coming-soon pages (no Mongo needed). */
function shell({ title, desc, body, image, url, keywords, jsonLd }) {
  const ogImage = image ? `\n<meta property="og:image" content="${esc(image)}">\n<meta name="twitter:image" content="${esc(image)}">` : "";
  const ogUrl = url ? `\n<meta property="og:url" content="${esc(url)}">\n<link rel="canonical" href="${esc(url)}">` : "";
  const kw = keywords ? `\n<meta name="keywords" content="${esc(keywords)}">` : "";
  const ld = jsonLd ? `\n<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">${kw}
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">${ogImage}${ogUrl}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">${ld}
<style>
  * { box-sizing:border-box; margin:0; }
  body { background:#0d1117; color:#e6edf3; font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:680px; margin:0 auto; padding:20px 14px 40px; min-height:100vh; display:flex; flex-direction:column; }
  header { position:relative; }
  header h1 { font-size:28px; letter-spacing:-.02em; }
  header h1 em { color:#e3b341; font-style:normal; }
  header .sub { color:#8b949e; font-size:14px; margin:2px 0 18px; }
  .admin-corner { position:absolute; top:2px; right:0; width:34px; height:34px; display:flex; align-items:center;
                  justify-content:center; border-radius:10px; background:#ffffff0d; border:1px solid #ffffff1c;
                  text-decoration:none; font-size:15px; opacity:.7; }
  .admin-corner:active, .admin-corner:hover { opacity:1; background:#ffffff1a; }
  .tiles { display:flex; flex-direction:column; gap:14px; flex:1; }
  .tile { display:flex; flex-direction:column; justify-content:center; gap:6px; min-height:150px;
          border-radius:18px; padding:22px 22px; text-decoration:none; border:1px solid #ffffff1c;
          box-shadow:0 4px 14px #0007; }
  .tile:active { filter:brightness(1.12); }
  .tile .emoji { font-size:34px; line-height:1; }
  .tile .icon { line-height:1; filter:drop-shadow(0 5px 8px #0008); }
  .tile .icon img { width:60px; height:60px; object-fit:contain; border-radius:14px; }
  .tile h2 { color:#fff; font-size:23px; letter-spacing:-.01em; }
  .tile p { color:#ffffffc9; font-size:14px; }
  .tile .go { color:#ffffffee; font-size:13px; font-weight:600; margin-top:4px; }
  .t-food { background:linear-gradient(135deg,#8a3f12,#c2611c 55%,#e08a2e); }
  .t-ai   { background:linear-gradient(135deg,#0a1f47,#173a7a 60%,#2a5cb8); }
  .t-acct { background:linear-gradient(135deg,#0b3d2e,#14654a 60%,#1e8f66); }
  .t-shop { background:linear-gradient(135deg,#7a2e12,#c2410c 55%,#ff9d6c); }
  .t-opp  { background:linear-gradient(135deg,#3b1d5e,#5b2a8c 60%,#7c4dbd); }
  .tile .lock { font-size:13px; opacity:.75; margin-left:6px; }
  .soon { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; gap:10px; }
  .soon .emoji { font-size:64px; }
  .soon h2 { font-size:24px; }
  .soon p { color:#8b949e; max-width:400px; }
  .back { display:inline-block; margin-bottom:14px; color:#8b949e; text-decoration:none; font-size:14px; }
  .back:active, .back:hover { color:#e3b341; }
  footer { color:#8b949e; font-size:12px; text-align:center; margin-top:28px; }
</style>
</head>
<body><div class="wrap">${body}<footer>GK Newsroom · ggmt.sg · build 8.7-eve</footer></div></body>
</html>`;
}

/* Glossy 3D-style tile icons — inline SVG, no external assets. */
const ICONS = {
  food: `<svg viewBox="0 0 64 64" width="54" height="54" aria-hidden="true">
    <defs>
      <radialGradient id="fBowl" cx="0.35" cy="0.25" r="1"><stop offset="0" stop-color="#ffd9a0"/><stop offset="0.55" stop-color="#e8801f"/><stop offset="1" stop-color="#96380c"/></radialGradient>
      <linearGradient id="fRim" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe9c4"/><stop offset="1" stop-color="#c2611c"/></linearGradient>
    </defs>
    <path d="M20 14c-2 5 3 6 1 11" stroke="#ffffff88" stroke-width="3.4" fill="none" stroke-linecap="round"/>
    <path d="M32 10c-2 5 3 6 1 11" stroke="#ffffffaa" stroke-width="3.4" fill="none" stroke-linecap="round"/>
    <path d="M44 14c-2 5 3 6 1 11" stroke="#ffffff88" stroke-width="3.4" fill="none" stroke-linecap="round"/>
    <ellipse cx="32" cy="42" rx="24" ry="14" fill="url(#fBowl)"/>
    <ellipse cx="32" cy="34" rx="24" ry="9" fill="url(#fRim)"/>
    <ellipse cx="32" cy="34" rx="19" ry="6.5" fill="#8a3510"/>
    <ellipse cx="28" cy="33" rx="9" ry="3" fill="#d96d1d"/>
    <ellipse cx="24" cy="47" rx="7" ry="3.4" fill="#ffffff2e"/>
  </svg>`,
  ai: `<svg viewBox="0 0 64 64" width="54" height="54" aria-hidden="true">
    <defs>
      <radialGradient id="aHead" cx="0.32" cy="0.22" r="1.1"><stop offset="0" stop-color="#9dc4ff"/><stop offset="0.5" stop-color="#3f74d8"/><stop offset="1" stop-color="#122a63"/></radialGradient>
      <radialGradient id="aEye" cx="0.4" cy="0.35" r="0.9"><stop offset="0" stop-color="#d8fff2"/><stop offset="1" stop-color="#27e0a5"/></radialGradient>
    </defs>
    <line x1="32" y1="6" x2="32" y2="14" stroke="#9dc4ff" stroke-width="3.2" stroke-linecap="round"/>
    <circle cx="32" cy="6.5" r="3.4" fill="#ffd056"/>
    <rect x="10" y="14" width="44" height="38" rx="12" fill="url(#aHead)"/>
    <rect x="4" y="28" width="5" height="12" rx="2.5" fill="#2b52a8"/>
    <rect x="55" y="28" width="5" height="12" rx="2.5" fill="#2b52a8"/>
    <circle cx="23" cy="32" r="6" fill="url(#aEye)"/>
    <circle cx="41" cy="32" r="6" fill="url(#aEye)"/>
    <rect x="24" y="43" width="16" height="3.6" rx="1.8" fill="#0e2250"/>
    <ellipse cx="21" cy="19.5" rx="10" ry="3.4" fill="#ffffff3a"/>
  </svg>`,
  acct: `<svg viewBox="0 0 64 64" width="54" height="54" aria-hidden="true">
    <defs>
      <linearGradient id="cBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7dedb9"/><stop offset="1" stop-color="#0f7a4e"/></linearGradient>
      <radialGradient id="cCoin" cx="0.35" cy="0.3" r="1"><stop offset="0" stop-color="#ffe9a3"/><stop offset="1" stop-color="#d99b16"/></radialGradient>
    </defs>
    <g>
      <rect x="10" y="36" width="10" height="20" rx="2" fill="url(#cBar)"/><path d="M20 36l4-3v20l-4 3z" fill="#0a5c3a"/><path d="M10 36l4-3h10l-4 3z" fill="#a5f5cf"/>
      <rect x="27" y="26" width="10" height="30" rx="2" fill="url(#cBar)"/><path d="M37 26l4-3v30l-4 3z" fill="#0a5c3a"/><path d="M27 26l4-3h10l-4 3z" fill="#a5f5cf"/>
      <rect x="44" y="16" width="10" height="40" rx="2" fill="url(#cBar)"/><path d="M54 16l4-3v40l-4 3z" fill="#0a5c3a"/><path d="M44 16l4-3h10l-4 3z" fill="#a5f5cf"/>
    </g>
    <circle cx="18" cy="18" r="10" fill="url(#cCoin)"/>
    <text x="18" y="23" text-anchor="middle" font-family="Arial" font-size="13" font-weight="800" fill="#8a5f00">$</text>
    <ellipse cx="14.5" cy="14" rx="4.5" ry="2.6" fill="#ffffff55"/>
  </svg>`,
  admin: `<svg viewBox="0 0 64 64" width="54" height="54" aria-hidden="true">
    <defs>
      <linearGradient id="lBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f3d675"/><stop offset="1" stop-color="#c99a2e"/></linearGradient>
    </defs>
    <rect x="14" y="28" width="36" height="28" rx="8" fill="url(#lBody)"/>
    <path d="M20 28v-6a12 12 0 0 1 24 0v6" fill="none" stroke="#c99a2e" stroke-width="6" stroke-linecap="round"/>
    <circle cx="32" cy="40" r="6" fill="#5c4416"/>
    <rect x="29" y="44" width="6" height="9" rx="3" fill="#5c4416"/>
  </svg>`,
  shop: `<svg viewBox="0 0 64 64" width="54" height="54" aria-hidden="true">
    <defs>
      <linearGradient id="sRoof" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff9d6c"/><stop offset="1" stop-color="#c2410c"/></linearGradient>
      <linearGradient id="sBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe9d6"/><stop offset="1" stop-color="#e8c39e"/></linearGradient>
    </defs>
    <path d="M10 26l4-14h36l4 14z" fill="url(#sRoof)"/>
    <rect x="12" y="26" width="40" height="26" rx="3" fill="url(#sBody)"/>
    <rect x="26" y="34" width="12" height="18" rx="1.5" fill="#7a4a26"/>
    <rect x="16" y="32" width="8" height="8" rx="1" fill="#8ab4e8"/>
    <rect x="40" y="32" width="8" height="8" rx="1" fill="#8ab4e8"/>
    <ellipse cx="20" cy="20" rx="8" ry="2.6" fill="#ffffff55"/>
  </svg>`,
};

function landingPage() {
  return shell({
    title: "GK Newsroom",
    desc: "3una5aha Sri Lankan food · the daily Ai brief · GK SMART accounting.",
    body: `
  <header>
    <h1>GK <em>Newsroom</em></h1>
    <div class="sub">Pick your channel.</div>
    <a class="admin-corner" href="/admin" title="Superadmin console (private)">🔒</a>
  </header>
  <nav class="tiles">
    <a class="tile t-acct" href="/accounting">
      <span class="icon"><img src="/assets/tile-acct.png" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display=''"><span style="display:none">${ICONS.acct}</span></span>
      <h2>GK SMART Business News Feed</h2>
      <p>Cambodia's tax, customs & business announcements — translated from Khmer, daily.</p>
      <span class="go">Open →</span>
    </a>
    <a class="tile t-opp" href="/opportunities">
      <span class="emoji" aria-hidden="true">\u{1F4E3}</span>
      <h2>Opportunities</h2>
      <p>Funding calls, grants, hackathons, expos and events from official Cambodian Pages.</p>
      <span class="go">Open →</span>
    </a>
    <a class="tile t-food" href="/food">
      <span class="icon"><img src="/assets/tile-food.png" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display=''"><span style="display:none">${ICONS.food}</span></span>
      <h2>3una5aha</h2>
      <p>Sri Lankan food — the island's spices, stories and recipes.</p>
      <span class="go">Open →</span>
    </a>
    <a class="tile t-ai" href="/ai">
      <span class="icon"><img src="/assets/tile-ai.png" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display=''"><span style="display:none">${ICONS.ai}</span></span>
      <h2>Ai News</h2>
      <p>The daily Ai brief — fresh stories every morning at 5 AM, plus the podcast.</p>
      <span class="go">Open →</span>
    </a>
    <a class="tile t-shop" href="/3una5aha">
      <span class="icon"><img src="/assets/tile-shop.png" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display=''"><span style="display:none">${ICONS.shop}</span></span>
      <h2>Shop Owner</h2>
      <p>Manage your restaurant or home kitchen — dishes, orders, plan menu, stock.</p>
      <span class="go">Open →</span>
    </a>
  </nav>`,
  });
}

/** Informational / marketing page about the 3una5aha app itself — distinct
 *  from /food (the spice & dish content catalogue). Purely static: the only
 *  functional element is the shop-owner login, which hands off to the real
 *  app (/app) — nothing shop-management-related is built on this page. */
function una5ahaInfoPage() {
  return shell({
    title: "3una 5aha · Sri Lankan food, wherever you are",
    desc: "3una 5aha connects you to the nearest Sri Lankan restaurants and home cooks, wherever you are in the world.",
    image: "https://ggmt.sg/newsfeed/assets/hero-welcome.jpg",
    url: "https://ggmt.sg/newsfeed/3una5aha",
    keywords: "3una5aha, Sri Lankan food, Sri Lankan restaurants near me, Sri Lankan home cooking, find Sri Lankan food abroad, Sri Lankan community app, Sri Lankan diaspora food, Sri Lankan spices, Sri Lankan recipes, home cooks Sri Lanka, traveller food finder, ගෙදර උයලවගේ කෑම, ශ්‍රී ලාංකික ආහාර",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "MobileApplication",
      "name": "3una 5aha",
      "alternateName": "තුන පහ",
      "description": "A non-commercial community app where Sri Lankan restaurants and home cooks post their dishes, deals and daily activities — so travellers anywhere in the world can find Sri Lankan dishes nearby.",
      "url": "https://ggmt.sg/newsfeed/3una5aha",
      "image": "https://ggmt.sg/newsfeed/assets/hero-welcome.jpg",
      "applicationCategory": "FoodApplication",
      "operatingSystem": "iOS, Web",
      "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
      "downloadUrl": "https://apps.apple.com/us/app/3una-5aha/id6789434204",
    },
    body: `
  <style>
    .u5-wrap { display:flex; flex-direction:column; gap:28px; }
    @media (min-width:760px) { .u5-wrap { flex-direction:row; align-items:flex-start; } }
    .u5-left, .u5-right { flex:1; min-width:0; }
    .u5-card { position:relative; border-radius:24px; overflow:hidden; border:1px solid #ffffff1c;
               box-shadow:0 10px 30px #0009; text-decoration:none; display:block; aspect-ratio:9/16; max-width:340px; margin:0 auto; }
    .u5-card img { width:100%; height:100%; object-fit:cover; display:block; }
    .u5-card .u5-overlay { position:absolute; inset:0; background:linear-gradient(180deg,#00000000 35%,#0d1117ee 78%,#0d1117 100%);
                            display:flex; flex-direction:column; justify-content:flex-end; padding:20px 18px; }
    .u5-card h2 { color:#fff; font-size:18px; letter-spacing:-.01em; line-height:1.25; }
    .u5-card h2 em { color:#e3b341; font-style:normal; }
    .u5-card .si { color:#ffffffb0; font-size:14px; margin:2px 0 10px; }
    .u5-card .tagline { color:#ffffffd0; font-size:13px; line-height:1.4; margin-bottom:14px; }
    .u5-btnrow { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
    .u5-pill { background:#ffffff14; border:1px solid #ffffff26; border-radius:12px; padding:9px 10px; text-align:center;
               font-size:12.5px; color:#ffffffd8; }
    .u5-badges { position:absolute; top:14px; right:14px; display:flex; flex-direction:column; align-items:flex-end; gap:8px; z-index:2; }
    .u5-badges .u5-shop-badge { background:#e3b341; color:#1a1305; border:none; border-radius:999px; padding:7px 10px 7px 14px;
                                 font-size:13px; font-weight:700; text-decoration:none; display:inline-flex; align-items:center; gap:7px; }
    .u5-badges .u5-shop-badge:active { filter:brightness(1.08); }
    .u5-door { display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px;
               background:#1a1305; border:2px solid #ffffff; border-radius:6px; font-size:16px; line-height:1; }
    .u5-storerow { display:flex; gap:8px; }
    .u5-store-icon { display:flex; align-items:center; justify-content:center; width:44px; height:44px;
                      background:#0d1117d0; border:1px solid #ffffff2e; border-radius:10px; }
    .u5-store-icon svg { width:22px; height:22px; }
    .u5-store-icon.disabled { background:#ffffff; border-color:#ffffff; pointer-events:none; }
    .u5-right h1 { font-size:30px; letter-spacing:-.02em; color:#fff; margin-bottom:10px; }
    .u5-right .eyebrow { color:#e3b341; font-size:13px; font-weight:700; letter-spacing:.02em; text-transform:uppercase; margin-bottom:8px; }
    .u5-si-sub { color:#e3b341; font-size:15px; margin-bottom:14px; }
    .u5-si-body { color:#c9d1d9; font-size:14px; font-weight:400; opacity:.85; }
    .u5-right p.lead { color:#c9d1d9; font-size:16px; line-height:1.6; margin-bottom:20px; }
    .u5-reminder { background:#3a2a0d; border:1px solid #6b4e12; border-radius:14px; padding:16px 18px; margin-bottom:24px; }
    .u5-reminder .u5-rtitle { color:#f5c453; font-weight:700; font-size:14px; margin-bottom:6px; }
    .u5-reminder p { color:#e8d3a0; font-size:13.5px; line-height:1.55; }
    .u5-shopnote { color:#8b949e; font-size:12.5px; margin-top:10px; max-width:340px; }
    .u5-tags { color:#6b8fc9; font-size:12px; margin-top:16px; line-height:1.7; max-width:400px; }
    .u5-contact { margin-top:20px; padding-top:16px; border-top:1px solid #ffffff1c; display:flex; flex-direction:column; gap:6px; }
    .u5-contact .u5-ctitle { color:#8b949e; font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:.02em; margin-bottom:4px; }
    .u5-contact a { color:#c9d1d9; font-size:13.5px; text-decoration:none; }
    .u5-contact a:hover { color:#e3b341; text-decoration:underline; }
  </style>
  <a class="back" href="https://web-production-2b43c.up.railway.app/">← GK Newsroom</a>
  <div class="u5-wrap">
    <div class="u5-left">
      <div class="u5-card">
        <img src="/assets/hero-welcome.jpg" alt="Sri Lankan spices and dishes">
        <div class="u5-badges">
          <a class="u5-shop-badge" href="/app">Shop Owner <span class="u5-door">🚪</span></a>
          <div class="u5-storerow">
            <a class="u5-store-icon" href="https://apps.apple.com/us/app/3una-5aha/id6789434204" aria-label="Download on the App Store">
              <svg viewBox="0 0 24 24" fill="#fff"><path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.257-4.63-2.257-7.28 0-4.28 2.79-6.55 5.532-6.55 1.406 0 2.576.9 3.457.9.84 0 2.147-.95 3.734-.95.633 0 2.91.06 4.404 2.21-.114.07-2.628 1.53-2.628 4.63 0 3.7 3.24 5.01 3.434 5.02z"/></svg>
            </a>
            <span class="u5-store-icon disabled" aria-label="Google Play — coming soon">
              <svg viewBox="0 0 512 512">
                <defs>
                  <linearGradient id="pgBlue" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0" stop-color="#00c6ff"/><stop offset="1" stop-color="#0072ff"/></linearGradient>
                  <linearGradient id="pgYellow" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0" stop-color="#ffe000"/><stop offset="1" stop-color="#ffb700"/></linearGradient>
                  <linearGradient id="pgGreen" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0" stop-color="#00f076"/><stop offset="1" stop-color="#00c46a"/></linearGradient>
                  <linearGradient id="pgRed" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0" stop-color="#ff4b4b"/><stop offset="1" stop-color="#e6002e"/></linearGradient>
                </defs>
                <path d="M104 40c-8 7-13 18-13 32v336c0 14 5 25 13 32l4 3 189-189v-4l-15-15z" fill="url(#pgBlue)"/>
                <path d="M356 271l-63-63v-4l63-63 4 2 75 43c21 12 21 32 0 44l-75 43z" fill="url(#pgYellow)"/>
                <path d="M360 269l-64-64-193 193c7 8 19 9 32 2z" fill="url(#pgRed)"/>
                <path d="M296 209l64-64-225-129c-13-7-25-6-32 2z" fill="url(#pgGreen)"/>
              </svg>
            </span>
          </div>
        </div>
        <div class="u5-overlay">
          <h2><em>3</em>una <em>5</em>aha App · තුන පහ APP</h2>
          <div class="si">Find Sri Lankan restaurants and home cooking near you</div>
          <div class="tagline">A non-commercial community app where Sri Lankan restaurants and home cooks post their dishes, deals and daily activities — so travellers anywhere in the world can find Sri Lankan dishes nearby.</div>
          <div class="u5-btnrow">
            <span class="u5-pill"> Apple</span>
            <span class="u5-pill">✉️ Email</span>
            <span class="u5-pill">💬 SMS</span>
            <span class="u5-pill">👀 Guest</span>
          </div>
        </div>
      </div>
    </div>
    <div class="u5-right">
      <div class="eyebrow">3una 5aha · තුන පහ</div>
      <h1>🧳✈️ Craving Sri Lankan dishes?</h1>
      <p class="u5-si-sub">ගෙදර උයලවගේ කෑම කමුද?<br><span class="u5-si-body">ලෝකයේ කොහේ සිටියත්, ළඟම ඇති ශ්‍රී ලාංකික ආහාර සොයාගන්න — අපගේ APP එකෙන්.</span></p>
      <p class="lead">Our app brings it all together — no matter where you are, you'll be connected to the nearest place serving authentic Sri Lankan dishes.</p>
      <div class="u5-reminder">
        <div class="u5-rtitle">⚠️ Reminder</div>
        <p>The app does not process any payments. Transactions are purely the responsibility of the users involved. We advise checking carefully via chat before making any payment.</p>
      </div>
      <div class="u5-shopnote">For restaurants and home cooks — use the <strong>Shop Owner</strong> button above. Once logged in, your shop management tools open inside the app (web view) — this page is informational only.</div>
      <div class="u5-contact">
        <div class="u5-ctitle">Support &amp; Contact</div>
        <a href="mailto:gk.smart@ggmt.sg?subject=3una%205aha%20support">✉️ gk.smart@ggmt.sg</a>
        <a href="https://t.me/GKSmartbiz" target="_blank" rel="noopener">✈️ Telegram · @GKSmartbiz</a>
        <a href="https://wa.me/6585565977" target="_blank" rel="noopener">💬 WhatsApp · +65 8556 5977</a>
      </div>
      <div class="u5-tags">#3una5aha #SriLankanFood #SriLankanRestaurants #HomeCooking #ශ්‍රීලාංකික​ආහාර #SriLankanDiaspora #FindFoodNearYou #TravelFood #SriLanka #CommunityApp</div>
    </div>
  </div>`,
  });
}

/** 3una5aha — the Sri Lankan spice feed, served from src/data/spices.ts.
 *  `episodes` maps spice id → durationSec for ready mini-podcasts. */
function spicesPage(episodes = {}, catalogue = []) {
  const CAT_COLORS = {
    "Blend": ["#e08a2e", "#8a3f12"],
    "Seed": ["#c9a227", "#6b4e0a"],
    "Bark & Root": ["#b3622a", "#5c2c0e"],
    "Leaf & Herb": ["#3f9e4d", "#175226"],
    "Fruit & Pod": ["#d0503a", "#6e1f14"],
  };
  const CAT_SI = {
    "All": "සියල්ල",
    "Fresh Spices & Aromatics": "අලුත් කුළුබඩු සහ සුවඳකාරක",
    "Dried Whole Spices": "වියළි මුල් කුළුබඩු",
    "Powdered Spices & Blends": "කුඩු කළ කුළුබඩු සහ මිශ්‍රණ",
    "Pre-Processed & Specialty Spice Pastes / Items": "කල් තබාගත් සහ විශේෂ කුළුබඩු පේස්ට් / ද්‍රව්‍ය",
    "Vegetable Curries": "පළතුරු හා අලුත් බෝග කරවල",
    "Meat & Seafood Curries": "මස් හා මාළු කරවල",
    "Mixed, Fusion & Street Food": "මිශ්‍ර, සම්ප්‍රදායික හා වීදි ආහාර",
    "Salads, Sambols & Relishes": "සලාද, සම්බෝල හා අතුරු කෑම",
    "Fried, Dry & Bite Dishes": "බැදුම්, වියළි හා බයිට් වර්ග",
    "Bread, Buns & Beer Snacks": "පාන්, බනිස්, බියර් බයිට් සහ සුලු කෑම",
    "Bakery & Canteen Classics": "බේකරි සහ කැන්ටින් නිෂ්පාදන",
    "Sri Lankan Cakes & Sweets": "කේක් සහ වෙනත් රසකැවිලි",
  };

  const cats = [...new Set(catalogue.map((c) => String(c.category || "")).filter(Boolean))];
  const chips = ["All", ...cats]
    .map((c, i) => {
      const label = CAT_SI[c] ? `${esc(c)} <span style="opacity:0.7;font-size:0.9em;margin-left:4px">${CAT_SI[c]}</span>` : esc(c);
      return `<button class="chip${i === 0 ? " on" : ""}" data-filter="${esc(c)}">${label}</button>`;
    })
    .join("");
  const waItems = SPICES.filter((s) => episodes[s.id]).map((s) => ({
    k: s.id,
    t: `${s.name.toUpperCase()} · ${s.sinhala}`,
    row: `${s.name} · ${s.sinhala}`,
    d: fmtDur(episodes[s.id]),
    card: `#sp-${s.id}`,
  }));

  const sortedCatalogue = [...catalogue].sort((a, b) => (b.postNumber || 0) - (a.postNumber || 0));
  const richMap = new Map(SPICES.map((s) => [s.name.toLowerCase(), s]));

  const allCards = sortedCatalogue.map((c) => {
    const n = Number(c.postNumber) || 0;
    const d = c.addedAt ? new Date(c.addedAt) : new Date();
    const dateStr = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
    const nameKey = String(c.name || "").toLowerCase();

    if (richMap.has(nameKey)) {
      const s = richMap.get(nameKey);
      const dur = episodes[s.id];
      const playRow = dur
        ? `<div class="listen">
             <button class="lbtn" onclick="waPick && waPick('${esc(s.id)}')" aria-label="Play episode">▶</button>
             <span class="ltxt">Listen · ${fmtDur(dur)}</span>
           </div>`
        : "";
      const ingrTable = s.ingredients?.length
        ? `<div class="ingr">
             <div class="ingr-title">🧑‍🍳 Ingredients &amp; Portions (5 persons)</div>
             <table>
               <thead><tr><th>Ingredient</th><th>Sinhala</th><th>Qty</th></tr></thead>
               <tbody>${s.ingredients.map(i =>
                 `<tr><td>${esc(i.name)}</td><td>${esc(i.nameSi)}</td><td>${esc(i.qty5)}</td></tr>`
               ).join('')}</tbody>
             </table>
           </div>`
        : '';
      const siBlock = s.postSi
        ? `<p class="psi">${esc(s.postSi)}</p>`
        : '';
      return `<article class="scard" id="sp-${esc(s.id)}" data-kind="${esc(s.category)}">
      <img class="sphoto" src="/assets/spices/${esc(s.id)}.jpg" alt="${esc(s.name)}" loading="lazy" onerror="this.remove()">
      <div class="sinner">
        <div class="sbody">
          <div class="srow"><h2><span style="color:#e08a2e">#${n}</span> ${esc(s.name)}</h2><span class="sin">${esc(s.sinhala)}</span></div>
          <div class="srow" style="margin-top:2px"><span class="pill">${esc(s.category)}</span> <span style="color:#b09a86;font-size:12px">${dateStr}</span></div>
          <p>${esc(s.post)}</p>
          ${siBlock}
          ${ingrTable}
          ${playRow}
        </div>
      </div>
    </article>`;
    } else {
      const cat = String(c.category || "");
      const nameSi = String(c.nameSi || "");
      return `<article class="phcard" data-kind="${esc(cat)}">
        <div class="phnum">#${n}</div>
        <div class="phbody">
          <div class="phrow"><h3>${esc(c.name)}</h3>${nameSi ? `<span class="sin">${esc(nameSi)}</span>` : ""}</div>
          <div class="srow" style="margin-top:2px"><span class="pill">${esc(cat)}</span> <span style="color:#8f7b67;font-size:11.5px">${dateStr}</span></div>
          <p class="phhint">Content coming — 35Ai is researching this one.</p>
        </div>
      </article>`;
    }
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>3una5aha — Sri Lankan Spices</title>
<meta name="description" content="Short posts on the spices behind Sri Lankan cooking — roots, seeds, barks, leaves and the blends they make.">
<meta property="og:title" content="3una5aha — Sri Lankan Spices">
<meta property="og:description" content="The island cooks with ~100 spices. Meet them one post at a time.">
<meta property="og:type" content="website">
<style>
  * { box-sizing:border-box; margin:0; }
  body { background:#140d08; color:#f3e9dd; font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:100%; margin:0 auto; padding:16px 24px 60px; }
  .back { display:inline-block; margin-bottom:8px; color:#b09a86; text-decoration:none; font-size:14px; }
  .back:active, .back:hover { color:#e08a2e; }
  header h1 { font-size:26px; letter-spacing:-.02em; }
  header h1 em { color:#e08a2e; font-style:normal; }
  header .sub { color:#b09a86; font-size:14px; margin-top:2px; }
  .chips { display:flex; gap:8px; margin:14px 0 12px; flex-wrap:wrap; }
  .chip { flex:0 0 auto; background:#241811; color:#b09a86; border:1px solid #3a2a1e; border-radius:999px; padding:6px 14px; font-size:13px; cursor:pointer; }
  .chip.on { color:#140d08; background:#e08a2e; border-color:#e08a2e; font-weight:600; }
  ${WA_CSS}
  .scard { background:#1e140d; border:1px solid #33241a; border-radius:14px; margin-top:12px; overflow:hidden; scroll-margin-top:110px; display:flex; flex-direction:row; align-items:stretch; }
  .sphoto { width:220px; min-width:220px; max-width:220px; height:auto; min-height:180px; object-fit:cover; display:block; background:#2a1c11; flex-shrink:0; }
  .sinner { flex:1; min-width:0; padding:14px 16px; display:flex; flex-direction:column; gap:6px; }
  .sbody { min-width:0; display:flex; flex-direction:column; gap:5px; }
  .srow { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
  h2 { font-size:17px; }
  .sin { color:#c98f4e; font-size:14px; }
  .pill { display:inline-block; font-size:11px; border-radius:999px; padding:2px 9px; border:1px solid #4a3624; color:#c9a984; margin-top:3px; }
  .sbody p { color:#cbb8a4; font-size:14px; margin-top:2px; line-height:1.5; }
  .sbody .psi { color:#a88c6a; font-size:13px; font-style:italic; margin-top:4px; line-height:1.5; border-left:2px solid #4a3624; padding-left:10px; }
  .ingr { margin-top:10px; }
  .ingr-title { font-size:11.5px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:#e08a2e; margin-bottom:6px; }
  .ingr table { width:100%; border-collapse:collapse; font-size:12.5px; }
  .ingr th { color:#8f7b67; font-weight:600; text-align:left; padding:3px 8px 3px 0; border-bottom:1px solid #2e1f14; font-size:11px; text-transform:uppercase; letter-spacing:.05em; }
  .ingr td { color:#cbb8a4; padding:4px 8px 4px 0; border-bottom:1px solid #231509; vertical-align:top; }
  .ingr td:last-child { color:#e08a2e; font-weight:600; white-space:nowrap; text-align:right; padding-right:0; }
  .ingr td .isi { display:block; color:#7a6650; font-size:11px; font-style:italic; }
  .listen { display:flex; align-items:center; gap:10px; margin-top:10px; background:#241811;
            border:1px solid #3a2a1e; border-radius:999px; padding:5px 12px 5px 5px; align-self:flex-start; }
  .lbtn { width:30px; height:30px; border-radius:50%; border:0; cursor:pointer; flex:0 0 auto;
          background:linear-gradient(140deg,#f0a13e,#c2611c); color:#140d08; font-size:13px; font-weight:800;
          box-shadow:0 2px 6px #0007, inset 0 1px 0 #ffffff55; }
  .ltxt { color:#c9a984; font-size:12.5px; white-space:nowrap; }
  .lbar { flex:1; height:5px; border-radius:3px; background:#140d08; overflow:hidden; }
  .lfill { height:100%; width:0%; background:linear-gradient(90deg,#e08a2e,#f37021); }
  footer { color:#8f7b67; font-size:12px; text-align:center; margin-top:36px; }
  .phcard { display:flex; gap:10px; align-items:stretch; background:#1a120c; border:1px solid #2a1e14; border-radius:12px; margin-top:8px; padding:10px 12px; opacity:.75; }
  .phnum { flex:0 0 auto; min-width:44px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:14px; font-weight:700; color:#e08a2e; padding-top:2px; }
  .phbody { min-width:0; flex:1; }
  .phrow { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
  .phbody h3 { font-size:14px; font-weight:600; color:#e8d9c5; }
  .phhint { color:#8f7b67; font-size:11.5px; margin-top:4px; font-style:italic; }
  .divider { margin:22px 0 6px; padding-top:12px; border-top:1px dashed #33241a; color:#b09a86; font-size:12.5px; text-align:center; }
  @media(max-width:540px) {
    .scard { flex-direction:column; }
    .sphoto { width:100%; min-width:0; max-width:100%; height:180px; }
  }
</style>
</head>
<body>
<div class="wrap">
  <a class="back" href="/">← GK Newsroom</a>
  <header>
    <h1><em>3una5aha</em> · Sri Lankan Food</h1>
    <div class="sub">Sri Lanka's spices, dishes, sweets and bakery — one numbered post at a time. ${SPICES.length} full posts so far${catalogue.length ? `, ${catalogue.length - SPICES.filter((s) => catalogue.some((c) => String(c.name || "").toLowerCase() === s.name.toLowerCase())).length} more in the pipeline` : ""}. 35Ai researches ~10–15 new topics daily.</div>
  </header>
  ${streamer({ items: waItems, base: "/podcast/spice/" })}
  <nav class="chips">${chips}</nav>
  <main>${allCards}</main>
  <footer>3una5aha · GK Newsroom · photos from Wikimedia Commons</footer>
</div>
<script>
  document.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      document.querySelectorAll(".chip").forEach((x) => x.classList.remove("on"));
      c.classList.add("on");
      const f = c.dataset.filter;
      document.querySelectorAll(".scard, .phcard").forEach((el) => {
        el.style.display = f === "All" || el.dataset.kind === f ? "" : "none";
      });
    });
  });

  // Spice photos are Gemini-generated and shipped in the repo
  // (/assets/spices/<id>.jpg) — deterministic, always on-topic. A card
  // whose image is missing simply shows text (onerror removes the img).
  // Card "Listen" pills delegate to the top streamer via waPick(id).
  ${WA_JS}
</script>
</body>
</html>`;
}

/** GK SMART Accounting — translated Cambodian government feed from Mongo.
 *  `episodes` are ready GK SMART Brief days for the streamer. */
function govPage(posts, episodes = []) {
  // Like the spice page: playing a brief scrolls the feed to that day's
  // posts instead of showing a story list under the player.
  const postDates = posts.map((p) => (p.postedAt ? new Date(p.postedAt).toISOString().slice(0, 10) : null));
  const cardFor = (date) => {
    const i = postDates.findIndex((d) => d && d <= date);
    return `#g-${i > -1 ? i : 0}`;
  };
  const waItems = episodes.map((e) => ({
    k: e.date,
    t: `GK SMART BRIEF · ${fmtDate(e.date)}`,
    row: `Brief · ${fmtDate(e.date)}`,
    d: fmtDur(e.durationSec),
    card: cardFor(e.date),
  }));
  const bySrc = Object.fromEntries(GOV_SOURCES.map((s) => [s.abbrev, s]));
  const chips = ["All", ...GOV_SOURCES.map((s) => s.abbrev)]
    .map(
      (c, i) =>
        `<button class="chip${i === 0 ? " on" : ""}" data-filter="${esc(c)}">${esc(c)}</button>`,
    )
    .join("");

  const cards = posts.length
    ? posts
        .map((p, idx) => {
          const src = bySrc[p.agency] ?? { colors: ["#666", "#333"], name: p.agency, logoQuery: "" };
          const [c1, c2] = src.colors;
          const when = p.postedAt ? `<span class="when">${fmtDate(new Date(p.postedAt).toISOString().slice(0, 10))}</span>` : "";
          const raw = p.translated === false;
          const freeMt = p.translateVia === "free";
          return `<article class="gcard" id="g-${idx}" data-kind="${esc(p.agency)}">
        <div class="gtile" style="background:linear-gradient(140deg,${c1},${c2})" data-logo="${esc(src.logoQuery)}"><span>${esc(p.agency)}</span></div>
        <div class="gbody">
          <div class="gmeta"><span class="pill agency">${esc(p.agency)}</span><span class="pill kind">${esc(p.kind ?? "News")}</span>${when}
            ${raw ? `<span class="pill raw" title="AI translation pending — this is the original Khmer text. Right-click → Translate to English, or wait for the next update.">\u{1F310} raw \u{00B7} tap to translate</span>` : ""}
            ${freeMt ? `<span class="pill raw" title="Machine-translated (Gemini was unavailable) — a fuller AI rewrite replaces this automatically once available again.">\u{1F310} auto-translated</span>` : ""}</div>
          <h2${raw ? ` lang="km" translate="yes"` : ""}><a href="${esc(p.url)}" target="_blank" rel="noopener"${raw ? ` lang="km"` : ""}>${esc(p.title)}</a></h2>
          <p>${esc(p.summary ?? "")}</p>
          ${!raw ? `<div class="km">\u{1F1F0}\u{1F1ED} ${esc(p.titleKm ?? "")}</div>` : ""}
        </div>
      </article>`;
        })
        .join("\n")
    : `<div class="empty">
         <p><strong>The feed is warming up.</strong></p>
         <p>Posts from GDT, ACAR, MEF, MoC, GDCE, the National Assembly and MoI
         are fetched and translated daily at 5 AM. Check back after the next run.</p>
       </div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GK SMART Accounting — Cambodia Business & Tax Updates</title>
<meta name="description" content="Daily announcements from Cambodia's GDT, ACAR, MEF, MoC, Customs, National Assembly and MoI — translated from Khmer to English.">
<meta property="og:title" content="GK SMART Accounting — Cambodia Business & Tax Updates">
<meta property="og:description" content="Government Prakas, training and announcements, translated daily.">
<meta property="og:type" content="website">
<style>
  * { box-sizing:border-box; margin:0; }
  body { background:#08120d; color:#e4f0e9; font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:680px; margin:0 auto; padding:16px 14px 60px; }
  .back { display:inline-block; margin-bottom:8px; color:#8fa89a; text-decoration:none; font-size:14px; }
  .back:active, .back:hover { color:#35c98a; }
  header h1 { font-size:24px; letter-spacing:-.02em; }
  header h1 em { color:#35c98a; font-style:normal; }
  header .sub { color:#8fa89a; font-size:14px; margin-top:2px; }
  .chips { display:flex; gap:8px; margin:14px 0 4px; overflow-x:auto; -webkit-overflow-scrolling:touch; }
  .chip { flex:0 0 auto; background:#10201a; color:#8fa89a; border:1px solid #1d3329; border-radius:999px; padding:6px 14px; font-size:13px; cursor:pointer; }
  .chip.on { color:#08120d; background:#35c98a; border-color:#35c98a; font-weight:600; }
  ${WA_CSS}
  .gcard { display:flex; gap:12px; background:#0e1b14; border:1px solid #1d3329; border-radius:14px; padding:12px; margin-top:12px; }
  .gtile { flex:0 0 56px; height:56px; border-radius:12px; display:flex; align-items:center; justify-content:center;
           color:#fff; font-size:13px; font-weight:800; letter-spacing:.02em; overflow:hidden;
           box-shadow:inset 0 -8px 14px #0006, inset 0 3px 6px #ffffff2e, 0 3px 8px #0007; }
  .gtile img { width:100%; height:100%; object-fit:contain; background:#fff; }
  .gbody { min-width:0; flex:1; }
  .gmeta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:5px; }
  .when { color:#8fa89a; font-size:12px; }
  h2 { font-size:16px; line-height:1.35; }
  h2 a { color:#e4f0e9; text-decoration:none; }
  h2 a:active, h2 a:hover { color:#35c98a; }
  .gbody p { color:#a9c2b4; font-size:14px; margin-top:5px; }
  .km { color:#6f8a7c; font-size:12.5px; margin-top:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pill { display:inline-block; font-size:11px; border-radius:999px; padding:2px 9px; border:1px solid #2a4636; color:#9fc2ae; }
  .pill.agency { color:#35c98a; border-color:#35c98a55; }
  .pill.kind { color:#d9b64a; border-color:#d9b64a44; }
  .pill.raw { color:#8fb4e0; border-color:#8fb4e044; cursor:help; }
  .empty { background:#0e1b14; border:1px solid #1d3329; border-radius:14px; padding:26px 18px; margin-top:14px; text-align:center; color:#a9c2b4; }
  .empty p + p { margin-top:8px; font-size:14px; }
  footer { color:#6f8a7c; font-size:12px; text-align:center; margin-top:36px; }
</style>
</head>
<body>
<div class="wrap">
  <a class="back" href="/">← GK Newsroom</a>
  <header>
    <h1>GK <em>SMART Ai</em> Accounting</h1>
    <div class="sub">Cambodia's tax, customs & business announcements — translated from Khmer, daily.</div>
  </header>
  ${streamer({ items: waItems, base: "/podcast/gov/" })}
  <nav class="chips">${chips}</nav>
  <main>${cards}</main>
  <footer>GK SMART Accounting · sources: GDT · ACAR · MEF · MoC · GDCE · NA · MoI</footer>
</div>
<script>
  document.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      document.querySelectorAll(".chip").forEach((x) => x.classList.remove("on"));
      c.classList.add("on");
      const f = c.dataset.filter;
      document.querySelectorAll(".gcard").forEach((el) => {
        el.style.display = f === "All" || el.dataset.kind === f ? "" : "none";
      });
    });
  });

  // Official ministry logos via the Wikimedia Commons CORS API — same
  // self-healing loader as the spice photos; the initials badge stays
  // if no logo is found.
  (() => {
    const KEY = "govLogos.v1";
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch {}
    const seen = new Map();
    document.querySelectorAll(".gtile[data-logo]").forEach((tile) => {
      const q = tile.dataset.logo;
      if (!q) return;
      if (!seen.has(q)) seen.set(q, []);
      seen.get(q).push(tile);
    });
    const queue = [...seen.entries()];
    let i = 0;
    async function next() {
      const entry = queue[i++];
      if (!entry) return;
      const [q, tiles] = entry;
      try {
        let url = cache[q];
        if (url === undefined) {
          const api = "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
            "&generator=search&gsrsearch=" + encodeURIComponent(q) +
            "&gsrnamespace=6&gsrlimit=1&prop=imageinfo&iiprop=url&iiurlwidth=112";
          const j = await (await fetch(api)).json();
          const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
          url = (pages[0] && pages[0].imageinfo && pages[0].imageinfo[0] && pages[0].imageinfo[0].thumburl) || "";
          cache[q] = url;
          try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch {}
        }
        if (url) {
          await new Promise((ok, bad) => {
            const img = new Image();
            img.onload = () => { tiles.forEach((t) => { t.innerHTML = ""; t.appendChild(img.cloneNode()); }); ok(); };
            img.onerror = bad;
            img.src = url;
          });
        }
      } catch {}
      next();
    }
    next(); next();
  })();

  ${WA_JS}
</script>
</body>
</html>`;
}

function comingSoonPage({ emoji, name, blurb }) {
  return shell({
    title: `${name} — GK Newsroom`,
    desc: blurb,
    body: `
  <a class="back" href="/">← GK Newsroom</a>
  <div class="soon">
    <span class="emoji">${emoji}</span>
    <h2>${esc(name)}</h2>
    <p>${esc(blurb)}</p>
    <p><strong>Coming soon.</strong></p>
  </div>`,
  });
}

function page({ news, history, timeline, episodes }) {
  const top = news[0];
  const ogImage = firstShareImage(news);
  const total = episodes?.length ?? 0;
  // Like the spice page: playing an episode scrolls the feed to that day's
  // stories instead of showing a story list under the player.
  const newsDates = news.map((it) => (it.publishedAt ? new Date(it.publishedAt).toISOString().slice(0, 10) : null));
  const cardFor = (date) => {
    const i = newsDates.findIndex((d) => d && d <= date);
    return `#n-${i > -1 ? i : 0}`;
  };
  const waItems = (episodes ?? []).map((e, idx) => ({
    k: e.date,
    t: `EP ${total - idx} · ${fmtDate(e.date)} · THE Ai BRIEF`,
    row: `Episode ${total - idx} · ${fmtDate(e.date)}`,
    d: fmtDur(e.durationSec),
    card: cardFor(e.date),
  }));

  const chips = ["all", "news", "history", "timeline"]
    .map(
      (k, i) =>
        `<button class="chip${i === 0 ? " on" : ""}" data-filter="${k}">${
          { all: "All", news: "News", history: "\u{1F4DA} History", timeline: "\u{1F570} Timeline" }[k]
        }</button>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GK Ai Newsroom — Daily Ai Brief</title>
<meta name="description" content="${esc(top?.title ?? "Daily Ai news, rewritten fresh every morning.")}">
<meta property="og:title" content="GK Ai Newsroom — Daily Ai Brief">
<meta property="og:description" content="${esc(top?.title ?? "Daily Ai news, rewritten fresh every morning.")}">
${ogImage ? `<meta property="og:image" content="${esc(ogImage)}">` : ""}
<meta property="og:type" content="website">
<meta name="twitter:card" content="${ogImage ? "summary_large_image" : "summary"}">
<style>
  :root { --bg:#0d1117; --card:#161b22; --line:#21262d; --fg:#e6edf3; --dim:#8b949e; --acc:#e3b341; --lcd:#39ff88; }
  * { box-sizing:border-box; margin:0; }
  body { background:var(--bg); color:var(--fg); font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:680px; margin:0 auto; padding:16px 14px 60px; }
  header h1 { font-size:26px; letter-spacing:-.02em; }
  header h1 em { color:var(--acc); font-style:normal; }
  header .sub { color:var(--dim); font-size:14px; margin-top:2px; }

  ${WA_CSS}
  .chips { display:flex; gap:8px; margin:14px 0 4px; overflow-x:auto; -webkit-overflow-scrolling:touch; }
  .chip { flex:0 0 auto; background:var(--card); color:var(--dim); border:1px solid var(--line); border-radius:999px; padding:6px 14px; font-size:13px; cursor:pointer; }
  .chip.on { color:#0d1117; background:var(--acc); border-color:var(--acc); font-weight:600; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; overflow:hidden; margin-top:14px; }
  .thumb { width:100%; max-height:300px; object-fit:cover; display:block; background:#0a0d12; }
  .body { padding:12px 14px 14px; }
  .meta { display:flex; align-items:center; gap:8px; margin-bottom:6px; }
  .when { color:var(--dim); font-size:12px; }
  h2 { font-size:17px; line-height:1.35; }
  h2 a { color:var(--fg); text-decoration:none; }
  h2 a:active, h2 a:hover { color:var(--acc); }
  .body p { color:var(--dim); font-size:14px; margin-top:6px; }
  .tags { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }
  .pill { font-size:11.5px; border-radius:999px; padding:3px 9px; border:1px solid var(--line); color:var(--dim); }
  .pill.src { color:var(--acc); border-color:rgba(227,179,65,.35); }
  .pill.series { color:#79c0ff; border-color:rgba(121,192,255,.35); }
  footer { color:var(--dim); font-size:12px; text-align:center; margin-top:36px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <a class="back" href="/" style="display:inline-block;margin-bottom:8px;color:#8b949e;text-decoration:none;font-size:14px">← GK Newsroom</a>
    <h1>GK <em>Ai</em> Newsroom</h1>
    <div class="sub">The daily Ai brief — fresh every morning at 5 AM.</div>
  </header>
  ${streamer({ items: waItems, base: "/podcast/" })}
  <nav class="chips">${chips}</nav>
  <main id="feed">
    ${news.map((it, i) => card(it, `n-${i}`)).join("\n")}
    ${timeline.map((it) => card(it)).join("\n")}
    ${history.map((it) => card(it)).join("\n")}
  </main>
  <footer>GK Ai Newsroom · powered by the GK newsroom pipeline</footer>
</div>
<script>
  document.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      document.querySelectorAll(".chip").forEach((x) => x.classList.remove("on"));
      c.classList.add("on");
      const f = c.dataset.filter;
      document.querySelectorAll(".card").forEach((el) => {
        el.style.display = f === "all" || el.dataset.kind === f ? "" : "none";
      });
    });
  });

  ${WA_JS}
</script>
</body>
</html>`;
}

/* -------------------------------------------------------------- server */

let cache = { html: null, at: 0 };
let govCache = { html: null, at: 0 };
let spiceCache = { html: null, at: 0 };
let audioCache = { key: null, buf: null, at: 0 };
const spiceAudioCache = new Map(); // id → { buf, at }, small LRU

/* Country AI view — shared compact styling injected into the shell body. */
const COUNTRY_CSS = `<style>
  .cintro { color:#8b949e; font-size:14px; margin:2px 0 18px; }
  .cgrid { display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:12px; }
  .ccard { display:block; text-decoration:none; background:#161b22; border:1px solid #ffffff14;
           border-radius:14px; padding:14px 15px; color:#e6edf3; box-shadow:0 3px 10px #0006; }
  .ccard:active { filter:brightness(1.15); }
  .ccard .flag { font-size:30px; line-height:1; }
  .ccard .nm { font-weight:600; margin-top:6px; letter-spacing:-.01em; }
  .ccard .ct { color:#2a5cb8; font-weight:700; font-size:13px; margin-top:2px; }
  .ccard .ct b { color:#5b8def; }
  .csec { margin:26px 0 6px; font-size:18px; letter-spacing:-.01em; }
  .cempty { color:#6e7681; font-size:14px; padding:6px 0 2px; }
  .item { padding:13px 0; border-bottom:1px solid #ffffff10; }
  .item a { color:#e6edf3; text-decoration:none; font-weight:600; letter-spacing:-.01em; }
  .item a:active { color:#5b8def; }
  .item .m { color:#8b949e; font-size:12.5px; margin-top:4px; }
  .item .s { color:#e3b341; }
</style>`;

function countryItemRow(it) {
  const href = it.url && /^https?:\/\//.test(it.url) ? esc(it.url) : null;
  const title = href ? `<a href="${href}" target="_blank" rel="noopener">${esc(it.title)}</a>` : esc(it.title);
  return `<div class="item">${title}
    <div class="m"><span class="s">${esc(it.source || "")}</span>${it.source ? " · " : ""}${timeAgo(it.publishedAt)}</div>
  </div>`;
}

function worldPage(index) {
  const total = index.reduce((n, r) => n + r.count, 0);
  const cards = index.map((r) =>
    `<a class="ccard" href="/ai/country/${esc(r._id)}">
       <div class="flag">${isoToFlag(r._id)}</div>
       <div class="nm">${esc(r.country)}</div>
       <div class="ct"><b>${r.count}</b> update${r.count === 1 ? "" : "s"}</div>
     </a>`).join("");
  const body = `${COUNTRY_CSS}
    <a class="back" href="/accounting">‹ GK SMART Accounting</a>
    <header><h1>AI around the <em>world</em></h1>
      <p class="cintro">Funding, startups &amp; government AI programmes — country by country. ${total} update${total === 1 ? "" : "s"} tracked.</p></header>
    ${index.length ? `<div class="cgrid">${cards}</div>`
      : `<p class="cempty">Gathering each country's AI activity — check back after the next daily run.</p>`}`;
  return shell({ title: "AI around the world — GK Newsroom", desc: "AI funding, startups and government programmes, country by country.", body });
}

function countryPage(data) {
  const sec = (label, items) =>
    `<h2 class="csec">${label}</h2>` +
    (items.length ? items.map(countryItemRow).join("") : `<p class="cempty">No recent items yet.</p>`);
  const body = `${COUNTRY_CSS}
    <a class="back" href="/ai/world">‹ All countries</a>
    <header><h1>${isoToFlag(data.iso)} ${esc(data.country)}</h1>
      <p class="cintro">AI activity surfaced from public news &amp; announcements.</p></header>
    ${sec("💰 Funding &amp; startups", data.funding)}
    ${sec("🏛 Government AI programmes", data.government)}`;
  return shell({ title: `${data.country} AI activity — GK Newsroom`, desc: `AI funding, startups and government programmes in ${data.country}.`, body });
}

async function feedHtml() {
  if (cache.html && Date.now() - cache.at < CACHE_MS) return cache.html;
  const data = await loadFeed();
  cache = { html: page(data), at: Date.now() };
  return cache.html;
}

async function latestReadyDate() {
  const eps = await listEpisodes(1);
  return eps[0]?.date ?? null;
}

/** Serve WAV with Range support so mobile players can seek. */
function sendAudio(req, res, buf) {
  const range = req.headers.range;
  const total = buf.length;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    const start = m?.[1] ? parseInt(m[1], 10) : 0;
    const end = m?.[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
    res.writeHead(206, {
      "Content-Type": "audio/wav",
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Cache-Control": "public, max-age=3600",
    });
    res.end(buf.subarray(start, end + 1));
  } else {
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      "Content-Length": total,
      "Cache-Control": "public, max-age=3600",
    });
    res.end(buf);
  }
}

// ── Reverse-proxy prefix support ────────────────────────────────────────────
// ggmt.sg serves this app under /newsfeed through the IEWS server's proxy.
// The proxy strips the prefix on the way in and announces it via
// X-Forwarded-Prefix, so every route below keeps thinking in root paths.
// This shim puts the prefix back on the way OUT — Location headers on
// redirects, and root-relative URLs inside HTML. The URL rewrite keys on the
// app's known top-level routes rather than any particular attribute, so
// href/src/fetch()/CSS url() are all covered by one pattern, and links to
// other sites or bare text are never touched. Direct visits (no header) are
// completely unaffected.
const PREFIX_ROUTES = "assets|ai|ainews|app|food|accounting|biznews|opportunities|admin|leads|garments|podcast|healthz|3una5aha";
function applyPrefixShim(req, res) {
  const prefix = String(req.headers["x-forwarded-prefix"] || "").replace(/\/+$/, "");
  if (!prefix || !/^\/[a-z0-9_-]+$/i.test(prefix)) return;
  const reRoutes = new RegExp(`(["'(])/(${PREFIX_ROUTES})(?=[/"'?#)])`, "g");
  const reHome = /(href=["'])\/(["'])/g;
  let htmlHead = null; // [status, headers] deferred while we buffer HTML
  const chunks = [];
  const origWriteHead = res.writeHead.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  res.writeHead = (status, headers = {}) => {
    if (typeof headers.Location === "string" && headers.Location.startsWith("/")) {
      headers = { ...headers, Location: prefix + headers.Location };
    }
    if (String(headers["Content-Type"] || "").startsWith("text/html")) {
      htmlHead = [status, { ...headers }];
      delete htmlHead[1]["Content-Length"]; // recomputed after rewrite
      return res;
    }
    return origWriteHead(status, headers);
  };
  res.write = (chunk, ...rest) => {
    if (htmlHead) { chunks.push(Buffer.from(chunk)); return true; }
    return origWrite(chunk, ...rest);
  };
  res.end = (chunk, ...rest) => {
    if (!htmlHead) return origEnd(chunk, ...rest);
    if (chunk) chunks.push(Buffer.from(chunk));
    const html = Buffer.concat(chunks).toString("utf8")
      .replace(reRoutes, `$1${prefix}/$2`)
      .replace(reHome, `$1${prefix}/$2`);
    const buf = Buffer.from(html, "utf8");
    htmlHead[1]["Content-Length"] = buf.length;
    origWriteHead(...htmlHead);
    return origEnd(buf);
  };
}

const server = http.createServer(async (req, res) => {
  try {
    applyPrefixShim(req, res);
    const url = new URL(req.url, "http://x");
    const path = url.pathname;

    // Static assets shipped in the repo (Gemini-generated images, logos, vendored Leaflet).
    const am = path.match(/^\/assets\/([a-z0-9/_-]+\.(png|jpe?g|webp|svg|css|js))$/);
    if (am && !am[1].includes("..")) {
      try {
        const buf = await readFile(new URL(`../web-assets/${am[1]}`, import.meta.url));
        const type = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8" }[am[2]];
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=86400" });
        res.end(buf);
      } catch {
        res.writeHead(404).end("no asset");
      }
      return;
    }

    if (path === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Private, read-only bridge for Yai's strategy calendar. Only whitelisted
    // story fields from the three newsroom feeds are returned; the database
    // itself stays private and the public HTTP route requires a bearer token.
    if (path === "/api/strategy-calendar/newsroom" && req.method === "GET") {
      if (!hasCalendarFeedToken(req)) {
        res.writeHead(process.env.CALENDAR_FEED_TOKEN ? 401 : 503, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "WWW-Authenticate": "Bearer",
        }).end(JSON.stringify({ ok: false, error: "unauthorised" }));
        return;
      }
      const items = await loadCalendarFeed();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store",
      }).end(JSON.stringify({ ok: true, items }));
      return;
    }

    if (path === "/admin" || path.startsWith("/admin/")) {
      await handleAdmin(req, res, url);
      return;
    }

    if (path === "/leads" || path.startsWith("/leads/")) {
      await handleLeads(req, res, url);
      return;
    }

    // Garments (trade-press + associations outreach) shares the
    // Leads/AI-Funding gate — one login unlocks all (same Path=/ cookie).
    if (path === "/garments" || path.startsWith("/garments/")) {
      if (!hasLeadsSession(req)) {
        res.writeHead(303, { Location: "/admin" }).end();
        return;
      }
      if (path.startsWith("/garments/assoc") || path === "/garments/associations") {
        await handleAssociations(req, res, url);
        return;
      }
      await handleGarments(req, res, url);
      return;
    }

    // 30+DA super admin web (code-only sign-in, users & chat monitor).
    if (path === "/30da/admin" || path.startsWith("/30da/admin/")) {
      await handleThirtyDaAdmin(req, res, url);
      return;
    }

    // GK API Hub (tower 11 · Wan, image to video on the M5): server to server with bearer tokens. Its own branch, ahead
    // of the app, so the 30+DA app's router and its PIN / verify / terms guards never see these routes.
    if (path === "/30da/hub" || path.startsWith("/30da/hub/")) {
      await handleThirtyDaHub(req, res, url);
      return;
    }

    // 30+DA dating app (web build; Android/iOS shells come later).
    if (path === "/30da" || path.startsWith("/30da/")) {
      await handleThirtyDaApp(req, res, url);
      return;
    }

    if (path === "/app" || path.startsWith("/app/") || path.startsWith("/m/")) {
      await handleApp(req, res, url);
      return;
    }

    // 3una5aha.ggmt.sg — dedicated subdomain, its own homepage is the info page.
    const host = String(req.headers.host || "").toLowerCase();
    if (path === "/" && host.startsWith("3una5aha.")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=600",
      });
      res.end(una5ahaInfoPage());
      return;
    }

    if (path === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=600",
      });
      res.end(landingPage());
      return;
    }

    if (path === "/3una5aha") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=600",
      });
      res.end(una5ahaInfoPage());
      return;
    }

    // GK News Feed reader: public posts of official Facebook Pages (news, funding, hackathons, expos, events).
    if (path === "/opportunities" || path === "/opportunities/") {
      await handleOpportunities(req, res, url, { getDb });
      return;
    }

    if (path === "/ai" || path === "/ainews") {
      const html = await feedHtml();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      });
      res.end(html);
      return;
    }

    // AI Funding pages are private — same gate as /leads (LEADS_CODE).
    if (path === "/ai/world") {
      if (!hasLeadsSession(req)) {
        res.writeHead(303, { Location: "/admin" }).end();
        return;
      }
      const index = await loadCountryIndex();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(worldPage(index));
      return;
    }

    const cm = path.match(/^\/ai\/country\/([A-Za-z]{2})$/);
    if (cm) {
      if (!hasLeadsSession(req)) {
        res.writeHead(303, { Location: "/admin" }).end();
        return;
      }
      const data = await loadCountry(cm[1].toUpperCase());
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(countryPage(data));
      return;
    }

    // One-click catalogue seed for the /food page. Idempotent — upserts
    // the 238 topics (spices + dishes + bakery) into their Mongo collections
    // with global postNumber 1..238. Safe to hit multiple times; no Gemini
    // calls (that's the daily cron's job).
    if (path === "/food/init") {
      try {
        const db = await getDb();
        let globalOrder = 0;
        const seedInto = async (colName, entries) => {
          const col = db.collection(colName);
          const ops = entries.map((e) => {
            globalOrder++;
            const postNumber = globalOrder;
            return {
              updateOne: {
                filter: { _id: e.name.toLowerCase() },
                update: {
                  $setOnInsert: { _id: e.name.toLowerCase(), addedAt: new Date() },
                  $set: { name: e.name, nameSi: e.si, category: e.category, order: postNumber, postNumber },
                },
                upsert: true,
              },
            };
          });
          const r = ops.length ? await col.bulkWrite(ops, { ordered: false }) : { upsertedCount: 0, matchedCount: 0 };
          return { upserted: r.upsertedCount, matched: r.matchedCount, total: ops.length };
        };
        const spices = await seedInto("lanka_spices", LANKA_SPICES_FLAT_ENTRIES);
        const dishes = await seedInto("lanka_dishes", LANKA_DISHES_FLAT_ENTRIES);
        const bakery = await seedInto("lanka_bakery", LANKA_BAKERY_FLAT_ENTRIES);
        spiceCache = { html: "", at: 0 }; // bust the /food page cache so placeholders show immediately
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ok: true, totals: { spices: spices.total, dishes: dishes.total, bakery: bakery.total, all: globalOrder },
          spices, dishes, bakery,
        }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (path === "/food") {
      if (!spiceCache.html || Date.now() - spiceCache.at > CACHE_MS) {
        let episodes = {};
        try {
          episodes = await listSpiceEpisodes();
        } catch (err) {
          console.error("[web] spice episodes query failed:", err instanceof Error ? err.message : err);
        }
        // Pull the numbered topic catalogues (spices/dishes/bakery) that
        // the daily Gemini cron enriches over time. Existing rich cards
        // from SPICES.ts win on name match; anything else becomes a
        // numbered placeholder so users see the full pipeline.
        let catalogue = [];
        try {
          const db = await getDb();
          const [sp, di, ba] = await Promise.all([
            db.collection("lanka_spices").find({}).sort({ postNumber: 1 }).toArray(),
            db.collection("lanka_dishes").find({}).sort({ postNumber: 1 }).toArray(),
            db.collection("lanka_bakery").find({}).sort({ postNumber: 1 }).toArray(),
          ]);
          catalogue = [...sp, ...di, ...ba];
        } catch (err) {
          console.error("[web] catalogue query failed:", err instanceof Error ? err.message : err);
        }
        spiceCache = { html: spicesPage(episodes, catalogue), at: Date.now() };
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      });
      res.end(spiceCache.html);
      return;
    }

    const gm = path.match(/^\/podcast\/gov\/(latest|\d{4}-\d{2}-\d{2})\.wav$/);
    if (gm) {
      let key = gm[1];
      if (key === "latest") key = (await listGovEpisodes(1))[0]?.date ?? null;
      if (!key) {
        res.writeHead(404).end("no episode yet");
        return;
      }
      const cacheKey = `gov:${key}`;
      let entry = spiceAudioCache.get(cacheKey);
      if (!entry || Date.now() - entry.at > CACHE_MS) {
        const buf = await getGovAudio(key);
        if (!buf) {
          res.writeHead(404).end("episode not found");
          return;
        }
        entry = { buf, at: Date.now() };
        spiceAudioCache.set(cacheKey, entry);
        if (spiceAudioCache.size > 6) {
          spiceAudioCache.delete(spiceAudioCache.keys().next().value);
        }
      }
      sendAudio(req, res, entry.buf);
      return;
    }

    const sm = path.match(/^\/podcast\/spice\/([a-z0-9-]+)\.wav$/);
    if (sm) {
      const id = sm[1];
      let entry = spiceAudioCache.get(id);
      if (!entry || Date.now() - entry.at > CACHE_MS) {
        const buf = await getSpiceAudio(id);
        if (!buf) {
          res.writeHead(404).end("episode not found");
          return;
        }
        entry = { buf, at: Date.now() };
        spiceAudioCache.set(id, entry);
        if (spiceAudioCache.size > 6) {
          spiceAudioCache.delete(spiceAudioCache.keys().next().value); // oldest out
        }
      }
      sendAudio(req, res, entry.buf);
      return;
    }

    if (path === "/accounting" || path === "/biznews") {
      if (!govCache.html || Date.now() - govCache.at > CACHE_MS) {
        let posts = [];
        let episodes = [];
        try {
          const db = await getDb();
          [posts, episodes] = await Promise.all([
            db
              .collection("gov_feed_items")
              .find({ relevant: { $ne: false } })
              .sort({ postedAt: -1, updatedAt: -1 })
              .limit(60)
              .toArray(),
            listGovEpisodes().catch(() => []),
          ]);
        } catch (err) {
          console.error("[web] gov feed query failed:", err instanceof Error ? err.message : err);
        }
        govCache = { html: govPage(posts, episodes), at: Date.now() };
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      });
      res.end(govCache.html);
      return;
    }

    const m = path.match(/^\/podcast\/(latest|\d{4}-\d{2}-\d{2})\.wav$/);
    if (m) {
      const key = m[1] === "latest" ? await latestReadyDate() : m[1];
      if (!key) {
        res.writeHead(404).end("no episode yet");
        return;
      }
      if (audioCache.key !== key || Date.now() - audioCache.at > CACHE_MS) {
        const buf = await getEpisodeAudio(key);
        if (!buf) {
          res.writeHead(404).end("episode not found");
          return;
        }
        audioCache = { key, buf, at: Date.now() };
      }
      sendAudio(req, res, audioCache.buf);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
  } catch (err) {
    console.error("[web]", err instanceof Error ? err.message : err);
    res.writeHead(500, { "Content-Type": "text/plain" }).end("server error");
  }
});

server.listen(PORT, () => {
  console.log(`GK Ai Newsroom web listening on :${PORT}`);
});
