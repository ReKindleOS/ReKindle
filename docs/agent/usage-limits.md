# Firebase & Cloudflare usage limits (2026-10-25 audit)

Measured with Cloud Monitoring and the Cloudflare GraphQL analytics API, not with the
Firebase/Cloudflare dashboards. Read this before changing collection sizes, listener
windows, scheduled jobs, or Pages Functions.

## Plans (authoritative)

| Project | Plan | Consequence |
| :--- | :--- | :--- |
| `rekindle-dd1fa` (main) | **Blaze** (`billingEnabled: true`, billing account `015AA1-7183A1-7B40DF`) | No hard daily caps; cost per operation. Firestore reads/writes are a few dollars/month. |
| `rekindle-socials` | **Spark** (`billingEnabled: false`) | 50k Firestore reads/day, 20k writes/day, 20k deletes/day, 1 GiB stored, 10 GiB/month egress. RTDB: 100 concurrent connections, 1 GiB stored, 10 GiB/month downloaded. |

Both Firestore databases are `FIRESTORE_NATIVE` in `australia-southeast1`.
`rekindle-socials` has exactly one database (`(default)`), so the free-tier quota applies
to every social read.

## Measured usage at 2026-10-25 06:00 UTC

### Firestore — social (Spark)

| Metric | 7-day average | Peak | Free allowance | Status |
| :--- | ---: | ---: | ---: | :--- |
| Document reads | 217,244/day | 298,829 (Oct 5) | **50,000/day** | **4.3x over** (6x at peak) |
| Document writes | 2,691/day | 5,696 (Oct 5) | 20,000/day | 29% |
| Document deletes | 2,504/day | 17,481 (Oct 22) | 20,000/day | 87% on Oct 22 (cleanup backlog) |
| Stored data | — | 356.8 MB | 1 GiB | 35% |

The social project produced only ~2k Firestore API calls/day but 217k document reads —
queries return many documents. **`topics.html` was the dominant source:** a
`limit(200)` sidebar listener ran on every `/topics` load (~600-1,000 loads/day), i.e.
~120k-200k reads/day on its own. The next largest are the neighbourhood feed
(`limit(10)`), open comment lists (`limit(100)` per post, billed per actual comment),
and `moderation.html` (bulk posts/topics/comments for moderators).

No `RESOURCE_EXHAUSTED` entries appear in Cloud Logging for social Firestore reads over
the last 30 days, but the **write** quota did fire on 2026-10-21 (see
[social-cleanup.md](social-cleanup.md#2026-10-21-social-firestore-free-tier-quota)), so
the project is genuinely on Spark and the write/delete caps are real. Treat the read
figure as a cap that can start failing without warning. Upgrading `rekindle-socials` to
Blaze costs about **$3/month** at the current 217k reads/day (≈5M billable reads after
the 50k/day free allowance); that is the decisive fix if social must keep reading well
above 50k docs/day. The 60-topic change below is the free-tier alternative.

**2026-10-25 change:** `topics.html` now loads the 60 most recently active topics and
offers a "Show all topics" button (500 docs, on demand, 5-minute cache) plus the
existing search fetch. At the measured ~600 `/topics` loads/day that removes ~84k
reads/day: **~217k → ~133k/day (−39%)**. If the real load count is closer to 1,000/day
the saving is ~140k/day (−64%); the metrics only give the total, not per-page loads, so
verify the drop over 2-3 days. The button and search still reach older topics;
`selectTopic()` already fell back to a single-doc `get()` for topics outside the live
window. The remaining non-topics reads (~97k/day) are neighbourhood feeds, open comment
lists, the moderation export (N+1 comment queries) and `cleanupSocial`; add per-page
counters before trimming those.

### Firestore — main (Blaze)

| Metric | 7-day average | Peak |
| :--- | ---: | ---: |
| Document reads | 55,089/day | 248,834 (Oct 20, audit/backfill day) |
| Document writes | 22,547/day | 28,091 (Oct 22) |
| Document deletes | 497/day | 1,114 |
| Rules evaluations | 123,966/day | 134,420 |
| Stored data | — | 1.483 GB |

Blaze includes the Spark no-cost usage per project, so only the overage bills: reads are
~5k/day over the 50k free (≈$0.09/month), writes ~2.5k/day over the 20k free
(≈$0.14/month), and 0.48 GB over the 1 GiB free (≈$0.09/month). **≈$0.30/month total.**
Not a limit or cost risk; optimise only if latency or a specific page's read count
regresses.

### Realtime Database — social (Spark)

| Metric | Value | Free allowance | Status |
| :--- | ---: | ---: | :--- |
| Trailing-30-day download (`monthly_sent`) | **9.26 GB** | **10.74 GB** (10 GiB) | **86%**, +0.35-0.45 GB/day |
| Stored bytes | 738.5 MB | 1 GiB | **69%** |
| Concurrent connections | 24 max | 100 | 24% |
| `kindlechat/messages` keys | **1,070,698** | — | 29.98 MB shallow listing |

`monthly_sent` is a rolling 30-day counter, not a calendar-month total: it rises with each
day and drops when a 30-day-old day rolls off (e.g. Oct 3 −24.5 GB when the 5.4 GB Sep 3
spike aged out). At the current ~0.4 GB/day it crosses 10.74 GB around **Oct 29-30** and
stays above it until the high-usage late-October days roll off in late November.

The 1.07M-key message node is the backlog from before retention existed (added
2026-10-21). A bare-node or full-message read is what produced the 5.4 GB Sep 3 and
0.71 GB Oct 20 days. `maxChatMessagesPerRun` was raised from 5,000 to 25,000 on
2026-10-25 (RTDB deletes do not consume the Firestore write quota; the 8-minute budget
still stops a slow run), so the backlog should clear in ~6 weeks instead of ~7 months.
That also keeps storage under the 1 GiB line.

Do **not** use `sent_payload_bytes_count` for billing estimates: it sums to roughly 3x
the `monthly_sent` gauge on this database. Use the `monthly_sent` day-over-day delta.

**2026-10-25 change:** the KindleChat per-language translation listener is now
`orderByKey().startAt(oldestGeneralKey).limitToLast(200)` (it was unbounded above the
start key). In a dormant room the oldest rendered message can be months old, so the old
query still synced every translation since then — potentially the whole 25k-entry node
on a page load. The 200-key window always covers the 50 rendered messages; paginated
messages keep fetching translations individually. Check the `monthly_sent` day-over-day
delta for a few days to confirm the reduction.

### Realtime Database — main (Blaze)

`monthly_sent` 10.79 GB trailing (limit unlimited), storage 104 MB, peak 81 concurrent
connections. No limit risk. Blaze includes the Spark 10 GB/month download allowance, so
the overage is ~0.8 GB ≈ **$0.79/month**; not worth optimising for cost alone.

### Cloud Functions (main project, Blaze)

30-day invocations:

| Function | Invocations |
| :--- | ---: |
| `getSocialToken` | 126,495 |
| `akinator` | 103,776 (function removed 2026-10-21; historical points only) |
| `checkIPOnLogin` | 9,711 |
| `createRssFeed` | 1,113 |
| mail (`getFolders`/`fetchEmails`/…) | < 150 each |
| `cleanupSocial` | 7 (daily schedule) |

Free tier is 2,000,000 invocations/month, so the live project is at ~6% excluding the
removed Akinator function. `getSocialToken` is the top live call (every social page load
called it before `signInWithCustomToken`).

**2026-10-25 change:** the seven social pages now call
`window.rekindleEnsureSocialAuth(auth, socialAuth)` from
[js/social-token-cache.js](../../js/social-token-cache.js) instead of the callable
directly. It caches the social custom token in `sessionStorage` for 50 minutes, keyed by
the main uid, and reuses the restored Firebase Auth session when the token is fresh. A
social session that was wiped (Kindle cache cleanup/new tab) signs in with the cached
token, which is one Auth request instead of a Function invocation. Claims
(pro/moderator/ageVerified) can be up to 50 minutes stale; do not extend the TTL without
accepting that. `scripts/test-social-token.js` covers the cache/mismatch/expiry paths.
Expected: most same-tab page navigations make zero `getSocialToken` calls; roughly an
80% reduction for multi-page sessions, less for users who open a new tab per page.

### Cloudflare Workers & Pages

Daily requests, all scripts + Pages Functions (Cloudflare GraphQL, account-wide):

| Date | Pages Functions | Workers | Total |
| :--- | ---: | ---: | ---: |
| Oct 21 | 1,940 | 32,030 | 33,970 |
| **Oct 22** | **95,960** | 26,100 | **122,060** |
| **Oct 23** | **101,070** | 21,580 | **122,650** |
| **Oct 24** | **92,880** | 28,300 | **121,180** |
| Oct 25 (partial) | 60,520 | 25,350 | 85,870 |

The jump is **not traffic**: zone requests were flat/lower on Oct 22-24. It is
`functions/_middleware.js`, added on Oct 22 (commit `5a1ebe8`) to map
`repo.rekindle.ink` to the KPM manifest. Pages runs middleware for **every** request to
the project, so a host that gets ~1k requests/day added ~95k Function invocations/day.
The file was deleted on 2026-10-25. The short repo URL is now served by the tiny
`rekindle-kpm` Worker route (`workers/rekindle-kpm/`, `repo.rekindle.ink/*`, deployed
2026-10-25), which fetches the static manifest/package from
`https://rekindle.ink/downloads/kpm/`. Pages `_redirects` cannot do this (domain-level
rules are unsupported), and a Pages Function would run for the whole site again.
Expected: back to ~2k Pages Functions/day, ~25k total/day, plus ~1k/day on the repo
Worker.

Worker requests over 30 days: `rekindle-translate` 1,226,140 (peak 62,320/day),
`rekindle-moderate` 619,270 (peak 30,790/day), `rekindle-reader` 11,620, `chords` 8,140,
`rekindle-stripe` 4,280, `rekindle-tmdb` 1,960, `story` 1,950, `rekindle-substack` 320,
`rekindle-oracle` 190, `rekindle-readwise` 90, `rekindle-pinterest` 60,
`rekindle-ocr` 30.

`rekindle-translate` also logged **18,550 errors** in 30 days, nearly all
`exceededResources` (CPU limit) plus `clientDisconnected`; the client retries missing
languages up to 4 times, which inflates request count. It is the first Worker to look at
if the account is on the free 100k/day allowance.

**2026-10-25 change:** the translation Worker now caches results in the Cloudflare Cache
API for 7 days, keyed by a SHA-256 of the exact text:

- a full translation map for the normal auto-detect request (one cache hit replaces the
  detect call plus nine Google calls);
- per-language values for retry requests (`missingLangs`), keyed by
  `targetLang + sourceLang` so a client-supplied `knownSourceLang` cannot poison the
  shared map;
- the detection result, but only when Google actually answered (a failed detection is
  never cached, otherwise non-English text would be marked English for a week).

Cache hits skip the 75 ms stagger and the Google fetches, so common repeated phrases
("hello", "hi", "lol") do much less CPU and stop generating 429s → fewer client retries.
It does **not** reduce the one-call-per-message base rate (each message still needs its
own RTDB writes); batching would require the client to queue messages, which was not
done. Deploy with `cd workers/rekindle-translate && npx wrangler deploy`, then watch
`execution_count` errors and the client-side retry volume for a day.

Free Workers allowance is **100,000 requests/day account-wide**. This account is
confirmed **Free**: on 2026-10-25 every worker began answering Cloudflare
`error code: 1027` ("Worker exceeded free tier daily request limit"). Oct 22-24 were
over the limit too, which is why KindleChat failed intermittently before the
middleware removal. After the middleware removal the account is back to ~55k/day;
the preflight-cache fix below should take it to ~30-35k/day.

### 2026-10-25 1027 outage — KindleChat "Unable to post: Load failed" (fixed same day)

**Symptom:** every KindleChat post failed with *"Unable to post: Load failed. Please
try again."* The browser console showed
`Origin https://rekindle.ink is not allowed by Access-Control-Allow-Origin. Status code: 429`
from `rekindle-moderate.timjarnott.workers.dev`, not the worker's normal JSON error.

**Cause:** Pages Functions and Workers share the same 100k/day Free allowance
([Cloudflare docs](https://developers.cloudflare.com/pages/functions/pricing/): "you
could use 50,000 Functions requests and 50,000 Workers requests to use your full
100,000 daily request usage"). The old `functions/_middleware.js` had already burned
~62k by the 07:16 UTC deploy; normal Workers traffic (~55k/day) crossed 100k around
09:00 UTC. Cloudflare then answered with the `error code: 1027` page — a **plain-text
429 with no CORS headers** — so the browser rejected the fetch itself (`TypeError:
Load failed` in Safari, `Failed to fetch` in Chrome) and `resp.json()` never ran. The
client surfaced that raw TypeError, once per attempt (the "Remove the alerts" report).
The counter resets at 00:00 UTC; there is no way to buy back requests mid-day on Free.

**Fix (deployed 2026-10-25):**
1. `functions/_middleware.js` is gone (the KPM Worker took over `repo.rekindle.ink`),
   which removed ~95k Pages Function invocations/day.
2. Both chat Workers now send `Access-Control-Max-Age: 86400` (and `Vary: Origin`) on
   preflights. Without it every JSON POST cost **two** Worker requests (OPTIONS +
   POST); with it the browser reuses the preflight (Chromium caps at 2h, Safari at
   10min), roughly halving moderation + translation request counts.
3. KindleChat (`kindlechat.html`) treats a transport failure or a non-JSON 429/5xx as
   a two-minute outage: it shows *"Chat is temporarily unavailable. Please try again
   in a few minutes."* once instead of a raw "Load failed" alert per click, pauses the
   translation retry ladder, and keeps the typed message. `js/worker-client.js` gives
   Neighbourhood and Topics the same handling via `rekindleWorkerClient.readJson()` /
   `errorMessage()`.
4. `OPTIONS` now answers `204` (was `200`) in both Workers; content is unchanged.

**Do not remove `Access-Control-Max-Age` or `Vary: Origin` from either Worker.** Both
are covered by `scripts/test-worker-cors.js` (runs in `npm test`). Any new cross-origin
worker call must send those headers too, or it re-creates the double-invocation cost.
Check the quota any morning with the GraphQL queries below; a 429 + `error code: 1027`
from any worker means the account is out for the UTC day.

### Alternate address must be in every Worker allowlist (2026-11-26)

`help-data.js` tells users whose network blocks `rekindle.ink` (the Spanish La Liga
court-order block) to use **`rekindle.pages.dev`**. The Workers' CORS allowlists only
listed the four `rekindle.ink` hosts, so on the alternate address the preflight got
`Access-Control-Allow-Origin: null` and every cross-origin call failed. Reads worked
(RTDB is origin-independent) but chat, neighbourhood posts, topics, DMs and reports all
showed *"temporarily unavailable"*, on every account — the 2026-11-26 Suggestions report
"i still cant chat" (open for over a month, alts did not help). The reporter could still
file the suggestion because Suggestions writes to RTDB directly, which is the giveaway
that only Worker calls were failing.

`https://rekindle.pages.dev` (plus the `rekindle-lite.pages.dev` and
`rekindle-legacy.pages.dev` project domains) is now in every browser-facing Worker
allowlist and in the callable `allowedOrigins` list in `firebase-functions/index.js`
(Cloud Functions CORS is configured separately; without it the alternate addresses cannot
call `getSocialToken`).
`scripts/test-worker-cors.js` scans every `workers/*/worker.js` list and the callable list
for it, so adding a Worker later without the alternate origin fails `npm test`. Re-deploy
every changed Worker (`npm run deploy:workers:social` covers moderate + translate; the
rest deploy individually) **and** the Functions — the client cannot do anything about a
preflight rejection. Also check the Firebase Auth **authorized domains** list includes
`rekindle.pages.dev`; email/password sign-in works without it, but Google sign-in and
email action links need it.

### 2026-10-25 blackout actually hit payments too (recorded 2026-10-26)

The incident notes above understate the window. Cloudflare GraphQL
(`workersInvocationsAdaptive`) shows **every main-account Worker** with zero
invocations from 16:00 to 22:00 UTC; `rekindle-stripe`'s last success was
**15:15:20Z** and its first success after the blackout was **23:09:25Z**. That
means `POST /create-checkout` was unavailable (nobody could start a purchase)
and Stripe webhooks were failing at the edge for ~8 hours. The socials moved to
the separate account at ~22:50Z, but Stripe/reader/KPM stayed blocked until
23:09Z. The 100k counter resets at 00:00Z, so the early recovery at 23:09Z
suggests a plan change or manual reset — confirm the current plan.

Stripe retries failed deliveries for up to 3 days
(https://docs.stripe.com/events/manage-webhook-endpoints.md#process-undelivered-events),
and a post-recovery burst of webhook deliveries was observed at 23:12–23:20Z,
so this outage should have self-healed. Do not rely on that: run
`admin/reconcile_stripe.js` after the next one. Full timeline, permanent-effect
map and runbook: [payments.md](payments.md).

**Treat 1027 as "payments are down", not just "socials are broken".** The split
protects the main account from social traffic, but any main-account 1027 still
takes Stripe's webhook endpoint with it.

### 2026-10-25 split — socials moved to a separate Cloudflare account

To stop free social usage from ever consuming the paying-customer account's quota, the
two social Workers now live in a **second Free account** (officially supported: up to
five additional Free accounts, see
[Create account](https://developers.cloudflare.com/fundamentals/account/create-account/)):

| | Value |
| :--- | :--- |
| Account | **ReKindle Social** — `8d69e380e0c4e0580c47f21d9757c71c` |
| workers.dev subdomain | `rekindle-social` |
| Moderation Worker | `https://rekindle-moderate.rekindle-social.workers.dev` |
| Translation Worker | `https://rekindle-translate.rekindle-social.workers.dev` |
| Krillion relay Worker | `https://rekindle-krillion.rekindle-social.workers.dev` |
| Client switch | [`js/social-endpoints.js`](../../js/social-endpoints.js) (`?v=1`), with literal fallbacks in the five social pages and `js/reports.js` |

The main account now carries only Pages + Pages Functions (`/api/*`), the reader,
Stripe, KPM and the other low-volume Workers — roughly **1–2k requests/day**, so
paying customers have almost the whole 100k/day allowance. The social account carries
~30–35k/day after the preflight cache, leaving ~3x headroom; if it ever exhausts its
own quota, only socials break (and the client shows the outage message), never the
main site.

**`rekindle-krillion` moved here on 2026-12-08 for exactly that reason.** The
Krillion daily (`krillion.html`) costs **1 request to open a dive + 1 per guess**
(~8–14 per completed dive) because krillion.io grades each answer server-side. As a
Pages Function it would have spent the shared main-account allowance that Gutenberg,
Reddit, NRL and `/api/proxy` also draw on. On the social account it has its own
budget, and exhausting it only breaks the game. Budget it at ~10k requests per 1,000
completed dives/day.

**Deploy/ops (the token is outside the repo, `~/.cloudflare-social-token`):**

```bash
npm run deploy:worker -- rekindle-moderate
npm run deploy:worker -- rekindle-translate
npm run deploy:worker -- rekindle-krillion
# moderation + translation at once:
npm run deploy:workers:social
```

A push to `main` deploys Pages but **not** this Worker; deploy it separately before
merging a `krillion.html` change that needs it.

`account_id` is pinned in every `workers/*/wrangler.toml` (social workers to
`8d69e380e0c4e0580c47f21d9757c71c`, everything else to the main account), so a bare
`npx wrangler deploy` can no longer silently target whichever account the shell is logged
into. `scripts/deploy-worker.sh` reads the social token file and refuses to run if the pin
is missing/unknown; `scripts/test-worker-accounts.js` (in `npm test`) keeps the pins
honest. Do not set `CLOUDFLARE_ACCOUNT_ID` by hand — the wrapper drops it so the TOML pin
wins.

Secrets on both Workers: `SOCIAL_SERVICE_ACCOUNT_JSON` (from
`service-account-social.json`), `FIREBASE_PROJECT_ID=rekindle-dd1fa` (this makes
`verifyFirebaseToken` accept **both** the primary and social token audiences; the social
RTDB helpers are hard-coded to `rekindle-socials-default-rtdb`), and for moderation
`OPENAI_API_KEY` (from `firebase-functions/.env`).

**Discord:** report notifications were **removed** on 2026-10-25 by request. The
`sendDiscordReportNotification` function and its two call sites are gone from the
worker source, and `DISCORD_BOT_TOKEN` / `DISCORD_CHANNEL_ID` / `DISCORD_WEBHOOK_URL`
were deleted from the old Worker. Reports still write to `/reports` and appear in the
moderation console. The old Worker's `/discord-interaction` endpoint + `DISCORD_PUBLIC_KEY`
remain but are dormant (no notification messages → no buttons); the new Worker does not
need the public key. Re-enable per [moderation-reports.md](moderation-reports.md#discord-bot-setup-removed-2026-10-25--historical-only).

**Verified 2026-10-25:** `/health` (`ok:true`, social service account, OpenAI key set),
`OPTIONS` 204 with the CORS allowlist + `Access-Control-Max-Age`, unauthenticated POST
401, and end-to-end smoke tests (a real chat post was written and deleted; a translation
request wrote the `en` entry and correctly reported Google's 429 misses).

**Rollback:** the old Workers are still deployed on the main account. Point
`js/social-endpoints.js` (and the five fallbacks + `js/reports.js`) back at the old
`*.timjarnott.workers.dev` URLs and redeploy Pages.

KV (story): 4,020 reads / 3,540 writes / 420 deletes per 30 days — negligible against
100k reads/day and 1k writes/day. No D1, R2, or AI usage of note.

### Noise that inflates the numbers

- A scanner/bot sends `User-Agent: nginx-ssl early hints` and gets **207,907 504s on `/`**
  in 7 days (~30k/day) from BR/US/ES/GB. It does not reach Pages Functions after the
  middleware removal, but it pollutes zone analytics and response codes.
- The Kindle UA `(X11; U; Linux armv7l like Android; en-us) AppleWebKit/531.2+` is both a
  real client and a common scraper UA; a single Brazilian network produced 262k requests
  in 3 days. Blocking the `early hints` UA with a WAF custom rule is safe and cheap
  (needs firewall write access, not currently in the wrangler OAuth token).

## Deploying the 2026-10-25 changes

**Deployed 2026-10-25 ~22:50 UTC** (Pages + both chat Workers). The checklist, kept
for the next change of this kind:

1. **Pages:** `npm run deploy:prod` (the build has already passed and
   `_deploy/main` has no `functions/_middleware.js`; the deploy guard runs first).
   This ships the middleware removal, the 60-topic
   sidebar, the translation-listener bound, `js/social-token-cache.js`,
   `js/worker-client.js` and the outage handling in KindleChat / Neighbourhood /
   Topics. Beta: `npm run deploy:beta`.
2. **Cleanup function:** `firebase deploy --only functions:cleanupSocial --project
   rekindle-dd1fa`.
3. **KPM Worker:** already deployed with `cd workers/rekindle-kpm && npx wrangler
   deploy` (route `repo.rekindle.ink/*`). Re-deploy only if the Worker source changes.
4. **Moderation + translation Workers (ReKindle Social account):** use the
   `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` pair from the split section above:
   `cd workers/rekindle-moderate && npx wrangler deploy` and
   `cd workers/rekindle-translate && npx wrangler deploy`. Smoke test: `GET /health`
   returns `ok:true`, an `OPTIONS` returns `204` with `Access-Control-Max-Age: 86400`,
   and an unauthenticated `POST` returns `401` with the `rekindle.ink` CORS header.

If the **main** account is already over the daily limit, **wait for 00:00 UTC** before smoke
testing: every worker request (including `OPTIONS` and `/health`) returns
`error code: 1027` until the counter resets. Deploying the Worker itself still works
because Wrangler uses the Cloudflare API, not the Worker runtime.

After a day, re-check `pagesFunctionsInvocationsAdaptiveGroups` (expect ~2k/day),
`workersInvocationsAdaptive` (expect ~30-35k/day once the preflight cache takes
effect), social `document/read_count` (expect ~130k/day or lower), social
`monthly_sent` (expect the ~0.4 GB/day slope to flatten).

## How to re-measure

Cloud Monitoring (OAuth token from `~/.config/configstore/firebase-tools.json`; the
Firebase CLI login has `cloud-platform` scope):

```
GET https://monitoring.googleapis.com/v3/projects/{project}/timeSeries
  ?filter=metric.type="firestore.googleapis.com/document/read_count"
  &interval.startTime=...&interval.endTime=...
  &aggregation.alignmentPeriod=86400s
  &aggregation.perSeriesAligner=ALIGN_SUM
  &aggregation.crossSeriesReducer=REDUCE_SUM
```

Useful metric types:

- Firestore: `document/read_count`, `document/write_count`, `document/delete_count`,
  `api/request_count`, `storage/data_and_index_storage_bytes`. `read_count` has
  separate `type` labels (`LOOKUP` for single-doc gets, `QUERY` for queries); sum
  both, they are distinct billed operations, not duplicates.
- Social RTDB: `firebasedatabase.googleapis.com/network/monthly_sent`,
  `network/monthly_sent_limit`, `storage/total_bytes`,
  `network/active_connections`, `network/https_requests_count`.
- Functions: `cloudfunctions.googleapis.com/function/execution_count` (group by the
  `function_name` **resource** label).
- Quota limits: `serviceruntime.googleapis.com/quota/limit`, filtered to
  `metric.labels.quota_metric` (`firestore.googleapis.com/read_operations_per_project`
  is 50,000 on social).

Cloudflare: POST to `https://api.cloudflare.com/client/v4/graphql` with the wrangler OAuth
token. Datasets: `pagesFunctionsInvocationsAdaptiveGroups` (dimensions `scriptName`,
`date`, `status`), `workersInvocationsAdaptive` (`scriptName`, `date`),
`workersSubrequestsAdaptiveGroups`, `kvOperationsAdaptiveGroups`. Account ID is
`264c1185a9930ff6d69502c0c9c6bfd7`.
