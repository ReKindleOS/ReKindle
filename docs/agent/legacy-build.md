# Lite & Legacy build pipeline (e-reader browsers)

Read this before changing `build-automation.js`'s `transpileHtml` (Lite) or
`transpileLegacyHtml` (Legacy), or before debugging a page that works on desktop but not on a
Kobo/pre-Chromium Kindle.

## What the targets actually are

| Build | Devices | Engine |
| :--- | :--- | :--- |
| `main` | Chromium Kindles, desktop, phones | modern Chromium |
| `lite` | pre-Chromium Kindles (Mesquite) | WebKit ~534, ES5 only |
| `legacy` | Kobo Clara/HD/2E/BW/Colour, Libra, Sage, Elipsa | QtWebKit **AppleWebKit/538.1** (~2014), ES5 only |

Kobo's UA is a template: `Mozilla/5.0 (Linux; U; Android 2.0; en-us;) AppleWebKit/538.1 ...
(Kobo Touch <device-code>/<firmware>)`. It says "Kobo Touch" even on a Clara, and `index.html`
routes on `/Kobo/i` (`index.html:22`). All Clara models on 4.x firmware report 538.1; the 5.x
Tolino-derived beta is the only thing that may change that.

**Do not assume Kobo == Chromium 75.** The `chrome 12` Babel/PostCSS target is an approximation
for an even older desktop engine; 538.1 is between the two.

## The browser probe (`/probe`)

`probe.html` is shipped to all builds and linked from the LEGACY info modal. Open
`https://legacy.rekindle.ink/probe` on the device. It reports UA, build flag, JS APIs, CSS
support, and does a real `XMLHttpRequest` GET and a `fetch` GET for `/manifest.json`.

The critical row is **XHR GET manifest**. The whatwg-fetch polyfill is XHR-based. If XHR is
missing, defining `fetch` does not help and no Firebase/Auth/Firestore/AI/RSS feature can work.
The 2026 on-device report from a Libra Colour says both `fetch` and `XMLHttpRequest` are missing
(<https://robertcedwards.com/posts/eink-notepad-kobo/>), which conflicts with what QtWebKit
538.1 normally provides. Verify on the actual unit before promising network features.

## Subresource Integrity (fixed 2026-10-22)

The build localizes and transpiles CDN libraries into `libs/`. The source HTML kept the CDN
`integrity="sha384-..."` attribute, which can never match Babel's output, so the browser refused
to execute the local file. Nine pages were dead on every browser (not just Kobo): `reader`,
`chess`, `livechess`, `2pchess`, `interactive`, `flipbook`, `epub`, `docs`, `airtype`.

- Fix: `stripLocalScriptIntegrity($)` in `build-automation.js` removes `integrity` and
  `crossorigin` from every same-origin `<script src>`, called after the library replacement loop
  in **both** `transpileHtml` (Lite) and `transpileLegacyHtml` (Legacy).
- Verification: `grep -c integrity= _deploy/legacy/chess.html` should be `0` after a build, and
  `typeof firebase` / `typeof Chess` on `chess.html` should be `object` / `function` in WebKit.
- Do not "fix" this by recomputing hashes: the build regenerates `libs/` on every run.

## Extensionless local links (fixed 2026-10-22)

Cloudflare Pages answers `*.html` with **308** to the extensionless route. QtWebKit 538.1 and
WebKit 534 predate 308 support, and Lite/Legacy have no service worker to intercept it. A normal
tap on an app icon went to `/calculator.html` → 308 → blank.

- `rewriteLocalHtmlLinks(html)` in `build-automation.js` rewrites local `href="*.html"` values,
  inline `onclick` strings and `location.href`/`location.replace` literals. `index.html` maps to
  `/` because `/index` is itself a 308 on Pages. External URLs are skipped.
- `window.rekindleExtensionlessHref()` plus a capture-phase click handler in
  `OLD_BROWSER_DOM_SHIMS` catches anchors created at runtime by `index_old.html`.
- `index_old.html` also calls the helper for its two app-card generators.
- Verify: `grep -rho 'href="[^"]*\.html' _deploy/legacy/*.html` should return nothing.

## Polyfills for the old engine (`OLD_BROWSER_DOM_SHIMS`)

`core-js@2.6.12` covers language built-ins only. The injection block in `build-automation.js`
now also provides, before any page script:

- `AbortController` / `AbortSignal` (whatwg-fetch listens for `signal` abort events)
- `TextEncoder` / `TextDecoder` (UTF-8; WebCrypto credential apps)
- `String.prototype.matchAll` (`bad_words.js` calls it during filtering)
- `Element.prototype.append/prepend/before/after/replaceWith` (`journal`, `moderation`)
- `HTMLCanvasElement.prototype.toBlob` (`photoframe`, `mindmap` export)
- `window.rekindleExtensionlessHref` + click shim
- `window.rekindleHasWebCrypto` flag (for feature detection; `crypto.subtle` itself is **not**
  polyfilled — the apps using AES-GCM/PBKDF2 degrade when it is absent)

`OLD_BROWSER_DOM_SHIMS` is injected by both Lite and Legacy. Keep it ES5: it is inserted after
Babel has run, so `let`/arrow/template-literal syntax would parse-fail on the target devices.

## Dashboard layout

Old `-webkit-box` shrinks a fixed-width flex child: at 600px the 220px sidebar laid out at
166px even with `width: 220px !important` and `-webkit-box-flex: 0`, clipping "MULTIPLAYER
GAMES". The home CSS injection in both transpilers now switches `.dashboard` to `display: block`,
floats a 220px `.sidebar` and lets the app view's own block formatting context (its `overflow-y:
auto`, plus the bounded height added for Lite below) sit beside it, and stacks the sidebar above
the app view below 520px. Re-check at 600×800 and 732×762.

### The home layout is the user's choice — settings toggles must not switch it (2026-10-22)

`settings.html` `toggleService('games')` used to force `rekindle_layout` **and** the Firestore
`homeLayout` field to `'old'` whenever games were disabled, then never restore them when games were
re-enabled. `index.html` redirects to `index_old.html` on page load when that value is `'old'`
(lines 12-13), so "Disable Games" silently moved the account to the Classic home page for good.
Both dashboards hide games already (`areGamesDisabled()` in `icons.js` → `updateNavVisibility()`),
so the layout switch was redundant and has been removed. Any account that picked up
`homeLayout: 'old'` from the old build stays on the Classic page until Settings → Appearance →
Home Layout is set back to Modern.

## The Lite home had no scroll container (fixed 2026-10-24)

Symptom: on `lite.rekindle.ink` the home page (Lite/Legacy build `index.html` = `index_old.html`)
stopped at the fold — no scrollbar, dragging did nothing, "All Applications" was unreachable.
Measured at 800×1000 and 600×800: `documentElement.scrollHeight === innerHeight`, `.dashboard`
scrollHeight 3721 against 944, and **`.app-view` `offsetHeight === scrollHeight === 3727`**.

Cause: the home injection above lays `.dashboard` out as a block (floated sidebar). `.app-view` is
then a normal block, so its `height` computes to `auto` and its existing `overflow-y: auto` has no
bounded box to scroll. The fixed, `overflow:hidden` body (the centred desktop frame) simply clipped
the rest. `theme.js` `applyOverflowFallback()` cannot rescue this page: a `position: fixed` body
reports `scrollHeight == innerHeight`, so the overflow check never fires.

Fix: the **Lite** home CSS injection in `build-automation.js` (`transpileHtml`) now binds the pane,
the same contract `scripts/legacy-patch.js` already applies to the legacy build:

```css
.app-view { display: block !important; height: 100% !important;
            -webkit-box-sizing: border-box !important; box-sizing: border-box !important;
            overflow-y: auto !important; }
```

`height` + `box-sizing` are what make `overflow-y: auto` scroll; dropping either re-clips the page.
Below 520px the sidebar stacks above the app view, so a bounded pane would clip again — the same
injection switches `html`/`body` to a normal page scroll (static position, auto height, visible
overflow) and `.dashboard` to `height: auto` at that breakpoint. Legacy is untouched: its
`legacy-patch.js` already sets `height:100%` on `.app-view`.

Verify after `node build-automation.js`:

```bash
grep -o '\.app-view{[^}]*}' _deploy/lite/index.html   # last rule: display:block + height:100% + overflow-y:auto
scripts/shot-webkit.sh "http://127.0.0.1:8990/lite/index" 800 1000 /tmp/lite.png
```

`.app-view` `clientHeight` must be ~940 against `scrollHeight` ~3696, and scrolling it to the
bottom must reveal the last tile (Yatzy) with Settings/Login still in the sidebar.

**Serve `_deploy`, not `_deploy/lite`, when testing.** The build deletes and recreates the target
directories; a `scripts/serve-local.py` whose cwd is inside one dies with `FileNotFoundError` on
the next request and the harness then screenshots a stale/cached page.

## Build order and verification

```bash
node build-automation.js                 # all three targets
node --check build-automation.js         # syntax
npm test                                 # i18n/compat/proxy/claims/chat/DM/cleanup/OregonTrail/akinator

# no stale SRI
grep -c 'integrity=' _deploy/legacy/chess.html    # 0
# no .html navigation links in old builds (the only hit is /reddit.html inside
# a browser.html query string, not a path)
grep -rho 'href="[^"]*\.html' _deploy/legacy/*.html | head
# probe shipped
ls _deploy/legacy/probe.html _deploy/lite/probe.html _deploy/main/probe.html

scripts/shot-webkit.sh "http://127.0.0.1:8991/chess.html" 800 1000 /tmp/chess.png \
  'document.title="firebase:"+typeof firebase+" chess:"+typeof Chess'
```

## Old-engine layout fallbacks (2026-10-22)

Both old engines only have the 2009 flexbox. `addOldEngineLayoutFallbacks(html)` in
`build-automation.js` runs on the final HTML for Lite and Legacy, after PostCSS and the
app-specific CSS injections. It covers what PostCSS cannot see:

- `<style>` blocks and inline `style="..."` attributes: adds `display:-webkit-box` (and
  `-webkit-box-lines:multiple` for `flex-wrap:wrap`), plus `-webkit-box-align` / `-webkit-box-pack`
  for `align-items` / `justify-content`.
- Inline scripts and `onclick`/`onchange` handlers: rewrites `style.display = 'flex'` (including
  ternaries such as `open ? 'flex' : 'none'`) to `'-webkit-box'`. `paint`-time display switches are
  how modals and tabs open; without this they stay hidden on WebKit 534/538.1.
- It leaves the unprefixed value last in CSS, so modern WebKit still uses `flex`.

The visible symptoms this fixed: modals opening invisible or un-centred, tab panels never showing,
and game boards rendering as a single row.

### Game grids

The old-game CSS fixes now use `display:block` + `display:inline-block` cells rather than flex.
Inline-block wrapping is supported by every engine, so Lite and Legacy render the same board:

- 2048: 64px cells, `gap:0`, 300px board (fits the 282px content box).
- Sudoku: max-width 400px (leaves room for the number pad), `gap:0`, 11.11% cells.
- Minesweeper: 7.14% cells, 1px cell borders (the grid lines used to be the 1px flex gap).
- Crossword: 15x15 percentage cells, white background while the puzzle loads.
- Memory: 4 cards per row (`gap:0`, 22% + 1% margin).
- Chess/checkers: `#board` block, 12.5% squares.
- Battleship: 10x10 block/inline-block grid with `gap:0` (the 1px gap used to push the last column out).
- Cube Dash: level rows use floats (73% / 23%) so the PRACTICE button cannot be clipped.

`injectAfterCellClass()` exists because Babel/minification rewrites `cell.className = 'cell';`
to `cell.className="cell";`, which silently defeated the Crossword, Minesweeper and Nonograms
cell-size patches for months. Match the minified form (either quote style), not one literal string.

`crossword.html` also gained an English fallback for `crossword.direction.*`; the clue bar used to
show the raw key.

## Kobo layout at 732×762 (2026-10-24)

A Kobo Libra Colour user reported the site loads but "the apps don't fit on my screen properly".
Reproduced in the WebKit harness against `_deploy/legacy` at the device's measured 732×762 CSS
viewport — two real causes, fixed in two places. A third candidate (the zoom level) was investigated
and deliberately **not** changed; see below.

### 1. Auto-scaling: investigated, left at 800×906 (`theme.js`)

`autoDetectScale()` targets the Kindle Paperwhite viewport (800×906). At 732×762 that gives
`min(0.915, 0.841) = 0.84`, which snaps to **0.75**, so a Libra Colour draws every window at
three-quarters size. The value is written to `localStorage.rekindle_scale`, so `index.html`'s
load-time call propagates it to every app.

Lowering the target to 700×700 makes 732×762 render at 1.0, and that was tried first. It was
reverted the same day: at 1.0 the home screen drops to **one featured card per row** and pushes
"All Applications" below the fold, losing more density than the smaller text gained, and the
overflow problems it seemed to explain had other causes (the `.window` is 604px against a 600px
`max-width` at 1.0 — the 0.75 zoom was what made it *look* shrunken). If you revisit this, change
`targetW`/`targetH` and screenshot the home page at 732×762 before committing: the 700×700 version
is genuinely worse there.

### 2. Tall pages were clipped with no scrollbar (`theme.js`)

Pages set `body { overflow: hidden }` and size `.window` in `vh` (`max-height: 95/scale vh`). Settings
measured `documentElement.scrollHeight` 2125 against a 762px viewport: the bottom third was
unreachable. `applyOverflowFallback()` now adds `rekindle-page-scroll` to **`<html>`** (never
`<body>` — post-load body class changes drop elements on the Kobo repaint path) when
`scrollHeight > innerHeight + 2`. The class releases the body height/overflow and the `.window`
max-height so the page scrolls normally. It re-checks on `load`, at 1.2 s and 3 s (late Firebase/i18n
re-flow), on `resize` and on `orientationchange`, and is sticky once set.

### 3. Old builds shipped only the 2009 box model (`build-automation.js` + `scripts/legacy-patch.js`)

`_deploy/legacy/settings.html` contained **zero** `display:flex`. PostCSS's Chrome 12 target rewrites
`display: flex` to `display: -webkit-box` and drops the standard value, so
`addOldEngineLayoutFallbacks()`'s prefix rules had nothing to match; then `legacy-patch.js` (which runs
last) prefixed every surviving `display:flex` again without keeping it, and doubled declarations the
build pass had already prefixed (`display:-webkit-box;display:-webkit-box`).

Both passes now emit `display:-webkit-box;display:flex` (`inline-flex` likewise), collapse duplicated
`-webkit-box` declarations, and skip values that are already prefixed. QtWebKit 538.1 ignores the
standard value and uses `-webkit-box`; modern engines use the standard flexbox, which is also what the
visual-audit harness shows.

Verify after a build:

```bash
grep -c 'display:-webkit-box;display:-webkit-box' _deploy/legacy/settings.html   # 0
grep -c 'display:flex' _deploy/legacy/settings.html                              # >0
scripts/shot-webkit.sh "http://127.0.0.1:8991/index.html" 732 762 /tmp/kobo-732.png
```

**Deliberately not changed:** the old-box `body` centring. The original theory was that
`-webkit-box` shrink-wrapped `.window`; measured at scale 1.0, Settings' window is 604px against a
600px `max-width`, so it was always the 0.75 zoom, not the box model. Forcing `body { display:block }`
would only move short windows to the top of the screen.

### Still broken on old engines

- **Calculator** keypad writes five buttons in one row (the fifth, "7", is clipped by the window
  edge) — the build's `.keypad button { width:23% }` patch does not survive `-webkit-box`; needs an
  `inline-block` rewrite like the game grids above.
- **Chess** board is blank until the New Game dialog is dismissed; squares rely on flex/grid sizing.

## Follow-up from the Lite visual audit (2026-10-22)

- **Browser empty state** — `browser.html` declared a page-local `let history`, which shadowed
  `window.history` and left `history.forEach` undefined, so `renderHistory()` threw and the RECENT
  pane stayed blank. Renamed to `visitHistory` in the source; the old post-build rename patch was
  removed (it ran after Babel and never matched the minified form).
- **Calendar first paint** — the page waited for `onAuthStateChanged` before calling
  `initNativeMode()`, so Guests saw "Loading..." for the whole auth round-trip. `loadLocalEvents()`
  now renders the local cache immediately; the cloud snapshot replaces it when auth resolves.
- **KindleChat guest state** — the auth handler waits 2.5 s for slow e-ink auth, and if the callback
  never fires the chat stayed on "Connecting..." indefinitely. Added a 6 s fallback to
  `handleKindlechatGuest()`. The guest overlay is now a dim scrim + white `.guest-card` instead of
  a 95% white wash.
- **Weather** — the 5-day list started empty and a slow/blocked request left it blank. It now shows
  a LOADING row, aborts the fetch after 12 s, and replaces the list with "Connection Error" on
  failure. (The audit harness showed the same blank on `main`; the loading/error state is the
  durable fix.)
- **Solitaire** — card widths came from a CSS custom property that the build strips, so the
  `@media` card-size overrides never applied and every card stayed 45×65. Explicit responsive sizes
  are injected for 600 px (65×94) and 800 px (80×116).

## Things still not fixed here

- `crypto.subtle` (WebCrypto) has no realistic polyfill. Mail/Substack/Mastodon/Bluesky/Dropbox
  credential save/load will fail on a browser without it; the app code catches the rejection but
  the user loses saved credentials.
- `canvas.toBlob` is polyfilled via `toDataURL`/`atob`; large canvases are slow and can hit memory
  limits on a 512MB device.
- QtWebKit 538.1 has no devtools or console. Use `/probe` for on-device diagnosis.
- The Kobo repaint quirk (post-load `<body>` class changes dropping elements) still applies to
  any new post-load styling; prefer setting classes on `<html>` in `<head>`.

## Deploy guard (2026-11-03, after the 2026-10-19 secret exposure)

`npx wrangler pages deploy .` published the repo root, which is how
`firebase-functions/.env`, `service-account.json`, `service-account-social.json` and
`akinator-service/` became downloadable from the old Lite/Legacy deployment URLs.

- `scripts/deploy-guard.js <dir>` refuses anything outside `_deploy/` and walks the
  target for `.env`, `service-account*`, rules files and backend dirs. The
  `deploy:prod` / `deploy:beta` npm scripts run it after `npm run build`, and CI
  runs it for all three targets.
- `scripts/wrangler-guard.sh` is a sourceable shell function that blocks
  `wrangler pages deploy .` (note: `npx wrangler` bypasses shell functions).
- `build-automation.js` now also ignores `.wrangler`, `firestore-social.rules`,
  `rtdb-social-rules.json` and `storage.rules`; the rules were live at
  `https://rekindle.ink/storage.rules` etc. until the next deploy. Pages caches
  non-HTML assets for up to 7 days, so purge the rekindle.ink cache after deploying.

## Private beta access gate (2026-11-27)

**Symptom:** `npm run deploy:beta` published the current build to `beta.rekindle.ink`,
`beta.rekindle.pages.dev` and every `<hash>.rekindle.pages.dev` preview, so users could open
the beta. The Pages "Enable access policy" setting protects only the random preview links —
Cloudflare's own docs say it does not cover the branch alias or a custom domain — and the
Cloudflare Access login page is a modern JS app, not something to rely on in the Kindle browser.

**Files:**
- `scripts/beta-gate/middleware.js` — Pages Function template. The gate page is plain
  HTML/CSS with no JavaScript, so it can be unlocked on Kindle/WebKit. The passphrase hash
  and cookie-signing key are injected at build time; the source template has no secret.
- `scripts/build-beta-gate.js` — copies `_deploy/main` to `_deploy/beta`, injects the two
  constants, writes `_routes.json` with `include: ["/*"]`, and fails closed if
  `BETA_GATE_PASSPHRASE` is missing or shorter than 8 characters (it warns below 12 characters and for numeric-only codes).
- `scripts/test-beta-gate.js` — in `npm test`; covers gate/asset/API responses, cookie
  expiry/forgery, open redirects, `/sw.js` cache revocation and the fail-closed build.

The gate deliberately exempts `/.well-known/acme-challenge/*` so Cloudflare can renew the
custom-domain certificate; blocking it would eventually break HTTPS on `beta.rekindle.ink`.

**Deploy:** `BETA_GATE_PASSPHRASE='…' npm run deploy:beta`. The passphrase is never committed
or printed. If the variable is absent, `scripts/build-beta-gate.js` reads the first line of
`~/.rekindle-beta-passphrase` (or `BETA_GATE_PASSPHRASE_FILE`), and otherwise prompts on a TTY;
this keeps `npm run deploy:beta` usable from IDE tasks that do not inherit an interactive shell's
exports. Run `npm run beta:passphrase` once to save it (hidden input, mode 600). Cookies last
90 days; rotating the passphrase and redeploying invalidates every existing cookie (the signing
key is derived from it). Production is untouched — the gate only exists in `_deploy/beta`.

**Wrangler `--cwd` gotcha (critical):** `wrangler pages deploy <dir>` bundles `./functions`
from `process.cwd()`, **not** from `<dir>/functions` (Wrangler 4.168 `deploy2()` uses
`path.join(process.cwd(), "functions")`). A normal `pages deploy _deploy/beta` therefore
silently uploads the ungated source `functions/` directory. `deploy:beta` runs
`npx wrangler pages deploy . --cwd _deploy/beta …`, and `scripts/test-deploy-guard.js` pins
the `--cwd` plus the gated artefact path. Do not "simplify" that back to
`pages deploy _deploy/beta`; it removes the gate without failing a build.

**Edge-cache bypass (2026-11-27, fixed same day):** an authenticated fetch of
`/js/home.js` populated the Pages edge cache with a 200; an unauthenticated request then got a
`cf-cache-status: HIT` 200 instead of the gate's 401. HTML stayed gated (it revalidates), but the
asset gate did not. `build-beta-gate.js` now appends a final `/*` rule to the beta `_headers`
with `! Cache-Control` / `Cache-Control: private, no-store`, so an authenticated asset response
can never be reused for an unauthenticated visitor. Pre-fix edge entries need a zone cache purge
(the deploy workflow purges on push); the `*.pages.dev` alias can keep them for up to 7 days, but
the HTML remains gated.

**Residual exposure:** deployments created before the gate (for example
`1439abef.rekindle.pages.dev`) are immutable copies and stay public. Delete them with
`npx wrangler pages deployment delete <id> --project-name=rekindle --force` (keep the latest
beta deployment, which the custom domain and branch alias use). The gate's `/sw.js`
kill-switch clears service-worker caches for visitors who already opened the old beta, but it
cannot reach a separate old preview origin.

## SEO titles silently disabled every game patch (found 2026-12-03)

**Symptom:** on `legacy.rekindle.ink` / Kobo, Sudoku's board was a black block and its
numpad collapsed into one cramped row; other titles-based patches (Chess, Calculator,
Solitaire, Wordle, Minesweeper, …) could fail the same way. The files still looked fine in
the WebKit harness at desktop sizes, which is why this survived the earlier audits.

**Cause:** `transpileHtml()` and `transpileLegacyHtml()` gated their per-game CSS on
`finalHtml.includes('<title>Game</title>')`. `scripts/seo-inject.js` replaces every title with
`Game – tag | ReKindle`, so after the 2026-11-10 SEO pass **none** of those branches ran.
The Sudoku branch had contained the `display:block` + `11.11%` cell fix and the numpad was
left as a `-webkit-box` row.

**Fix:** every per-game condition now compares `filename` (`filename === 'sudoku.html'`,
`filename === '2048.html'`, …), with `filename.indexOf('tictactoe') !== -1` for the three
Tic-Tac-Toe pages and the existing `id="board"` fallback for Chess/Checkers. Do not add a
new `<title>`-based branch: the title is generated, not a stable page identifier.

`guesswho.html` deliberately uses `#guess-board`, not `#board`: the old-engine CSS injector
patches every `#board` to `300×300`, which clipped a 4×4 character grid into three columns.
Keep game-board ids unique unless they really are the generic 8×8 board.

**Verify after a build:**

```bash
grep -o '11\.11%[^}]*}' _deploy/legacy/sudoku.html   # cell width present
grep -o '#guess-board{[^}]*}' _deploy/legacy/guesswho.html
scripts/shot-webkit.sh "http://127.0.0.1:8991/legacy/sudoku.html" 732 762 /tmp/kobo-sudoku.png
scripts/shot-webkit.sh "http://127.0.0.1:8991/legacy/guesswho.html" 732 762 /tmp/kobo-guesswho.png
```

Sudoku's numpad is now inline-block (5 × 18% + 1% gutters) because `-webkit-box` cannot
wrap a 5-column grid. Notes mode adds `NOTES` as a full-width row above it. The legacy home
also carries a hidden `#boot-error` banner that appears only if `#app-grid` is still empty
after 6 s (or on a runtime error), linking to `/probe` and `/settings`.
