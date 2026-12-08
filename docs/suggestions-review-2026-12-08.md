# Suggestions review — 2026-12-08

I read the live Suggestions board (primary RTDB `suggestions`): **807 records**, of
which **207 are still open** — 194 suggestions, 8 translation requests and 5
problem reports. Everything below is based on that snapshot; the records were
not modified at review time.

> **Later on 2026-12-08:** the owner marked the Guess Who and downvote records
> `done`, closed the two account reports, merged six duplicate clusters
> (combining their upvotes into the canonical record) and closed five
> non-suggestion rants. That leaves 183 open items; the appendix below is the
> original 207-item snapshot.

- **Fixed in this pass:** 2 (both problem reports).
- **Already shipped / stale:** 3 (mark done or reply).
- **Needs support:** 2 (the account reports that no code change can answer).
- **Policy / product decisions:** about 15.
- **Simple changes worth doing next:** 12, listed with files and effort.
- **The rest:** new games, apps and integrations (the bulk of the board), plus
  social and translation work that is not a quick fix. Every open item is in the
  appendix.

## Fixed in this pass

### 1. “Dots and Boxes not in Favorites” (`-P8CnVW1bDjCMb9lAAzF`)

**Cause:** All Applications groups same-named modes into a folder tile
(`folder_dotsandboxes` for 1P / 2P / Live). The folder’s star stored the folder
id, but the Favorites shelf resolved ids with `APPS.find(app => app.id === id)`.
Folder ids are not in `APPS`, so the favourite was saved (and synced to
Firestore) but silently dropped on render. This affected **every grouped game**:
Chess, Checkers, Connect 4, Uno, Yahtzee, Battleship, Guess Who and
Tic-Tac-Toe, not just Dots & Boxes.

**Fix:** `js/home.js` now has `resolveFavoriteApp(id)`, which falls back to
`getGroupedApps(APPS)` for `folder_*` ids. The shelf renders the folder tile
(clicking it still opens the mode chooser), and older saved folder ids work
without a migration. `index.html` bumps `js/home.js` to `?v=27`.

**Verified:** 800x1000 local WebKit render with
`window.toggleFavorite('folder_dotsandboxes')` — the Favorites shelf shows the
Dots & Boxes tile. Recorded in `docs/agent/visual-audit.md`.

### 2. “Block error / temp ban after editing a message” (`-P7zE8j-xcLhOckTFf39`)

**Cause:** the near-repeat rule compared *all* messages with a Jaccard token
overlap ≥ 0.5. A long paragraph with a few words changed still overlaps at
~0.7–0.8, so a user fixing a typo was told “You just sent that message”. Three
blocks in 10 minutes then triggered the 10-minute spam mute.

**Fix:** for two messages of 40+ characters, only an exact text match / identical
token set blocks. Real floods still match on their dominant word or letter
(`hello`, `aaaa…`, the 2026-11-24 anthem), and the long-duplicate ring still
catches repeated pastes. Exact copies within 5 minutes are unchanged. The stored
shape now carries its normalised length; old entries without it are treated as
short and age out of the 10-minute window.

**Files:** `workers/rekindle-moderate/worker.js`,
`js/spam-guard.js` (`?v=3` in `kindlechat.html`),
`scripts/test-chat-spam.js` (new regression case: four edited long messages pass,
the exact copy is still blocked). Documented in `docs/agent/kindlechat.md`.

> The worker half needs a worker deploy before it is live; the client half ships
> with Pages. I did not deploy or push anything.

## The five open problem reports

| Report | Verdict |
| :--- | :--- |
| **Dots & Boxes not in Favorites** | **Fixed** in this pass. Reply: favourites saved from a grouped tile now show on the Favorites shelf. |
| **Block error / temp ban** | **Fixed** in this pass. Reply: editing a long message no longer counts as a repeat; exact repeats are still blocked. |
| **Guess Who half a face / no expand** | **Face crop already fixed** by `9766db4`, `b1e309a` and `f9e7d9e` (2026-12-03/04): full head crops plus a cache-busted asset. No expand button was added. Mark done if the current build looks right; otherwise add a fullscreen toggle as a separate request. |
| **I still can’t chat** | Not reproducible from the record. The Dec 3 build now distinguishes a region moderation block from a transport outage, and a cleared session no longer crashes into “chat unavailable” (`kindlechat.html`, worker `moderation_region_blocked`). The reporter tried alts, which points at region/network, not the account. Ask for country + device + whether `beta.rekindle.ink` / `lite.rekindle.ink` works. A real fix needs a moderation fallback for blocked regions — a policy decision, not a quick patch. |
| **No log in (hacked account)** | Not a code bug. Direct them to **Log In → Forgot password** (the recovery flow is implemented in `settings.html` / `index.html`), and to support if the recovery email is also lost. Do not reset an account from a public suggestion. |

## Already shipped — mark done or reply

| Item | Status |
| :--- | :--- |
| **Add downvote feature** (`-OyXzoRly7Cq13q6WlsO`, 7v) | Downvotes shipped on 2026-12-03 (`suggestions.html` has upvote/downvote counts and mutual exclusion). The requested rate-limit/cooldown was not added. Mark done, or keep open only for the cooldown. |
| **I can’t find my friend / add search user** (`-P-SMmN0Ld_Lrn77QCPH`, 4v) | KindleChat’s DM **Find User** shipped 2026-12-03. The friend system and profile search are still missing; treat this as partially done and narrow it to “friends”. |
| **Guess Who problem** (`-P7wFgxIEdq67zQS9GKU`) | Fixed by the head-crop commits above; only the expand-window ask remains. |

## Simple changes worth doing next

These are the cheapest, highest-signal items — each is a contained change in one
or two files.

| # | Change | Source item(s) | Files | Effort |
| :-- | :--- | :--- | :--- | :--- |
| 1 | **Sketchpad eraser** — add an `eraser` tool (white, 12–16px) and a third toolbar button. | “add an eraser on sketch pad” (10v) | `napkin.html` (`TOOLS`, toolbar, `setTool`) | 30 min |
| 2 | **Sketchpad download** — a Save button that downloads the canvas as PNG (`toDataURL`, anchor `download`). Pair it with #1. | “sketch save option” (6v) | `napkin.html` | 30 min |
| 3 | **Tic-Tac-Toe medium** — add a `medium` level: 30% random move, otherwise the existing minimax. Add one button; easy/hard unchanged. | “Tic Tac Toe levels” (5v) | `tictactoe.html` (`difficulty`, `computerMove`) | 30 min |
| 4 | **Magic 8-Ball mode** — add a “Magic 8-Ball” preset to Decider with a short answer list; no new app. | “PLS ADD MAGIC 8 BALL” (5v) | `decide.html` | 30 min |
| 5 | **Reply-context setting** — Always / Default / Never; `shouldShowReplyContext()` already has the distance rule, so this is a stored preference plus one early return. | “Add a setting for replies” (2v) | `kindlechat.html`, Settings storage | 2 h |
| 6 | **Show topic authors** — the topic card already stores `authorId`; render `authorName` (with the existing profile link) unless the board deliberately stays anonymous. **Needs a privacy decision first.** | “show who posts topics” (4v) | `topics.html` | 1 h |
| 7 | **Upvotes and comments on Pixel / Sketch gallery** — reuse the Suggestions vote pattern and the existing gallery manifest; needs a review of the gallery data model. | “upvotes for pixel and sketch” (7v), “comment on images” (4v) | `pixel.html`, gallery data/rules | 3–4 h |
| 8 | **Game emojis for live games** — add a small set of game badges to `emojis.js`; if they are ASCII art, add the exact strings to `ASCII_EMOJI_ARTS` in the moderation worker. | “Game Emojis for kindlechat” (4v) | `emojis.js`, worker | 1 h |
| 9 | **Match-ID bubble in chat** — replace a pasted live-game ID with a “Join <host> in <game>” bubble. This bypasses link blocking, so it needs a worker-side allowlist for the game link, not a client-only filter. | “sending the match id into chat” (5v) | `kindlechat.html`, moderation worker | 2–3 h |
| 10 | **Pixel grid resize (16x16 → 32x32)** — copy the current grid into a larger board, nearest-neighbour, and keep the existing templates. | “changing pixel drawing sizes” (2v) | `pixel.html` | 1–2 h |
| 11 | **F1 results in Scores** — add Formula 1 to the Scores config; the app already reads league feeds, but F1 needs a different data source (Ergast successor / Jolpica). | “f1 scores/race results” (7v) | `scores.html`, scores API | Half day |
| 12 | **Bug-report prompts** — in the new-problem form, ask for device, country and whether beta/lite works. This is the missing information in both unresolved problem reports. | meta | `suggestions.html` | 30 min |

### Quick wins in the Suggestions app itself

- **Mark the stale records done** (downvotes, Guess Who) so the board reflects
  reality. `admin/mark_shipped_suggestions.js` already supports title-checked
  `--apply`.
- **Consolidate duplicates** (see the next section) and close the non-suggestion
  posts (Dev Appreciation, the “STOP BEING SO DEMANDING” rant, the Cookies
  incident). They are 22v / 14v / 9v of noise at the top of the board and make
  the real requests harder to find.
- **Add a “similar suggestions” hint** to the compose modal (the current hint
  already says “search first and upvote an existing idea”, but it is easy to
  miss). A simple filter of existing titles by shared words would be enough.

## Policy / product decisions (not code)

These should be answered once, pinned, and then the individual records closed:

- **Free DMs / free messages / ReKindle+ free / make Pinterest free** — pricing
  and moderation-cost decisions. The board has four separate threads asking for
  the same thing; answer once.
- **Remove Topics, add trusted moderators, ban by vote, report users not just
  messages** — moderation policy. The shipped model is owner-only automod plus
  reports (see `docs/agent/moderation-reports.md`); changing it is a design
  change, not a switch.
- **Topic age limit for newbies, hide messages by join date** — can be abused
  and needs a rule for legitimate new users.
- **Shipping / e-dating rule** — a community-rules change; write it in the
  social rules and enforce it in the worker, not per-post.
- **Flagged words** — the client `bad_words.js` only censors obvious profanity;
  the “evil / die / skilled” false positives come from the OpenAI moderation
  pass (and sometimes a link false positive). Removing moderation is not safe;
  the realistic improvement is a clearer rejection reason and a client-side
  highlight for the local bad-word list. The current worker already returns a
  region-specific error instead of “chat unavailable”.

## Translations

Eight open translation requests, largely the same two themes:

- **Portuguese / Brazilian chat** is the clear priority: three posts, 10v + 8v +
  7v. The translator already exists but is rate-limited by MyMemory; raising the
  limit or adding a second provider is the real fix, and it is an integration
  decision.
- **New locales**: Kurdish Sorani, Tagalog, Spanish for games, Japanese romaji.
  These are not one-line fixes — each needs a locale file, the `SHIPPED` list,
  and native review (see `docs/agent/i18n.md`). Tagalog (`tl`) and Spanish (`es`)
  already have locale registries; check coverage before starting a new language.

## Themes for everything else

Approximate split of the 207 open items:

- **New games / game variants (~90)** — the largest group by far. Top requests:
  Fencing (78v), Murder Mystery (75v), Pokémon/Sonic (45v), Doodle Jump (38v),
  Infinite Craft (38v), Werewolf (29v), Zelda (26v), Among Us (24v), Tower
  Defence (23v). Most are full builds; the only cheap ones are variants of
  existing games (Uno, Crossy Road, Tic-Tac-Toe). Do not treat the vote count alone
  as priority — copyright, asset size and e-ink input make most of these
  expensive.
- **New apps / integrations (~30)** — Fandom, Webtoon, Wattpad, lyrics/music,
  Canva/slides, Goodreads/Letterboxd, Anki, period tracker, F1/NCAA. Each is a
  separate integration or a new app; none is a “simple fix”.
- **Social (~25)** — friends, group chats, notifications, profile posts,
  Neighbours search, chat commands, message deletion, blocking. These share a
  data-model and moderation surface; batch them into one “social 2.0” pass
  instead of shipping them one by one.
- **Drawing (~13)** — layers, colours/gradients, postable sketches, comments and
  upvotes, bigger canvas. Eraser, save and grid resize are the cheap subset.
- **Platform (~15)** — app store / custom apps / SDK, real browser, 7.css themes,
  AI updates, feature editing, offline apps. Mostly large.
- **Policy / pricing (~15)** — see above.
- **Translation (8)** and **support (5)** — see above.

## Appendix — every open item

All 207 open records, highest vote first. This is the full board as of
2026-12-08; `Type` is the record’s own type, not my classification.

| # | Votes | Type | Posted | Item |
| ---: | ---: | :--- | :--- | :--- |
| 1 | 78 | suggestion | 2026-07-10 | Fencing/multiplayer sports games |
| 2 | 75 | suggestion | 2026-07-09 | Add Murder Mystery Game |
| 3 | 45 | suggestion | 2026-07-26 | add pokemon and sonic games |
| 4 | 44 | suggestion | 2026-06-29 | Add fandom as it's now broken on kindle. |
| 5 | 38 | suggestion | 2026-07-24 | add infinite Craft |
| 6 | 38 | suggestion | 2026-07-16 | Doodle Jump |
| 7 | 38 | suggestion | 2026-07-24 | Save Rekindle Users |
| 8 | 29 | suggestion | 2026-07-24 | Add werewolf |
| 9 | 29 | suggestion | 2026-11-20 | On Christmas Everyone gets a Day of Free Plus |
| 10 | 28 | suggestion | 2026-07-16 | COLOR BY NUMBER |
| 11 | 28 | suggestion | 2026-11-21 | Make messages free for all. |
| 12 | 26 | suggestion | 2026-07-31 | add zeld games |
| 13 | 26 | suggestion | 2026-09-07 | Ok hear me out MEMES |
| 14 | 25 | suggestion | 2026-07-10 | Add lyric and transcript app |
| 15 | 25 | suggestion | 2026-07-05 | different types of uno trust me bro |
| 16 | 24 | suggestion | 2026-06-23 | Add a live/multiplayer/2player/botvyou fight game |
| 17 | 24 | suggestion | 2026-08-26 | ADD AMONG US PLZZZ |
| 18 | 24 | suggestion | 2026-09-10 | Could You Add Neal.Fun |
| 19 | 23 | suggestion | 2026-09-20 | add a freinds featre where if you add someone through their profile and they do it to you |
| 20 | 23 | suggestion | 2026-07-22 | TOWER DEFENCE GAMEE |
| 21 | 22 | suggestion | 2026-08-08 | A one way pictionary with a bot |
| 22 | 22 | suggestion | 2026-08-22 | Add a period tracker |
| 23 | 22 | suggestion | 2026-06-23 | add layers to sketchpad! |
| 24 | 22 | suggestion | 2026-10-28 | Dev Appreciation |
| 25 | 20 | suggestion | 2026-10-21 | KindleTube |
| 26 | 18 | suggestion | 2026-09-20 | Friends |
| 27 | 18 | suggestion | 2026-07-24 | Some Sort Of Horror Game |
| 28 | 17 | suggestion | 2026-07-19 | add something similar to canva or google slides |
| 29 | 17 | suggestion | 2026-10-12 | BEFORE SUGGESTING: |
| 30 | 17 | suggestion | 2026-08-15 | Merge |
| 31 | 17 | suggestion | 2026-07-31 | minecraft 2 d |
| 32 | 17 | suggestion | 2026-11-03 | what beats rock |
| 33 | 15 | suggestion | 2026-07-26 | ADD WEBTOON (pretty please with a buncha cherries on top) |
| 34 | 14 | suggestion | 2026-10-30 | 20 Questions |
| 35 | 14 | suggestion | 2026-07-09 | add pvp games under multiplayer games |
| 36 | 14 | suggestion | 2026-11-07 | krillion PLEASEEEEE |
| 37 | 14 | suggestion | 2026-08-01 | STOP BEING SO DEMANDING OF UKIYO!!! |
| 38 | 13 | suggestion | 2026-07-25 | Add ability to kick someone out in Pictionary |
| 39 | 13 | suggestion | 2026-08-23 | apps |
| 40 | 13 | suggestion | 2026-07-27 | flappy bird |
| 41 | 13 | suggestion | 2026-07-10 | periodic table of elements |
| 42 | 12 | suggestion | 2026-06-20 | game |
| 43 | 12 | suggestion | 2026-08-30 | monopoly |
| 44 | 11 | suggestion | 2026-07-26 | add a who beats who game |
| 45 | 10 | suggestion | 2026-08-15 | add an eraser on sketch pad |
| 46 | 10 | suggestion | 2026-07-10 | Add strategy game |
| 47 | 10 | suggestion | 2026-11-29 | being able to see each other posts |
| 48 | 10 | suggestion | 2026-11-03 | catch the apples |
| 49 | 10 | suggestion | 2026-11-27 | Free PRIVATE Group Chats / Free DMs |
| 50 | 10 | suggestion | 2026-07-29 | GROUP CHATS |
| 51 | 10 | suggestion | 2026-07-21 | More Flipbook ideas!! :D *anime wow* |
| 52 | 10 | suggestion | 2026-08-02 | topic limitation for newbies |
| 53 | 9 | suggestion | 2026-11-08 | Anybody ho sees this must up vote it because Cookies had an incident. |
| 54 | 9 | suggestion | 2026-07-29 | choose your own adventure game |
| 55 | 9 | suggestion | 2026-11-05 | Jokes |
| 56 | 9 | suggestion | 2026-08-02 | Live streaming and recording on games |
| 57 | 9 | suggestion | 2026-08-15 | make it so you can kick someone from main chat via vote |
| 58 | 9 | suggestion | 2026-08-15 | make pintrest free |
| 59 | 9 | suggestion | 2026-09-06 | Paper Minecraft |
| 60 | 9 | suggestion | 2026-07-25 | Stardew valley |
| 61 | 9 | translation | 2026-07-15 | translator |
| 62 | 9 | suggestion | 2026-07-30 | We Should Be Able To Have Spaces In Our Names |
| 63 | 8 | suggestion | 2026-07-09 | Add worldle and globle |
| 64 | 8 | suggestion | 2026-11-25 | can i help u ukiyo |
| 65 | 8 | suggestion | 2026-10-19 | Import |
| 66 | 8 | suggestion | 2026-08-14 | make rekindle+ not a thing |
| 67 | 8 | translation | 2026-10-21 | precisamos de chat com mais brasileiros |
| 68 | 8 | suggestion | 2026-07-24 | Werewolf |
| 69 | 7 | suggestion | 2026-07-27 | Add downvote feature |
| 70 | 7 | suggestion | 2026-07-23 | Add Small working on kindle shooting gamd |
| 71 | 7 | translation | 2026-07-31 | adicione português |
| 72 | 7 | suggestion | 2026-08-17 | Conways Game Of Life |
| 73 | 7 | suggestion | 2026-06-28 | f1 scores/ race results!! |
| 74 | 7 | suggestion | 2026-08-14 | make browser a real one not a text finder on websites |
| 75 | 7 | suggestion | 2026-09-21 | Sheet Music |
| 76 | 7 | suggestion | 2026-08-10 | upvotes for pixel and sketch |
| 77 | 6 | suggestion | 2026-08-23 | add emberkeep or something like that |
| 78 | 6 | suggestion | 2026-09-20 | Add friends. |
| 79 | 6 | suggestion | 2026-08-15 | add toca boca pls |
| 80 | 6 | suggestion | 2026-07-31 | adding a flagged words indicator |
| 81 | 6 | suggestion | 2026-10-21 | App Store |
| 82 | 6 | suggestion | 2026-07-21 | banning option |
| 83 | 6 | suggestion | 2026-06-29 | Chip's Challenge |
| 84 | 6 | suggestion | 2026-11-24 | lyrics app |
| 85 | 6 | suggestion | 2026-11-25 | Neighbours |
| 86 | 6 | suggestion | 2026-07-23 | new game flicker |
| 87 | 6 | suggestion | 2026-10-06 | Old nintendo games (in color) |
| 88 | 6 | suggestion | 2026-11-21 | RECOVERY EMAIL |
| 89 | 6 | suggestion | 2026-12-03 | remove topics |
| 90 | 6 | suggestion | 2026-07-15 | sketch save option |
| 91 | 5 | suggestion | 2026-10-02 | Add A game were yiu build your own city peice buy peice!!!! |
| 92 | 5 | suggestion | 2026-07-26 | add color support for the website |
| 93 | 5 | suggestion | 2026-09-24 | Allow people to publish their own books/comics |
| 94 | 5 | suggestion | 2026-08-14 | app store! |
| 95 | 5 | suggestion | 2026-07-30 | Awwww dang it |
| 96 | 5 | suggestion | 2026-08-14 | chat in a live game |
| 97 | 5 | suggestion | 2026-07-31 | Contact people outside of rekindle |
| 98 | 5 | suggestion | 2026-07-26 | game maker |
| 99 | 5 | suggestion | 2026-07-25 | Memory game |
| 100 | 5 | suggestion | 2026-10-16 | Please add a option to modifi the featureds |
| 101 | 5 | suggestion | 2026-08-05 | PLS ADD MAGIC 8 BALL |
| 102 | 5 | suggestion | 2026-08-14 | QUIZZES |
| 103 | 5 | suggestion | 2026-11-21 | Real music!! |
| 104 | 5 | suggestion | 2026-08-02 | sending the match id into chat |
| 105 | 5 | suggestion | 2026-11-21 | Texting app |
| 106 | 5 | suggestion | 2026-07-30 | Tic Tac Toe levels |
| 107 | 4 | suggestion | 2026-09-28 | Add a report user function not only report message |
| 108 | 4 | suggestion | 2026-07-21 | Add Goodreads or storygraph |
| 109 | 4 | suggestion | 2026-08-10 | Add option to comment on images |
| 110 | 4 | suggestion | 2026-09-14 | an Sdk. |
| 111 | 4 | suggestion | 2026-08-12 | Game Emojis for kindlechat |
| 112 | 4 | suggestion | 2026-08-14 | geomatry dash/cube dash is to easy (for kindle) make it harder |
| 113 | 4 | suggestion | 2026-08-20 | i cant find my friend normally |
| 114 | 4 | suggestion | 2026-08-15 | little things you could add thaa ppl want badly |
| 115 | 4 | suggestion | 2026-07-28 | lucky roller |
| 116 | 4 | suggestion | 2026-11-19 | lyrics |
| 117 | 4 | suggestion | 2026-08-14 | make brick braker or thats it called |
| 118 | 4 | suggestion | 2026-07-08 | Pictionary Moderation |
| 119 | 4 | suggestion | 2026-07-31 | pls add a car game |
| 120 | 4 | suggestion | 2026-06-23 | scores |
| 121 | 4 | suggestion | 2026-11-30 | show who posts topics |
| 122 | 4 | suggestion | 2026-10-26 | Ukiyo |
| 123 | 4 | suggestion | 2026-08-12 | Uno Variants |
| 124 | 4 | suggestion | 2026-08-03 | Update the ai |
| 125 | 4 | suggestion | 2026-08-15 | you forgot in crossy roads |
| 126 | 3 | suggestion | 2026-10-27 | A few more journal features |
| 127 | 3 | suggestion | 2026-08-15 | Add Dune Drifter |
| 128 | 3 | suggestion | 2026-08-14 | add minecraft and youtube |
| 129 | 3 | suggestion | 2026-08-25 | add monopoly as a game |
| 130 | 3 | suggestion | 2026-08-29 | Add pvp games like rivals |
| 131 | 3 | suggestion | 2026-07-19 | Add sports games |
| 132 | 3 | suggestion | 2026-10-29 | Add support for 7.css, xp.css, and 95.css |
| 133 | 3 | suggestion | 2026-07-24 | Comme un telephone |
| 134 | 3 | suggestion | 2026-08-04 | dont do the rate limit exeeded thing |
| 135 | 3 | suggestion | 2026-08-10 | Folders |
| 136 | 3 | suggestion | 2026-11-30 | FREE DMS |
| 137 | 3 | suggestion | 2026-08-07 | Give answers |
| 138 | 3 | suggestion | 2026-11-05 | Hints! |
| 139 | 3 | problem | 2026-11-25 | i still cant chat |
| 140 | 3 | suggestion | 2026-08-01 | Navgation bar |
| 141 | 3 | suggestion | 2026-08-23 | New feature yay |
| 142 | 3 | suggestion | 2026-07-28 | nonograms |
| 143 | 3 | suggestion | 2026-10-27 | notificationnsss |
| 144 | 3 | suggestion | 2026-11-11 | postable sketchpad drawings |
| 145 | 3 | suggestion | 2026-10-07 | shipping and edating rule? |
| 146 | 3 | suggestion | 2026-10-25 | ukiyo read pls |
| 147 | 2 | suggestion | 2026-12-05 | Add a setting for replies |
| 148 | 2 | suggestion | 2026-08-16 | Add Dune Dash PLEEEEASE |
| 149 | 2 | suggestion | 2026-09-07 | add modding capability/custom apps /comunity apps |
| 150 | 2 | suggestion | 2026-10-15 | Add Murdokus |
| 151 | 2 | suggestion | 2026-07-26 | adicionar mais jogos online |
| 152 | 2 | suggestion | 2026-11-01 | Can you give us guidelines |
| 153 | 2 | suggestion | 2026-10-29 | car games |
| 154 | 2 | suggestion | 2026-10-26 | card games |
| 155 | 2 | translation | 2026-11-13 | Discord |
| 156 | 2 | suggestion | 2026-07-27 | DISLIKIN PROBLEM |
| 157 | 2 | suggestion | 2026-11-10 | elemental powers tycoon |
| 158 | 2 | suggestion | 2026-08-16 | endless games like in roblox |
| 159 | 2 | suggestion | 2026-10-22 | Escorial |
| 160 | 2 | translation | 2026-12-01 | espñol qu |
| 161 | 2 | suggestion | 2026-08-01 | make modding/custom apps |
| 162 | 2 | suggestion | 2026-07-28 | month helper |
| 163 | 2 | suggestion | 2026-09-27 | pouvoir crée le prochain iphone |
| 164 | 2 | suggestion | 2026-08-14 | the top comment is what this is |
| 165 | 2 | suggestion | 2026-08-11 | WATTPAD |
| 166 | 1 | suggestion | 2026-12-07 | Add a Domino game |
| 167 | 1 | suggestion | 2026-08-24 | ADD CELL MACHINE PLZZZ |
| 168 | 1 | suggestion | 2026-08-05 | Add something to help you sleeppppp |
| 169 | 1 | suggestion | 2026-07-31 | Anki flashcard |
| 170 | 1 | suggestion | 2026-12-04 | Become the cleaner you once were |
| 171 | 1 | problem | 2026-12-04 | block error |
| 172 | 1 | suggestion | 2026-11-08 | fall guys |
| 173 | 1 | suggestion | 2026-09-09 | Fix langauges |
| 174 | 1 | suggestion | 2026-07-26 | K pop e Harry potter |
| 175 | 1 | suggestion | 2026-09-17 | kindlechat chat commands |
| 176 | 1 | translation | 2026-11-23 | Language request: kurdish sorani |
| 177 | 1 | suggestion | 2026-08-27 | Letterboxd Watchlist Integration |
| 178 | 1 | suggestion | 2026-07-30 | Maaari mo bang idagdag ang Tagalog sa mga wika at translator po? |
| 179 | 1 | suggestion | 2026-08-01 | new gamez |
| 180 | 1 | suggestion | 2026-09-24 | New live game idea |
| 181 | 1 | problem | 2026-12-04 | no log in |
| 182 | 1 | suggestion | 2026-11-17 | Offline journal, calendar, tasks, books, food log and notes |
| 183 | 1 | suggestion | 2026-11-20 | pixel dash |
| 184 | 1 | suggestion | 2026-11-27 | Please Make It So In Solitare You Can Set A % Chance Or just Have Us Pick To Have A Winning Hand |
| 185 | 1 | suggestion | 2026-11-12 | pouvoir choisir si on veut metrre kindle chat en msn messager ou windows live mesager |
| 186 | 1 | translation | 2026-12-05 | precisamos de mais brasileiros no chat!!!!! |
| 187 | 1 | suggestion | 2026-11-20 | que alla un cuadernoode tares para toddas las etaps del colegio |
| 188 | 0 | suggestion | 2026-08-14 | add a poop generator game |
| 189 | 0 | suggestion | 2026-12-07 | Add Chess to Scores |
| 190 | 0 | suggestion | 2026-12-06 | Add SMS or RCS |
| 191 | 0 | suggestion | 2026-08-26 | Add Weverse if possible |
| 192 | 0 | suggestion | 2026-11-21 | Canva!!! |
| 193 | 0 | suggestion | 2026-11-12 | Canvas for school |
| 194 | 0 | suggestion | 2026-12-05 | changing pixel drawing sizes |
| 195 | 0 | suggestion | 2026-11-17 | Creator system. |
| 196 | 0 | suggestion | 2026-11-28 | dogs |
| 197 | 0 | problem | 2026-12-07 | Dots and Boxes not in Favorites |
| 198 | 0 | suggestion | 2026-11-26 | game idea |
| 199 | 0 | suggestion | 2026-08-07 | Give answers |
| 200 | 0 | problem | 2026-12-03 | guess who problem |
| 201 | 0 | suggestion | 2026-10-04 | Hyperlinked Planner |
| 202 | 0 | suggestion | 2026-09-13 | legends city |
| 203 | 0 | suggestion | 2026-11-12 | mahjong solitaire |
| 204 | 0 | suggestion | 2026-11-22 | mods |
| 205 | 0 | suggestion | 2026-07-31 | multi player games |
| 206 | 0 | suggestion | 2026-12-06 | Quick question |
| 207 | 0 | translation | 2026-12-04 | SUS AND CRINGE TRANSLATION |
