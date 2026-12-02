# Pixel art: the Pixel editor, manifest sync and the KindleChat gallery

Read before changing `pixel.html` data loading, the gallery in `kindlechat.html`,
`kindlechat/art_index`, or their report/delete paths.

## Two different "my pixel art" stores

| Where users see it | Data | Owner |
| :--- | :--- | :--- |
| Pixel app → My Drawings | Firestore `users/{uid}/pixel_drawings/{id}` + `settings/pixel_manifest`; `localStorage.pixel_drawing_{id}` / `pixel_manifest` cache | `pixel.html` |
| KindleChat → Gallery | Social RTDB `kindlechat/messages/{id}` (full message) + `kindlechat/art_index/{id}` (thumbnail row) | moderation worker writes, `kindlechat.html` reads |

A report like "my old pixel arts are blank" can mean either store. Check which
surface the user means before changing code.

## Pixel editor: missing or blank grid (fixed 2026-12-03, GitHub #29)

**Symptom:** tapping an old drawing opened a completely white canvas; the
gallery thumbnail could still be visible.

**Cause:** `openDrawing()` fell back to `createGrid(size)` whenever
`loadDrawingData()` returned `null`, so a cache wipe, a failed `JSON.parse`, or
a Firestore read failure looked exactly like an erased drawing. The old loader
also trusted a blank local copy over the cloud copy, and manifest rows written
before `size` existed fell back to 32 (a 16×16 grid then drew in the top-left
corner of a 32×32 canvas).

**Fix in `pixel.html`:**

*   `parseStoredGrid()` accepts an array or the legacy JSON string, rejects
    anything that is not an array of row arrays, and `loadDrawingData()` only
    returns a non-blank local grid immediately. A blank/missing local grid
    triggers a Firestore read; a non-blank cloud grid wins and is re-cached.
    An intentionally erased drawing (both copies blank) still opens blank.
*   `openDrawing()` shows
    `pixel.status.load_failed` ("This drawing could not be loaded…") instead
    of a blank editor when there is no grid at all.
*   If the grid length is 16/32/64 but the manifest row has no `size`, the size
    is inferred and the row saved, so the old art renders at its real
    resolution.

Do not "fix" a blank drawing by recreating it: a blank grid is also a valid
empty drawing, and auto-saving a replacement would destroy the cloud copy.

## KindleChat gallery: a tap that does nothing (fixed 2026-12-03, GitHub #29)

**Symptom:** tapping an old art tile did nothing (or opened empty), so users
reported the art as blank.

**Cause:** `openGalleryItem()` only handled `msg.is_pixel_art && msg.pixel_art`
and `msg.is_flipnote`. A stale `art_index` row whose message was deleted, a text
message left in the index, or an older art message without `pixel_art` fell
through every branch silently. A missing thumbnail also emitted `<img src="">`.

**Fix in `kindlechat.html`:**

*   `openGalleryItem()` always settles: missing message → "no longer available",
    pixel art without `pixel_art` → use the `art_index` thumbnail, otherwise a
    clear "no longer available" modal; a read error shows the same message.
*   `galleryIndexEntry(msgId)` finds the thumbnail in `galleryState.items`.
*   `renderGalleryItem()` renders a visible `?` placeholder tile instead of an
    empty `<img>` when the index row has no thumbnail.
*   The worker remains the only writer of `art_index`; do not add client writes
    to fix a stale row. A stale row is display-only and is ignored/cleared by
    the normal cleanup paths.

## Regression checks

```bash
node scripts/test-chat-reply.js   # gallery/chat wiring smoke checks
node scripts/test-dm.js
node scripts/test-pixel-art-guard.js
node scripts/test-cleanup.js      # art_index/art pruning
```

The visual harness needs Firebase to render real data; for layout use
`scripts/shot-webkit.sh http://127.0.0.1:8991/main/pixel.html 800 1000`.
