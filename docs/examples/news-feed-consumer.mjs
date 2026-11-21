/** Server-side adapter for the existing calendar / event posting app. No calendar writes until callbacks are supplied. */
export async function syncNewsFeed({ token = process.env.GK_NEWS_FEED_TOKEN,
  base = 'https://ecom.ggmt.sg/30da/hub/news-feed', loadCheckpoint, saveCheckpoint, upsertAnnouncement,
  fetchImpl = fetch, maxBatches = 20 }) {
  if (!token || !loadCheckpoint || !saveCheckpoint || !upsertAnnouncement) throw new Error('Supply the reader key and durable application callbacks.');
  const root = new URL(base);
  if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash) throw new Error('Use an HTTPS Hub base URL.');
  let after = String(await loadCheckpoint() || '0');
  for (let batch = 0; batch < maxBatches; batch++) {
    const url = new URL(root.href.replace(/\/$/, '') + '/items');
    url.searchParams.set('after', after); url.searchParams.set('limit', '50');
    const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`News Feed HTTP ${response.status}; checkpoint was not advanced.`);
    const result = await response.json();
    if (!Array.isArray(result.data) || !/^\d+$/.test(result.next_after)) throw new Error('Invalid News Feed response.');
    for (const item of result.data) await upsertAnnouncement(item);
    await saveCheckpoint(result.next_after);
    after = result.next_after;
    if (!result.has_more) return { after, caughtUp: true };
  }
  return { after, caughtUp: false }; // Continue on the next scheduled run; no records skipped.
}
