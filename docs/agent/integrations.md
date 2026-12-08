# Third-Party Integrations

Akinator, sports scores and the Internet Archive comic reader. Read before touching those pages or their backing Pages Functions.

## 🏉 Sports Scores (scores.html)

ESPN's JSON scoreboard API (`site.api.espn.com/apis/site/v2/sports/{sport}/{league}/scoreboard`) covers the team sports below. NRL is served by a dedicated Cloudflare Pages Function at `functions/api/nrl-scores.js` that scrapes `https://www.espn.com/nrl/scoreboard` and returns ESPN-compatible JSON.

### ESPN leagues are fetched directly (2026-11-17)
**Never route `site.api.espn.com` through `/api/proxy`.** ESPN's CDN answers Cloudflare Pages egress IPs with `403 Access Denied` (Akamai), so every proxied league failed with "Error loading data." while NRL kept working. ESPN's scoreboard API sends `access-control-allow-origin: *`, so the browser can call it directly — this also avoids spending a Pages Function invocation per league.

*   `fetchFromAPI()` uses the direct `https://site.api.espn.com/...` URL for every league without `source: "nrl-scores"`; only NRL goes to `/api/nrl-scores`.
*   Direct fetch is free and cached by the browser (`cache-control: max-age=5` on the upstream).
*   Favorites are keyed `leagueSlug:teamId` (`favoriteKey()`), not by team id alone: ESPN reuses ids across sports (NFL id 2 = BUF, NBA id 2 = BOS), so the old id-only key starred unrelated teams. `loadFavorites()` migrates existing id-keyed `rekindle_scores_favs` entries.
*   Do not "fix" a future ESPN failure by adding a proxy/worker for it; verify direct CORS first.

### League catalog and two-level menu (2026-11-17)
`LEAGUES` now has ~137 entries across 12 `group`s (Football, Basketball, Baseball, Softball, Hockey, Soccer, Rugby, Australian Football, Lacrosse, Volleyball, Field Hockey, Water Polo). The menu is two levels: tapping a sport (`openGroup()`) lists that group's leagues; the title-bar back arrow (`goBack()`) returns to the sport list, then to the dashboard.

*   Add a league by appending `{ name, slug, group }` to `LEAGUES`; verify `https://site.api.espn.com/apis/site/v2/sports/{slug}/scoreboard?limit=1` returns 200 with exactly two competitors that have `homeAway` and a `team`.
*   Only team-vs-team scoreboards work with the current renderer. **Do not add golf, tennis, racing, MMA or boxing** (individual/multi-competitor payloads) and **do not add cricket** (innings scores are not two numeric team scores).
*   `isCurrentEvent()` drops events more than 60 days in the past or future, so an out-of-season league shows "No games scheduled" instead of a years-old final (CFL's default board, for example, still points at 2022).
*   `scripts/test-sports-scores.js` pins the direct-ESPN transport, the NRL function, the league key format and the 60-day window.

*   The NRL scraper is regex-based and relies on ESPN's current server-rendered HTML structure. If ESPN changes their markup, the parser will return empty events.
*   Only games where both teams are in the known NRL team list are returned (filters out State of Origin / Tests).
*   NRL events carry the page's `date` label so `isCurrentEvent()` can age them out like every other league.
*   The NRL response is cached for 2 minutes via `caches.default`, but only when games are successfully parsed.
*   In `scores.html`, NRL is added to `LEAGUES` with `source: "nrl-scores"`, and `fetchFromAPI()` routes it to `/api/nrl-scores`.

## 📚 Comic Reader (comics.html) — Internet Archive, not MangaDex/Manga Plus

`comics.html` (dashboard id `comics`, formerly `manga.html`) was rewritten (2026-07) to remove MangaDex (unlicensed scanlations = piracy). It is now a **public domain / openly licensed comic reader** backed by the Internet Archive. The original MangaDex app survives untouched as `manga.html` (a copy of the old `mangadex.html`, still redirecting to `index`); it is not linked from the dashboard.

### Why not Manga Plus (official Shueisha)?
Manga Plus was evaluated and is **technically unusable** for this project:
1.  **Datacenter IP ban:** `jumpg-webapi.tokyo-cdn.com` returns a protobuf "Account Banned (10900)" error for ALL Cloudflare egress IPs (verified via the deployed `/api/proxy`) and VPN/unknown IPs. It only works from clean residential IPs.
2.  **CORS-locked:** the API only sends `access-control-allow-origin: https://mangaplus.shueisha.co.jp`, so the Kindle browser cannot call it directly.
3.  **Protobuf-only:** responses are `application/x-protobuf`; there is no JSON mode.

### Internet Archive integration (what the app uses)
*   **Catalog search:** `https://archive.org/advancedsearch.php?q=mediatype:texts AND collection:comics* AND licenseurl:*&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=year&rows=20&page=N&sort[]=downloads desc&output=json`. The `licenseurl:*` filter is **mandatory** — the general `comics` collections are full of pirated Disney/manga scans; only items with an explicit license (public domain mark, CC) are legal. Sends `access-control-allow-origin: *`, so it is fetched **directly** (no proxy).
*   **Metadata:** `https://archive.org/metadata/{id}` — also CORS-open, direct fetch. Used to find the `*_scandata.xml` file. Note: `metadata.imagecount` is often absent, so page count must come from scandata.
*   **Scandata:** `https://archive.org/download/{id}/{file}_scandata.xml` — **does NOT send CORS headers**, so it is fetched through `/api/proxy` (IA does not ban cloud IPs). Parse with `DOMParser`, collect `<page leafNum="N">` where `addToAccessFormats != false`.
*   **Page images:** `https://archive.org/download/{id}/page/n{leaf}_w1080.jpg` — 302-redirects to `ia*.us.archive.org/BookReader/BookReaderImages.php`. Used as direct `<img src>` (no CORS needed for images).
*   **Covers:** `https://archive.org/services/img/{id}` — direct `<img src>`.
*   Items without scandata (CBZ-only uploads) cannot be read in-app; the reader shows an "Open on archive.org" fallback link.

### Library migration
Library items are stored in localforage key `manga_library` and must have `source: 'ia'` (IA identifier as `id`). Legacy MangaDex entries (UUID ids) are silently dropped on load with a status-bar notice.

### Dashboard entry
The `icons.js` entry uses `id: 'comics'` (file `comics.html`) with `name: 'Comics'`. All locale files translate `manga.title` as their word for "Comics".

## Akinator (`akinator.html` + `akinator-service/`)

**Current transport (2026-10-21):** an always-on Node relay on Northflank's free Developer Sandbox. The public CORS proxies are gone (dead since 2026-07) and Firebase Functions no longer handles Akinator.

### Why it moved off Firebase (2026-10-21)
Measured with Cloud Monitoring before the move:

- ~98,400 requests in 43 h ≈ **1.65M requests/month**, ~2,300 games/day; P50 430 ms, P95 ~720 ms.
- ~5,700 vCPU-s/day ≈ **171k vCPU-s/month** — about 85% of Google's 200k CPU-s free tier from this function alone.
- Traffic was real Kindle/Fire clients, not one scraper.

Cloud Run would not have helped: Firebase Functions 2nd gen **is** Cloud Run, sharing the same Google Cloud billing account and free allotment. At 1.65M requests/month, per-request free tiers (AWS Lambda 1M requests + 400k GB-s, Azure Functions 1M + 400k GB-s) do not stay free either. Northflank's Developer Sandbox is free forever, **always-on (no sleeping)**, 2 services, no request metering.

### Why the public proxies all died
Akinator.com's Cloudflare now fingerprints the **TLS ClientHello (JA3/JA4)**, not just headers:

- Browser `fetch`, `curl`, Node `undici` (even with a full Chrome header set) and **Cloudflare Workers/Pages Functions** all get the 403 "Just a moment..." challenge page. Verified against the deployed `rekindle.ink/api/proxy`.
- `got-scraping` (Chrome TLS + HTTP/2 fingerprint) gets the real page and JSON, from a residential IP, Cloud Run and Northflank (Northflank's egress was blocked by 2026-12-03; see the outage note below).
- Every public proxy is dead: `test.cors.workers.dev` → Cloudflare `error 1027` (account banned for abuse), `corsproxy.io` → Cloudflare challenge, `codetabs`/`allorigins` → 522, `cors.lol` → 429, several others → 404/DNS fail.
- `en.akinator.com` sends **no** `Access-Control-Allow-Origin`, so the browser can never call it directly. A relay is unavoidable.
- Cloudflare Workers cannot fake a Chrome TLS fingerprint, so the old `workers/rekindle-akinator/` worker (still in the repo, undeployed) would fail even if redeployed. That is why the relay is a plain Node process on Northflank.

### The relay
Source lives in `akinator-service/`: `akinator.js` (the handler), `app.js` (Express app) and `server.js` (the `$PORT` listener). It has no Firebase/GCP dependency; the same image runs on any Node host.

- URL: `https://p01--akinator--lcgj9cjkcx8q.code.run`
- **2026-12-03 outage — egress IP blocked, front fallback added.** Every `POST /` (start, with and without a session) returned `502 {"error":"upstream_blocked"}`; `/healthz` stayed `200`. The same request from a residential IP returned the real Akinator game page, so the relay code and `got-scraping` still worked: Akinator/Cloudflare was blocking the code.run egress address, not failing the TLS fingerprint. The relay now supports `AKINATOR_TRANSPORT=auto|front|direct` and `AKINATOR_FRONT_URL` (default `https://au.akinator.com`, an Akinator front server that is not behind Cloudflare). `front` sends the request to the front URL but keeps the language host in `Host`/`Origin`/`Referer`, which serves every language we tested. `auto` tries direct first, falls back to the front, and remembers it for the process lifetime. **Deployed 2026-12-03 22:41 UTC via the GitHub → Northflank build hook** (no env vars needed; `auto` is the default). `/healthz` now returns `{ok:true,mode:"auto",frontUrl:"https://au.akinator.com",preferFront:true}` after the first game. Setting `AKINATOR_TRANSPORT=front` on the service is still recommended to skip the one blocked direct attempt per process; `/healthz` reports both. This is a workaround for Akinator's bot protection and may need a new front host later; the fallback is documented in `akinator-service/README.md`. The client keeps `upstream_blocked` distinct and shows a friendly "temporarily unavailable" message instead of raw relay text (`akinator.html` `friendlyError()`). The open suggestion is `-P7ljJysNId561McKZdZ` ("akinator stopped workibg", 2026-12-01).
- Host: Northflank Developer Sandbox, US East. Dockerfile build; **build context `akinator-service`**, Dockerfile path `/akinator-service/Dockerfile`; port `8080` HTTP; health check `/healthz`; `nf-compute-20` (0.2 vCPU / 512 MB), always-on.
- Deploy: push to `main`, then rebuild/redeploy the service in Northflank. Verify with `cd akinator-service && ./smoke.sh <url>`.
- **Cost:** $0 on the Sandbox; no request metering. A card is required for identity verification, and the free plan blocks overages rather than billing.
- **Stateless**: one HTTP request → one Akinator request. The `session` token is all that is needed (verified with and without cookies), so no Firestore/RTDB is used.
- CORS allowlist: the four `rekindle.ink` origins + localhost. OPTIONS answered manually.
- Per-process token bucket (~120 burst, 2 req/s per IP) as a cheap abuse guard; keyed off the first `x-forwarded-for` entry.
- `got-scraping` is imported lazily so the process starts before the first game request.
- In `akinator.html`, the relay is now the **only** transport; the dead public proxies were removed on 2026-10-21. `BACKEND_URL` is the Northflank URL.

Request/response contract:

| Request | Response |
| :--- | :--- |
| `{action:'start', region, childMode}` | `{session, question, step:1, progression:0, answers[], baseUrl, sid, region}` |
| `{action:'answer', region, childMode, session, step, progression, answer:0-4, stepLast}` | `{step, progression, question}` or `{..., guess:{id,name,description,photo,noQuestion}}` |
| `{action:'back', region, childMode, session, step, progression}` | `{step, progression, question}` |
| `{action:'continue', region, childMode, session, step, progression}` | `{step, progression, question}` or next `guess` |

Errors: `{error:'session_expired'|'bad_request'|'upstream_blocked'|'upstream_timeout'|'upstream_parse', message}` with 400/409/502/504. `session_expired` is **not** retried on another transport — the page shows the modal and resets to the start screen.

### Akinator protocol changes (2026-10) — the bugs that broke the page even with a working proxy
1. **`step` starts at 1**, not 0. Sending `step: 0` makes `/answer` return `{"completion":"KO"}`; the old page treated that as "no new question" and silently re-rendered the same question forever.
2. **`signature` no longer exists** anywhere in the page (no hidden input, no JS variable). The old `apiStart()` required it, so every start threw even when the transport worked.
3. `/cancel_answer` must receive the **current** step, not `step - 1`. The wrong value returns the full HTML game page instead of JSON (and invalidates the session). Back is only valid during a question, never at a proposition.
4. `/exclude` still needs `forward_answer: '1'`. After a wrong guess the returned `step` can jump (e.g. 9 → 11); always copy `step`/`progression` from the response.
5. Guesses may carry `no_question: "1"` (genie out of questions); the page then ends the game instead of continuing.

### Endpoint details
- Start: `POST /game` with `cm`, `sid`, `anim` → HTML. Parse `session: '...'` and the `id="question-label"` `<p>` (the tag spans two lines — match `id` without requiring `class` to come first).
- Themes: characters `sid=1`, objects `2`, animals `14`.
- `region` maps to `<lang>.akinator.com`. Only these hosts resolve: en, de, es, fr, it, nl, pl, pt, ru, tr, id, ar, cn, il, jp, kr, uk, vn, fa. (`gr` and `sp` do **not** — the page uses `es` for Spanish and `jp` for Japanese.)
- Answer labels: `a_yes`, `a_no`, `a_dont_know`, `a_probably`, `a_probaly_not` (Akinator's own typo).
- Action response fields: `step`, `progression`, `question`, `id_proposition`, `id_base_proposition`, `name_proposition`, `description_proposition`, `photo`, `no_question`, or `completion: "KO"`.
- `X-Requested-With: XMLHttpRequest`, `Origin` and `Referer` (…/game, or …/theme-selection for `/game`) are all sent by the relay.

### Testing
- `node scripts/test-akinator.js` — 21 offline tests (parsers, CORS, validation, per-IP rate limit). Part of `npm test`.
- Local: `cd akinator-service && npm ci && PORT=8080 npm start`.
- Deployed: `cd akinator-service && ./smoke.sh https://p01--akinator--lcgj9cjkcx8q.code.run` — health, CORS preflight, start, answer and back against the real Akinator.
- Full game without a browser: run the extracted inline script in a `vm` sandbox with a fake DOM (the 2026-10 harness); the fast path is to play on beta/prod.

---

## 🐟 Krillion daily dive (krillion.html, 2026-12-08)

[krillion.io](https://krillion.io) is a daily naming game: seven prompts a day,
one answer each, graded by how rare the answer is. `krillion.html` plays the real
daily through Krillion's own API, fronted by the `rekindle-krillion` Worker on
the **ReKindle Social** Cloudflare account (`workers/rekindle-krillion/`).

### The API (undocumented, discovered 2026-12-08)

| Endpoint | Request | Response |
| :--- | :--- | :--- |
| `GET https://krillion.io/api/today` | none | `{date, dayNumber, resetsAt, prompts:[{id:"p1", text}]} ` (7 prompts) |
| `POST https://krillion.io/api/submit` | `{date, promptId, answer, playerId, previewCorrection?}` | `{accepted:true, tier, score, answer}` or `{accepted:false[, correction, checkSpelling, rejectionReason]}` |

- No auth, no cookies, no `runId` needed for guest grading. `runId` is only used
  by their own `/api/today/complete` scoreboard, which this page **does not call**
  — without receipts their endpoint stores an unrecorded score, and writing
  anonymous scores from ReKindle would pollute their "better than X%" stats.
- The API sends **no `Access-Control-Allow-Origin`**, so the Kindle browser cannot
  call it directly. Every request goes through the Worker.
- `robots.txt` has `Disallow: /api/`, which is why the relay is deliberately not
  a crawler: it fetches `/api/today` once per day (edge-cached 60 s, upstream's
  own max-age) and one `/api/submit` per guess. Never add the archive, the
  `?preview=` variant or `/api/answer-popularity` (that endpoint returns the whole
  answer key with counts) to the relay.

### Scoring and timing constants (from their client bundle)

- Tiers/points: `plankton 10`, `tooclever 15`, `schooler 30`, `rare 60`,
  `deepcut 85`, `krillion 100`. Max day score `700`.
- Score bands (results screen): 450+ One in a krillion, 351-449 Deep cut,
  251-350 Rare, 151-250 Schooler, 0-150 Plankton.
- `ANSWER_MS = 25000` per prompt; `PREVIEW_MS = 3000` before the fuse. There is
  **no scheduled reset time sent to the client**: use `date`/`dayNumber` from
  `/api/today` (their date is America/New_York, `resetsAt` is 05:00 UTC) instead
  of computing a date locally. `krillion.html` stores its local copy under
  `rekindle_krillion_v1` and resets when that `date` changes.
- A round only advances on an accepted answer or when the fuse runs out; rejected
  guesses can be retried until then (their client does the same). At the bell,
  Krillion sends the current draft, so `timeUp()` does too.

### The relay (`workers/rekindle-krillion/`)

- **Hosted on the social account on purpose.** This was first written as
  `functions/api/krillion.js`, but the page costs one Pages Function invocation to
  open a dive and one per guess, and the main account's 100k/day allowance is
  shared with every `/api/*` feature (Gutenberg, Reddit, NRL, proxy). The social
  account has its own 100k/day budget (`usage-limits.md`); if it ever runs dry,
  only Krillion breaks. Do not move this back to `functions/` to "simplify" it.
- URL: `https://rekindle-krillion.rekindle-social.workers.dev/?action=today|submit`.
  It takes the action from the query string, not a path, so a future `/api/krillion`
  same-origin alias would only be a rewrite. Deploy with
  `npm run deploy:worker -- rekindle-krillion` (the script reads
  `~/.cloudflare-social-token`; a **push does not deploy Workers**, so deploy it
  before merging a client change).
- CORS allowlist: the four `rekindle.ink` hosts, the three Pages preview hosts and
  localhost/127.0.0.1 for testing. The Worker sends `Vary: Origin` (never remove
  it) and `Access-Control-Max-Age: 86400`, which keeps the POST preflight to one
  extra request per browser per day. Disallowed browser origins get 403 before any
  fetch; server-to-server calls without an `Origin` header still work but are rate
  limited on submit.
- `GET ?action=today` — fixed upstream path, `caches.default` for 60 s, no
  caller-supplied URL anywhere.
- `POST ?action=submit` — validates `date` (`YYYY-MM-DD`), `promptId` (`p1`–`p7`),
  answer length (256) and `playerId` (`^[A-Za-z0-9_-]{4,40}$`), then forwards only
  `{date, promptId, answer, playerId, previewCorrection:true}`. Response is
  reduced to `{accepted, tier, score, answer, displayAnswer, correction,
  checkSpelling, rejectionReason}`; `receipt` is dropped.
- Per-isolate, per-IP token bucket: 40 burst, one token per 1.5 s, answered as
  `429 {error:"rate_limited"}` + `Retry-After`. Workers have no shared storage
  here; a Firebase round-trip per guess would cost more than it saves.
- 6 s `AbortController` timeout, one retry on 429/5xx, `Access-Control-Max-Age:
  86400` on preflight (the 2026-10-25 worker-quota preflight rule).
- Honest `User-Agent: ReKindle/1.0 (+https://rekindle.ink; krillion daily relay)`.
  Do not spoof a browser to dodge a future Vercel challenge — a blocked relay
  should fail visibly, not lie.
- Cloudflare egress **is** accepted by Vercel (verified through the deployed
  `/api/proxy` and then the live Worker on 2026-12-08), so this does not need the
  Firebase/Akinator-style relay yet. If Vercel starts blocking AS132892, that is
  the next fallback.

### Client notes

- `playerId` is a random `rk-<12 chars>` stored in `rekindle_krillion_pid`; the
  ReKindle uid is never sent. `rekindle_krillion_timed` holds the timed/untimed
  choice (default timed, i.e. Krillion's real 25 s fuse).
- The page is deliberately content-height (`height:auto; max-height:90vh;
  min-height:0` on `.window`) so the short intro/play screens do not leave a
  full-height empty window on e-ink; `.window-content` scrolls the long results
  screen. `min-height:0` is required or the flex item's automatic minimum keeps
  the window taller than the viewport (600x800 check).
- `renderResult()` hides the answer row and draws a fresh NEXT button in the
  result card; the round is resumed from `results.length`, never from a saved
  `roundIndex` (closing the page on a revealed round must not replay a prompt).
- A submit stops the fuse. `resumeFuse()` restarts it on the **same deadline**
  after a rejected guess, a correction prompt or a network error; otherwise the
  clock freezes at 25 s while the deadline keeps running.

### Testing

- `node scripts/test-compat.js` covers the Chromium 75 rules; the page has no
  flex `gap`, no `min()/max()/clamp()`, no `?.`/`??`, no emoji.
- `node scripts/test-krillion.js` imports the Worker with a stubbed `fetch` and
  pins the upstream paths, CORS allowlist, validation, response shape and token
  bucket. It is hermetic and part of `npm test`; do **not** add a network call.
- Local end-to-end: `python3 scripts/serve-local.py 8132` and open
  `http://127.0.0.1:8132/krillion.html` — the Worker allows localhost origins, so
  the page talks to the deployed relay directly (no local proxy needed). Verified
  against the live Worker on 2026-12-08 (today, accepted, rejected, typo
  correction, validation, preflight, 403 origin).
- Visual checks: `scripts/shot-webkit.sh` at 800x1000 and 600x800, plus
  `?theme=dark`. WebKit's data store persists localStorage and the service worker
  across runs, so seed/clear `rekindle_krillion_v1` and use a fresh port after
  HTML edits or the screenshot shows the previous build.

## 📚 Project Gutenberg + Standard Ebooks (reader.html, 2026-10-20)

In-app search and reader for Project Gutenberg's ~70,000 books, added as the
in-app counterpart to `epub.html` (which only links out to gutenberg.org).

### Merged into the Reader app (2026-10-20)
The standalone `gutenberg.html` and `standardebooks.html` apps were removed; both
now live in `reader.html` as tabs in the library overlay: **My Books**,
**Gutenberg**, and **Standard Ebooks** (`app.standardebooks.name` supplies the
third tab label so it stays translated in every locale).

- **Gutenberg tab**: OPDS search + subject chips, a "Continue reading" shelf
  (`rekindle_gb_recent`), a "Popular Now" browse list, and per-result **Read**
  (the plain-text pane, unchanged) and **Get** (downloads `ebooks/{id}.epub3.images`
  into the shared library). The old reader "Online Store" tab searched gutendex
  and was removed; its categories became the OPDS chips and its "Popular Now"
  now uses Gutenberg's own `sort_order=downloads` feed. `gutendex.com` is no
  longer called anywhere in the app.
- **Standard Ebooks tab**: the new-releases grid, blank-page-cleaned EPUB
  download, and the same `localforage` `library_index`/Firestore `library`
  writes as before. The feed is fetched lazily the first time the tab opens.
- **Standard Ebooks feed shape (2026-10-20)**: `/feeds/rss/new-releases` now
  301s to `/feeds/atom/new-releases`. The parser accepts both: RSS `<item>`
  (an `<enclosure>` plus `"Title, by Author"`) and Atom `<entry>` (an
  `<author><name>` and `<link rel="enclosure" type="application/epub+zip">`).
  The old `standardebooks.html` only looked for `<item>`, so against today's
  Atom feed it found zero entries and rendered "No items found in XML".
  Verified against the live feed (15 entries, first card title/author correct).
  Pick the first `rel="enclosure"` EPUB link (the "Recommended compatible
  epub") when several formats are listed.
- **Storage keys are unchanged** (`rekindle_gb_recent`, `rekindle_gb_pos_<id>`,
  `rekindle_gb_font`), as is the `rekindle-gutenberg-v1` Cache API bucket, so
  shelves/positions saved by the old app survive the merge.
- The text reader is a full overlay under the title bar (`#gb-reader`), so it
  does not disturb the EPUB.js toolbar; **Back** returns to the Gutenberg tab.
- Both download paths (`fetchAndSaveBook` in reader.html) pick `/api/gutenberg`
  for `gutenberg.org` URLs and `/api/proxy` for everything else, and dedupe the
  Firestore document with a `where('url','==',...)` query so a download that
  races the auth listener cannot create duplicates.
- Kindle constraint: the subject chips are a single horizontally scrollable row
  (`overflow-x:auto`, no flex `gap`) to keep the search header shallow.

### Gutendex is dead — use Gutenberg's own OPDS
The obvious API, `gutendex.com`, was unreachable when this was built (connection
hangs, then `000`; its API now 301-redirects to itself). Do **not** reintroduce it
as the primary search source.

Use the official catalogue instead:

| Need | URL |
| :--- | :--- |
| Search | `https://www.gutenberg.org/ebooks/search.opds/?query=<q>` |
| Popular browse | `https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads` |
| EPUB download | `https://www.gutenberg.org/ebooks/{id}.epub3.images` (302 → `cache/epub/{id}/pg{id}-images-3.epub`) |
| Next page | follow the feed's own `<link rel="next" href="...&start_index=26">` |
| Book text (primary) | `https://www.gutenberg.org/cache/epub/{id}/pg{id}.txt` |
| Text fallbacks | `/files/{id}/{id}-0.txt`, `/ebooks/{id}.txt.utf-8` (302 → follow) |

Search results are Atom `<entry>` blocks carrying `<title>`, `<content type="text">`
(author) and `https://www.gutenberg.org/ebooks/{id}.opds`. There is **no
download_count and no language** in the search feed, and no plain-text link in the
detail feed — the text URL has to be constructed from the id. Thumbnails are
multi-KB base64 data URIs: strip `<link ... rel="http://opds-spec.org/image" .../>`
before matching entries or the regex pass gets expensive on the Kindle. Regex
parsing beats `DOMParser` here for the same reason.

### CORS and the proxy
`www.gutenberg.org` sends no CORS headers, so every OPDS/text fetch goes through
`functions/api/gutenberg.js?url=<encoded>` first, with a direct `fetch` only as a
last resort. The proxy mirrors `functions/api/reddit.js`: exact allowlist
(`gutenberg.org`, `www.gutenberg.org` — no suffix matching), GET/HEAD only,
`redirect:'follow'`, 15s `AbortController` timeout, `body.tee()` +
`context.waitUntil` edge caching, and 3 attempts with 400ms/1200ms backoff on
429/5xx (honouring `Retry-After`). Cache TTLs: 1800s for `.opds`, 86400s for
`.txt`, 3600s otherwise.

### Reader choices that matter on e-ink
- **Pagination by viewport, not measurement**: the pane is fixed-height and
  `overflow-y:auto`; Prev/Next set `scrollTop` by exactly `clientHeight`
  (instant, never smooth). Page count is `ceil(scrollHeight/clientHeight)`; when
  `scrollTop >= scrollMax - 0.5` the index is pinned to the last page so the final
  partial page is reachable and Prev can leave it.
- **One `innerHTML` for the whole book**: thousands of individual paragraph
  appends would each trip the i18n `MutationObserver`.
- **Cache-first reopen**: browser Cache API `rekindle-gutenberg-v1` keyed by the
  text URL, then network. Guard `typeof caches !== 'undefined'` — the Kindle
  browser may not have it.
- Text is cleaned between the `*** START/END OF (THE|THIS) PROJECT GUTENBERG
  EBOOK ***` markers, CRLF normalised, 3+ blank lines collapsed. Over 2,000,000
  chars is truncated with a visible notice rather than risking a jitless freeze.

### Storage keys
`rekindle_gb_recent` (`{id,title,author,pct,ts}`, max 8), `rekindle_gb_pos_<id>`
(`{scrollTop, pct}`), `rekindle_gb_font` (16/18/20/24).

### Testing
Local static servers cannot exercise Pages Functions, and direct gutenberg.org
fetches fail CORS locally, so expect the network-error state outside
`wrangler pages dev`/Pages. The tab can be driven headlessly with `jsdom` and a
stubbed `window.fetch` returning a saved OPDS feed + a text excerpt (verified
2026-10-20: 25 Dickens results, correct first title, contents modal, paragraph
render, error state, shelf). The proxy was tested in Node against the live site
(allowlist, 403/405/OPTIONS/HEAD, redirect-follow, cache headers all correct).
Standard Ebooks uses the Firebase relay below (not `/api/proxy`); its feed
parsing and EPUB cleaner were carried over unchanged.

### Standard Ebooks 403s every Cloudflare egress IP (2026-10-20)

**Symptom:** the Standard Ebooks tab never loads. Console:

```
[Error] Failed to load resource: the server responded with a status of 403 () (proxy, line 0)
[Error] Standard Ebooks feed error – Error: Status 403
```

**Cause:** `standardebooks.org` (plain Apache, no CDN in front) rejects requests
that arrive from Cloudflare's egress network (AS132892 — the Workers/Pages
range; the proxy's source IP was `2a06:98c0:3600::103`). It is **not** a
User-Agent, header, CORS or proxy bug, so no change to `functions/api/proxy.js`
can fix it:

| Check | Result |
| :--- | :--- |
| Same feed URL + the proxy's exact UA from a non-Cloudflare IP | 200 |
| `/api/proxy?url=https://example.com` | 200 |
| `/api/proxy?url=https://standardebooks.org/...` (any path) | 403, Apache `403 Forbidden` body |
| A second, unrelated Cloudflare Worker fetching the feed | 403 |
| Direct request from a non-Cloudflare IP carrying `CF-Connecting-IP` | 403 (so the rule keys on Cloudflare markers, not just the IP) |
| The same request through the Google Cloud relay | 200 |

The block is on the source IP, and Cloudflare-hosted code cannot change its
egress. (The 2026-10 hardened `/api/proxy` — header allowlist, redirect
re-validation, 10 MB cap — makes no difference here: the upstream rejects the
connection before headers matter.)

**Fix:** `firebase-functions/standardebooks.js`, exported as `standardebooks`
(`onRequest`, us-central1, 256 MiB, 60 s). Google Cloud egress is allowed, the
same workaround family as the Akinator relay (see `akinator-service/`),
without needing a TLS fingerprint — plain `fetch` works.

- Contract: `GET|HEAD /?url=https%3A%2F%2Fstandardebooks.org%2F...`
  (identical to `/api/*` so `reader.html` only swaps the base URL).
- Allowlist: `https` only, hosts `standardebooks.org` + `www.standardebooks.org`,
  paths `/feeds/` and `/ebooks/` only. Cover images are `<img>` loads straight
  from standardebooks.org and never need a proxy.
- Redirects followed (`/feeds/rss/*` 301s to `/feeds/atom/*`), 20 s feed /
  55 s download timeout, 3 attempts on 429/5xx with backoff honouring
  `Retry-After`.
- Feed bodies cached per instance for 30 min; `Cache-Control: public,
  max-age=1800` (feeds) / `86400` (downloads).
- Per-instance token bucket (60 requests/min per IP, refill 1/s) — it is a
  public unauthenticated relay, so a cheap abuse guard matches the Akinator
  relay's pattern. Normal use is one feed fetch plus one request per book.
- CORS origin allowlist: rekindle.ink, beta/lite/legacy subdomains,
  `rekindle.pages.dev`, localhost.

`reader.html`'s `proxyBaseFor()` now routes standardebooks.org to
`https://us-central1-rekindle-dd1fa.cloudfunctions.net/standardebooks?url=`
(hard-coded, like `akinator.html`'s `BACKEND_URL`), gutenberg.org to
`/api/gutenberg`, and everything else to `/api/proxy`.

**Deploy:** `npx firebase-tools deploy --only functions:standardebooks
--project rekindle-dd1fa`. No Firestore/RTDB/Auth rules are involved (the relay
is stateless). If Standard Ebooks ever allowlists Cloudflare, delete the
function and point `proxyBaseFor()` back at `/api/proxy`.

**Known limit:** Cloud Functions HTTP responses are capped at 10 MB.
New-release EPUBs are ~0.6–1.7 MB (max `length` in the 2026-10-20 feed), so this
is ample; a >10 MB book would fail to download through the relay.

**Verified 2026-10-20:** relay returns the 64,684-byte Atom feed (15 entries,
`application/atom+xml`) and a 1,076,225-byte EPUB; disallowed host/path/port →
403, missing `url` → 400, `OPTIONS` → 204 with the caller's origin echoed, and
the bucket returns 429 JSON after 60 requests. That handler behaviour was
checked by requiring the module in Node with fake `req`/`res` objects (note:
`req.query.url` arrives **decoded** — encoding it again fails the allowlist).
A jsdom harness (install `jsdom` in a temp dir — there is no committed test for
this tab) extracted `proxyBaseFor`, `fetchWithTimeout`, `escapeHtml` and the `SE`
IIFE from reader.html and drove the **live** relay: 15 cards, first card "Moral
Letters to Lucilius / Seneca", correct cover URL, then a real EPUB download
saved to localforage (`PK` ZIP magic). jsdom 30 has no `fetch` (inject Node's)
and its `FileReader` rejects undici `Blob`s (stub `blobToArrayBuffer`).

## 📝 Changelog + GitHub commits (changelog.html, 2026-10-22)

`changelog.html` is the About modal's "Changelog" link (`index.html` and the Lite/Legacy `index_old.html`). It lists the commit history of `ReKindleOS/ReKindle`, newest first, with a client-side filter and both "load older" (one page) and "load all" actions.

*   **`functions/api/commits.js`** is the only data source. It is hard-coded to one repository (not a general GitHub proxy), validates `page`/`per_page` as bounded integers, and returns a **normalised** payload: `sha`, `short`, first line of the message (≤240 chars), author name/login, ISO date, and commit URL. GitHub's raw commit objects carry the full body, parents, tree and verification payloads; returning them for 100 commits per page is megabytes of JSON on a Kindle.
*   **Rate limits / caching:** unauthenticated GitHub allows 60 requests/hour per IP. Pages Functions share egress IPs, so each page is cached at the edge for **1 hour** (`s-maxage=3600`, browser `max-age=600`) and the client asks for 100 commits per request (8 requests for ~750 commits). On a cache miss the Function retries `429`/`5xx` twice, maps GitHub rate limits to `503 {error:"rate_limited"}` with `Retry-After`, and never exposes the upstream body. The page shows a Retry button and a GitHub fallback link.
*   **Latest-commit freshness (2026-11-24):** the hour cache made a fresh push invisible until it expired. Page 1 is now revalidated against `https://github.com/ReKindleOS/ReKindle/commits/main.atom` (a normal `github.com` feed, **not** a REST call, so it does not consume the 60/hour quota). The feed's newest SHA is cached for 60 s under `/api/commits/head`; if it differs from the cached page's `X-Changelog-Head` (or the parsed first commit for old cache entries), the Function refetches page 1 from REST and replaces the cache. A feed failure falls back to the cached page - never an error page. Older pages keep the 1-hour cache. Tests in `scripts/test-commits.js` cover the stale-head refetch, the matching-head hit, and the feed-failure fallback.
*   **Optional `GITHUB_TOKEN` binding:** set it in the Cloudflare Pages project environment to raise the limit to 5,000/hour. `context.env.GITHUB_TOKEN` (or `GITHUB_API_TOKEN`) is attached as a bearer header and is never logged or returned. Without it the edge cache is what keeps the endpoint inside the anonymous quota; do not add a client-side cache-busting query parameter.
*   **Do not pass `?refresh=...` or any user-controlled value through to GitHub.** The repository and query shape are fixed; only numeric paging is accepted.
*   **Tests:** `node scripts/test-commits.js` (wired into `npm test`) covers normalisation, Link-header paging, method guards, the upstream request shape, rate-limit mapping, and the page-1 Atom-head revalidation (refetch, cache hit, feed failure). There is no network access in the test.

## ReKindle+ custom claims (2026-10-20)

`workers/rekindle-stripe/worker.js` sets the `pro` custom claim from the Stripe
webhook. Identity Toolkit's `accounts:update.customAttributes` **replaces** the
whole claims object, so the worker now reads `accounts:lookup` first and merges
via `workers/rekindle-stripe/claims.js` (`mergeClaims`). The same merge is used
by `admin/grant_pro.js`. Without it, buying or cancelling Pro deleted
`ageVerified`/`moderator`, locking the user out of social apps.

`getSocialToken` also lazily repairs a missing `ageVerified` claim from
`users/{uid}/ageVerification/latest`, and resolves Pro from the claim, the
`users/{uid}.proExpiresAt` document, or `config/supporters` so an existing
subscriber is not blocked by a stale token. Deploy the Stripe worker separately
(`cd workers/rekindle-stripe && npx wrangler deploy`), then run the
`/sync-pro-claims` admin endpoint once to backfill claims. Unit test:
`node scripts/test-claims.js`.

---

New findings for this area go here, not in `AGENTS.md` (65,536-byte budget).

## 2026-10-21 backlog pass

- **`stocks.html`** fetches in batches of 4 with a single retry instead of firing every symbol at
  once (3 retries each) at the shared Cloudflare egress.
- **`bluesky.html`** reuses the rendered timeline for 5 minutes and caps embeds at two images.
- **`mail.html`** appends a page of rows on "load more" instead of rebuilding the whole list.
- **`sheetmusic.html`** composer images are LRU-capped at 100 `localStorage` entries.
- **`functions/api/price.js`** already had the edge cache/stale fallback from the previous pass.

## 2026-10-24: Substack relay moved to Firebase (two independent breaks)

**Symptom:** Substack users saw an empty feed ("No posts found."), so a broken
proxy looked like an empty account.

### Break 1 — the legacy endpoint stopped working

`/api/v1/subscriptions` now returns
`400 {"errors":[{"param":"tvOnly","msg":"Invalid value"}]}` without a `tvOnly`
param, and with `tvOnly` present it returns
`{"subscriptions":[],"publications":[]}` for an account that really has three
subscriptions. Substack's own web app uses **`/api/v1/subscriptions/page_v2`**,
which returns the same `{subscriptions, publications, ...}` shape the client
already merged (three publications for the test account). `/api/v1/feed/following`
only returns publication IDs, and `/api/v1/reader/feed` is the modern mixed
notes/comments home feed — neither is a drop-in for the per-publication posts the
app renders.

### Break 2 — Cloudflare Worker egress is rate-limited

`workers/rekindle-substack` forwarded `substack.com/api/v1/...` from Cloudflare
Worker egress. Substack answered a large share of those requests with
`429 Too Many Requests` (17-byte body, `x-served-by: Substack`, no `Retry-After`):

| Path | Result |
| :--- | :--- |
| Deployed worker, repeated probes | 2-3 of 10 replies `200`; the rest `429` |
| Every endpoint (`/subscriptions`, `/posts`, `/publication/search`) | same mix |
| Minimal UA vs full Chrome `sec-ch-*` / `Accept-Language` / `Referer` | no difference |
| `wrangler dev --remote` (Cloudflare egress) with minimal headers | `429` |
| Same requests from a residential IP | `200` 8/8 |

A Worker cannot choose its egress, and in-worker retries only raise volume from
an already limited IP. `substack.com` sends no CORS headers, so the browser cannot
call it directly either.

### Fix — `firebase-functions/substack.js` (Google Cloud, us-central1)

Deployed as `exports.substack`:

```
https://us-central1-rekindle-dd1fa.cloudfunctions.net/substack?path=/api/v1/...&host=<publication host>
```

* `Authorization: Bearer <Firebase ID token>` is **required** (verified with
  `admin.auth().verifyIdToken`) — otherwise this would be an open proxy on the
  project's GCP egress. Per-uid token bucket: 300 capacity, 5/s refill.
* `path` must start `/api/v1/`; `host` defaults to `substack.com` and is validated
  as a public hostname (no IP literals, ports, `.local`/`.internal`/metadata,
  wildcard-DNS rebinding suffixes). Publication custom domains work, which is why
  the host is not limited to `*.substack.com`. Redirect targets are re-checked.
* `X-Substack-SID` is forwarded as the `substack.sid` **and** `connect.sid`
  cookies (Substack renamed it; see the 2026-11-24 note below); it is never
  logged or stored. 2 attempts on 429/5xx; no response caching (per-user data).
* No warm instance: a cold start adds 10-30s to the first feed load of a
  session. `minInstances: 1` would remove that, but it is an always-on cost
  (~$10/month at 0.167 vCPU / 256MiB, partly inside the free tier), so it is
  deliberately left at 0; `maxInstances: 10` still caps scale. Deploying a warm
  instance later requires `--force` (Firebase blocks functions that raise the
  minimum bill).
* Guards: `node scripts/test-substack.js` (wired into `npm test`).

**Client (`substack.html`):** `apiCall()` now sends a fresh ID token to the
function and passes the target host as `host`; the subscriptions call uses
`/subscriptions/page_v2`. `renderLoadError()` still surfaces failures instead of
"No posts found." (401 from the relay says "log in again", 401/403 from Substack
says "Check your SID", 429 distinguishes the relay bucket from Substack).

**Verified 2026-10-24** with a real `substack.sid`: relay calls all `200`, three
publications (Ukiyo, Emma, Jerome Blazé), 17 posts rendered, opening the first
post loaded 1,242 characters of body HTML through `/api/v1/posts/{id}` with no
console/page errors. Guard probes (`metadata.google.internal`,
`169.254.169.254`, `localhost`, `foo.internal`, `substack.com:8080`, `/not-api`,
`/api/v1/../../x`) all `403`; `www.thefp.com` custom-domain posts `200`.

**Rollback:** `workers/rekindle-substack/worker.js` is intentionally left in the
repo, but the page no longer calls it. Deploy the function with
`npx firebase deploy --only functions:substack` (no `--force` needed while
`minInstances` stays 0).

**Not yet live:** the `substack.html` change still needs a Pages deploy. The
working tree has unrelated uncommitted work, so do not run `npm run deploy:prod`
until that is ready to ship.

### Substack cookie name: connect.sid (2026-11-24)

**Symptom:** users reported Substack "not working" even with a fresh cookie.

Substack renamed the session cookie: newer accounts only set **`connect.sid`**, older accounts
still use **`substack.sid`**. The relay forwarded only `substack.sid`, so a `connect.sid` value
arrived at Substack under the wrong name and every reader call returned `401 Please sign in`.
The app then showed "Access Denied. Check your SID" (or an empty feed after a silently failed
subscriptions call).

* `firebase-functions/substack.js` now normalises the input (`normalizeSubstackSid`) and sends
  the same value under **both** names (`buildCookieHeader`):
  `Cookie: connect.sid=<value>; substack.sid=<value>`.
  It accepts a bare value, `connect.sid=<value>`, or a whole cookie header pasted from DevTools;
  it rejects whitespace/semicolons (header injection) and values over 4 KB.
* `substack.html` does the same normalisation before encrypting/storing the cookie, and the
  Connect Account instructions now name `connect.sid` first (with `substack.sid` as the older
  name). The input also accepts a pasted `Cookie` header.
* `workers/rekindle-substack/worker.js` carries the same double-cookie header for rollback.
* Tests: `node scripts/test-substack.js` covers normalisation, header injection, both cookie
  names and the 4 KB cap.

Deploy the function (`npx firebase deploy --only functions:substack`) **and** Pages. Do not
revert to a single cookie name: it breaks whichever half of the user base has the other one.

**Connection controls (2026-11-24):** the settings modal now has a live
Connected/Not connected line and a two-tap **Disconnect** that deletes
`users/{uid}/pro_data/substack` and clears the in-memory feed. A 401/403 now
leaves a **Connection settings** button in the error state. Saving a different
cookie, a different cloud cookie, or signing in as another ReKindle user resets
`subs/inbox/fullInbox` so one account's publications can never render for
another. This replaces the old "there is no disconnect control" help note.
A partially failed aggregated feed now shows a warning listing the publications
that could not load, with Retry, instead of silently rendering fewer posts.
**Save & Connect** verifies the pasted cookie with `/user/profile/self` first:
a 401/403 is rejected before the encrypted cookie is stored, while a
network/relay failure still saves it so a flaky Kindle can retry later.
Subscriptions are cached for 6 hours under `substack_subs:<uid>` so the feed can
start without the `subscriptions/page_v2` round trip; **Refresh** forces a
re-fetch, and a failed re-fetch keeps serving the cached list.

### Substack `/api/v1/posts` moved to cursor paging (2026-11-25)

**Symptom:** every publication feed failed with `Substack proxy error 400` and
the console showed `Failed to load resource: the server responded with a status
of 400 ... (substack)`. `subscriptions/page_v2` still worked (often from the
6-hour cache), so the sidebar rendered and only the posts were dead — the
"Substack is broken again" report.

**Cause:** Substack replaced numeric paging on `/api/v1/posts`. Any request that
still carries `offset` now answers

```
400 {"errors":[{"location":"query","param":"offset","value":"0","msg":"Invalid value"}]}
```

and a page is `{"posts":[...], "nextCursor":"<base64 of the last post_date>"}`;
page 2+ must send `&cursor=<nextCursor>` (URL-encoded — the base64 can contain
`+`, `/` and `=`; a bare `+` is decoded as a space). Reproduced 2026-11-25 on
`noahpinion.substack.com`, `www.noahpinion.blog` and `worksinprogress.co`:
`?limit=15` → 200, `?limit=15&offset=0` → 400. `/api/v1/posts/<numeric id>`
also 404s on every host, so `/posts/<slug>` is the only working single-post
identifier.

The relay forwards the upstream status and body verbatim (by design), and
`apiCall()` had no case for an upstream 400, hence the opaque message.

**Fix (`substack.html` only — no function deploy):**
* `fetchAggregatedFeed()` keeps `state.subCursors[publicationId]` and
  `state.subExhausted`, sends `?limit=15` then `&cursor=...`, skips a
  publication that returned no `nextCursor`, and `allSubsExhausted()` stops the
  request rows and clears `hasMore` instead of re-asking finished publications.
* A single publication uses `state.pubCursor`, reset whenever the view changes
  or a refresh starts at `offset === 0`; `hasMore` is `!!nextCursor`, because a
  page shorter than `limit` can still have a cursor.
* `apiCall()` appends Substack's own message
  (`Substack API error 400 (offset: Invalid value)`) so the next API drift is
  legible instead of "proxy error 400".
* `fetchFullPost()` tries `/posts/<slug>` first (numeric ids always 404),
  removing one guaranteed failed request per article.
* `scripts/test-substack.js` fails if `/posts?` is ever requested with `offset`
  again, and round-trips a cursor containing `+`, `/` and `=` through the relay's
  `?path` parsing.

Do **not** reintroduce `sort=new`: `posts` is newest-first by default and the
param is ignored. The `offset`-based examples in older notes are obsolete.

### Pro gate init order (2026-10-24)

`pro-gate.js` `check()` used to invoke the page callback from the
`rekindle_pro_expiry` cache branch **before** `initFirebase()`. Pro pages whose
callback calls `firebase.auth()` / `firestore()` synchronously (Bluesky,
Mastodon) threw `Firebase: No Firebase App '[DEFAULT]' has been created` for

### Pro gate init order (2026-10-24)

`pro-gate.js` `check()` used to invoke the page callback from the
`rekindle_pro_expiry` cache branch **before** `initFirebase()`. Pro pages whose
callback calls `firebase.auth()` / `firestore()` synchronously (Bluesky,
Mastodon) threw `Firebase: No Firebase App '[DEFAULT]' has been created` for
returning Pro users and fell back to their login screen, even though the paywall
was correctly hidden. `check()` now initialises Firebase first, then takes the
cache shortcut. Repro/verification: log in, open any gated page to seed the
cache, then open Bluesky — the error disappears with the patched file. Bumped
`pro-gate.js?v=3` on all 14 gated pages.

## 📌 Pinterest connection sync (`pinterest.html`, 2026-10-24)

**Symptom:** Pinterest could be connected on a phone or PC but never on a Kindle —
tapping **Connect Pinterest** on a Paperwhite/Scribe showed a **blank screen**, and a
connection made on another device never appeared. Reported by `takinha`
(RTDB suggestions `-OxvIdfe-PjCiChFpliq`, "cant connect", 2026-07-19, 7 upvotes,
comments `samee` / `same`) and again by SRJ (2026-10-24: *"I have it on my PC but
cant open pinterest on kindle… is the pinterest login syncable?"*).

**Two independent causes:**

1. `connect()` redirects to `https://www.pinterest.com/oauth/…` — Pinterest's own
   login/consent page. The Kindle experimental browser cannot render it, so no
   `?code=` ever comes back. It presents as a blank screen, not an error.
2. The tokens were only ever written to `localStorage`
   (`pinterest_access_token` / `pinterest_refresh_token` / `pinterest_token_expiry`).
   There was no Firestore code in the page at all, so a successful login could not
   leave the device that made it.

This is **not** an API-key/client-ID limit: the client id + secret live in
`workers/rekindle-pinterest/worker.js` and are shared by every user, and Pinterest
access tokens are device-agnostic.

**Fix (same pattern as Dropbox/Bluesky):** the connection is mirrored to
`users/{uid}/pro_data/pinterest` = `{accessToken, refreshToken, expiry, updatedAt}`.
`firestore.rules` already allows that path for owner + `isProUser()`, so no rules
change was needed.

- `restoreFromCloud()` — called from `init()` when there is no local token: waits for
  auth (`awaitUser()`), reads the doc, adopts the tokens, and refreshes if they are
  within 5 minutes of expiry.
- `exchangeCode()` / `doRefresh()` → `persistLocal()` + `cloudSaveTokens()`. The
  refresh path matters because Pinterest rotates refresh tokens.
- `logout()` → also deletes the cloud doc, so **Disconnect means everywhere** (same
  as Dropbox). On an e-ink device `showEinkHint()` then explains that reconnecting
  needs a phone or computer.
- `maybeBackfillCloud()` — one-time migration for connections made before this
  change, guarded by `pinterest_cloud_stamp` so it costs at most one write per token.
- `showEinkHint()` — `isEinkBrowser()` matches `/Kindle|Silk|Kobo/` and shows a note
  on the login card instead of leaving the user at a dead-end button.

**Gotcha for future work:** `pro-gate.js` can invoke its `check()` callback **twice**
for cached Pro users — once from the cache (before auth resolves) and once from
`onAuthStateChanged`. `init()` now returns early on the second call (`this.started`),
but `restoreFromCloud()` is started by the *first* call and defers its work through
`awaitUser()`. Do not "simplify" that by reading `firebase.auth().currentUser`
directly in `restoreFromCloud()` — it is `null` at that point and the restore would
silently do nothing.

**Help text:** the "Connecting" steps in `help-data.js` now say to authorise on a
phone/computer first (`help-data.js?v=4` in `help.html`).

## ✉️ Mail: Outlook.com / Hotmail via OAuth2 device code (2026-10-26)

**Was "not supported" until 2026-10-24; now supported.** Microsoft did not
remove IMAP — it removed *Basic Authentication* (username + password, including
app passwords) for every Outlook.com protocol on **2024-09-16**. IMAP on
`outlook.office365.com:993` and SMTP on `smtp.office365.com:587` still work, but
only with OAuth2 / SASL XOAUTH2:

* <https://support.microsoft.com/en-us/support/known-issues/modern-authentication-methods-now-needed-to-continue-syncing-outlook-email-in-non-microsoft-email-ap>
  — "September 16th, 2024: Basic Authentication no longer available to access any Outlook account."
* <https://support.microsoft.com/en-us/outlook/pop-imap-and-smtp-settings-for-outlook-com>
  — lists `Authentication Method: OAuth2/Modern Auth` for IMAP, POP and SMTP.
* <https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth>
  — scopes and the XOAUTH2 exchange.

### Why the sign-in happens on another device

Microsoft's sign-in is a **JavaScript app with no no-JS fallback**. Fetched with
a Kindle UA, a Chrome 120 UA and a Chrome 75 UA, `login.live.com` returns the
identical shell: **zero `<form>` elements, one `<input>`, and the text "Microsoft
account requires JavaScript to sign in"** that the bundle replaces once it boots.
`microsoft.com/devicelogin` is the same: the served page has no form at all and
`<noscript>` redirects to `login.microsoftonline.com/jsdisabled`. So the Kindle
cannot enter a device code either — the entry box is JS-rendered.

There is no protocol escape hatch: **ROPC (`grant_type=password`) is not
available for personal accounts** — "The Microsoft identity platform only
supports the ROPC grant within Microsoft Entra tenants, not personal accounts …
its parameter can't be set to `common` or `consumers`"
(<https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth-ropc>).

Therefore every Microsoft account needs **one interactive sign-in on some
browser**, once. That is not a regression: Gmail/Yahoo/iCloud already require an
app password generated on a phone/computer. Device code is the *easiest* of the
lot — no password is typed into ReKindle, it works with 2FA, and it is
revocable from the Microsoft account page.

Flow: `mail.html` shows a short code → user opens `microsoft.com/devicelogin` on
a phone/PC → `mailMicrosoftPoll` exchanges the code server-side → the refresh
token is stored and the browser only ever holds the address.

### Server side

* `firebase-functions/mail-oauth-config.js` — dependency-free constants and the
  two security-critical helpers: `endpointFor()` pins OAuth connections to
  Microsoft's hosts (a client-supplied `host` is ignored, because an access
  token is a bearer credential) and `authFor()` builds the exact auth objects
  the libraries need (`{ user, accessToken }` → ImapFlow does XOAUTH2;
  `{ type: 'OAuth2', user, accessToken }` → Nodemailer).
* `firebase-functions/index.js`:
  * `resolveMailConnection(uid, config, kind)` — the single place that turns a
    client payload into connection details. OAuth accounts → the refresh token
    for the caller's `config.accountId`; password accounts → the old
    `assertMailAuthConfig` + `assertMailEndpoint` SSRF guard. **All six mail
    callables use it** — `scripts/test-mail-oauth.js` fails if a new callable
    forgets.
  * `getMicrosoftAccessToken(uid)` — refreshes with `grant_type=refresh_token`,
    caches the access token in a module-level Map (55 min) and persists the
    rotated refresh token. `invalid_grant` / `interaction_required` deletes the
    dead token and tells the UI to reconnect.
  * `mailMicrosoftStart` / `mailMicrosoftPoll` / `mailMicrosoftStatus` /
    `mailMicrosoftDisconnect` — the device-code lifecycle. The device code lives
    in `mail_oauth_pending/{uid}` (never returned to the browser), one poll per
    `interval` (5 s), `authorization_pending` → `pending`, `slow_down` → longer
    delay, `expired_token` → `expired`, `authorization_declined` → `denied`,
    `consent_required` → `consent` (work/school tenant needs admin approval).
  * **One ReKindle user can link several Microsoft mailboxes.** Tokens live at
    `mail_oauth/{uid}/{accountId}`, the poll returns the `accountId` it used
    (reusing the existing id when the same address is relinked), `Status`
    returns `{ accounts: [{ id, email }] }`, and `Disconnect` takes an optional
    `accountId` (no id = forget every mailbox). The account *list* is owned by
    `mail.html` in `users/{uid}/pro_data/mail`; the server never writes it, so
    there is one source of truth.

### Storage, scopes, cost

* Refresh tokens: RTDB `mail_oauth/{uid}/{accountId}` (one per linked mailbox).
  There is deliberately **no rule** for it (and none for `mail_rate_limits`) —
  RTDB default-denies, the Admin SDK bypasses rules, and no client can ever read
  it. Do not add a rules block.
* Scopes: `openid profile email offline_access` plus IMAP/SMTP on **one**
  audience, chosen by `MAIL_MS_SCOPE_AUDIENCE` — see `mail-oauth-config.js`
  `microsoftScopes()`.
  **The working audience is `outlook`, and that was the whole battle
  (2026-10-26).** A Graph-audience token is refused by
  `outlook.office365.com` IMAP with `NO AUTHENTICATE failed.` no matter which
  address is used, so the app must request
  `https://outlook.office.com/IMAP.AccessAsUser.All`. A bare Entra tenant has
  no Office 365 Exchange Online service principal, so the portal cannot add
  that permission ("APIs my organization uses" stays empty) and the scopes are
  rejected with `AADSTS70011`. The fix is to declare the resource by hand in the
  app **manifest** — `resourceAppId 00000002-0000-0ff1-ce00-000000000000` with
  `246dd0d5-5bd0-4def-940b-0421030a5b68` (IMAP.AccessAsUser.All) and
  `258f6531-6087-4cc4-bb90-092c5fb3ed3f` (SMTP.Send), both `type: Scope` — then
  `devicecode` returns a code instead of `AADSTS70011`.
  **Admin consent is not needed for personal accounts** and the adminconsent URL
  will simply redirect without a prompt; consent happens at sign-in, where the
  user approves the two Exchange permissions. Don't send people down the
  service-principal/Graph-Explorer path: it needs tenant-scoped directory write
  access and is not required.
  `https://graph.microsoft.com/IMAP.AccessAsUser.All` and
  `https://graph.microsoft.com/SMTP.Send` are delegated Graph permissions
  (652390e4-393a-48de-9484-05f9b1212954 / 258f6531-6087-4cc4-bb90-092c5fb3ed3f)
  that personal Microsoft accounts can consent to, which is what makes a tenant
  without the Exchange SP work. Never mix the two audiences in one request —
  Entra rejects multi-resource token requests.
* Cost: one device-code setup costs ≤180 `mailMicrosoftPoll` calls (5 s × 15 min,
  once per account, ever) and each poll is one RTDB read. Polling runs with the
  Pro check only (`assertMailAccess(request, 'none')`) because the 30/5 min IMAP
  bucket would reject it. Token refresh is in-memory, so mail calls cost exactly
  what they did before.

### Setup: the Azure app registration (one-time, owner)

1. <https://entra.microsoft.com> → **App registrations** → **New registration**.
2. Name `ReKindle Mail`; supported account types **"Accounts in any
   organizational directory and personal Microsoft accounts"** (personal =
   hotmail/outlook/live).
3. Redirect URI: **leave blank** (device code needs none). Register.
4. Copy the **Application (client) ID**.
5. **Authentication** → **Allow public client flows = Yes** → Save. This is what
   enables the device-code grant. No client secret, no certificate.
6. **API permissions** → Add a permission → **Microsoft APIs** → **Microsoft
   Graph** → **Delegated permissions** → `IMAP.AccessAsUser.All` + `SMTP.Send`
   → Add. No admin consent needed (personal accounts consent at sign-in; work
   tenants may need theirs).
   **Do not hunt for "Office 365 Exchange Online" under "APIs my organization
   uses"** — a bare Entra directory has no Exchange Online service principal, so
   that API is missing from the list (the 2026-10-26 setup hit exactly this).
   Graph exposes both legacy-protocol permissions itself, so no provisioning is
   needed. If a tenant *does* show the Exchange API and you would rather use
   Thunderbird's audience, set `MAIL_MS_SCOPE_AUDIENCE=outlook`.
7. Put the ID in `firebase-functions/.env` (gitignored). Optional:
   `MAIL_MS_SCOPE_AUDIENCE=outlook` only for a tenant that has the Exchange
   service principal. Then deploy:
   `MAIL_MS_CLIENT_ID=<client-id>` → `firebase deploy --only functions`.
   Leave it unset and the callables answer `failed-precondition` ("Outlook
   sign-in is not configured yet") — the rest of Mail keeps working.

**Deploy order matters:** functions first, then Pages. `mail.html` calls
`mailMicrosoftStart`; if the page ships before the functions, the Outlook button
fails with a callable "internal" error until the deploy lands.

Probe the registration without a mailbox:

```bash
curl -s -X POST https://login.microsoftonline.com/common/oauth2/v2.0/devicecode \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data-urlencode "client_id=<client-id>" \
  --data-urlencode "scope=https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access"
```

A `user_code` means the registration is good; `invalid_client` means public
client flows are off (or the ID is wrong). **Do not reuse another app's client
ID** — Thunderbird's is fine for probing only.

### Multiple accounts and conversation grouping (2026-10-26)

`mail.html` keeps an **account list** rather than a single mailbox, so several
accounts — including several of the same provider — can be signed in at once:

* Stored in `localStorage` (`rekindle_mail_accounts` + `rekindle_mail_active`)
  and mirrored to `users/{uid}/pro_data/mail` as `{ accounts, activeId,
  threading }`. The old single-mailbox fields (`imapUser`, `imapPass`,
  `encrypted`, hosts, `oauth`) are deleted on the first save with
  `FieldValue.delete()`, and legacy local keys are migrated once by
  `migrateLegacyLocalAccount()`.
* `label` is display-only (max 40 chars, whitespace collapsed, empty falls back
  to the address) and set through **Rename** in the account sheet
  (`openRenameModal()` / `saveRename()`). Renaming never touches credentials or
  the token, and it syncs with the rest of the account list.
* Account shape: `{ id, provider, email, label, imap, smtp, passEnc }` for
  password accounts and `{ id, provider:'microsoft', email, oauth:'microsoft',
  accountId }` for Outlook. Passwords stay encrypted per account with the
  ReKindle uid (same PBKDF2 scheme as before); the decrypted copy lives only in
  memory (`account._pass`) and `serializeAccount()` drops it on every write.
* `activateAccount(id)` rebuilds `imapConfig`/`smtpConfig` from the entry, so the
  six callables and the rest of the page never needed to change. When more than
  one mailbox exists the toolbar shows an **Accounts (N) dropdown**
  (`#accounts-menu`): every mailbox with its label/address, `All inboxes`,
  and `Manage accounts…`. It closes on any outside tap; the title-bar Settings
  button still opens the sheet.
* **All inboxes** (`unifiedMode`, device-local in
  `localStorage.rekindle_mail_unified`) merges one INBOX page from every account,
  tagged with `_accountId`/`_folder` and shown with a small account chip.
  Paging keeps a cursor per account (`unifiedCursors`) and skips accounts whose
  inbox is exhausted. Everything downstream resolves the message's own mailbox:
  `contextForMessage()` → `connectionForAccount()` (decrypts once, caches
  `_imap`/`_smtp`, and `_folders` via `foldersFor()`), so opening, marking read,
  archiving and deleting act on the right account. Threads are **scoped per
  account** (`threadKey()` prefixes the account id), because the same subject in
  two mailboxes is not one conversation. Folders are per account, so changing
  the folder picker in unified mode explains that and resets to Inbox.
* The Settings sheet (title-bar → Settings, `showAccountsStep()`) lists every
  mailbox with **Use** / **Remove** (Outlook shows **Sign out**, which also
  revokes the server token), plus the grouping toggle and **Add another
  account**.

**Conversation grouping is on by default** (`rekindle_mail_threading`, toggle in
the same sheet). Threads are keyed on the normalised subject — `Re:/Fwd:/AW:/…`
prefixes stripped repeatedly, whitespace collapsed — because the IMAP envelope
does not carry `References`/`In-Reply-To`, so a subject is the only signal that
works across providers; a message with no subject falls back to its own
Message-ID. `buildThreads()` runs over the loaded page, the newest message is the
row, and the badge shows the count; tapping expands the whole conversation
(newest first) in place.

Two behaviours to remember:

* **Startup opens the last-used mailbox, but never strands you on it**
  (2026-10-26). `addOrUpdateAccount()` used to fire its own
  `persistAccountsToFirebase()` *before* the caller set `activeAccountId`, so two
  unawaited writes raced and a stale `activeId` could win — relaunching then
  opened the previous account (reported as "Could not open timjarnott@gmail.com"
  after a working Hotmail session). Persistence now happens once, after the
  active account is settled, and `loadSettingsFromFirebase()` prefers this
  device's last choice over a Firestore value synced from elsewhere.
  `activateAccount()` returns a boolean, and startup walks the account list,
  stopping at the first mailbox that opens and reporting the switch. A rejected
  login is now distinguishable from a transport failure because `getFolders`
  classifies imapflow's auth errors.
* With grouping on, `appendEmailRows()` **rebuilds** the list instead of
  appending, because a new page can merge into threads already on screen. With
  it off the append fast path (scroll position preserved) is still used.
* `filterEmails()` matches each row's `data-search` corpus, not `emails[index]` —
  once grouped, DOM order no longer matches the `emails` array.
* `[id$="-overlay"]` gets a forced 55% white wash in dark mode from `theme.js`
  (scrim handling, and its `:not(#gallery-flipbook-overlay)` outranks a plain id
  selector). `#auth-overlay` is a dialog, so `mail.html` re-declares it as
  `#auth-overlay#auth-overlay` to win the tie and stay opaque.

### Failure modes to keep in mind

* **The sign-in address is not the mailbox address (2026-10-26).** A Microsoft
  account can be signed in as a third-party address — the reported case was
  signing in as `timjarnott@gmail.com` for the mailbox
  `tim.biscuits@hotmail.com`. IMAP authenticates the **mailbox** address, so
  storing the id_token's `preferred_username` made every call fail with "the
  mail server rejected this account's login". The poll now probes the address the
  user typed first, then the sign-in identity (`canOpenOutlookMailbox()`), and
  stores only an address that actually opens the mailbox; if none do it returns
  `status: 'imap'` and the dialog asks for the receiving address. Graph `/me`
  would answer this authoritatively but needs the `User.Read` permission, which
  is why the probe exists instead.
* **IMAP off in Outlook.com.** A valid token still fails to select INBOX. The
  client's `onOutlookConnected()` says so explicitly: Settings → Mail →
  Forwarding and IMAP → "Let devices and apps use IMAP".
* **`This is not the right page` / `common/wrongplace`, and the "URL contains
  your password" warning (2026-10-26).** Both are Microsoft-side symptoms of the
  `nativeclient` redirect being mishandled on the `common` (AAD) path — the same
  failure OneDrive documents in
  <https://github.com/abraunegg/onedrive/discussions/3558>, where the fix was to
  stop relying on the nativeclient redirect. ReKindle therefore runs the device
  flow against the **`consumers`** tenant (`MAIL_MS_TENANT=consumers`), whose
  verification page is the MSA-native `microsoft.com/link` and never enters the
  AAD redirect path. Trade-off: work/school mailboxes cannot use this build.
  If a personal account still lands on `wrongplace`, the remaining option is to
  replace the nativeclient redirect with a real HTTPS redirect URI on the app
  registration (the browser then lands on a page that exists).
* **`invalid_request: The provided request must include a 'redirect_uri' input
  parameter` on Microsoft's page (2026-10-26).** The app registration has no
  redirect URI, and Microsoft's device sign-in wants one even though the device
  flow never uses it — `allowPublicClient` alone is not enough. Fix:
  Authentication → **Add a platform** → **Mobile and desktop applications** →
  tick `https://login.microsoftonline.com/common/oauth2/nativeclient` →
  Configure. The device code from the failed attempt stays dead, so press
  Connect again. `mail.html`'s "Problems signing in?" link in the code panel
  spells this out, because the Kindle cannot show Microsoft's error page.
* **`invalid_grant` on refresh** (user revoked access, password change, 90 days
  unused) → token deleted, UI asks to reconnect. `isUserProCached` is unaffected.
* **Work/school mailbox** → `consent_required` until the tenant admin approves
  the app; surfaced as "Your organisation needs to approve this app".
* **Unverified publisher / "Publisher verification" banner.** The portal warns
  "end users cannot grant consent to newly registered multitenant apps without
  verified publishers". That policy is *risk-based step-up consent*, enforced by
  the **user's** tenant for users in tenants other than the app's own, on apps
  registered after 2020-11-08 that ask for more than basic sign-in. Personal
  Microsoft accounts live in the consumer tenant and get the ordinary
  "unverified publisher" consent screen, which still allows consent — so
  Hotmail/Outlook.com sign-in is **not** blocked by it. It *does* affect
  work/school users in other organisations: they either need their admin to
  grant admin consent (which bypasses user consent) or the app needs publisher
  verification. If a personal account is ever blocked, switch Supported account
  types to **"Personal Microsoft accounts only"** (and set
  `MAIL_MS_TENANT=consumers`) to leave the multitenant policy behind entirely.
  Publisher verification itself is not quick: it needs a verified Partner
  Center (CPP/MPN) account, a DNS-verified non-`onmicrosoft.com` publisher
  domain, a *work* account (an MSA-registered app can't be verified), the
  Application Administrator role and MFA.
* **`isMicrosoftMailHost()` in `mail.html` is still needed.** It stops someone
  pasting `outlook.office365.com` into **Custom (IMAP)** and expecting a
  password to work; the notice now points them at the Outlook button.

### The forwarding fallback (still valid for users who refuse a second device)

Outlook.com → Settings → Mail → Forwarding to a Gmail address, then Gmail →
"Send mail as" the Hotmail alias. Receive and send both work as
`you@hotmail.com`; old mail and folders stay invisible in Mail.

## Translation providers: Google's gtx endpoint is dead (2026-10-26)

**Read this before touching anything that translates.** As of **2026-10-19** Google's unofficial
`translate.googleapis.com/translate_a/single?client=gtx` endpoint answers every non-Google client
with its bot-block page ("Our systems have detected unusual traffic…", a reCAPTCHA form). Verified
2026-10-26 from a residential IP, from Cloudflare Pages egress (`/api/proxy`), with and without a
browser User-Agent, with `dj=1`, and against `clients5.google.com` and `translate.google.com/m`. It
is not an IP-reputation problem you can retry around: **every** public lingva mirror (which is just
a gtx proxy) failed the same way — three served a Cloudflare challenge, two returned `500`, one was
a paused deployment.

Consequences observed in production: `kindlechat/translations_by_lang/*` stops at messages from
2026-10-19, and the 40 newest chat messages had no translation in any language bucket.

### What replaced it: `js/translate-client.js` (browser-side)

| Step | Provider | Limit |
| :--- | :--- | :--- |
| translate (primary) | `GET https://api.mymemory.translated.net/get?q=…&langpair=en\|es&de=hello@rekindle.ink` | **5,000 chars/day per IP anonymous, 50,000/day with a reachable contact address** — billed in characters, not requests ([usage limits](https://mymemory.translated.net/doc/usagelimits.php)) |
| language detection | **`js/lang-detect.js`** — a lazy-loaded ELD n-gram bundle + chat lexicon, chosen by `js/post-language.js`; `detectSync` keeps a stopword fallback | no network, no quota, works offline |
| translate (retry) | one retry of the same MyMemory GET after 250 ms | a second provider is deliberately not used — see the WebKit CORS note below |

Consumers: `translate.html` (the whole app), KindleChat general chat and DMs,
Neighbourhood posts/comments, and Topics comments. Social translations always target the reader's
system/UI language; the old KindleChat translation-language dropdown was removed on 2026-10-27. The helper caches in memory + `sessionStorage`
(`rk-tr:` keys), chunks at 450 characters (MyMemory rejects `q` > 500), budgets 200 network calls
per session, and throws a typed `{ code }` (`unavailable` / `detect` / `budget` / `empty`).

### Rules for this area

1. **Zero Cloudflare cost, by design.** Translation happens in the reader's browser: no Worker
   invocation, no Pages Function, no Firebase read/write, no OpenAI call. If a server-side provider
   is ever needed it must go on the **ReKindle Social** account (`js/social-endpoints.js`), never the
   main account's 100k/day Free quota. See [usage-limits.md](usage-limits.md).
2. **Auto-translate on view, but never a synchronous fan-out.** Social pages call
   `autoTranslate()`, which runs one request at a time, 350 ms apart, capped at 24 requests /
   20,000 characters per page view and stopped by a budget error or three consecutive failures.
   Pass `source: 'auto'` for legacy content with no stored `lang`: the queue waits for the
   detector, and same-language/unknown text is a no-op (it does not spend the request budget). The
   explicit Translate link remains as the fallback. Never loop the feed and fire a request per
   item: the budget is characters/day per IP, and a household/school/share-house network shares
   one budget. Chat is repetitive and the cache keys on the text, so repeats are free. See
   [kindlechat.md](kindlechat.md#language-detection-gating-and-auto-translation-2026-10-26).
3. **Do not restore the server fan-out** (`fireTranslationRequest` in `kindlechat.html`) without a
   keyed provider. It cost up to 4 Worker invocations plus 4 forced `getIdToken(true)` calls per
   sent message and produced nothing for a week. It is kept, marked RETIRED, as the reference
   implementation.
4. **Never mask @mentions with `__MENTION_n__`.** The old Google path did, and the provider
   translated the token: stored rows contain `__MENCION_0__` / `__提及_0__` and the mention was lost.
   The client translates the raw text; `tagify()` restores links afterwards.
5. MyMemory errors arrive as **HTTP 200 with a sentence** in `translatedText` ("MYMEMORY WARNING:
   YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY"). `translate-client.js` rejects those with
   `BAD_RESULT` so a quota notice is never shown as a translation — keep that guard if you add a
   provider.
### WebKit rejects the LibreTranslate CORS headers (2026-10-26)

Beta reported this on `https://beta.rekindle.ink`:

```
Origin https://beta.rekindle.ink is not allowed by Access-Control-Allow-Origin. Status code: 200
Fetch API cannot load https://translate.disroot.org/detect due to access control checks.
```

`translate.disroot.org` sends `Access-Control-Allow-Origin: *` **together with**
`Access-Control-Allow-Credentials: true`. The Fetch spec forbids that pair and **WebKit — the Kindle
and Safari engine — enforces it**, so every request fails even though the OPTIONS preflight looks
correct and curl/desktop Chrome accept it. Reproduced in the repo's WKWebView harness: a POST to
`/detect` throws "A network error occurred", while the MyMemory GET returns 200 in the same page.

Consequences, which the code now reflects:
* the LibreTranslate fallback and its `/detect` call are **gone** — do not add another cross-origin
  **POST** provider without testing it inside WebKit first (a GET with a plain `*` header is fine);
* language detection is local (`STOPWORDS` + script ranges for ja/ko/zh/ru), so "Detect" in the
  Translator app and `auto` in KindleChat/Neighbourhood cost nothing and cannot fail this way;
* `scripts/test-translate-detect.js` pins 21 sample strings and fails if detection ever touches the
  network again.

6. The client path needs no deploy beyond the Pages build. `workers/rekindle-translate` still exists on
   the social account and still serves `reprocess`/`translateOnly` requests from the admin "Rp" buttons,
   but no user-facing page calls it now.

## 🔴 Reddit now requires OAuth (reddit.html, 2026-11-25)

### Symptom
The Reddit app failed on every subreddit: after a few retries it showed
"Connection Failed: All proxies blocked. (last status 403)". Subreddit lists
were empty, threads never opened, and the old cached-XML fallback only helped
for subs visited before the outage.

### What actually changed on Reddit's side
Measured 2026-11-25 from Cloudflare egress (the Pages Function at
`/api/reddit`), from a residential IP, and through an independent reader
service — all three see the same thing, so this is **not** an egress-IP block
and no proxy can work around it:

| Request | Result |
| :--- | :--- |
| `https://www.reddit.com/r/kindle/.rss` (also `/new/.rss`, `/rss.reddit.com/...`) | **404** — RSS support ended 2026-11-13 |
| `https://old.reddit.com/r/kindle/.rss` | 302 to `/login/?reason=lor2&dest=...`, then a 200 login page |
| `https://www.reddit.com/r/kindle/.json`, `old.reddit.com`, `api.reddit.com` | **403** HTML: "You've been blocked by network security. To continue, log in to your Reddit account or use your developer token." |
| `https://oauth.reddit.com/r/kindle/hot` without a token | 403, same message |
| `https://i.redd.it/<image>` (and through `/api/reddit`) | still 200 |

The Data API wiki confirms the new contract: *"Clients must authenticate with a
registered OAuth token. We can and will freely throttle or block unidentified
Data API users."* Free access is **100 QPM per OAuth client id**, averaged over
10 minutes, and is scoped to non-commercial use.

### The fix: an app-only OAuth relay
`firebase-functions/reddit.js` (exported as `redditFeed`) holds the OAuth
client id/secret and exchanges them for an app-only token
(`grant_type=client_credentials`). `reddit.html` only ever sends a Firebase ID
token; the Reddit secret never reaches the browser.

Contract:

```
GET https://us-central1-rekindle-dd1fa.cloudfunctions.net/redditFeed
      ?path=/r/kindle/hot&limit=25&after=t3_abc123&raw_json=1
Authorization: Bearer <Firebase ID token>
```

- `path` is a Reddit *path only* (`/r/<sub>[/<sort>]`,
  `/r/<sub>/comments/<id>[/<slug>]`, `/comments/<id>`). Hosts, `//`, `..`,
  `%2e`/`%2f`, whitespace, query strings and unknown sorts are rejected before
  any outbound fetch — same SSRF posture as `substack.js`.
- Only `limit` (1–100), `after` (`t3_`/`t1_` base36), `t` (top windows) and
  `comment sort` are forwarded. `raw_json=1` is forced.
- Responses are trimmed to the fields the page renders (listing: title, author,
  subreddit, permalink, name, score/comment counts; thread: the self post plus
  top-level comments). The relay is not a Reddit content mirror.
- **Cache:** 5 min per listing, 10 min per thread, in-process, max 300 entries.
  This is what makes a shared 100 QPM budget usable across all users. The
  function runs as **one instance** (`maxInstances: 1`) so the cache and the
  80/min budget are global; raising that without a shared counter multiplies
  upstream traffic past Reddit's 100 QPM.
- **Limits:** per-uid bucket 30 burst / 12 per min; per-instance global budget
  80/min; Reddit's `x-ratelimit-remaining` triggers a cooldown. 429 surfaces
  `Retry-After`.
- **Auth:** every request needs a Firebase ID token (`admin.auth().verifyIdToken`).
  The endpoint is therefore not an open proxy from the project's GCP egress.
- `REDDIT_ACCESS=pro` (default `free`) gates the relay to ReKindle+. **Do not
  turn it on without a Reddit commercial agreement** — Reddit's free tier is
  non-commercial and its policy counts a paid/upsell-gated feature as
  commercial use. Caching, not a paywall, is the scaling lever.
- Missing credentials return 503 `not_configured`; the page shows an honest
  "Reddit is temporarily unavailable" panel instead of "all proxies blocked".

### One-time setup (owner)
1. Create an app at <https://www.reddit.com/prefs/apps> — choose **web app**,
   not **script**. ReKindle is a public multi-user service; the script type is
   labelled "for personal use / only access to the developer's accounts"
   (that label is about user-context access, but it is the wrong registration
   for a public app). Reddit's OAuth2 docs list the app-only
   `client_credentials` grant for "confidential clients (web apps / scripts)",
   so a web app can mint the same token. Form values (2026-11-25):
   - **about url:** `https://rekindle.ink/reddit`
   - **redirect uri:** `https://rekindle.ink/reddit`

   The redirect URI is only exercised by the authorization-code flow, which the
   relay never uses: `client_credentials` has no user context and no redirect.
   Keep the value in case a future per-user Reddit login is added (it must then
   match exactly).
   **"Max clients have been reached":** the account already holds its client-id
   quota (Reddit now caps this per account). Open
   <https://www.reddit.com/prefs/apps>, reuse the existing app (edit its
   redirect URI to the value above), or delete an unused one to free the slot.
   Reuse is fine for `client_credentials` whether the app is **web** or
   **script**. An existing **installed app** has no secret; the relay supports
   it through the `installed_client` grant, so put only its client id in
   `.env`. Creating a second Reddit account to get another slot violates the
   Responsible Builder Policy.
   New API access requests closed 2026-10-31; if the app form is unavailable,
   request access through Reddit's Developer Platform contact form. Existing
   apps must register by 2027-01-12; public API access ends for unregistered
   apps in March 2027.
2. Put the credentials in `firebase-functions/.env` (never commit it):
   ```
   REDDIT_CLIENT_ID=...
   REDDIT_CLIENT_SECRET=...   # omit for an installed app (it has no secret)
   REDDIT_USER_AGENT=web:ink.rekindle.reddit:v1.0 (by /u/<your-reddit-username>)
   ```
   The User-Agent must be unique and honest; Reddit blocks generic ones. With
   no secret the relay sends `grant_type=https://oauth.reddit.com/grants/installed_client`
   and `device_id=DO_NOT_TRACK_THIS_DEVICE`.
3. `firebase deploy --only functions:redditFeed` (functions before the page).
4. Verify: open `/reddit` signed in. The network panel should show
   `POST https://www.reddit.com/api/v1/access_token` → 200 and
   `GET .../redditFeed?path=/r/kindle/hot` → 200 with
   `x-rekindle-cache: miss` then `hit`.

### Temporary shutdown (2026-11-25)
Reddit's approval gate (new public API requests closed 2026-10-31) left the
relay unusable, so the app is parked:

- `reddit.html` sets `const REDDIT_DISABLED = true`. `ui.init()` returns after
  rendering the "Reddit is temporarily unavailable / Reddit has stopped
  supporting third-party apps" panel; the sidebar is hidden, the toolbar is
  disabled, and Firebase/auth is never initialised, so the page makes no
  network calls.
- `icons.js` marks the dashboard tile `disabled: true` with a
  `disabledMessage`; `js/home.js` renders the CLOSED badge and opens the
  message modal instead of navigating. Rebuild `js/home-deps.js` and bump
  `?v=` on the bundle (and on `icons.js` for `index_old.html`) after editing.
- Help content and the SEO description also say temporarily unavailable.

To restore: set `REDDIT_DISABLED = false`, remove `disabled`/`disabledMessage`
from `icons.js`, rebuild the home bundle, bump the versions, then deploy the
function and page as above.

### Client changes (reddit.html)
- All reads go through `REDDIT_RELAY`; the old `.rss` → `.json` fallback chain
  and the `PROXIES` list are gone.
- The first auth state is awaited before the first load, so a signed-in user
  does not flash the sign-in panel while Firebase restores the session.
- Signed out → a System 7 sign-in panel linking to `index?login=true`. The
  relay rejects anonymous calls by design.
- Error states are explicit: `needs_sign_in`, `not_configured`,
  `pro_required`, `rate_limited`, `not_found`, `forbidden`, `invalid_sub`.
  A saved listing is still shown when the network/rate limit fails, with a
  "saved copy, up to 6 hours old" banner.
- Cache is now JSON (`reddit_feed_json_<sub>`), LRU-capped at 5 subs and
  **6-hour TTL**. `purgeLegacyFeedCache()` deletes the old
  `reddit_feed_xml_*` keys on load. Reddit's terms ask apps not to retain
  content (48-hour guidance), so do not raise this TTL casually.
- `/api/reddit` remains the **image** proxy only (`i.redd.it` /
  `preview.redd.it` still serve Cloudflare egress); it is no longer used for
  feeds. `processCommentHtml()` still rewrites image links through it.

### Tests
`scripts/test-reddit.js` (in `npm test`) pins the path allowlist, query
validation, payload trimming, the app-only token exchange and refresh, the
listing cache, error mapping, the per-uid bucket and the global budget. It
stubs `firebase-admin` (via `Module._load`) and `fetch`, so it needs no Reddit
credentials and never calls the network.

## 📡 RSS Reader (`rssreader.html`)

### Adding a source: one tap, one write (2026-11-25)

`createRssFeed` (Cloud Function, `firebase-functions/index.js`) is only called
for **free** users — Pro accounts write `users/{uid}/rss_feeds` directly, and
`firestore.rules` allows creates only for `isProUser()`. Free accounts are
capped at 2 feeds by the function (HTTP 429 / `resource-exhausted`).

**Symptom that started this:** adding a feed 409'd in the console several
times. The callable's pro check used to run three *sequential* reads
(`auth.getUser` + `users/{uid}` + `config/supporters`), so the tile took seconds
to appear; people tapped again, and each retry hit the duplicate-URL check and
came back `409 ALREADY_EXISTS` with an "Already subscribed to this feed." modal
for a feed they had just added.

**Fix (client, `rssreader.html`):**
- `saveFeed()` pushes the new `{ id, name, url, category }` straight into
  `feeds` and re-renders (`renderSources()`, `renderPresetFeeds()`) instead of
  waiting for the `onSnapshot` round trip. The snapshot still reconciles.
- `feedSaveInFlight` ignores extra taps while a write is pending, and
  `#status-bar` shows "Adding source...".
- `findExistingFeed()` compares `normalizeFeedUrl()` (trim, lower-case host,
  drop `http`/`https` and a leading `www.`, trailing slashes) so
  `http://x/feed/` and `https://www.x/feed` are the same source.
- `loadCloudFeeds()` now has an `onSnapshot` error callback that falls back to
  a single `.get()`, so a dead listener can never leave an empty Sources list
  (the other half of the "nothing happened, tap again" loop).
- A 409 (`functions/already-exists`) refreshes the list and shows the friendly
  modal instead of logging an error.

**Fix (server):** the two pro reads run in parallel, `auth.getUser()` is gone
(the token already carries the email), the URL is trimmed, the duplicate check
runs **before** the 2-feed cap, and a duplicate now returns
`{ success: true, id: <existing>, duplicate: true }` (HTTP 200) instead of
409 — the call is idempotent by URL. Keep the client's 409 branch: it covers a
client that ships before the function does.

### Subscribed feeds use the preset tile (2026-11-25)

`.source-item` rows are the same 2px-border + hard-shadow tile as
`.preset-feed` (icon box, bold name, one-line URL at 0.66rem, Edit/Remove on
the right). `presetIconFor()` reuses the matched preset's icon and falls back
to the new `rss` glyph in `RSS_PRESET_ICONS`. A preset that is already followed
is rendered with `.is-subscribed` (grey, no shadow) and reads "Subscribed"
(`rss.preset.subscribed`), so re-tapping it hits the "Already subscribed"
guard instead of firing another create.

Verified with `scripts/shot-webkit.sh` at 800×1100 and 600×900 (tiles align,
long names wrap, long URLs ellipsis).
