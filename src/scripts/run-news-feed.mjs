/** Run every 5 minutes as a scheduled Railway worker, using the same Mongo + encryption key as web. */
import { getDb, closeDb } from '../lib/mongo.ts';
import { initNewsFeed, syncNewsDue } from '../lib/hub-news-feed.mjs';
try {
  const d = await getDb();
  await initNewsFeed(d);
  const result = await syncNewsDue(d);
  console.log(JSON.stringify(result));
  if (result.results.some(r => !r.ok && r.error !== 'source_busy_or_off')) process.exitCode = 1;
} catch {
  console.error('News Feed worker failed. Check database and encrypted Meta configuration.');
  process.exitCode = 1;
} finally { await closeDb(); }
