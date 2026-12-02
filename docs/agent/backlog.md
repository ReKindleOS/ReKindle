# Deferred optimisation & QoL backlog — 2026-10-20

> **2026-11-25 shipped:** the #4 quality pass (loading skeletons on Wordle/Maps/
> Crossword/KindleChat/Neighbourhood/Topics, custom-select 48 px, ten-page
> typography, seven Pro-app toolbars, shared dialog normalizer, KindleChat
> reply-prefix fix), Case Files (`mystery.html`), pixel tracing templates,
> recovery code + data export, and private game codes. Details live in
> [games.md](games.md), [password-recovery.md](password-recovery.md) and
> [visual-audit.md](visual-audit.md). Do not re-open these as backlog items.

> **ReKindle+ 2026-10-26 follow-ups:** the app-wide touch/design pass, window-width map,
> 48 px evidence, per-app order and the remaining Mail/social/OAuth/CSP work now live in
> [`docs/audits/rekindle-plus-followups-2026-10-26.md`](../audits/rekindle-plus-followups-2026-10-26.md).
> Bluesky full i18n shipped in the same release; do not re-open it as a backlog item.

Everything flagged by the [2026-10-20 audit](audit-2026-10-20.md) that was **not** attempted in
the fix pass, plus the places where a fix was deliberately partial. Each entry has the evidence
needed to start without re-doing the investigation.

The audits were static (line-cited code review + `npm test` + a production build). Nothing here
has been verified on a Kindle or an e-ink panel — that is part of the work.

**Order:** P1 = user-visible or correctness risk; P2 = measurable slowdown on the target device;
P3 = maintainability. `risk` is the chance the change breaks something a test cannot catch.


## 2026-11-10 · Games node retention (`cleanupGames`)

**Why this exists.** Account deletion stopped sweeping in-game chat on 2026-11-10.
Finding one user's chat lines required reading the whole `games` node, and that
read OOM-killed the `deleteAccount` container (browser saw a CORS-less 503 — see
[account-deletion.md](account-deletion.md#2026-11-10-incident-the-cors-error-that-was-really-an-oom)).
Game chat is now retained history, like KindleChat, and **nothing ages it out**.

**Measured 2026-11-10 (primary RTDB, `rekindle-dd1fa`)**

| Node | Size | Children |
| :--- | ---: | ---: |
| `games` | 60.3 MB | 15,951 matches (11,645 UNO, 3,894 Pictionary, 86 chess) |
| `games/uno` alone | ~40 MB | 11,645 |
| `matchmaking` | ~0 | 5 (the only open lobbies) |

Paged with `orderByKey().limitToFirst(200)` + `startAfter(lastKey)` the full scan
was 15,951 matches in 31 s at an **83 MB peak heap**, so a paged job is safe in a
512 MiB function. Reading it in one `once('value')` is not: that is the OOM.

**Blocker: match nodes carry no timestamp.** Verified sub-keys for UNO, chess and
Pictionary: `status` (`lobby|playing|finished`), `players`, `host`, plus game
state; there is **no** `createdAt` / `startedAt` / `finishedAt` / `updatedAt`.
Keys are short random ids (`j7kx3l758`), not 20-char push ids, so RTDB's
key-encoded timestamp trick does not work either. Age cannot be derived.

**Work required**

1. Write `finishedAt = firebase.database.ServerValue.TIMESTAMP` where each live
   game marks the match finished (`liveuno.html`, `livechess.html`,
   `livecheckers.html`, `liveconnect4.html`, `livedotsandboxes.html`,
   `livetictactoe.html`, `liveyahtzee.html`, `livepictionary.html`), ideally via
   one shared helper. Backfill is impossible, so old matches stay until their
   presence stamps age out (see the fallback) or are accepted as orphaned.
2. Add a scheduled v2 function (mirror `cleanupSocial` in `firebase-functions/index.js`)
   that, per game type, pages `games/{type}` by key and deletes matches where
   `status === 'finished'` **and** `finishedAt` is older than the retention
   window (proposal: 30 days — chat history parity with KindleChat). Never touch
   `lobby` / `playing` matches.
3. While there, delete `matchmaking/{type}/{matchId}` entries whose
   `games/{type}/{matchId}` node no longer exists (the dashboard validator in
   `index.html` soft-repairs these client-side today).
4. Keep it out of `deleteAccount`: account deletion must never read `games`
   whole again (`scripts/test-account-deletion.js` asserts this).

**Fallback if (1) is deferred:** treat a finished match as stale when none of its
human `players/{uid}` has a `presence/{uid}` record. Presence is cleared on
disconnect, so this only deletes matches whose players are all offline — safe,
but it cannot honour a retention window and would delete a just-finished match
as soon as everyone leaves.

**Cost check:** a daily paged scan of `games` reads ~60 MB/day (RTDB download
allowance is 10 GB/month on the social project; the primary project is Blaze, so
this is billed but trivial). Once old matches are gone the daily read shrinks to
the active window.

## 2026-11-10 · Suggestions "Problem" triage

Fixes for the free-text problem reports that were open on the Suggestions board
(23 open at triage). Each entry records the symptom so a regression is obvious.

| Report | Symptom | Fix / file |
| :--- | :--- | :--- |
| `-P5hh…`, `-P5hf…`, `-P5he…` (2026-11-05) | "it says choose a symbol" and no topic could be created | The icon search built `https://api.iconify.design/mdi:chat.svg`, but Iconify's SVG endpoint is `/{prefix}/{name}.svg`; every result 404'd, so no icon was selectable and submit always failed its "select an icon" check. `topics.html` now builds the right URL, renders built-in icons immediately (selected by default), keeps local search matches when the API is blocked, and reports a failed icon fetch instead of silently doing nothing. |
| `-P5P2…` (2026-11-02) | "only blank unselectable icons show up" | Same wrong Iconify URL; fixed with the built-in/default fallback above. |
| `-P5jN…` (2026-11-06) | Some Topics avatars were blank | `drawAvatar()` in `topics.html` now converts sparse Firebase arrays, ignores malformed grids, and falls back to the procedural uid pattern when a custom avatar is all zero. The same guard is in `kindlechat.html` and `neighbourhood.html`, with the uid passed as the fallback seed. |
| `-P5yj…` (2026-11-09), `-P5Tk…` (2026-11-03), `-P5MS…` (2026-11-01) | Tagging someone with digits in their name, or normal punctuation, was rejected as a link | `js/link-guard.js` + the moderation worker now ignore `@mention` labels when looking for hostnames, and a dot followed by a space now ends the hostname run, so ordinary sentences are not treated as domains. `scripts/test-link-guard.js` covers "it. In", "thanks. no problem", "@alice123. me too" and "@alice123 no way"; `?v=5` on the three social pages (worker must ship too). |
| `-P5_4…` (2026-11-04) | Life Calendar says a correct birthday format is invalid | `parseDate()` in `life.html` accepts `/`, `-` and `.` separators, leading `YYYY`, ISO timestamps and padded spaces; it validates real calendar dates (no 31/02 rollover) and rejects future dates. |
| `-P5Gt…` (2026-10-31) | Perfect Circle drawing is "realllllly laggy" | `circle.html` caches `getBoundingClientRect()` per drawing, uses squared distance, and batches touchmoves into one `requestAnimationFrame` stroke instead of a forced layout + full-path stroke per event. |
| `-P4xE…` (2026-10-27) | Long DMs do not scroll down to the message box | `kindlechat.html` gives `#chat-history` `min-height: 0`, defers the bottom scroll until layout settles, and brings the composer into view on focus/resize. |
| `-P60c…` (2026-11-09) | Account deletion will not complete | Root cause was the cross-project social sweep: missing `comments.authorId` collection-group indexes made it query every topic, and the exhausted social Firestore quota then failed the run. **Policy changed 2026-11-10:** `deleteAccount` now deletes main-project account data plus the social profile records (`users_public`/`user_cards`/`users_private`), so social apps show a blank avatar and "Deleted User"; social history is retained and aged by `cleanupSocial` exactly like an active account. The obsolete social indexes remain for admin tooling. See [account-deletion.md](account-deletion.md) and [social-cleanup.md](social-cleanup.md#deleted-accounts). |
| `-P5D89…` (2026-10-30) | "chat is currently unavailable" for days | Investigated, no code fault found: the moderation Worker `/health` is `ok:true` with `openaiKeySet:true`, and the worker answers CORS preflights. The message is the client's 429/5xx outage cooldown (see [usage-limits.md](usage-limits.md)); if it recurs, check the Cloudflare daily quota first. |
| `-P5GtMs…` (2026-10-31) | Akinator cannot guess famous people | Relay `/` answers correctly; no client parsing bug found in the 22 relay tests. This is upstream Akinator behaviour, not a ReKindle regression. |
| `-P59t4…` (2026-10-30) | Moving games (Mario/Surfer/Dino) feel laggy on a Kindle 10th gen | Not addressed in that pass; the 2026-11-24 sweep caps Mario/Dino redraws at 30 Hz (Surfer was already 10 Hz). Keep the device-profile follow-up. |

Verification for this pass: `npm test` (includes the link-guard parity test) and
`npm run build`. The Pages and moderation-Worker deploys are separate; the
collection-group index creation is a Firestore metadata change and can take
several minutes to reach `READY`.


## Status 2026-10-21 (backlog pass)

**Shipped:** BL-02, BL-03, BL-04, BL-05, BL-06, BL-07, BL-08, BL-11, BL-12, BL-13, BL-14, BL-15,
BL-16, BL-17, BL-18, BL-19, BL-20, BL-24, BL-26 (stale service workers deleted), BL-28 (presence
poll, topics `docChanges`, badge auth gating, repo-wide emoji sweep).
Details are recorded in the matching `docs/agent/*.md`.

**Still open (deliberately):**

| ID | Why it is still open |
|---|---|
| BL-01 | Checked and **not applicable** — see the corrected entry below |
| BL-09 (rest) | 9 forced `getIdToken(true)` calls remain (background translations + three one-off pages) — see BL-09 |
| BL-10 | Reader chapter-mounting is a rewrite of pagination + resume; needs device testing |
| BL-21 | 130+ page edits with differing modal behaviour; needs a visual QA pass |
| BL-22 | Same: a shared stylesheet changes every page's layout |
| BL-23 | Pruning needs per-namespace review; added `npm run locales:report` instead |
| BL-25 | `index_old.html` still needs the shared-dashboard extraction; the Lite build must be exercised |
| BL-26 (pages) | `manga.html` / `texasholdem.html` need a product decision (register or delete) |
| BL-27 (mail) | Stripe caches and the supporters field mask shipped; the mail callables still run serially because `loadEmails` depends on `loadFolders` setting `currentFolder` |
| BL-28 (rest) | Poll votes are still read as a whole collection; the Multiplayer tab duplicates the matchmaking query; `moderation.html` has no `data-i18n` attributes, so i18n alone would be a no-op and `theme.js` would change an admin layout never built for zoom |

---

## Security re-audit 2026-10-24 (Dependabot + code scanning)

**Fixed — GHSA-27r3-jxmh-p828** (`body-parser` DoS via trailing bytes after a compressed body):
`firebase-functions/package-lock.json` 2.3.0 → 2.4.0 and `akinator-service/package-lock.json`
1.20.8 → 1.20.9 (plain `npm audit fix`; no manifest changes). `npm audit` reports **0** in the
root, `firebase-functions/`, `akinator-service/` and `workers/rekindle-reader/`.
**Deploy note:** CI only publishes Cloudflare Pages, so the Functions package needs a manual
`firebase deploy --only functions`; the Akinator relay needs a Northflank rebuild
(`akinator-service/` Dockerfile runs `npm ci`).

**Fixed — CodeQL:**
* `js/bad-tag-filter` `build-automation.js:485` — the inline `<script>` matcher now uses
  `</script[^>]*>`, so every end tag a browser accepts (`</script >`, `</script\t\n bar>`) is
  rewritten, not just `</script>`.
* `js/incomplete-sanitization` `scripts/test-kindle.js:50` — the version regex escapes every
  metacharacter, not only dots, so a version like `1.2.3+build(4)` cannot change the pattern.
* `js/incomplete-multi-character-sanitization` `akinator-service/akinator.js` (`parseQuestion`,
  `parseAnswerLabels`) — new `stripHtmlTags()` repeats tag removal until stable and escapes any
  leftover `<`, so nested markup (`<<script>script>`) cannot leave `<script` behind. Entities are
  still left for the client's `decodeHtml()`; `scripts/test-akinator.js` covers the nested case
  and a lone `<`.

**Accepted — 3 × `js/clear-text-storage-of-sensitive-data`** (`time.js:491`,
`settings.html:988`, `settings.html:994`), dismissed "won't fix" on 2026-10-24 with the same
rationale as #182: the blob is the user's chosen timezone city (name, lat/lon, UTC offset) in
same-origin `localStorage`, with no credentials or cross-user data. `time.js`, `theme.js`,
`js/i18n.js`, `index.html`, `weather.html` and `maps.html` all require plain JSON — the old
base64-XOR storage broke them — so obfuscating it is not an option. Do not "fix" this by
re-encrypting the value without updating every reader.

### 2026-11-24 sweep — all 9 open code-scanning alerts + 2 Dependabot alerts

Fixed in code, uncommitted at the time of writing; alerts only re-evaluate on the next push
(CodeQL) / dependency-graph refresh (Dependabot), so re-check the Security tab afterwards.

* `js/xss` + `js/client-side-unvalidated-url-redirection` ×4, `preview.html:1752/1769` — `pageFor()`
  now returns from `PREVIEW_PAGES`, an allowlist built at startup from the static `APPS` /
  `FALLBACK_APPS` ids (`Object.create(null)`, slug-shaped ids only), instead of concatenating the
  `?app=` value. Unknown/crafted ids resolve to `index.html`. **Keep it a lookup** — never restore
  `id + '.html'` from the query string.
* `js/double-escaping` + `js/incomplete-multi-character-sanitization`, `docs.html` — the `.txt`
  export's regex tag-strip/entity-decode chain is replaced by `htmlToPlainText()`: block end tags
  become newlines, then `DOMParser` (inert document) + `body.textContent` strips markup and decodes
  entities exactly once. Side effect: `&amp;lt;` now exports as `&lt;` instead of `<` (it used to
  decode `&amp;` before `&lt;`).
* `js/clear-text-storage-of-sensitive-data`, `chat.html` — `migrateLegacyApiKey()` no longer copies
  the legacy value raw (what the alert flagged) and no longer re-obfuscates it either: it reads the
  legacy value with `deobfuscate()` and writes it with `setSecureItem()`, so the sink stays behind
  `obfuscate()` and the key keeps its encoding. The legacy `chat_api_key` has been stored obfuscated
  since 2026-05-14, so a raw copy was already correctly encoded; a plain value (pre-2026-05-14
  devices) is detected and wrapped once. `readStoredApiKey()` repairs values that the interim build
  double-encoded (see below), and `scripts/test-chat-key-migration.js` (in `npm test`) pins obfuscated
  and plain legacy handling, the repair, and per-account isolation.

**2026-11-24 correction — the chat key migration regression.** The first version of that fix (commit
`846ee85`, prod ≈13:45–14:5x) called `setSecureItem(scoped, legacy)`, i.e. `obfuscate(obfuscate(key))`.
Because the legacy value was already obfuscated, every user whose device still held a global
`chat_api_key` and who opened `chat.html` in that window got a base64 blob instead of their key
(OpenAI/Anthropic keys are unaffected by the old raw copy — it preserved the encoding). The shipped
fix round-trips through the accessors and `readStoredApiKey()` recovers the original from a
double-encoded value (both halves must be base64 and the twice-decoded value printable, which a real
key — even a hex/base64 one — does not satisfy), rewriting it single-encoded. Users whose key was
mangled and then re-pasted are fine; users whose key was mangled and never re-opened Settings are
repaired on their next chat load. Do not "simplify" this back to a raw copy or a second obfuscation.

* `js/bad-tag-filter` + `js/incomplete-url-substring-sanitization`,
  `scripts/test-sports-scores.js` — inline-script matcher is case-insensitive, and the ESPN host
  assertion is an escaped regex instead of `indexOf('https://…')`.
* **Dependabot GHSA-474x-hrwr-fgx4** (`fast-xml-parser` ≤5.11.2, quadratic CPU): plain
  `npm audit fix` in the root and `firebase-functions/` — 5.8.0 → 5.12.1 plus its new transitive
  deps (`@nodable/entities@3`, `fast-xml-builder@1.3`, `strnum@2.5`, `anynum`, `is-unsafe`). Both
  manifests now report `npm audit` 0. No manifest/override change; the package is declared but
  nothing in the repo `require`s it.

Not fixed here: `AGENTS.md` is already 60.3 KB, over its own 60,000-byte ceiling, so this section
was written here instead of in the cross-cutting guide. Trim/move a section out of `AGENTS.md`
before adding anything else to it.

---

## P1 — correctness / user-visible

### BL-01 · NOT APPLICABLE — the Lite dashboard has no live-lobby UI
- **Checked 2026-10-21:** `grep -c "matchmaking\|liveGames\|live-games" index_old.html` → 0. Its
  `LIVE` labels come from the static `app.live` metadata flag (it means "this app supports live
  play"), not from `matchmaking` listings. There is nothing to validate or clean up.
- **What is actually true:** the Lite/Legacy build has no live-games section at all. Adding one is
  a feature, not a fix; if that is wanted, port `validateLiveMatch` + the badge listener + the tab
  together.
- **Original audit claim was wrong** — it inferred a listing UI that does not exist.

### BL-02 · Topic search rebuilds the whole sidebar per keystroke
- **Where:** `topics.html:867` `oninput="renderSidebar()"`; the rebuild is `topics.html:1592–1700`.
- **Symptom:** every character typed wipes and rebuilds up to 200 topic rows (200
  `createElement` + 200 `innerHTML` parses + 200 `renderEmojis()` walks) plus a sort and a filter
  over the 500-doc snapshot — multi-second freeze per keystroke on a jitless Kindle.
- **Fix:** point the input at a debounced wrapper (~250 ms; a debounce helper already exists two
  functions above), and cache the rendered emoji per topic id instead of re-running `renderEmojis`
  on every row.
- **Verify:** type 10 characters in the topic search on a slow profile; expect one rebuild.
- **Effort:** small · **Risk:** low · **Why deferred:** was queued behind the higher-impact P0s
  and not reached.

### BL-03 · Neighbourhood loses every paginated post when Admin/Mod Mode toggles
- **Where:** `neighbourhood.html:3010–3013` re-renders from `recentPosts`; `loadMorePosts`
  (`:2957–2978`) never appends to it.
- **Symptom:** toggling admin mode drops loaded pages for the rest of the session —
  `renderedPostKeys` still holds them, so `loadMorePosts` filters them out and they cannot return
  without a reload. `editPost` also no-ops for paginated posts because it uses
  `recentPosts.find(...)` (`:3821`).
- **Fix:** append every loaded page to `recentPosts` (or keep one `renderedPosts` list both paths
  write to), call `updateEndOfFeed(feed)` after the re-render, and make `editPost` fall back to the
  card's `data-post-id`/`data-original`.
- **Effort:** small · **Risk:** medium · **Verify:** open Neighbourhood, scroll to load 3 pages,
  toggle admin mode, confirm all posts remain and edit still works on the oldest one.

### BL-04 · Neighbourhood never detaches its listeners
- **Where:** `neighbourhood.html:2880` `postsListener` is assigned but never called; the scroll
  handler is added at `:2936` with no `removeEventListener`; `grep -c pagehide` → 0.
  `topics.html:3377` already implements the teardown to copy.
- **Symptom:** live snapshots keep arriving into a bfcache-restored page and the feed DOM +
  closures are retained.
- **Fix:** store the unsubscribe, add a `pagehide` handler that calls it, drains
  `commentListeners`, and removes the scroll handler.
- **Effort:** small · **Risk:** low.

### BL-05 · KindleChat translation arrivals rebuild whole bubbles
- **Where:** `kindlechat.html` translation `child_added` handler → `renderMessage` (look for
  `getMessageInsertionInfo` and the `existing` lookup); the comment near the scoped listener
  admits the whole rendered window re-fires on load.
- **Symptom:** ~50 full bubble rebuilds per page load; each rebuild does `innerHTML`, an emoji
  tree walk, an avatar canvas redraw and a `localStorage` parse via `rekindleFetchUserCard`, even
  when the translation equals the original (the worker writes an identity entry for the source
  language).
- **Fix:** look up `existing` first; when it exists skip the insertion-info scan and patch only
  the bubble text (`data-original`/`data-translated` + the bubble's `innerHTML`). Batch arrivals
  into one dirty-flag pass instead of one rebuild per snapshot.
- **Effort:** medium · **Risk:** medium · **Verify:** load general chat with translations on;
  count `renderMessage` calls (temporary counter) — expect ~N, not ~2N.

### BL-06 · KindleChat ASCII picker scroll spy forces layout per scroll event
- **Where:** `kindlechat.html:2666` scroll handler.
- **Symptom:** reads `scrollHeight`/`clientHeight` (forced layout), re-runs
  `querySelectorAll('.ascii-sidebar-item')`, toggles classes on all of them, and calls
  `scrollIntoView({behavior:'smooth'})` — a JS-driven animation e-ink's `transition: none` does not
  suppress — and re-enters itself.
- **Fix:** cache the metrics when the picker opens, query the sidebar items once, add a
  leading-edge timestamp guard, and use `behavior: 'auto'`.
- **Effort:** small · **Risk:** low.

### BL-07 · Journal: no merge, only a flush
- **Where:** fixed pass debounced the cache write, flushed on `pagehide`, and skips the cloud
  snapshot while a save is pending (`journal.html`, `flushPendingSave`).
- **Still open:** if the page is killed before the Firestore write lands, the next load still
  replaces `notes` with the older cloud copy. There is no `updated`-based merge.
- **Fix:**

  ```js
  var localById = {}; notes.forEach(function (n) { localById[n.id] = n; });
  notes = cloudNotes.map(function (c) {
      var l = localById[c.id];
      return (l && (l.updated || 0) > (c.updated || 0)) ? l : c;
  });
  // then re-push the newer local notes
  ```
- **Effort:** small · **Risk:** medium (deletions vs. newer-local semantics).
- **Verify:** type in a note, kill the tab before the 1 s debounce completes on a throttled
  connection, reopen, confirm the text survives.

### BL-08 · Report button still under the 48 px touch-target rule
- **Where:** `neighbourhood.html:336`, `topics.html:328` — now 32 px with `margin: -6px`.
- **Why not 48:** the button sits beside a timestamp (`neighbourhood`) and an Edit button
  (`topics.html:887`) with only an 8 px gap; a 48 px hit area would steal those taps.
- **Fix:** restructure the action row so Report has its own 48 px slot — e.g. move it into the
  comment/post action row with the same `min-height` as `.sys-btn`, or wrap the 20 px dot in a
  48 px transparent button and give the neighbouring controls their own row.
- **Effort:** small · **Risk:** low (visual only).
- **Verify:** tap-target audit at 1× zoom (48×48 minimum), and a mistap check around Edit.

### BL-09 · `getIdToken(true)` before every social write — PARTIAL
- **Shipped 2026-10-21:** cached `getIdToken()` + one forced refresh after a 401/403, in
  `kindlechat.html` (`doSendMessage`), `neighbourhood.html` (post + comment) and `topics.html`
  (comment). This is the hot path: one fewer Identity Toolkit round trip per post.
- **Still forced (9 sites):** `kindlechat.html` ×3 (DM send + translation retry paths),
  `neighbourhood.html` ×2 (background translation requests), `topics.html` ×1 (background
  translation), `flipbook.html` ×1, `pixel.html` ×1, `files.html` ×1.
- **Why the rest were left:** the remaining chat/feed calls are background work off the critical
  path, and the three single-use pages were not worth a bespoke retry path this pass.
- **Fix:** convert each the same way — cached token, retry once on 401/403 with a forced refresh.
  Keep a forced refresh where a just-granted `pro`/`ageVerified` claim must be visible immediately.
- **Verify:** grant Pro, return to chat, post immediately — must be allowed.

---

## P2 — performance on the target device

### BL-10 · Reader lays the whole book out as one DOM
- **Where:** `reader.html:1942` `MAX_CHARS = 2000000`, one `innerHTML` into `#gb-pane`;
  `changeFont` writes `fontSize` then reads `scrollHeight` twice (`:2732`, `:2863`).
- **Symptom:** multi-second freeze per font/header change on a long book.
- **Fix:** mount only the current chapter ±1 (one `innerHTML` per mount, so the i18n observer
  behaviour stays the same); at minimum drop `MAX_CHARS` to ~300k and add
  `contain: layout style` to `#gb-pane p`; cache the measured page height per render.
- **Effort:** large · **Risk:** high (pagination, scroll anchors, resume position) · **Verify:**
  open a 1 MB book, change font 5×, confirm page count and resume still work.

### BL-11 · Books list rebuilds both lists on every snapshot
- **Where:** `books.html:530–534` clears `#want-to-read-list` and `#read-list`; rows are rebuilt
  with fresh `<img>` covers (`:557–564`); query has no `.limit()`.
- **Fix:** `snapshot.docChanges()` — added builds one row, modified patches status/stars in place
  and leaves the `<img>` node alone, removed removes the node; add `.limit(100)` and `data-doc-id`.
- **Effort:** medium · **Risk:** medium · **Verify:** change one book's status; no cover re-fetch.

### BL-12 · Calendar day view does 24×N timezone conversions
- **Where:** `calendar.html:1476–1481` filters the day's events once per hour, calling
  `getZonedDate` per event per hour; agenda converts 3× per event and builds an `eventsMap` it
  never uses (`:1262`, `:1281`, `:1291`, `:1307`).
- **Fix:** convert each event once per render into a bucketed map (hour key / day key), reuse it
  for the day and agenda views, and delete or use the unused `eventsMap` argument.
- **Effort:** medium · **Risk:** low · **Verify:** event crossing midnight and a DST day.

### BL-13 · `time.js` re-parses storage and builds Intl formatters per call
- **Where:** `time.js:31–38`, `:61–73`, `:176–178` — two `localStorage` reads, two `JSON.parse`
  attempts and two `Intl` formats per formatted timestamp.
- **Fix:** cache the parsed location module-scope (invalidate on the settings/DST events) and one
  `Intl.DateTimeFormat` per zone+options key; format once.
- **Effort:** medium · **Risk:** low · **Verify:** feed with 50 messages; compare render time and
  displayed times across a DST boundary.

### BL-14 · Bluesky refetches the timeline and every image on return
- **Where:** `bluesky.html:846–854` `showFeed()` always calls `loadTimeline()`; embeds render up
  to 4 full-size `<img>` each with no dimensions (`:1219–1223`).
- **Fix:** keep the timeline in memory, refetch only on explicit refresh or after ~5 min; cap
  embeds at 2 + "+N images"; give images explicit CSS `width`/`height` so decode does not reflow.
- **Effort:** medium · **Risk:** low.

### BL-15 · Chat/DM/topic writes pay a serial RTDB timeout read first
- **Where:** `workers/rekindle-moderate/worker.js:1803` `checkTimeout` runs before
  `consumeRateLimitToken` (`:1844`); both hit the same RTDB, and the timeout node is empty for
  almost every user.
- **Fix:** cache the timeout per uid for 30–60 s (same pattern as `dmFlagCache` / `isDmEnabledForOrigin`)
  and run the two reads in one `Promise.all`.
- **Effort:** small · **Risk:** medium (a stale timeout could let one message through) ·
  **Verify:** set a timeout, confirm the next message is still rejected.

### BL-16 · `getSocialToken` makes 5–8 serial hops per social page load
- **Where:** `firebase-functions/index.js:1223–1298` — moderators, `isUserPro` (up to 2 reads),
  ageVerification, `admin.auth().getUser`, and a social-project `getUser`/`updateUser` kept only so
  users appear in the Firebase Console.
- **Symptom:** blocks `signInWithCustomToken`, so chat/feeds/art cannot load until all of it
  resolves.
- **Fix:** `Promise.all` the independent reads, drop the Console-visibility social lookup from the
  request path (do it once after first sign-in, fire-and-forget), cache moderators/pro per uid for
  ~5 min.
- **Effort:** medium · **Risk:** medium (auth claims) · **Verify:** cold visit to chat, measure
  time-to-first-message; confirm moderator/pro/ageVerified survive.

### BL-17 · `api/price.js` caps, but `stocks.html` still retries per symbol
- **Where:** `stocks.html:546` fires one request per symbol and `:612` retries 3× with a fixed
  500 ms delay; the proxy is now cached (fixed), but a cold cache still fans out.
- **Fix:** one `/api/price?symbols=A,B,C` batch (Yahoo supports it), or at least serialise with a
  cap and honour the cached response before retrying.
- **Effort:** small · **Risk:** low.

### BL-18 · Pixel wallpaper re-encodes a PNG per touched pixel
- **Where:** `settings.html:1386–1390` `updatePixel` → `renderGridUI()` + `updateWallpaper()`;
  `:1446–1450` `canvas.toDataURL('image/png')` + two `localStorage` writes.
- **Fix:** split into a cheap in-memory canvas paint (per pixel) and a commit path
  (`toDataURL` + `setItem`) called from `endDraw`/`savePixelData`; repaint only the changed cell.
- **Effort:** medium · **Risk:** low.

### BL-19 · Mail "load more" rebuilds every accumulated row
- **Where:** `mail.html:1194–1206` concatenates then calls `renderEmailList()`. Mark-read is now
  patched in place; paging is not.
- **Fix:** append only the new page's rows when `append` is set; keep the existing scroll offset.
- **Effort:** small · **Risk:** low.

### BL-20 · Sheet-music composer images grow `localStorage` without eviction — SHIPPED 2026-11-25
- **Where:** `sheetmusic.html` `fetchComposerImage` (~`:1229`) writes `rekindle_img_*` keys.
- **Done:** capped at 100 keys with an LRU index (`rekindle_img_lru`, same shape as
  `reddit.html`'s `reddit_feed_xml_lru`), and the store search is debounced at 250 ms.
- **2026-11-25 library crash:** `fetchComposerImage` returned a bare string/null on a
  memory/localStorage cache hit but a Promise on a miss, while `displayScores` chained
  `.then()` unconditionally. Any second Library render (memory hit) or a localStorage hit
  threw `fetchComposerImage(...).then is not a function`, and `loadLibrary`'s catch replaced
  the whole list with "Error loading library.". The helper now always returns
  `Promise<url|null>`, the caller adds `Promise.resolve(...).catch(...)`, `filterScores`
  (`String(score.title || '')`) and `displayScores` tolerate legacy docs with no
  title/composer, the library Remove button got a stable `remove-<docId>` id (the old
  `button[onclick="..."]` lookup could never match a property handler), and
  `openUploadModal` calls `window.rekindleRefreshCustomSelect()` so the replaced native
  `<select>` repaints. Guarded by `scripts/test-sheetmusic.js` (in `npm test`).

---

## P3 — maintainability (needs a visual QA pass)

### BL-21 · Shared helpers duplicated across pages, already diverged
- **Measured:** `escapeHtml`/`escapeHTML` 64 definitions (36 + 28, 14 distinct bodies);
  `showModal` 32 (20 bodies); `drawAvatar` 12 (2 variants); `sanitizeBackgroundImage` 28 —
  27 identical, `chords.html:742` also allows `http`/`/` URLs.
- **Fix:** one `escapeHtml` in `js/safe-html.js`, `showModal`/`drawAvatar` in `js/ui-kit.js`, one
  `sanitizeBackgroundImage` (decide whether `http` is allowed), then delete the page copies and
  bump `?v=` for the shared files.
- **Effort:** medium · **Risk:** medium (32 pages' modal behaviour differs subtly) ·
  **Verify:** per-page modal open/close, avatar rendering, chords background.

### BL-22 · System 7 chrome re-declared in 135 pages
- **Measured:** 1,464,426 B of inline CSS across 137 pages (avg 10,689 B); `:root` 137, `body` 137,
  `.window` 135, `.title-bar` 136, `.title-stripes`/`.title-text`/`.close-box` 135 each;
  ~367 KB of byte-similar chrome.
- **Fix:** `css/system7.css` (~3 KB) for the canonical chrome + `sw.js` precache, page-specific
  overrides stay inline.
- **Effort:** medium · **Risk:** medium–high (every page's layout) · **Verify:** screenshot
  harness in [visual-audit.md](visual-audit.md) across a sample of 20 pages.

### BL-23 · Locale files carry dead keys
- **Measured 2026-10-21:** `en.json` 3,533 keys. `node scripts/check-unused-locales.js`
  (`npm run locales:report`) reports **355 candidates** after excluding literal references and
  dynamic prefixes (`app.`, `journal.cause.`, `gamerules.`, `oregontrail.month.`, …); the top
  namespaces are `neighbourhood` 38, `ao3` 31, `oregontrail` 26, `kindlechat` 20.
  `gamerules.*` (29) are dead *and* the rules stay English-only because `js/gamerules.js` hardcodes
  the same HTML.
- **Shipped:** the report script only. **Not pruned:** several namespaces are still composed at
  runtime and a wrong prune shows raw keys to non-English users.
- **Fix when pruning:** run the report, review each namespace for dynamic construction, prune all
  ten locale files together, and make `js/gamerules.js` read `window.t('gamerules.' + id, fallback)`
  so those keys stop being dead and become translatable.
- **Effort:** medium · **Risk:** medium · **Verify:** load every page in `?lang=de|es|pt` and diff
  visible text against `en`.

### BL-24 · Four pages still use native `<select>`
- **Where:** `akinator.html` (1), `comics.html` (1), `moderation.html` (5), `readwise.html` (2).
  The other 23 pages use `js/custom-select.js`.
- **Fix:** include the widget and re-apply the modal layout rules from AGENTS ("Modal gotcha").
- **Effort:** small per page · **Risk:** medium (modal CSS) · **Verify:** each page's select opens,
  selects, and respects `disabled`.

### BL-25 · `index_old.html` is a 66 KB fork of `index.html`
- **Where:** `build-automation.js:1703` swaps it in as `index.html` for the Lite and Legacy builds.
- **What has drifted:** it predates several dashboard features (the live-games section and its
  validator, the Help app entry, later auth/timezone wiring). It is **not** a live-lobby bug —
  see BL-01: the fork simply has no live-games UI.
- **Fix:** extract the shared dashboard (app grid, favourites, badges, auth) into
  `js/dashboard.js` and keep only layout deltas in the two files. Until then, every dashboard
  feature must be applied twice or it silently diverges on Lite/Kobo.
- **2026-10-21:** the modern dashboard gained an app search field and a Recent row; the Lite/Legacy
  fork has neither, so the feature gap is now larger.
- **Effort:** large · **Risk:** high (needs the Lite build to be exercised).

### BL-26 · Dead files and dead code still shipped
- **Shipped 2026-10-21:** `sw-offline.js` and `sw-killswitch.js` were referenced by nothing and are
  now deleted (they also had their own asset lists that would fight `sw.js`).
- **Still open:** `manga.html` (51 KB) and `texasholdem.html` (38 KB) are unreachable (not in
  `icons.js` APPS, no inbound links) yet still built, with locale keys, a third-party CDN
  dependency and a `gamerules`/score entry.
- **Fix:** register the two apps (manga needs a MangaDex API review) **or** delete them plus their
  locale keys / gamerules / score entries. This is a product decision, not a code one.
- **Effort:** small · **Risk:** low (registering) / medium (deleting — bookmarkable URLs).

### BL-27 · Backend payment/maintenance scripts — PARTIAL
- **Shipped 2026-10-21:** Stripe OAuth token + Google JWK caches (no more token mint per call),
  supporters add/remove now PATCH a single field with `updateMask` (concurrent webhooks can no
  longer drop each other), and mail callables reuse a 60 s Pro-status cache. Private-key material
  is no longer logged.
- **Still open:** the mail callables open a cold IMAP session per call, and `mail.html` awaits
  `loadFolders()` before `loadEmails()` because the latter needs `currentFolder`.
- **Original evidence:** **`workers/rekindle-stripe/worker.js:371`, `:644`, `:1103`, `:1141`** — mints a fresh OAuth token
  per call and refetches Google JWKs per checkout; the moderate worker already caches both
  (`worker.js:25`, `:545`). Copy that pattern.
- **`workers/rekindle-stripe/worker.js:958–1038`** — `addToSupportersConfig` /
  `removeFromSupportersConfig` read-modify-write the whole supporters map with no field mask; two
  concurrent webhooks drop a subscriber. Use `updateMask.fieldPaths` or one doc per email.
- **`firebase-functions/index.js:205–213`, `:555`** — every mail callable re-checks Pro with up to
  2 Firestore reads and opens a cold IMAP session; `mail.html:1064` awaits folders *then* emails.
  Cache the Pro result ~60 s, invalidated by the Stripe webhook, and parallelise the two callables.
- **Effort:** small each · **Risk:** medium–high (auth/payments; cannot be exercised locally).

### BL-28 · Remaining smaller items
- **`topics.html` poll votes:** `loadPollVotesOnce` downloads the whole `pollVotes` collection per
  topic open and again after each vote, counting client-side. Store an aggregate count on the topic
  doc (worker-incremented, like `commentCount`) or at least `.limit()` it.
- **`index.html` matchmaking:** the Multiplayer tab attaches a second full-node listener and calls
  `validateLiveMatch` directly, bypassing the 30 s cache. The badge listener is now auth-gated and
  detached on `pagehide`, but the two still duplicate work — one server-filtered query
  (`.orderByChild('status').equalTo('waiting')` + `.indexOn`) shared by both would fix it.
- **`moderation.html` shell:** loads neither `theme.js` nor `js/i18n.js` and has zero `data-i18n`
  attributes, so adding i18n alone is a no-op. Decide whether the admin page should adopt the
  shared shell (zoom/rotation/font) and comment the choice either way.

---

## Partially done (and where it stopped)

**After the 2026-10-21 pass this table only contains work that is still split.** Everything else
that was listed here (report-button size, journal merge, mail append, chat translation patching)
is now complete.

| Item | Done | Not done |
|---|---|---|
| Watchlist | seasons fetched in batches of 3 | lazy episode loading / store only the season count |
| Bible | lazy dataset load, `onLibraryChange` awaits it | request sequencing (`reqId`/abort) and a chapter cache |
| Dropbox | `has_more`/`cursor` pagination | per-path navigation cache (Back re-lists) |
| Calendar | listener unsubscribes; hour bucketing | date-bounded event query (still `.get()` of the whole collection) |
| Reddit | feed cache capped at 5 subs | wrapper-level cache (relies on the proxy) |
| Books | incremental list rendering | `.limit()` on the reading-list query |
| Stocks | batch of 4 + one retry | a multi-symbol proxy endpoint (Yahoo chart is per-symbol) |
| KindleChat token | cached + retry on the general send | 3 forced refreshes remain (BL-09) |
| Reader | — | `MAX_CHARS` still 2,000,000 and one DOM for the whole book (BL-10) |

## Verification notes for whoever picks these up

- `npm test` covers i18n keys, Chromium-75 compatibility, the proxy guard, claim merging, chat
  spam, DMs and Oregon Trail — but **not** layout, Firebase behaviour, or anything on a device.
- Inline scripts can be syntax-checked without a browser:
  extract each `<script>` without `src` and `new Function(code)` (this is how the fix pass checked
  162 scripts across 138 pages).
- After touching a shared script, bump `?v=` in **every** including page (and `sw.js`
  `ASSETS_TO_CACHE` if listed), then `npm run build` — the deploy ships `_deploy/main`.

---

## 2026-10-26 pass — what shipped, what was deliberately left out

Shipped in this pass (details in the matching topic docs):

| Item | Where it is documented |
| :--- | :--- |
| Browser-side translation (MyMemory + LibreTranslate fallback), Translate app repaired | [integrations.md](integrations.md#translation-providers-googles-gtx-endpoint-is-dead-2026-10-26) |
| KindleChat / Neighbourhood on-demand translation, server fan-out retired | [kindlechat.md](kindlechat.md#on-demand-translation-2026-10-26) |
| Report deletion requires a moderation hit or a second reporter | [moderation-reports.md](moderation-reports.md#auto-delete-behaviour) |
| Sign-in hardening (no SW reload mid-auth, persistence, "session ended" prompt) | this file, below |
| Maze difficulty levels | [games.md](games.md#maze-difficulty-levels-2026-10-26) |
| Pixel-art gallery manifest can no longer be clobbered by a cache wipe | this file, below |
| Bluesky shell translated in all 10 locales | [i18n.md](i18n.md#bluesky-dynamic-ui-needs-a-js-translation-helper-2026-10-26) |

### Deferred by request — the open Suggestions board (2026-10-26)

The board held **197 open rows** (269 done, 52 deferred, 189 closed). Everything below was
considered for this pass and deliberately left out; vote counts are from that read.

**Games / big features (multi-day, not "small + safe"):** Fencing or multiplayer sports (76),
Murder Mystery (74), Pokémon/Sonic ports (42), Doodle Jump (37), Infinite Craft (34 + 7 + 0),
colour-by-number (26), tower defence (20 + 19 + 0), werewolf (8 + 8), merge games (8), "who beats
who" (10), Zelda-style games (25), "8 ball pool / bomberman / pacman" (22), Escorial (1), Murderdoku
(0), Paper Minecraft (3), Gartic-style live drawing game (1), "legends city" (0), build-a-city (0),
iPhone-builder (1).

**Apps / integrations:** Fandom reader (42), lyrics + transcript search (25), F1 race results (7),
world-map facts app (0), KindleTube (1), neal.fun games (3), memes feed (3), an SDK / community app
uploads (2), "app store" with install/delete (0), hyperlinked planner (0), sheet music beyond
classical (1), "publish your own books/comics" (2).

**Feature requests that need a design decision:** save a ReKindle user to a favourites/contacts list
(33) plus the friends cluster (4 + 3 + 4), group chats (9 + 8), pixel-art trace **templates** (41),
pixel-art layers (22), save pixel art from chat (done), image import from PC for avatars (1),
notes alignment (7), notes export to azw3/kepub/epub (7), "report user, not only message" (1),
shipping/edating policy (2), chat slash commands (1), Japanese romaji in Languages (1),
editable featured apps (0), topics posting restriction for new accounts (9), account-age rules (9),
live streaming of high scores (8).

**Follow-ups this pass created (do these before the deferrals above):**
1. **Keyed translation provider.** MyMemory is 5,000 chars/day per IP (50,000 with the contact
   address) and per-IP budgets are shared inside a household/school. If auto-translation comes back
   (or chat volume outgrows on-demand), add DeepL Free (500k chars/month) or Azure Translator
   (2M/month) behind a Pages Function on the **social** account, and feed it from the same
   `js/translate-client.js` call sites. Do not restore `fireTranslationRequest` as-is.
2. **Sign-in verification on a device.** The 2026-10-26 fixes (skip the SW reload while
   `window.__rkAuthBusy`, `setPersistence(LOCAL)` before sign-in, keep the session's uid for a
   "session ended unexpectedly" prompt) were reasoned from code: no Kindle was available. If the
   report recurs, capture the console line `[auth] signed-out state after a stored session (uid …)`
   and whether `controllerchange` logged the skip.
3. **Pixel canvas drafts.** `saveManifest()` now unions with the cloud copy and refuses to write an
   empty list over a non-empty one, so gallery entries survive a Kindle cache wipe. The *drawing*
   data was already synced (`users/{uid}/pixel_drawings`). Worth re-checking the report
   "my pixel art disappears" after this ships before adding anything bigger.
4. **Neighbourhood comments** still have no translate affordance (posts do). Low volume, but it is
   the obvious next tap-target if the feature is popular.

### Board rows closed after this pass deployed (2026-10-27)

The `24ee67a` fixes were live when checked on 2026-10-27 (`/maze` serves Easy/Normal/Hard,
`/theme.js` contains `__rkAuthBusy`, `/js/translate-client.js?v=3` is served), so
`admin/mark_shipped_suggestions.js` was run with `--apply` against these six rows. The board then
stood at **194 open / 275 done** (from 197/269 at the 2026-10-26 read; three new rows had arrived).

| id | title | why it is fixed |
| :--- | :--- | :--- |
| `-P1xxX2H-mw7CdAYDxzA` | Translate broken | Translator app moved to MyMemory/LibreTranslate in the browser |
| `-P2U4lIHw8RpXTXIQbLZ` | please i cant even sign in | auth-busy guard + explicit persistence + session-ended prompt |
| `-P4dTra4d9ZuCcP0Ixv7` | sign in glitch | same fix set as above |
| `-P2aNV3zhT7mk3KCEaPi` | PEOPLE KEEP SPAM REPORTING | a single report only deletes when moderation confirms it |
| `-Oy5K55IArk3Qy-aJbyZ` | Report Function (21 votes) | same: reported content is re-checked instead of removed instantly |
| `-P4qSoQgU0ysrQuJRqZO` | make the mazes harder | Easy / Normal / Hard in `maze.html` |

Anything else that is *partly* addressed (e.g. the friends/saved-users cluster) stays open.

---

## 2026-10-26 load-path pass — shipped, and the structural work left over

Shipped (rules and measurements in [performance.md](performance.md#load-path-getting-to-the-page-2026-10-26)):
immutable caching for versioned assets + `css/custom-select.css?v=1`; service-worker cache-first for
versioned JS/CSS/locales and a 5-minute HTML stale-while-revalidate window; recents warm-up on the
dashboard; preconnect (gstatic / Firestore / the exact RTDB hosts); presence turned into an opt-in
write and the 20× poller stopped; the Firebase SDK moved after the markup on KindleChat,
Neighbourhood, Topics, Suggestions, Flipbook, AirType and Pixel; lazy `bad_words.js` on the dashboard
and login; `defer` on every analytics tag and the Google API loader; `scripts/test-load-budget.js` in
`npm test`.

### Deferred structural work (do these before more micro-optimising)

1. **Per-page locale fragments.** `locales/*.json` are 45–52 KB compressed and every non-English page
   parses one. A build step that emits only the namespaces a page actually uses (`suggestions.*` for
   suggestions.html, `puzzle.*` for one game) would cut that to single-digit KB. Biggest remaining win.
   Watch out for computed keys (`'x.' + label`) — they need a namespace whitelist, not a key grep.
2. **Lazy-load Firestore for leaderboards.** 84 KB compressed + parse on every game page, used only
   when a leaderboard opens. A shared `js/lazy-firebase.js` that loads a compat SDK on demand and
   resolves when ready would let a game boot with `firebase-app` only (5.7 KB). Per-page judgement
   needed: some pages read a personal best at boot.
3. **Vendor + precache the Firebase SDKs** (594 KB of files, ~176 KB compressed) under `/vendor/` so
   they are same-origin (no second TLS handshake), SW-precached and covered by the immutable rule.
   gstatic already caches for a year, so this is about the first visit only.
4. **Extend the after-the-markup script move to the remaining ~75 pages** that still load Firebase in
   `<head>`. Mechanically identical to the seven-page pass; each needs the same screenshot check
   (`scripts/test-load-budget.js` reports "blocking in `<head>`" per page).
5. **Shared boot bundle.** theme + time + i18n + ui-kit + custom-select ≈ 26 KB compressed across five
   requests. One concatenated, minified file at build time would save four requests and four parses on
   every navigation — but it touches every page's script tags, so it needs the version-discipline test
   to stay honest.
6. **Extract each page's inline `<style>` into cached CSS.** KindleChat ships 60 KB of compressed HTML
   with its CSS inline; a `.css` file is cached independently of the HTML.
7. **Measure on a device.** Everything above was verified with the WebKit harness and static budgets.
   A real Kindle (and a Kobo) number for first paint and repeat navigation would tell us whether to
   keep going down this list at all.

## 2026-12-03 · Browser XSS and search failure handling

`browser.html` rendered external data with `innerHTML`: DuckDuckGo result titles/snippets
(`renderSearchResults`) and Readability's `article.content` from any page the user opened.
Readability strips scripts but not event handlers such as `<img onerror>`, so a malicious
article could run script on `rekindle.ink`. The page now loads `js/safe-html.js?v=1`, builds
search rows/headings/history with `textContent` + DOM nodes, and passes article content
through `rekindleSetSafeHtml`; if the sanitiser is missing it falls back to plain text, never
`innerHTML`.

`workers/rekindle-reader/worker.js` now retries DuckDuckGo's HTML search with a plain GET
when the POST returns HTTP 200 but no `.result` nodes (bot page), and returns
`503 {error, code:"search_unavailable"}` instead of an empty result list when it still cannot
tell a real "no results" page from a challenge. The Browser shows "Search is unavailable right
now" rather than "No results found".

## 2026-12-03 · GitHub issues + Suggestions triage

| Source | Status | Notes |
| :--- | :--- | :--- |
| GitHub #29 — periods/punctuation flagged as links | **Fixed** | `js/link-guard.js` + worker mirror rewrite; see [link-blocking.md](link-blocking.md#2026-12-03-false-positive-sweep-github-29-suggestion-reports). Cache bumped to `v6` on all four social pages. |
| GitHub #29 — old pixel art opens blank | **Fixed (client)** | `pixel.html` loader never opens a blank editor without data; KindleChat gallery always settles a tap. See [pixel-art.md](pixel-art.md). |
| GitHub #30 — Docker container | **Added** | Root `Dockerfile` (Node 22 build → nginx), `docker/nginx.conf` (extensionless URLs), `.dockerignore`, `docker-compose.yml`, README section. Not built in CI yet; no Docker daemon in this environment. |
| GitHub #28 — KOReader plugin | **Out of scope** | Needs a KOReader-side plugin/maintainer; ReKindle only exposes a web app. Close with an explanation when convenient. |
| GitHub #26 — Kobo Clara/Libra unusable on legacy | **Open** | Legacy `index.html` renders at 732×762 and 1072×1448 in the WebKit harness (apps, tabs, language prompt, closing the prompt all work), so this is device-specific or a stale-deploy/cache report. Ask the reporters to open `/probe` on the device and send the UA/XHR/CSS rows. Also confirm `legacy.rekindle.ink` serves the current `_deploy/legacy` (the live HTML is newer than the local Nov 27 build). |
| Suggestion `-P7ljJysNId561McKZdZ` — Akinator stopped working | **Fixed in code; redeploy + env** | `POST https://p01--akinator--lcgj9cjkcx8q.code.run/` returned `{"error":"upstream_blocked"}` because Cloudflare blocks the code.run egress. The relay now falls back to Akinator's non-Cloudflare front (`AKINATOR_TRANSPORT=front`, default front `https://au.akinator.com`) while keeping the language Host header; 17 of the 19 supported languages start and answer through it (`uk`/`vn` still redirect). **Deployed 2026-12-03 22:41 UTC**; live `/healthz` reports `mode:"auto"`, `preferFront:true`, and a start request returns a session. 17 of 19 supported languages work live (`uk`/`vn` are redirected to `en` by Akinator itself and return 405). See [integrations.md](integrations.md) and `akinator-service/README.md`. |
| Suggestion `-P7UOU2UvPnkpGsxB4Un` — "web browser doesnt work" | **Not reproducible** | Reader worker extracts `example.com` and DDG search returns results for most queries; `/search` occasionally returns `[]` when DuckDuckGo serves its bot page to the Workers egress. A lite/alternate search fallback is a possible follow-up. |
| Suggestion `-P7INVPHvX88Q9-BIZlK` — "i still cant chat" for a month | **Needs the user's URL/uid** | Generic outage text means a transport/CORS failure, not a moderation rejection. Likely their origin/host is outside the worker `ALLOWED_ORIGINS` or their ISP blocks `*.workers.dev`; both survive alt accounts. Ask for the exact URL and the browser console/network status. |

## 2026-11-24 · Suggestions problem sweep

Open **Problem** rows on the board after the 2026-11-10 triage. Each fix is documented in its
topic doc; this table is the index.

| Report | Symptom | Fix / file |
| :--- | :--- | :--- |
| `-P6xQJ1D5Q1-zb_TK2qo` (2026-11-21) | Solitaire deals feel non-random | Crypto-backed `randomIntBelow()` in the Fisher-Yates shuffle; distribution unchanged (same-rank neighbours are normal). [games.md](games.md#solitaire-rng-solitairehtml) |
| `-P6wHLWYG3rfFEE3iH0M` (2026-11-21) | Circle drawing is only straight lines/corners | `flushDrawing()` joins sampled points with quadratic curves through their midpoints. `circle.html` |
| `-P6nTeSTToU9NhtnGD3j` (2026-11-19) | Deleted pixel art comes back | `saveManifest()`'s cloud union re-added deleted rows. Timestamped tombstones (`pixel_deleted_ids`) filter load, merge and cloud writes. `pixel.html` |
| `-P66XPQkUE30JgrU7xuo` (2026-11-10) | Long DM threads hide the composer | `.window` is `height: 90vh; min-height: 0`; `#chat-history` is `flex: 1 1 0`. [performance.md](performance.md#long-dm-threads-fixed-window-height-2026-11-24) |
| `-P62sF8F9YAtFOe7MLlz` (2026-11-10) | Cannot keep a blank/white profile picture | White is a first-class avatar: `customAvatar: 'blank'` **and** complete all-zero 8x8/16x16 grids render white in every `drawAvatar()`; deleted profiles draw the person outline instead. Blank button kept. [avatars.md](avatars.md#pure-white-avatars--deleted-profiles-2026-11-25) |
| `-P-95tXvHmFxe70cIvU-` (2026-08-16) | Pictionary freezes after a player leaves | `advanceTurn()` skips missing uids and heals `drawOrder`; host watchdog auto-picks/skips in `tickTimer()`. [games.md](games.md#pictionary-a-player-leaving-no-longer-freezes-the-game-livepictionaryhtml) |
| `-P59t4IcmOED_Bd9sTV7` (2026-10-30) | Mario/Surfer/Dino feel laggy on a 10th-gen Kindle | Mario and Dino now cap full-canvas redraws at 30 Hz (Surfer was already 10 Hz); physics unchanged. Still device-limited, but no longer redrawing at 60 Hz. [games.md](games.md#moving-game-redraw-cap-mario_assetsjsgamejs-dino_assetsrunnerjs) |
| `-Ox5SFMdu2l_hJKeJuks` (2026-07-09) | More Languages | Not a regression: 40 locales ship; new languages are a translation-content task. |
| (reported off-board) | Substack "not working" | Substack renamed its cookie to `connect.sid`; relay now sends both names and accepts a pasted Cookie header. [integrations.md](integrations.md#substack-cookie-name-connectsid-2026-11-24) |

Not yet live: Pages (`npm run deploy:prod` after review) and the Substack function
(`npx firebase deploy --only functions:substack`). `help-data.js` was bumped to `?v=18`.

## 2026-11-24 · Paid-app audit fixes

| Finding | Fix / file |
| :--- | :--- |
| Bluesky reused the previous account's device-global session; logout left the app password behind | `bsky_session:<uid>`, scoped credential keys, explicit logout clears both; legacy values migrate only when `rekindle_uid` matches |
| Bluesky feed died after ~2 h (`ExpiredToken`) | `refreshSession()` + one retry, serialized across concurrent 401s |
| Dropbox paid user saw "Connect" because the cached-Pro branch initialized before auth | Removed the cache early return; `initDropboxApp(user)` binds the resolved user before loading `pro_data/dropbox` |
| Pinterest deleted the account token on any refresh hiccup; device-global tokens leaked across accounts | Tokens scoped by uid; `doRefresh()` only logs out on `invalid_grant`; transport/5xx keeps tokens |
| Mail showed the previous user's mailboxes and merged them into the new account | `rekindle_mail_accounts:<uid>` + active key; legacy migration only for the matching `rekindle_uid` |
| Mail's combined inbox silently dropped a dead mailbox | Per-account failure list + warning strip with **Open Settings** |
| Mastodon DM/profile fields were injected as HTML (stored XSS) | DOM text nodes + `rekindleSetSafeHtml`; safe `http(s)` avatar URLs |
| Photo Frame showed "No photos" and deleted `_ORDER.json` on a partial load | Failure count + Retry; skip `saveOrderFile()` unless every URL and the order file loaded |
| Docs restored the previous user's draft and `users/{A}` path | `rekindle_docs_draft:<uid>`; restored path must start `users/{uid}/` |
| AI Assistant BYO key was device-global | `chat_api_key:<uid>` + guarded legacy migration |
| Flipbook `expires` was block-scoped, causing `ReferenceError` for doc-less users | Hoisted `expires`/`now` before `if (doc.exists)` |
| Quick ToDo showed a task that the next Google refresh erased | `createTask()` returns success; OCR path restores the original text and shows an inline error |
| Files hid device files after an upgrade and had no migration path | **This device / Cloud** tabs, per-store usage, uploads to the selected store, and **Move to cloud / Move all to cloud** actions ([payments.md](payments.md#paid-app-account-isolation--resilience-2026-11-24)) |
