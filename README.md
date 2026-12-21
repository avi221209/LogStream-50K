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

1. **Click-to-Inspect Log Detail Drawer (`renderDetailDrawer()`, `app.js#L871-L905`):**
   - Clicking any `.log-row` opens a slide-over inspector (collapsing into a bottom sheet on narrow viewports) showing summary fields (`id`, `timestamp`, `level`, `service`, `traceId`, `host`/`region`), message, and formatted structured JSON—all rendered strictly via `textContent`.
   - Includes **Copy Raw Log** & **Copy as JSON** buttons with `Copied!` feedback (Clipboard API with safe fallback).
   - **Pin / Bookmark Log (`★`)** toggle (`toggleBookmark()`, `app.js#L968`) highlights bookmarked rows across scrolling and filtering.
   - `↑` / `↓` steps to the previous/next filtered log line while the drawer is open (`openDetailByFilteredPos()`, `app.js#L907`), scrolling the row into view automatically; `Esc` closes the drawer cleanly without clearing active search.
2. **Multi-Facet Service Filter & Quick Presets (`matchesFacets()`, `app.js#L744`, `applyPreset()`, `app.js#L1001`):**
   - Dynamic **Service Filter** dropdown auto-populated from unique `service` names in the initial and streaming logs.
   - Applies **AND logic** across **Severity × Service × Bookmarked-Only × Search Query** while keeping incoming streaming evaluation `O(1)` per log inside `flushIncomingQueue()`.
   - One-click **Saved View Presets**: `Errors Only`, `Slow/Timeouts` (`WARN`/`ERROR` + regex `slow|timeout|504|503|lag`), and `Reset`.
3. **Live Filtered Export — JSONL / CSV (`serializeLogs()`, `app.js#L53-L89`, `exportFiltered()`, `app.js#L1057`):**
   - Streams the active `filteredIndices` slice into a downloadable `.jsonl` or RFC-4180 `.csv` file via `Blob` and a temporary object URL (revoked cleanly after download).
   - Displays the exact exported row count in an inline toast notification.
4. **Interactive Canvas Timeline Scrubber & Density Heatmap (`rebuildTimelineBuckets()`, `app.js#L460`, `scrubToBucket()`, `app.js#L649`):**
   - Replaces the static sparkline with a 60-bucket heatmap spanning the filtered log history (`INFO`/`DEBUG` base density, amber `WARN`, crimson `ERROR`) plus a live viewport scroll marker.
   - Hovering shows the bucket's timestamp range and exact `INFO / WARN / ERROR` counts in a crisp tooltip; clicking any bucket scrubs the virtual viewport directly to that slice.
   - Streaming ticks update the tail bucket in `O(1)` via `appendToTimelineTail()` (`app.js#L511`).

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
Instead of mounting 50,000 rows or tearing down/recreating DOM nodes on scroll, `initNodePool()` (`app.js#L671-L730`) creates **exactly 60** `<div class="log-row">` elements once during startup. Each row owns pre-allocated `<span>` cells (`cell-line`, `cell-time`, `cell-level`, `cell-service`, `cell-message`) and a click handler bound to its current `boundFilteredPos`.

The spacer height gives the browser native scrollbar proportions:
```text
spacerHeight = filteredIndices.length × ROW_HEIGHT   (ROW_HEIGHT = 28px)
```
On each scroll, filter change, resize, or stream flush, `renderVirtualWindow()` (`app.js#L1108-L1197`) maps only the visible window onto those 60 recycled slots, hiding unused slots (`display: none`) rather than removing them.

### 2. Incremental Multi-Facet Filtering
`filteredIndices` stores integer indices into `allLogs`—never duplicating 50,000 log objects. When new logs arrive from the stream, `flushIncomingQueue()` (`app.js#L1327-L1378`) tests **only the new entries** against `matchesFacets(log)` (`Severity × Service × Bookmarked`, `app.js#L744`) and the compiled search matcher (`O(1)` per incoming log), appending matching indices to `filteredIndices`, updating `matchPositions`, and bumping the tail timeline bucket via `appendToTimelineTail()` (`app.js#L511`). Full linear rebuilds (`rebuildFilteredIndex()`, `app.js#L1200`) run only when filter facets or search criteria change.

---

## Required Technical Q&A

### Question 01
> *"Show me how you update `.log-row` elements on scroll. Are you reusing a fixed pool of nodes or re-rendering the visible slice, and how do you guarantee it never goes above 60 nodes even if I zoom out?"*

We **reuse a fixed pool of exactly 60 pre-allocated `.log-row` nodes**—we never tear down, append, or remove rows during scrolling:

1. **Pool constants** (`app.js#L4-L5`): `ROW_HEIGHT = 28` (matching `.log-row { height: 28px; }` in `styles.css`) and `MAX_DOM_NODES = 60`.
2. **One-time pre-allocation** (`initNodePool()`, `app.js#L671-L730`): Creates exactly `MAX_DOM_NODES` (`60`) `<div class="log-row">` elements with pre-built child `<span>` nodes inside `#log-window`. Every pooled element starts hidden (`display: none`).
3. **Hard zoom-out cap** (`renderVirtualWindow()`, `app.js#L1115-L1118`):
   ```js
   const visibleCount = Math.min(
     MAX_DOM_NODES,
     Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
   );
   ```
   Even if the browser is zoomed out to 25% on a 4K display (e.g., `viewportHeight = 4000px`, where `Math.ceil(4000 / 28) + 8 = 151`), `visibleCount` is strictly clamped to `60`.
4. **Recycling & GPU positioning loop** (`app.js#L1130-L1150`):
   - Slots `>= activeCount` are hidden via `pooled.root.style.display = 'none'` (`app.js#L1133`, `app.js#L1143`).
   - Active slots are positioned via `pooled.root.style.transform = 'translateY(' + filteredPos * ROW_HEIGHT + 'px)'` (`app.js#L1150`).
   - Cell contents update strictly through `textContent` (or `appendHighlightedText()` at `app.js#L142-L212` using `createTextNode` + `<mark>` via `textContent`).
   - Result: `document.querySelectorAll('.log-row').length` is strictly `60` (`<= 60`) at all times—on load, scrolling, filtering, streaming, opening the Detail Drawer, and zooming out.

### Question 02
> *"While 25 new logs are coming in every second, how does your code know the difference between me scrolling up and your own auto-scroll? Also, how does 'Next Match' figure out the exact `scrollTop` when a level filter is turned on?"*

**1. Distinguishing programmatic auto-scroll from user upward scroll (`app.js#L13`, `app.js#L331-L334`, `app.js#L763-L780`, `app.js#L1395-L1422`):**
- State flags track intent: `isPinnedToBottom = true`, `isProgrammaticScroll = false`, and `expectedProgrammaticScrollTop = null` (`app.js#L331-L334`).
- Whenever streaming logs flush in `flushIncomingQueue()` (`app.js#L1327-L1378`) and `isPinnedToBottom` is `true`, `scrollToBottom(true)` delegates to `setScrollTopProgrammatic(nextTop)` (`app.js#L763-L780`), which:
  1. Sets `isProgrammaticScroll = true` and records `expectedProgrammaticScrollTop = clampedTop`.
  2. Writes `viewport.scrollTop = clampedTop`.
  3. Resets `isProgrammaticScroll = false` synchronously, and schedules clearing `expectedProgrammaticScrollTop = null` on the next animation frame (guarding against browsers that dispatch the `scroll` event asynchronously right after the setter returns).
- Inside `handleScroll()` (`app.js#L1395-L1422`):
  - If `isProgrammaticScroll === true`, it returns immediately without unpinning.
  - If `expectedProgrammaticScrollTop !== null && Math.abs(viewport.scrollTop - expectedProgrammaticScrollTop) <= 1.5`, it consumes the flag and returns without unpinning.
  - Otherwise it is a real user scroll. It computes `distanceFromBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop`. If `distanceFromBottom <= BOTTOM_PIN_THRESHOLD` (`ROW_HEIGHT * 1.5 = 42px`, `app.js#L13`), `isPinnedToBottom` stays `true`; if the user scrolls upward beyond `42px`, `isPinnedToBottom` flips to `false`, auto-scroll pauses, and the floating `↓ Jump to Latest` button is shown.

**2. Computing exact `scrollTop` for "Next Match" with a level filter active (`app.js#L1487-L1528`):**
- `matchPositions` stores **positions inside `filteredIndices`**, *not* raw indices in `allLogs` (populated both during `rebuildFilteredIndex()` at `app.js#L1200` and incrementally inside `flushIncomingQueue()` at `app.js#L1327-L1378`).
- When the user clicks Next/Prev or presses `Enter`/`Shift+Enter`, `jumpToMatch()` (`app.js#L1487-L1528`) advances `currentMatchCursor` modulo `matchPositions.length` and reads:
  ```js
  const filteredPos = matchPositions[currentMatchCursor]; // app.js#L1505
  const targetScrollTop = Math.max(
    0,
    filteredPos * ROW_HEIGHT - viewport.clientHeight / 2 + ROW_HEIGHT / 2
  ); // app.js#L1508-L1511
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
