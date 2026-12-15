/** Run every 5 minutes as a scheduled Railway worker, using the same Mongo + encryption key as web.
 * Exit 1 only for a crash or a first alert (decideNewsRun); per-source errors are recorded and retried or parked. */
import { getDb, closeDb } from '../lib/mongo.ts';
import { initNewsFeed, syncNewsDue, decideNewsRun } from '../lib/hub-news-feed.mjs';
let outcome;
try {
  const d = await getDb();
  await initNewsFeed(d);
  outcome = decideNewsRun({ result: await syncNewsDue(d) });
} catch (error) {
  outcome = decideNewsRun({ error });
} finally { await closeDb().catch(() => {}); }
for (const line of outcome.lines) (outcome.exitCode ? console.error : console.log)(line);
process.exitCode = outcome.exitCode;
