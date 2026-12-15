# GK News Feed — shared application service

Status: implementation prepared on 21 November 2026. Live third-party Page reading, deployment and consuming-app connections still require setup and verification. The user's confirmed scope is a reusable **read-only Facebook Pages API**, not a new consumer news or calendar application. No publishing permissions or Facebook write endpoints are required.

This service belongs to GK API Hub, serving calendar, event posting, IEWS and other apps. It is independent of 30+DA user sign-in even though the Hub currently uses `/30da/` URLs. Meta login credentials and News Feed credentials are stored separately. No scraping, browser collection or paid AI calls are used.

## Meta setup and observed state

The account has two existing Meta apps:

* `30+DA Login`, ID `2308149443337653`, live. It currently offers Login permissions, not a Pages use case.
* `30+DA`, ID `1080305131671358`, also contains WhatsApp. Its Pages use case was added on 21 November. It offers `pages_read_engagement`, `pages_read_user_content` and `pages_show_list`; **Page Public Content Access was not visible in its current feature list**. Adding the use case does not grant access to outside organisations' Pages.

The new service is called **News Feed**. Existing Meta app names have not been changed because the second app also supports WhatsApp. A dedicated Meta News Feed app may be needed if Meta does not offer the required public-content feature on an existing app.

Follow-up: the new app wizard exposes **All → Other → Business**, described by Meta as the old experience with all available permissions, features and products. A dedicated **News Feed** Business app has been prepared under the existing **30DA** business portfolio using this route. It is **not created yet**: the final **Create app** button accepts Meta Platform Terms and Developer Policies, and action-time user confirmation has been requested. Do not submit it until the user confirms or performs that step. Browser tab `456091367` is left on the prepared form. After creation, inspect App Review → Permissions and Features for Page Public Content Access instead of assuming the newer Pages use case offers it.

Latest registration state: the user explicitly confirmed **“Yes—create it and accept Meta’s terms.”** Create app was clicked. Meta then opened **“Please re-enter your password”** for the signed-in Facebook account. The user has been asked to enter the existing password directly in that popup and submit it. Creation is awaiting that reauthentication; no new App ID has been observed yet. This authorization persists—do not ask the user to approve these same creation terms again.

Official documentation:

* https://developers.facebook.com/documentation/development/features-reference/page-public-content-access
* https://developers.facebook.com/docs/graph-api/reference/page/feed/

For Pages not managed by the account, verify the **Page Public Content Access** feature and complete Meta's review before expecting live data. A live app, business verification, app ID or app secret alone is insufficient proof. The allowed use case here is analysing and displaying public posts about expos, startup funding, hackathons, investment and events.

## Operator setup

1. Open API Hub → **News Feed** (tower 16).
2. Save the collecting Meta app ID, supported Graph API version (initially `v27.0`) and access token. Optional app secret enables `appsecret_proof`. These values are encrypted with the Hub's existing `THIRTYDA_SECRET_KEY`; only last-four masks reach the admin view.
   * **Recommended token: a Business Manager system user token with expiry "Never".** In Business Settings → Users → System users, create (or pick) a system user, assign it the **News Feed** app and the Pages to read, then generate a token for the News Feed app with `pages_read_engagement` and `pages_show_list`. A **Page token** taken from an extended (long-lived) user token also works and does not expire.
   * Saving checks the token with Meta (`debug_token`) before anything is stored. The Hub refuses a token Meta says is invalid (`token_invalid`), a token issued for a different app than the App ID (`token_wrong_app`) and a token that expires within 24 hours (`token_short_lived`). **Graph API Explorer's "Copy Token" gives a short-lived user token (about 1–2 hours), so it is refused**; Explorer's "Data access expires: 90 days" is not the token's expiry. With the app secret saved, a user token expiring within 7 days is first exchanged for Meta's long-lived (about 60 days) token. If Meta cannot be reached, nothing is saved (`meta_unreachable`).
   * The card then shows the token type and expiry, e.g. "System user token · never expires" or "User token · expires 13 Feb 2027 08:00" (red when under 7 days). Before reading each source, the Hub asks Meta for that Page's own token with the saved token and uses it when Meta gives one (kept in memory only), otherwise the saved token.
   * To remove a saved app secret tick **Remove the saved app secret**; changing the App ID also drops the old app's secret.
3. Add suggested organisations. These are source **names**, not verified Facebook matches. They remain paused until their correct numeric Page IDs have been checked and saved.
4. Save each source with its official Page ID, a check interval (minimum 5 minutes) and enabled state. Add additional official event organisers, government agencies and funding programmes through the same form.
5. Use **Collect now** on one source. An empty successful response proves that request was accepted, but does not prove event coverage. Inspect the actual returned items as well. Permission denial, rejected tokens, rate limits and transport failure appear in source status/activity; they do not masquerade as a working feed.
6. Create independent reader keys, e.g. application IDs `calendar`, `event-posting`, `iews`. A key is shown once; put it only in that application's server-side secret store. Recreating the same ID revokes its old key. Keys are hashed in MongoDB.
7. Run the scheduled collector below. The web app and browser do not act as a scheduler.

## Deployment / scheduled collector

Web routes are served by the existing Hub deployment. Add a Railway scheduled worker using this repository and command:

```sh
npm run news-feed:collect
```

Schedule: `*/5 * * * *` (every five minutes). Supply the **same** `MONGO_URL`, `MONGO_DB` and `THIRTYDA_SECRET_KEY` as the Hub web service, using Railway references/secrets. Do not copy values into Git or chat. MongoDB must support transactions (Atlas replica sets do). Each run processes at most 10 due sources. Each source has a database lease so overlapping runs cannot normally collect it twice. Failures are recorded on the source and in activity, and handled without repeated alerts:

* Meta rejecting the token (`token_expired`, with Meta's numeric subcode, e.g. 463 expired, 460 password changed, 467 logged out, 458 app removed) parks **every** enabled Page source as `needs_reauth`, because the token is shared, and stops the run. A rejected Page token derived from the saved token is only dropped and retried later, and a failure with the old token after a new token was saved during the run is not counted. `permission_required` parks only that source as `needs_access` (the Page needs Page Public Content Access approval or must give this business access); the other Pages keep collecting. Parked sources are not retried; saving a new token (or editing the source) resumes them.
* Missing Meta settings (`setup_required`), or settings the collector cannot open with its `THIRTYDA_SECRET_KEY` (`meta_unreadable`), are recorded on the due sources, which are parked until the settings can be read again.
* Other errors (`rate_limited`, including Page throttling codes 80001–80014, `provider_error`, `collection_failed`) retry after 15 minutes (or the source interval), doubling per consecutive failure up to 24 hours. A success resets the count.
* The run exits nonzero only when the worker crashes (database or configuration) or when a source **first** moves into `needs_reauth`, `needs_access`, `setup_required` or `meta_unreadable`, so Railway sends one "crashed" email, not one per run. Each failed source prints one line: source ID, error code and Meta subcode.

Use `railway.news-feed.json` as the dedicated collector service's config file. Keep the existing web service on `railway.web.json` and the existing daily newsroom service on its current config. The live database was checked without displaying credentials and supports transactions; the Hub encryption key is configured.

The worker requests the latest batch each time to detect recent edits, and advances a stored initial-history cursor over subsequent runs, up to 500 provider records per source/run. It constructs requests only to `graph.facebook.com`, uses a Bearer header and never follows provider paging URLs. Meta's own historical visibility and rate limits still apply. It cannot guarantee every post or edits to older records that fall outside the latest batch. Deleted posts/cancellations are not automatically inferred. There is no arbitrary Facebook-wide post keyword search in this service.

Storage guard: at most 5,000 canonical posts (existing posts can still update); posts expire 90 days after their last collected change and logs after 30 days. Text is capped at 8,000 characters with `text_truncated: true` when capped. Consumers should persist the records they need. Hitting capacity produces `storage_limit` and an activity error rather than silently dropping posts. Image URLs are references, not downloaded media.

## Consumer contract

Read-only Facebook Pages service base: `https://ecom.ggmt.sg/30da/hub/facebook-pages`

Public information URLs for Meta app settings/review (no credentials needed): `/about` and `/privacy`. Removal instructions are at `/privacy#requests`. They describe the shared service; app-specific calendars or event interfaces need their own data-use explanation as appropriate.

* `GET /pages/{numeric-page-id}` — available public organisation information (name, category, description, website, public business contacts, location and verification status) through a fixed field whitelist. Actual fields depend on Meta access and Page visibility.
* `GET /pages/{numeric-page-id}/posts?limit=25&after=<provider-cursor>` — available public posts on demand. A registered source is not required. The response is `{data,next_after,has_more}`; this provider cursor is different from the numeric collected-feed checkpoint. It does not automatically populate the stored feed.
* `GET /status` — service configuration status. `meta_configured:true` means a credential is saved, **not** that third-party access has been approved or tested.
* `/items` and `/sources` are also available under this base. All non-GET methods are rejected. Arbitrary Graph paths, fields and publishing methods are never exposed to client apps.

Collection management / stored-feed base: `https://ecom.ggmt.sg/30da/hub/news-feed`

All requests require `Authorization: Bearer <this application's key>`. Keys go in headers, never URLs or browser code. Reader keys cannot collect sources or access Meta credentials. No CORS or cookie authentication is supplied.

Our Meta application must disclose the shared public-information use across our own calendar, event, funding and news apps. This service does not create an entitlement to resell or redistribute data beyond Meta's approved purpose. Apps consuming the same approved service ordinarily do not create a separate Meta app/token each; new purposes, permissions or restricted content may still require further Meta approval. Do not promise permanent unrestricted access.

* `GET /status` — item count, retention and available topic names.
* `GET /sources` — configured source names, IDs and collection status.
* `GET /items?after=0&limit=50` — canonical records changed since an opaque integer checkpoint, ordered by `change` ascending. `limit` is 1–100. Response: `{data, next_after, has_more}`.
* Optional `topic=expo|startup_funding|hackathon|government_investment|event`, `source=<source-id>`, `relevant=true`. `order=newest` lists the latest changes first, for browsing only. These filters are useful for browsing. **For incremental synchronization consume the unfiltered stream**: an edit can remove the very topic that originally matched a post.
* `POST /sync` — only for a separately issued `worker` key; reader keys receive 403. A Railway collector with database access does not need a bearer key.

Up to 120 requests per application/minute are allowed. A successful request increments its usage and last-seen time. `401` means invalid/revoked key, `403` means insufficient role, `422` means invalid query, `429` means throttled, `503` means setup is missing. Collection errors include `permission_required`, `token_expired`, `rate_limited` and `collection_failed`; source statuses include `needs_reauth`, `needs_access`, `setup_required` and `meta_unreadable`.

Record shape:

```json
{
  "id": "facebook:12345_67890",
  "provider": "facebook",
  "provider_id": "12345_67890",
  "source_id": "example-organiser",
  "source_name": "Example Organiser",
  "source_url": "https://www.facebook.com/12345",
  "original_url": "https://www.facebook.com/12345_67890",
  "text": "The original public announcement…",
  "text_truncated": false,
  "topics": ["expo", "event"],
  "relevant": true,
  "published_at": "2026-11-21T01:00:00.000Z",
  "provider_updated_at": "2026-11-21T01:00:00.000Z",
  "event_start": null,
  "event_end": null,
  "deadline": null,
  "location": null,
  "funding": null,
  "change": 1
}
```

English and Khmer keyword rules produce candidate topics, not an AI-verified event classification. Publication time is **not** event time. The calendar/event application must extract and validate dates, timezone, venue, funding, eligibility and registration link from the actual announcement, preserving attribution. Uncertain dates should enter its review queue. This Hub does not publish to Facebook or alter a calendar itself.

Consumer algorithm:

1. Load the app's durable checkpoint (initially `0`).
2. Read a batch. Upsert each record by `id`; use `change` to ignore duplicate/out-of-order retries. Different Pages posting about the same real event have different record IDs; the app should merge these using event details if appropriate.
3. An edited record keeps its `id` and gets a larger `change`. If it becomes `relevant:false`, reconsider the old suggestion; do not silently retain a stale calendar candidate. Explicit cancellation announcements require application interpretation/review.
4. Save `next_after` **only after** all records in the batch have been processed durably. Repeat while `has_more`. Restart safely using the saved checkpoint after an error.
5. Poll every 5–15 minutes. If a checkpoint was lost or the app was offline beyond the retention window, reset to `0` and reconcile the available canonical records with local records. The Hub is a bounded current feed, not a permanent event archive.

Use `docs/examples/news-feed-consumer.mjs` in the existing Claude-maintained calendar app. No new calendar app or Claude account is required. The calendar session still needs to implement its persistence callbacks and receive its own read key; no other session has been contacted automatically.
