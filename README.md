# LogStream 50K (Lite) — Zero-Jank Virtualized Terminal

A high-performance, zero-dependency virtualized log inspector built strictly with **Vanilla HTML5, CSS3, and ES6+ JavaScript**. No frameworks, icon packs, external fonts, or CDNs—open `index.html` directly in any modern browser.

![LogStream 50K Demo](./assets/demo.gif)

---

## Core Features

- **Hard-Capped Fixed-Pool Virtualization (`<= 60` DOM nodes):** Renders 50,000+ structured logs using a pre-allocated pool of exactly `60` reusable `.log-row` elements positioned via `transform: translateY(...)` with `will-change: transform` and `contain: layout style paint`.
- **Live Streaming & `requestAnimationFrame` Batching:** `generator.js` generates 50,000 initial structured entries (`{ id, timestamp, level, service, message, meta }`) and streams 25 new logs/second (batches of 5 every 200ms) flushed through a single `requestAnimationFrame` queue with **Pause / Resume** control.
- **Bounded Memory Option (`Cap 100K`):** Enabled by default; trims oldest logs in chunks past 105,000 back down to 100,000 while rebasing `filteredIndices`, `matchPositions`, selected drawer state, and unpinned scroll offsets.
- **Sticky Auto-Scroll vs. User Scroll Intent:** Distinguishes programmatic bottom-pinning from manual upward scrolling via `isProgrammaticScroll`, `expectedProgrammaticScrollTop`, and `isPinnedToBottom`, showing a floating **`↓ Jump to Latest`** button when unpinned.
- **Incremental Filtering & Keyword / Regex Search:** Toggleable `ALL`, `INFO`, `WARN`, `ERROR`, `DEBUG` pills backed by an integer `filteredIndices` index array (no duplicated log objects). Debounced (`120ms`) search supports plain keyword or **`Regex (.*)`** mode with safe `try/catch` inline error badges and zero-width match guards.
- **Match Navigation (`Match X / Y`):** Next/Previous match jumps straight into the exact virtualized scroll offset inside the *filtered* list and highlights the active row.
- **XSS-Safe Rendering:** Every log field—both in virtualized rows and in the Detail Drawer—renders strictly through `textContent` / `document.createTextNode`, wrapping highlighted matches in `<mark>` via `textContent`. No `innerHTML` anywhere.

---

## Advanced Features

1. **Click-to-Inspect Log Detail Drawer (`renderDetailDrawer()`, `app.js#L906-L940`):**
   - Clicking any `.log-row` opens a slide-over inspector (collapsing into a bottom sheet on narrow viewports) showing summary fields (`id`, `timestamp`, `level`, `service`, `traceId`, `host`/`region`), message, and formatted structured JSON—all rendered strictly via `textContent`.
   - Includes **Copy Raw Log** & **Copy as JSON** buttons with `Copied!` feedback (Clipboard API with safe fallback).
   - **Pin / Bookmark Log (`★`)** toggle (`toggleBookmark()`, `app.js#L1003`) highlights bookmarked rows across scrolling and filtering.
   - `↑` / `↓` steps to the previous/next filtered log line while the drawer is open (`openDetailByFilteredPos()`, `app.js#L942`), scrolling the row into view automatically; `Esc` closes the drawer cleanly without clearing active search.
2. **Multi-Facet Service Filter & Quick Presets (`matchesFacets()`, `app.js#L779`, `applyPreset()`, `app.js#L1036`):**
   - Dynamic **Service Filter** dropdown auto-populated from unique `service` names in the initial and streaming logs.
   - Applies **AND logic** across **Severity × Service × Bookmarked-Only × Search Query** while keeping incoming streaming evaluation `O(1)` per log inside `flushIncomingQueue()`.
   - One-click **Saved View Presets**: `Errors Only`, `Slow/Timeouts` (`WARN`/`ERROR` + regex `slow|timeout|504|503|lag`), and `Reset`.
3. **Live Filtered Export — JSONL / CSV (`serializeLogs()`, `app.js#L56-L92`, `exportFiltered()`, `app.js#L1092`):**
   - Streams the active `filteredIndices` slice into a downloadable `.jsonl` or RFC-4180 `.csv` file via `Blob` and a temporary object URL (revoked cleanly after download).
   - Displays the exact exported row count in an inline toast notification.
4. **Interactive Canvas Timeline Scrubber & Density Heatmap (`rebuildTimelineBuckets()`, `app.js#L477`, `scrubToBucket()`, `app.js#L676`):**
   - Replaces the static sparkline with a 60-bucket heatmap spanning the filtered log history (`INFO`/`DEBUG` base density, amber `WARN`, crimson `ERROR`) plus a live viewport scroll marker.
   - Hovering shows the bucket's timestamp range and exact `INFO / WARN / ERROR` counts in a crisp tooltip; clicking any bucket scrubs the virtual viewport directly to that slice.
   - Streaming ticks update the tail bucket in `O(1)` via `appendToTimelineTail()` (`app.js#L528`).

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `/` | Focus search box (and select text) |
| `Enter` | Jump to **Next Match** |
| `Shift+Enter` | Jump to **Previous Match** |
| `P` | **Pause / Resume** live stream (ignored inside inputs) |
| `B` | Toggle **Bookmarked-Only** view (ignored inside inputs) |
| `↑` / `↓` | Step previous / next filtered log line (while Detail Drawer is open) |
| `Esc` | Close Detail Drawer first, or clear active search |

---

## File Structure

- `index.html` — Semantic terminal dashboard, telemetry strip, severity/service/bookmark controls, presets, export bar, interactive timeline scrubber `<canvas>`, virtualized viewport (`#log-viewport` → `#log-spacer` → `#log-window`), slide-over Detail Drawer, toast notification, and floating `Jump to Latest` button.
- `styles.css` — Dark observability terminal theme (`#0d1117` charcoal canvas, hairline borders, fixed `28px` `.log-row` height, `will-change: transform`, `contain: layout style paint`, severity badges, drawer layout, timeline tooltip, and responsive breakpoints).
- `generator.js` — Fast server log generator producing 50,000 initial entries with structured metadata (`meta: { traceId, host, region, pid }`) and a `25/s` streaming controller (`start`, `pause`, `resume`, `stop`).
- `app.js` — Fixed-pool virtualizer, `requestAnimationFrame` batching, sticky auto-scroll state machine, multi-facet AND filtering, keyword/regex search & match navigator, Detail Drawer, bookmarks, JSONL/CSV export, interactive Canvas timeline scrubber, and XSS-safe rendering.

---

## Architecture Overview

### 1. Fixed-Pool DOM Virtualization & Math
Instead of mounting 50,000 rows or tearing down/recreating DOM nodes on scroll, `initNodePool()` (`app.js#L702-L765`) creates **exactly 60** `<div class="log-row">` elements once during startup. Each row owns pre-allocated `<span>` cells (`cell-line`, `cell-time`, `cell-level`, `cell-service`, `cell-message`) and a click handler bound to its current `boundFilteredPos`.

The spacer height gives the browser native scrollbar proportions:
```text
spacerHeight = filteredIndices.length × ROW_HEIGHT   (ROW_HEIGHT = 28px)
```
On each scroll, filter change, resize, or stream flush, `renderVirtualWindow()` (`app.js#L1143-L1230`) maps only the visible window onto those 60 recycled slots, hiding unused slots (`display: none`) rather than removing them.

### 2. Incremental Multi-Facet Filtering
`filteredIndices` stores integer indices into `allLogs`—never duplicating 50,000 log objects. When new logs arrive from the stream, `flushIncomingQueue()` (`app.js#L1396-L1454`) tests **only the new entries** against `matchesFacets(log)` (`Severity × Service × Bookmarked`, `app.js#L779`) and the compiled search matcher (`O(1)` per incoming log), appending matching indices to `filteredIndices`, updating `matchPositions`, and bumping the tail timeline bucket via `appendToTimelineTail()` (`app.js#L528`). Full linear rebuilds (`rebuildFilteredIndex()`, `app.js#L1233`) run only when filter facets or search criteria change.

---

## Required Technical Q&A

### Question 01
> *"Show me how you update `.log-row` elements on scroll. Are you reusing a fixed pool of nodes or re-rendering the visible slice, and how do you guarantee it never goes above 60 nodes even if I zoom out?"*

We **reuse a fixed pool of exactly 60 pre-allocated `.log-row` nodes**—we never tear down, append, or remove rows during scrolling:

1. **Pool constants** (`app.js#L4-L8`): `ROW_HEIGHT = 28`, `MAX_DOM_NODES = 60`, `OVERSCAN = 4`, and `MAX_VIEWPORT_ROWS = MAX_DOM_NODES - OVERSCAN * 2 - 1` (`51`, synced with CSS `--max-viewport-rows` so `.log-viewport` never exceeds `51` rows and never needs a 61st row or leaves a blank edge gap).
2. **One-time pre-allocation** (`initNodePool()`, `app.js#L702-L765`): Creates exactly `MAX_DOM_NODES` (`60`) `<div class="log-row">` elements with pre-built child `<span>` nodes inside `#log-window`. Every pooled element starts hidden (`display: none`).
3. **Hard zoom-out cap** (`renderVirtualWindow()`, `app.js#L1150-L1153`):
   ```js
   const visibleCount = Math.min(
     MAX_DOM_NODES,
     Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
   );
   ```
   Even on a tall screen or zoomed-out browser, `visibleCount` is strictly clamped to `60` and `.log-viewport` `max-height` is capped at `51` rows (`1428px`).
4. **Recycling & GPU positioning loop** (`app.js#L1168-L1188`):
   - Slots `>= activeCount` are hidden via `pooled.root.style.display = 'none'`.
   - Active slots are positioned via `pooled.root.style.transform = 'translateY(' + filteredPos * ROW_HEIGHT + 'px)'` (`app.js#L1187`).
   - Cell contents update strictly through `textContent` (or `appendHighlightedText()` at `app.js#L148-L219` using `createTextNode` + `<mark>` via `textContent`, with cached `globalRegex`) only when `boundLogId` or `boundMatcherKey` changes.
   - Result: `document.querySelectorAll('.log-row').length` is strictly `60` (`<= 60`) at all times—on load, scrolling, filtering, streaming, opening the Detail Drawer, and zooming out.

### Question 02
> *"While 25 new logs are coming in every second, how does your code know the difference between me scrolling up and your own auto-scroll? Also, how does 'Next Match' figure out the exact `scrollTop` when a level filter is turned on?"*

**1. Distinguishing programmatic auto-scroll from user upward scroll (`app.js#L15-L16`, `app.js#L338-L342`, `app.js#L798-L817`, `app.js#L1471-L1507`):**
- State flags track intent: `isPinnedToBottom = true`, `isProgrammaticScroll = false`, `expectedProgrammaticScrollTop = null`, and `lastScrollTop = 0` (`app.js#L338-L342`).
- Whenever streaming logs flush in `flushIncomingQueue()` (`app.js#L1396-L1454`) and `isPinnedToBottom` is `true`, `scrollToBottom(true)` delegates to `setScrollTopProgrammatic(nextTop)` (`app.js#L798-L817`), which sets `isProgrammaticScroll = true`, records `expectedProgrammaticScrollTop = clampedTop`, writes `viewport.scrollTop = clampedTop`, updates `lastScrollTop`, and clears both flags on the matching `scroll` event or the next animation frame.
- Inside `handleScroll()` (`app.js#L1471-L1507`):
  - Matching programmatic scrolls (`Math.abs(currentTop - expectedProgrammaticScrollTop) <= 2`) are consumed and ignored so trimming, filtering, and resizing never unpin.
  - Real user upward movement (`delta < -UNPIN_UPWARD_DELTA`, where `UNPIN_UPWARD_DELTA = 2` at `app.js#L15`) unpins immediately and shows `↓ Jump to Latest`.
  - Scrolling back down within one row of the bottom (`distanceFromBottom <= REPIN_BOTTOM_THRESHOLD`, where `REPIN_BOTTOM_THRESHOLD = ROW_HEIGHT` at `app.js#L16`) re-pins automatically.

**2. Computing exact `scrollTop` for "Next Match" with a level filter active (`app.js#L1571-L1612`):**
- `matchPositions` stores **positions inside `filteredIndices`**, *not* raw indices in `allLogs` (populated both during `rebuildFilteredIndex()` at `app.js#L1233` and incrementally inside `flushIncomingQueue()` at `app.js#L1396-L1454`).
- From initial cursor `-1`, **Next** (`+1`) jumps to the **first** match (`0`) and **Previous** (`-1`) jumps to the **last** match (`total - 1`). Subsequent presses wrap modulo `matchPositions.length`:
  ```js
  const filteredPos = matchPositions[currentMatchCursor]; // app.js#L1589
  const targetScrollTop = Math.max(
    0,
    filteredPos * ROW_HEIGHT - viewport.clientHeight / 2 + ROW_HEIGHT / 2
  ); // app.js#L1592-L1595
  ```
- Because `filteredPos` is the row's position in the *filtered* list (after applying Severity × Service × Bookmarked filters), multiplying by `ROW_HEIGHT` (`28`) lands directly on the exact filtered row centered vertically in the viewport. It then unpins auto-scroll (`setPinnedState(false)`), scrolls via `setScrollTopProgrammatic(targetScrollTop)`, and re-renders the virtual window and timeline marker with the target row highlighted (`.is-active-match`).

---

## Verification Summary

Verified after upgrading all files via syntax checks, static audit, and Node VM smoke tests against the actual `generator.js` and `app.js`:

- `node --check generator.js` and `node --check app.js` — passed with zero errors.
- Static audit — zero external URLs/CDNs/frameworks, zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`, `.log-row` present, `MAX_DOM_NODES = 60` verified.
- Node VM behavioral tests — confirmed:
  - 50,000 initial logs loaded with `renderedDomNodes = 60` and `visibleRowCount = 60` at zoomed-out `viewportHeight = 4000px`.
  - Multi-facet AND filter (`ERROR` × `pg-primary` × `"timeout"`) narrowed to `368` rows and `118` matches with exact `Next Match` offset math.
  - Detail Drawer kept `renderedDomNodes = 60`, rendered `<script>alert(1)</script><img src=x onerror=alert(2)>` purely via `textContent` (zero child elements), parsed structured JSON cleanly, supported bookmarking (`B` filter) and `↑`/`↓` stepping.
  - `Export Filtered` produced valid JSONL (`3,445` records) and valid CSV (`3,445` rows), revoked the temporary object URL, and displayed the toast count.
  - `Slow/Timeouts` and `Reset` presets worked cleanly; interactive 60-bucket timeline scrubber jumped bucket 20 → `filteredPos = 16667`, `scrollTop = 466676`.
  - Sticky auto-scroll, invalid regex error badge, and keyboard shortcuts (`P`, `B` ignored in inputs, `Esc` closes drawer without clearing search) all passed.
