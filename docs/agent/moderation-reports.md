# Reports & Moderation

Report UI -> `rekindle-moderate` worker -> RTDB `/reports`. Read before touching `js/reports.js`, any report button, `moderation.html`, or the worker's `report` handler.

## 📋 Reporting System

Users can report content across all social apps. Reports are stored in RTDB and read by the moderation console.

### Architecture
- **Client Module:** `js/reports.js` — provides `rekindleOpenReportModal()` with System 7 styling
- **Backend Handler:** `workers/rekindle-moderate/worker.js` handles `type: "report"` requests
- **Storage:** RTDB `/reports` on the **social** project (`rekindle-socials`)
- **Notifications:** **none since 2026-10-25.** The Discord bot notification (embed + Delete/Timeout/Dismiss buttons) was removed at the owner's request, and the `DISCORD_BOT_TOKEN` / `DISCORD_CHANNEL_ID` / `DISCORD_WEBHOOK_URL` secrets were deleted from the old Worker. Reports are visible in `/reports` and the moderation console only. The `/discord-interaction` handler remains in the code for the old deployment, but with no notification messages there are no buttons to click.

### Data Model (`/reports` RTDB)
Each entry is keyed by a Firebase push ID and contains:
```javascript
{
  reporterId, reporterName,
  reportedUserId, reportedUserName,
  contentType, contentId, contentPath,
  reason, comment, contentSnapshot,
  dmContext?,                       // KindleChat DM reports only: last 10 messages
  status: "pending" | "resolved" | "dismissed",
  createdAt, resolvedAt, resolvedBy, resolutionNote
}
```

### KindleChat direct-message reports (`dm_message`)
DM reports are special because message IDs are only unique inside a thread:
- The client sends `contentType: 'dm_message'`, `contentId: '<messageId>'` and `contentPath: 'kindlechat/dm_messages/<threadId>/<messageId>'`.
- The worker **ignores** the client's author/snapshot/path: it verifies the reporter is a thread participant, reads the message from the social RTDB, derives the path/author/snapshot, and attaches `dmContext` (last 10 messages). A forged path cannot auto-delete another thread.
- `dm_message` is in `IMMEDIATE_DELETE_TYPES` (deleted only when a second reporter reports it or the moderation re-check flags it; otherwise held) and `autoDeleteContent` only accepts the strict DM path shape.
- Moderators deliberately have **no blanket read rule** on `dm_threads`/`dm_messages`; the report's `dmContext` is the only context they see. Discord's delete action looks up the report to recover the thread path.
- Cleanup of a deleted user's DM data is done by `admin/cleanup_user.js` / `admin/nuke_user.js` (service account), not the moderation console.

### RTDB Rules
Reports live under `/reports` in `rtdb-social-rules.json`:
- `.read`: `ukiyo@rekindle.ink` **only since 2026-10-26** (was also `auth.token.moderator === true`). Reports carry private DM excerpts, and the console is owner-only, so no volunteer claim should be able to list them.
- `.write`: `ukiyo@rekindle.ink` or the social service account
- `.indexOn`: `["contentId", "contentType", "status", "createdAt", "reporterId", "reportedUserId"]`

### Report comments are required (2026-10-26)
Every report must include a comment with **at least one real word** — 2+ letters in any script. `""`, `"!!!"`, `"12345"`, `":)"` and emoji-only comments are rejected.
- Server gate: `reportCommentError()` in `workers/rekindle-moderate/worker.js`, called in the `report` handler **before** the rate limiter, so a bad request costs no token.
- Client mirror: `js/reports.js` (`reportCommentError()` / `hasProperWord()`, exported as `window.rekindleReportCommentError` / `window.rekindleReportCommentIsValid`); the modal marks the field `Comment *`.
- Keep the two in sync — `scripts/test-reports.js` (in `npm test`) loads both and asserts they agree on a sample table plus the 500-char ceiling.
- Budget: the modal caps input at 200 chars (`maxLength`), the worker accepts up to 500.

### Rate Limits
- 60 reports per hour per user (enforced in moderation worker)

### Adding Report Buttons to New Social Apps
1. Include `<script src="js/reports.js"></script>` in the HTML `<head>`
2. Call `rekindleOpenReportModal({contentType, contentId, contentPath, reportedUserId, contentSnapshot})`

### Auth discovery (2026-11-26)
`getAuthToken()` in `js/reports.js` resolves the reporter in this order:
`socialAuth.currentUser` → `currentUser` → `auth` → `firebase.auth().currentUser`
(default Firebase app).

The last fallback exists because `suggestions.html` declares `auth` and
`currentUser` **inside its init `try` block**. Block-scoped bindings never become
window properties, so a shared classic script cannot see them: every signed-in
reporter got "You must be signed in to submit a report." (report from karicolass on
a PW gen 12, 2026-11-26). The page now also mirrors `window.auth` /
`window.currentUser` in its auth listener — keep that in sync if the app script is
ever unwrapped. Any new page that wraps its bootstrap in a block needs the same
mirror (or the Firebase fallback covers it). Bump `js/reports.js?v=` in every page
that includes it after editing the file.

Audited the other report pages with a scope pass (2026-11-26): `kindlechat.html`
and `topics.html` declare `var auth` / `var socialAuth` / `var currentUser`, and
`neighbourhood.html` declares them at the **top level** of its script (`const` /
`let`). Program-scoped `const`/`let` live in the shared global lexical
environment, so a later classic script can read them; only Suggestions wrapped
its bootstrap in a block. Keep new report pages in the same shape — a `const`
auth inside `try {}` or an IIFE is invisible to `reports.js`.

### Files Modified
- `js/reports.js` (new)
- `workers/rekindle-moderate/worker.js` — added report handler + Discord notification
- `kindlechat.html` — report buttons on general messages and DM messages
- `neighbourhood.html` — report buttons on posts and comments
- `topics.html` — report buttons on topics and comments
- `moderation.html` — added "User Reports" panel with pending/resolved/dismissed filters
- `firestore-social.rules` — added `reports` collection rules

### Discord Bot Setup (removed 2026-10-25 — historical only)

The notification code (`sendDiscordReportNotification`) and the bot secrets were
removed at the owner's request. Do not re-add them unless explicitly asked. Notes kept
for a future re-enable:

Set `DISCORD_BOT_TOKEN` and `DISCORD_CHANNEL_ID` on the **ReKindle Social**
`rekindle-moderate` Worker. Never commit the bot token — use Worker secrets.

1. Create/choose a Discord bot at [Discord Developer Portal](https://discord.com/developers/applications)
2. "Bot" tab → Reset Token → copy it
3. Invite the bot with "Send Messages" and "Embed Links"
4. `npm run deploy:worker -- rekindle-moderate` creates the worker in the pinned social
   account; add secrets with `npx wrangler secret put DISCORD_BOT_TOKEN` from
   `workers/rekindle-moderate` (the wrapper exports the social token)

**Auto-Deletion:** When 2 different users report the same content (same `contentType` + `contentId`), the content is automatically deleted and both reports are marked as "resolved" — independent of Discord. The notification, when enabled, showed a green embed.

**Discord Action Buttons (historical):** the notification had 3 buttons:
- **Delete Content** — manually deletes the reported content
- **Timeout User (24h)** — applies a 24-hour timeout
- **Dismiss Report** — marks the report resolved without action

The buttons are handled by `POST /discord-interaction` (`DISCORD_PUBLIC_KEY`). The old
Worker still has the public key and the endpoint; the ReKindle Social Worker does not,
and it is unused while notifications are off. If re-enabling, set the Discord app's
Interactions Endpoint URL to the **current** Worker:
`https://rekindle-moderate.rekindle-social.workers.dev/discord-interaction`.

### RTDB Indexes Required
Reports live under `/reports` in the social RTDB. The dashboard reads from RTDB and filters/sorts in memory, but the worker query for existing reports uses `orderByChild('contentId').equalTo(...)`, so an index on `contentId` is required for performance at scale.

1. **Reports node:**
    - **Path:** `/reports`
    - **Index fields:** `contentId`

### Auto-Delete Behaviour
When 2 different users report the same content (same `contentType` + `contentId`), the worker attempts to automatically delete the content. If deletion succeeds, both reports are marked as `resolved`. If deletion fails (e.g. RTDB permission issue), both reports remain `pending` so moderators can review them manually. (The Discord notification, when it existed, showed whether the auto-delete succeeded.)

**Single-report types are moderation-confirmed since 2026-10-26.** Chat messages, DM messages,
topic/neighbourhood/suggestion comments used to be deleted on the *first* report from anyone. Two
open board reports about repeat reporting and the 21-vote report rework showed that one person
could delete anyone's message. The rule now is:

| Content | Removed when |
| :--- | :--- |
| `kindlechat`, `dm_message`, `topic_comment`, `neighbourhood_comment`, `suggestion_comment` | a second independent reporter reports it, **or** `moderateContent(contentSnapshot)` returns `flagged: true` |
| `topic`, `neighbourhood_post`, `suggestion` | a second independent reporter reports it (unchanged) |
| any of the above, moderation call fails / no API key / no snapshot | deleted as before — an OpenAI outage must not leave harassment standing |

A report that moderation clears is **not** deleted and stays `pending` with
`resolutionNote: "Held for review (moderation found nothing)"`, so the owner still sees the report
(and can spot a serial reporter). Every message already passed moderation on the way in, so most
legitimate reports now land in that state.

Notes for maintainers:
* The re-check is one `moderateContent()` call per first report, inside the existing `report`
  token bucket (5 tokens / 12 min). `moderateContent()` caches by text, so the send-time verdict is
  usually reused.
* `scripts/test-reports.js` asserts the whole rule: the old unconditional path must stay gone, the
  moderation gate must exist, the fail-safe branch must exist, and the client warning copy must say
  "removed immediately when reported and moderation agrees".
* **Deploy the worker before the Pages build** (`npm run deploy:worker -- rekindle-moderate`);
  the client side only carries the warning copy. The account is pinned in `wrangler.toml`.
* There is no new field, collection or rule — `resolutionNote` already existed on reports.


### Security: Escaping for JS String Literals
When passing user-generated text into `onclick` HTML attributes, **never rely solely on `escapeHtml()`**. HTML entity decoding happens before JS execution, so `&#039;` becomes `'` and breaks out of the string literal.

**Correct pattern** (used in all report buttons):
```javascript
var safeText = userText
    .replace(/\\/g, '\\\\\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\u0026/g, '\u0026amp;')
    .replace(/\u003c/g, '\u0026lt;')
    .replace(/\u003e/g, '\u0026gt;')
    .replace(/"/g, '\u0026quot;');
```

### Guarding Optional Firebase / CDN Dependencies
If an app can function without Firebase (e.g., local-only games), wrap Firebase initialization and all `auth`/`db` usage in feature checks. A blocked or failed CDN script must not prevent the rest of the page script from running. Use `typeof firebase !== 'undefined' && typeof firebase.auth === 'function' && typeof firebase.firestore === 'function'` before initializing, and guard every `db.collection(...)` / `auth.onAuthStateChanged(...)` call. See `nonograms.html` for the pattern used in this codebase.

---

New findings for this area go here, not in `AGENTS.md` (65,536-byte budget).

## Report Retention (2026-10-21)

`cleanupSocial` prunes moderation records daily: resolved/dismissed reports older than **90 days**,
`automod_log` entries older than **30 days**, and `mod_actions` entries older than **365 days**.
Pending reports are never auto-deleted — they remain the moderator queue, and if the oldest report
page is entirely pending the cleanup task stops rather than re-reading it every day. Old `mod_actions`
entries can no longer be undone from `moderation.html`. Full design:
[social-cleanup.md](social-cleanup.md).

## 2026-10-21 backlog pass

- **Timeout lookups are cached per uid for 30 s** (`timeoutCache` in
  `workers/rekindle-moderate/worker.js`). Every content write used to pay an RTDB GET for
  `timeouts/{uid}`, a node that is empty for almost every user. Repeat attempts from a timed-out
  user now stop costing a Firebase round trip. A newly set timeout takes effect within 30 s.

### Timeout enforcement lives in the SOCIAL RTDB (fixed 2026-11-26)

**The bug:** `checkTimeout()` read the **primary** project's `timeouts/{uid}` with the caller's
social ID token, then with the social service account. Both are cross-project reads
(`rekindle-socials` → `rekindle-dd1fa`) and both return **401**; the errors were logged and the
result silently stayed `timedOut: false`. Timeouts were therefore cosmetic server-side — the
client banner appeared (clients read primary) but every post still succeeded. Discord-issued
timeouts wrote the social copy, which nothing read.

**The rule now:** the moderation Worker enforces `timeouts/{uid}` in the **social** RTDB
(`rtdbSocialGet`, same database as chat/topics/neighbourhood), because that is the only database
its credentials can read. The moderation UIs (`kindlechat.html`, `topics.html`,
`neighbourhood.html`) and `admin/timeout_user.js` write the **primary** copy (client banner) and
mirror the **social** copy (server enforcement). Clearing a timeout removes both. The Discord
report action already writes social and therefore now enforces correctly (no client banner).
`rtdb-social-rules.json` `timeouts/$uid` allows reads by self/owner/moderator and writes by
owner/moderator (the service account bypasses rules). `scripts/test-timeouts.js` pins the split.
- **Report buttons are 48×48 touch targets**: the 20 px circle is now a `.report-dot` inside a
  transparent `.report-btn` that occupies real layout space (no overlap with the timestamp /
  Edit button). Applied in `neighbourhood.html` and `topics.html`.
- **Discord "Delete" now resolves comment paths from the stored report.** `getContentPath()` used
  to return `topics/{commentId}` / `neighbourhood_posts/{commentId}` for `topic_comment` /
  `neighbourhood_comment`, i.e. it treated a comment id as a parent id — the delete hit a
  non-existent document and did nothing. Those types (and `suggestion_comment`, `dm_message`) now
  return `""` from `getContentPath()` and `handleDiscordInteraction()` falls back to the
  `contentPath` stored on the pending report. `autoDeleteContent()` also validates the path shape
  (`parseCommentPath()`) and that the trailing id matches `contentId` before deleting, and adjusts
  the parent's `commentCount` afterwards (see `performance.md`).

## Moderation console rebuild (2026-10-26)

Social moderation is automated end to end, so `moderation.html` was rebuilt as **one owner-only
System 7 window with tabs** instead of five stacked panels.

| Tab | Reads/writes |
| :--- | :--- |
| Automod Log | `automod_log` (social RTDB), `orderByKey().limitToLast(N)` |
| Reports | `reports` (social), bounded queries; resolve/dismiss writes |
| Banned IPs | `banned_ips` (primary), remove |
| Users | `users_public` / `user_cards` / `users_private` / `users` doc; auth-status callables; Pro + IP + cleanup writes |
| Content Review | `kindlechat/messages`, social Firestore `topics` / `neighbourhood_posts` |

Removed in the rebuild: Grant/Revoke Moderator, the "Moderator Actions" log with undo/restore
(it wrote to Firestore collections whose rules are `allow create: if false`, so a restore could
never succeed), the timeout section (`timeouts` writes), owner-vs-moderator IP redaction, and the
legacy Firestore `rooms` DM scan (no rules for `rooms` exist any more, so it could only fail).

`?tab=automod|reports|ips|users|content` deep-links a tab. Each tab loads lazily on first visit and
has its own Refresh, so opening the console no longer fires five reads at once.

### The automod log lives in the SOCIAL RTDB

`logAutomodRejection()` pushes to `automod_log` on **rekindle-socials**, and `cleanupSocial` prunes
it after 30 days. Two permission problems were fixed in the same pass:

* `rtdb-social-rules.json` had **no `automod_log` node at all** — default-deny meant no client
  could ever read the log. Added `.read` for the owner, service-account `.write` (the Worker uses
  its access token), and `.indexOn: ["timestamp", "uid", "contentType"]`.
* `rtdb-rules.json` carried `automod_log`, `automod_strikes` and `automod_last_action` blocks for
  the **primary** database that nothing has written (verified: the node is `null` in both
  projects). Removed so nobody wires a console to the wrong project again.

At audit time `/automod_log` was **empty**, even though the write path works (a create/read/delete
probe with the social service account succeeded, and `kindlechat/server_rate_limits` — same
database, same token — is full of live writes). That points at a stale `rekindle-moderate`
deployment rather than a permissions bug: redeploy the Worker and confirm a rejected message shows
up before assuming the panel is broken.

### Reports are queried in bounded slices

`/reports` held **17,406 entries (16,150 pending)** on 2026-10-26. The old `fetchReports()` read the
whole node on every open — several megabytes per page load. It now asks for
`orderByChild('status').equalTo(<filter>)` + `limitToLast(N)` (or `orderByChild('createdAt')` for
"All"), with N from the "Show newest" select. Both fields are in `.indexOn`. The table shows
"Showing newest N", never a fake total.

### Other permissions fixes from the same audit

* `moderation.html` gates on `user.email === 'ukiyo@rekindle.ink'` only. The moderator branch is
  gone, and a non-owner who opens the page is signed out of the social project.
* `getUserAuthStatus` / `getSocialUserAuthStatus` were callable by any moderator (they reveal
  whether a targeted account is disabled). Now owner-only, matching their only caller.
* `banned_ips` was `.read: true` at the node root, so anyone could dump every banned IP with its
  usernames and reasons. The root is owner-only now; `$ip` stays publicly readable because
  `js/ip-ban.js` reads exactly `banned_ips/{formattedIp}`.
* `reports` `.read` no longer accepts `auth.token.moderator === true` (reports include private DM
  excerpts and the console is owner-only).

### Pro grants/revokes go through `adminSetPro` (2026-10-26)

The Users tab's Grant Pro / Revoke Pro used to write `users/{uid}` and `config/supporters`
directly from the browser. That fails for any account that has never saved a setting: the
account has **no `users/{uid}` document**, so the write is a CREATE, and the create rule (self
only, `isPro` forbidden) rejected even the owner with "Missing or insufficient permissions".
It also left the `pro` custom claim — which `storage.rules` reads — untouched.

Both buttons now call the owner-only **`adminSetPro`** callable (`firebase-functions/index.js`).
It verifies `request.auth.token.email === 'ukiyo@rekindle.ink'`, confirms the uid exists in
Firebase Auth, upserts the document (creating it when missing), writes/removes the
`config/supporters` entry, and merges `{pro: true|false}` into the existing custom claims with
`setCustomUserClaims` (never replacing them). Durations are computed server-side from
`days | months | years | lifetime`, so the console cannot shorten a grant with a wrong clock.
The response reports `createdDocument`, `supportersSynced` and the final expiry, and the console
falls back to the old direct write only if the callable is unreachable.

Deploy order for a fresh environment: **functions first** (`firebase deploy --only
functions:adminSetPro`), then Firestore rules. The rules change is defence in depth — the
`/users/{userId}` create rule now has an `isDeveloper()` branch — so the fallback path works too.
Both are covered by `scripts/test-pro-grant.js`. See
[payments.md](payments.md#2026-10-26-a-brand-new-payer-never-got-pro-fixed) for the incident that
exposed it.

### The Users tab's Stripe reference comes from `users/{uid}` (2026-10-27)

The user detail line shows, in order of preference:

1. `Stripe: <cus_...>` from `users/{uid}.stripeCustomerId`, linked to
   `dashboard.stripe.com/customers/<id>`;
2. `Stripe checkout: <cs_...>` from `users/{uid}.stripeCheckoutSessionId`, linked to
   `dashboard.stripe.com/search?query=<id>` — this is the only Stripe handle a lifetime
   purchase has, because Stripe creates no Customer for `mode=payment` Checkout unless
   `customer_creation=always` is requested;
3. `Stripe: not linked` when a Pro account has neither field (tooltip points at the backfill).

The lookup box resolves both `cus_...` and `cs_...` inputs
(`where('stripeCustomerId' | 'stripeCheckoutSessionId', '==', input)`). There is no Stripe API
call from the page — the browser has no Stripe key. Historical rows were filled by
`admin/backfill_stripe_customers.js` (and the Stripe worker now records the session id on every
checkout); see
[payments.md](payments.md#2026-10-27-lifetime-buyers-show-no-stripe-id-in-the-moderation-console).


## Text-moderation thresholds (2026-11-10)

OpenAI's `omni-moderation-latest` `flagged` verdict was applied wholesale, so ordinary
conversation was rejected: "I wanted to tell my petfish died" (violence) and "evil"
(harassment) were the board examples in `-P4yKVDOwcezy4DVXoS3`. The worker now applies
`workers/rekindle-moderate/moderation-policy.mjs`:

| Category | Required score |
| :--- | :--- |
| `violence` | 0.80 |
| `harassment` | 0.75 |
| `self-harm`, `hate`, `sexual`, `sexual/minors`, `hate/threatening`, `harassment/threatening`, `self-harm/intent`, `self-harm/instructions`, `violence/graphic` | 0.0 (the model's own flag stands) |
| any unknown category, or a missing/non-numeric score | the model's own flag stands (fail closed) |

Images are **not** relaxed: `applyModerationPolicy(result, { isImage: true })` keeps the
model's verdict, because an image false negative is worse than a text false positive.
Suppressed flags are logged once per call (`[MODERATION] OpenAI flagged but policy
suppressed: ...`) and the full scores stay on the `automod_log` entry, so the thresholds can
be tuned from real traffic instead of guesses. `scripts/test-moderation-policy.js` (in
`npm test`) pins the table and the fail-closed behaviour. **Keep the test in sync when
editing the policy.**

The link-guard half of the same report was already fixed on 2026-11-10: punctuation,
numbers and `@mentions` no longer read as URLs (`scripts/test-link-guard.js`).

**Automod logging (fixed 2026-11-10).** `logAutomodRejection()` used to pass the
caller's Firebase ID token to `rtdbPushWithAccessToken("automod_log", ...)`. The social
rules allow writes only from `ukiyo@rekindle.ink` or the social service account, so every
ordinary rejection failed inside the `catch` and `/automod_log` stayed empty. It now uses
`getCachedAccessToken(env)` (service account), which also makes the threshold-suppression
log line useful for tuning.

## OpenAI moderation unavailable / region-blocked (2026-12-03)

`moderateContent()` used to throw a raw `OpenAI moderation API error (403): …`; the Worker's
outer catch returned it as a generic 500, which reached KindleChat as the transport-ish
"chat unavailable" path. The user-visible cause was indistinguishable from a network outage.

Now:

* A 403/451 whose OpenAI code/message mentions `unsupported_country_region_territory`,
  country, region or territory throws an Error with `code = "moderation_region_blocked"` and
  `status = 503`.
* Every other OpenAI failure (429 after its retry, 5xx, bad key) throws
  `code = "moderation_unavailable"`.
* The Worker's outer catch maps both to **JSON** 503 responses with a user-safe message
  (never the upstream body) and a stable `code`. KindleChat shows the message directly:
  region-blocked explicitly says this is a service limitation, not the account or device.
* `readWorkerJson()` treats non-JSON 5xx as a transport outage; JSON 503s are passed through
  and displayed, which is why the code must stay JSON.

Do not "fall back to allowing posts" when OpenAI is unavailable — link/promo/bad-word checks
are local, but sexual/hate/threat moderation would be lost. The correct behaviour is a clear,
retryable service-limitation message. All social types (chat, topic comment, neighbourhood,
DMs, reports) share this outer handler.
