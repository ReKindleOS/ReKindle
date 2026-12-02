# Link / URL Blocking in Social Apps

KindleChat, Neighbourhood and Topics reject content containing a link
("Links and URLs are not allowed."). Enforcement is **client-side and
server-side** — never rely on the page alone, since the worker is reachable
directly.

## Why a plain domain regex is not enough

On 2026-10-26 a user advertised a new competing site with the dots replaced:

```
nexora-chat-v12,netlify,app/ NEW WEBSITE v12
```

A comma-split domain is not clickable, but it is perfectly readable — so the
old `\b[a-z0-9-]+\s*\.\s*(tld)\b` check let it through. Other forms in the same
family:

| Form | Example |
| :--- | :--- |
| commas / pipes / underscores | `nexora-chat-v12,netlify,app`, `netlify\|app`, `netlify_app` |
| spaces | `nexora-chat-v12 netlify app`, `netlify app` |
| spelled-out dot | `netlify dot app`, `netlifyDOTapp`, `netlify[.]app`, `netlify(dot)app` |
| unicode / invisible | `nexora。netlify。app`, zero-width characters inside a label |
| protocol variants | `hxxp://`, `h t t p s : / /` |
| IPs | `127.0.0.1` (also with spaces around the dots) |

## Implementation

*   **Client:** `js/link-guard.js` exposes `window.rekindleContainsLink(text)`.
    Loaded by `kindlechat.html`, `neighbourhood.html` and `topics.html`
    (`<script src="js/link-guard.js?v=1">`, right after `js/promo-ban.js`).
    Each page's local `containsUrl()` delegates to it and keeps the old checks
    as a fallback if the helper fails to load.
*   **Server:** `containsUrl()` in `workers/rekindle-moderate/worker.js` carries
    a mirror of the matcher (`LINK_*` names) for every content type
    (`kindlechat`, `dm`, `dm_request`, `topic`, `topic_comment`,
    `neighbourhood_post`, `neighbourhood_comment`).
*   **Parity test:** `node scripts/test-link-guard.js` runs one corpus through
    both and is part of `npm test`. Change the helper and the worker together.

### How detection works

1.  **Normalise** (`linkNormalizeText` / `normalize`): NFKC (full-width →
    ASCII), unicode dots/bullets → `.`, `[.]`/`(dot)`/`{DOT}` → `.`, glued
    uppercase `DOT` and spaced `dot` → a placeholder, zero-width/soft-hyphen
    characters removed, lowercase.
2.  **Legacy checks** still run first: protocol (`http`, `https`, `hxxp`,
    spaced letters), `www.`, dotted domain, dotted IP.
3.  **Label runs:** every run of hostname labels (`[a-z0-9-]+`) joined by
    dot-like separators is walked. A slash/query ends the host (it no longer
    counts as a host signal by itself - that turned `"app/feature"` into a
    link). A label directly after `@` is an **@mention**, and a window
    containing one is never treated as a domain: `"@alice123 no way"` and
    `"@alice123 app is down"` used to be rejected because the numeric handle
    looked like a host signal (fixed 2026-11-10).
4.  **A window (2–4 labels) is a link** when its last label is a TLD *and* it
    looks like a host, not a sentence:
    *   real dots → **sentence punctuation is not a domain** (fixed
        2026-11-10). A dot followed by whitespace with no whitespace before
        it ("it. In", "hello. me", "@alice123. app is down", "the app. app
        crashed") ends the run, so the old false positives are gone. A space
        before the dot ("example . com") or no spaces at all ("example.com")
        still counts. Word TLDs (`me`, `in`, `at`, `no`, …) also need a
        domain-shaped label (`example.me`, `my-site.it`, `alice123.me`), and
        are ignored when followed by more prose ("emojis.it would",
        "example.me now");
    *   spaces only → a known hosting suffix (`netlify.app`, `vercel.app`,
        `github.io`, …) or `www` counts anywhere. Everything else must **end
        the run**: `"visit example com"` is a link, `"jogos online com
        amigos"` is Portuguese for "online games with friends" and is not;
    *   comma/bracket/spelled-dot → the same end-of-run rule. Two bare labels
        need a **strong** TLD (`STRONG_TLDS`: `com`, `net`, `org`, `io`, ccTLDs,
        …), a 4+ character first label and no word-TLD exemption; three or more
        bare labels need a digit/hyphen host signal. Word-like endings (`app`,
        `dev`, `site`, `online`, `it`, `to`, `me`) are deliberately not enough
        on their own.

The word-TLD and end-of-run exemptions are what keep chat usable:
`"hello, me and my friend"`, `"yes, to me"`, `"I love this online"`, `"send
me, link"`, `"good morning, world"`, `"this is a great app"` and the 2026-12
reports below are allowed, while `"nexora-chat-v12,netlify,app/"` is blocked
by its hosting suffix and `"visit example com"` by its end-of-run `com`.

### 2026-12-03 false-positive sweep (GitHub #29, suggestion reports)

Users kept reporting that "everything is a link": sentence punctuation, ordinals
and numbers, slashes after a word, quoted app names and Portuguese `com` ("with")
all triggered the ban. The old window rules treated any 5+ character label before
`app`/`com` as host-shaped and used a trailing slash as a host signal for the
whole run, so ordinary prose matched:

| Allowed now | Why it used to block |
| :--- | :--- |
| `1st, it always says…` / `legally 15, it…` | comma run `digit + TLD word` returned true before the word-TLD check |
| `FAQ app/feature`, `learning app/site` | the `/` set `tailSlash` and signalled the whole run |
| `jogos online com amigos` | `online` + `com` looked like a domain because `com` sat mid-sentence |
| `"Announcements" app` / `"Forms" or "Quiz" app` | quotes made the gap "obf" and `app` is a TLD |
| `self-made app is great`, `2 player multiplayer (online) games` | hyphen/digit earlier in the run signalled every window |
| `emojis.it would`, `world.It is` | missing space after a full stop looked like `sent.it` |
| `do .mobi(Amazon), .epub(Kobo)` | a leading `.mobi` extension matched as a TLD |

Fixes, in both `js/link-guard.js` and the worker mirror:

*   A window must **end the run** unless it has a hosting suffix or `www`.
*   `STRONG_TLDS` is required for bare obfuscated/space runs; word-like TLDs
    (`app`, `dev`, `it`, `to`, …) never count without a signal.
*   Quotes are stripped from the gap before classifying it, so a quoted word is
    not an obfuscated separator.
*   `normalize()` inserts a space when a capital letter follows `.`/`!`/`?`
    ("sent.It" → "sent. It"), and the dotted check ignores word TLDs followed
    by more prose.
*   A first label shorter than 4 before a spaced `.tld` is treated as a file
    extension (`do .mobi`), not a domain.

`scripts/test-link-guard.js` carries every row above in `ALLOWED` and still
blocks `visit example com`, `my site is example,com`, `my-site,io`,
`build-42,io`, `netlify app`, `nexora-chat-v12,netlify,app/` and the dotted/IP/
protocol cases. Cache bust: `js/link-guard.js?v=6` on KindleChat,
Neighbourhood, Topics and Suggestions (2026-12-03).

### Trade-offs / known limits

*   Mentions of a hosting platform with a space (`"the netlify app"`) are
    blocked deliberately — it is the same string an evader posts.
*   A fully letter-spaced domain (`"n e x o r a . c o m"`) is not detected;
    it is hard to read and rare.
*   Space/comma-split domains that appear mid-sentence without a hosting
    suffix (`"go to example com now"`) are now allowed; only the end-of-run
    form blocks. This is the price of not rejecting `"jogos online com
    amigos"`.
*   `HOST_SUFFIXES`, `WORD_TLDS`, `STRONG_TLDS` and the TLD list are
    heuristics. When adding a platform or a TLD, add a case to
    `scripts/test-link-guard.js` first.

## Cache busting

`js/link-guard.js` is a shared versioned script: bump `?v=N` in **all three**
pages when it changes (see the cache-busting table in `AGENTS.md`). It is not
in `sw.js` `ASSETS_TO_CACHE` (same as `js/promo-ban.js`).
