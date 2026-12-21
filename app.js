(function (root) {
  'use strict';

  const ROW_HEIGHT = 28;
  const MAX_DOM_NODES = 60;
  const OVERSCAN = 4;
  // Derived from pool size and overscan (matches CSS --max-viewport-rows) so no edge gap or 61st row is needed
  const MAX_VIEWPORT_ROWS = MAX_DOM_NODES - OVERSCAN * 2 - 1;
  const INITIAL_LOG_COUNT = 50000;
  const STREAM_RATE = 25;
  const MEMORY_CAP = 100000;
  const MEMORY_TRIM_SLACK = 5000;
  const TIMELINE_BUCKETS = 60;
  const SEARCH_DEBOUNCE_MS = 120;
  const UNPIN_UPWARD_DELTA = 2;
  const REPIN_BOTTOM_THRESHOLD = ROW_HEIGHT;

  const LEVEL_BADGE_CLASS = Object.freeze({
    INFO: 'badge-info',
    WARN: 'badge-warn',
    ERROR: 'badge-error',
    DEBUG: 'badge-debug'
  });

  const LEVEL_ROW_CLASS = Object.freeze({
    INFO: 'level-info',
    WARN: 'level-warn',
    ERROR: 'level-error',
    DEBUG: 'level-debug'
  });

  function getGenerator() {
    if (root.LogGenerator) return root.LogGenerator;
    if (typeof require === 'function') {
      return require('./generator.js');
    }
    throw new Error('LogGenerator is not loaded.');
  }

  function formatNumber(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : String(n);
  }

  function formatRawLog(log) {
    return log.timestamp + ' [' + log.level + '] ' + log.service + ' #' + log.id + ' ' + log.message;
  }

  function csvEscape(value) {
    const str = value == null ? '' : String(value);
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function serializeLogs(logs, format) {
    const fmt = (format || 'jsonl').toLowerCase() === 'csv' ? 'csv' : 'jsonl';
    if (fmt === 'csv') {
      const lines = new Array(logs.length + 1);
      lines[0] = 'id,timestamp,level,service,message';
      for (let i = 0; i < logs.length; i++) {
        const log = logs[i];
        lines[i + 1] =
          csvEscape(log.id) +
          ',' +
          csvEscape(log.timestamp) +
          ',' +
          csvEscape(log.level) +
          ',' +
          csvEscape(log.service) +
          ',' +
          csvEscape(log.message);
      }
      return {
        format: 'csv',
        mimeType: 'text/csv;charset=utf-8',
        extension: 'csv',
        content: lines.join('\n')
      };
    }

    const lines = new Array(logs.length);
    for (let i = 0; i < logs.length; i++) {
      lines[i] = JSON.stringify(logs[i]);
    }
    return {
      format: 'jsonl',
      mimeType: 'application/x-ndjson;charset=utf-8',
      extension: 'jsonl',
      content: lines.join('\n')
    };
  }

  function createMatcher(rawQuery, useRegex) {
    const query = (rawQuery || '').trim();
    if (!query) {
      return { active: false, valid: true, error: '', useRegex: !!useRegex, query: '', regex: null, lower: '' };
    }

    if (useRegex) {
      try {
        const regex = new RegExp(query, 'i');
        const globalRegex = new RegExp(query, 'gi');
        return { active: true, valid: true, error: '', useRegex: true, query, regex, globalRegex, lower: '' };
      } catch (err) {
        return {
          active: true,
          valid: false,
          error: err && err.message ? err.message : 'Invalid regular expression',
          useRegex: true,
          query,
          regex: null,
          globalRegex: null,
          lower: ''
        };
      }
    }

    return {
      active: true,
      valid: true,
      error: '',
      useRegex: false,
      query,
      regex: null,
      globalRegex: null,
      lower: query.toLowerCase()
    };
  }

  function logMatchesQuery(log, matcher) {
    if (!matcher || !matcher.active || !matcher.valid) return false;
    if (matcher.useRegex) {
      return (
        matcher.regex.test(log.message) ||
        matcher.regex.test(log.service) ||
        matcher.regex.test(log.level)
      );
    }
    const needle = matcher.lower;
    return (
      log.message.toLowerCase().indexOf(needle) !== -1 ||
      log.service.toLowerCase().indexOf(needle) !== -1 ||
      log.level.toLowerCase().indexOf(needle) !== -1
    );
  }

  function appendHighlightedText(doc, container, text, matcher) {
    container.textContent = '';
    if (!matcher || !matcher.active || !matcher.valid || !text) {
      container.textContent = text;
      return;
    }

    const fragment = doc.createDocumentFragment ? doc.createDocumentFragment() : null;
    const target = fragment || container;

    if (matcher.useRegex) {
      const globalRegex = matcher.globalRegex;
      globalRegex.lastIndex = 0;
      let lastIndex = 0;
      let match;
      let guard = 0;

      while ((match = globalRegex.exec(text)) !== null && guard < 128) {
        guard++;
        if (match[0].length === 0) {
          globalRegex.lastIndex++;
          if (globalRegex.lastIndex > text.length) break;
          continue;
        }
        if (match.index > lastIndex) {
          target.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
        }
        const mark = doc.createElement('mark');
        mark.textContent = match[0];
        target.appendChild(mark);
        lastIndex = match.index + match[0].length;
      }

      if (lastIndex === 0) {
        container.textContent = text;
        return;
      }
      if (lastIndex < text.length) {
        target.appendChild(doc.createTextNode(text.slice(lastIndex)));
      }
    } else {
      const lowerText = text.toLowerCase();
      const needle = matcher.lower;
      const needleLen = needle.length;
      let cursor = 0;
      let idx = lowerText.indexOf(needle, cursor);

      if (idx === -1) {
        container.textContent = text;
        return;
      }

      while (idx !== -1) {
        if (idx > cursor) {
          target.appendChild(doc.createTextNode(text.slice(cursor, idx)));
        }
        const mark = doc.createElement('mark');
        mark.textContent = text.slice(idx, idx + needleLen);
        target.appendChild(mark);
        cursor = idx + needleLen;
        idx = lowerText.indexOf(needle, cursor);
      }

      if (cursor < text.length) {
        target.appendChild(doc.createTextNode(text.slice(cursor)));
      }
    }

    if (fragment) {
      container.appendChild(fragment);
    }
  }

  function createApp(options) {
    const opts = options || {};
    const doc = opts.document || root.document;
    const win = opts.window || root;
    const generator = opts.generator || getGenerator();
    const initialCount = typeof opts.initialCount === 'number' ? opts.initialCount : INITIAL_LOG_COUNT;
    const raf =
      opts.requestAnimationFrame ||
      (typeof win.requestAnimationFrame === 'function'
        ? win.requestAnimationFrame.bind(win)
        : function (cb) {
            return setTimeout(cb, 16);
          });
    const caf =
      opts.cancelAnimationFrame ||
      (typeof win.cancelAnimationFrame === 'function'
        ? win.cancelAnimationFrame.bind(win)
        : function (id) {
            clearTimeout(id);
          });

    // Core viewport & telemetry DOM references
    const viewport = doc.getElementById('log-viewport');
    const spacer = doc.getElementById('log-spacer');
    const logWindow = doc.getElementById('log-window');
    const emptyState = doc.getElementById('empty-state');
    const jumpLatestBtn = doc.getElementById('jump-latest-btn');
    const pinStatusEl = doc.getElementById('pin-status');

    const statTotalEl = doc.getElementById('stat-total');
    const statFilteredEl = doc.getElementById('stat-filtered');
    const statDomNodesEl = doc.getElementById('stat-dom-nodes');
    const statRateEl = doc.getElementById('stat-rate');

    const streamIndicatorEl = doc.getElementById('stream-indicator');
    const streamToggleBtn = doc.getElementById('stream-toggle-btn');
    const streamToggleIcon = doc.getElementById('stream-toggle-icon');
    const streamToggleLabel = doc.getElementById('stream-toggle-label');
    const memoryCapToggle = doc.getElementById('memory-cap-toggle');

    // Filter, preset, search, and export DOM references
    const filterButtons = Array.prototype.slice.call(doc.querySelectorAll('.pill[data-level]'));
    const serviceFilterEl = doc.getElementById('service-filter');
    const bookmarksFilterBtn = doc.getElementById('bookmarks-filter-btn');
    const bookmarksCountEl = doc.getElementById('bookmarks-count');

    const presetErrorsBtn = doc.getElementById('preset-errors-btn');
    const presetSlowBtn = doc.getElementById('preset-slow-btn');
    const presetResetBtn = doc.getElementById('preset-reset-btn');

    const searchBoxEl = doc.getElementById('search-box');
    const searchInput = doc.getElementById('search-input');
    const regexToggleBtn = doc.getElementById('regex-toggle-btn');
    const searchClearBtn = doc.getElementById('search-clear-btn');
    const matchReadoutEl = doc.getElementById('match-readout');
    const prevMatchBtn = doc.getElementById('prev-match-btn');
    const nextMatchBtn = doc.getElementById('next-match-btn');
    const regexErrorBadge = doc.getElementById('regex-error-badge');

    const exportFormatEl = doc.getElementById('export-format');
    const exportBtn = doc.getElementById('export-btn');
    const toastEl = doc.getElementById('toast-notification');

    // Timeline canvas scrubber DOM references
    const sparklineCanvas = doc.getElementById('error-sparkline');
    const sparklineSummaryEl = doc.getElementById('sparkline-summary');
    const timelineTooltipEl = doc.getElementById('timeline-tooltip');
    const sparklineCtx = sparklineCanvas && sparklineCanvas.getContext ? sparklineCanvas.getContext('2d') : null;

    // Detail drawer DOM references
    const detailDrawerEl = doc.getElementById('detail-drawer');
    const drawerLevelBadgeEl = doc.getElementById('drawer-level-badge');
    const drawerIdLabelEl = doc.getElementById('drawer-id-label');
    const drawerPrevBtn = doc.getElementById('drawer-prev-btn');
    const drawerNextBtn = doc.getElementById('drawer-next-btn');
    const drawerBookmarkBtn = doc.getElementById('drawer-bookmark-btn');
    const drawerCloseBtn = doc.getElementById('drawer-close-btn');
    const copyRawBtn = doc.getElementById('copy-raw-btn');
    const copyJsonBtn = doc.getElementById('copy-json-btn');
    const copyFeedbackEl = doc.getElementById('copy-feedback');

    const detailIdEl = doc.getElementById('detail-id');
    const detailTimestampEl = doc.getElementById('detail-timestamp');
    const detailLevelEl = doc.getElementById('detail-level');
    const detailServiceEl = doc.getElementById('detail-service');
    const detailTraceEl = doc.getElementById('detail-trace');
    const detailHostEl = doc.getElementById('detail-host');
    const detailMessageEl = doc.getElementById('detail-message');
    const detailJsonEl = doc.getElementById('detail-json');

    // Core application state
    let allLogs = [];
    let filteredIndices = [];
    let matchPositions = [];
    let matchSet = new Set();
    let currentMatchCursor = -1;
    let activeMatchFilteredPos = -1;

    // Multi-facet filters (AND logic across Severity x Service x Bookmarked x Search)
    let activeLevels = new Set(); // empty = ALL
    let activeService = 'ALL';
    const knownServices = new Set();
    let bookmarkedIds = new Set();
    let bookmarkedOnly = false;
    let useRegex = false;
    let searchQuery = '';
    let activeMatcher = createMatcher('', false);
    let searchDebounceTimer = null;

    // Detail drawer state
    let drawerOpen = false;
    let selectedLogId = -1;
    let selectedFilteredPos = -1;
    let copyFeedbackTimer = null;
    let toastTimer = null;

    // Sticky auto-scroll vs user scroll guards
    let isPinnedToBottom = true;
    let isProgrammaticScroll = false;
    let expectedProgrammaticScrollTop = null;
    let programmaticResetRafId = null;
    let lastScrollTop = 0;
    let activeSliderBucket = TIMELINE_BUCKETS - 1;

    // Cached canvas CSS size (avoids forced synchronous layout reads after spacer writes)
    let cachedCanvasWidth = 600;
    let cachedCanvasHeight = 26;
    let cachedViewportHeight = viewport ? viewport.clientHeight || 0 : 0;
    let allocatedDomCount = 0;
    let lastRenderedStart = 0;
    let lastRenderedEnd = 0;

    // Streaming queue & rAF batching
    let incomingQueue = [];
    let flushScheduled = false;
    let flushRafId = null;
    let memoryCapEnabled = memoryCapToggle ? !!memoryCapToggle.checked : true;
    let streamController = null;

    // Interactive 60-bucket timeline heatmap mapped across filteredIndices
    let timelineBuckets = [];
    let timelineDirty = true;
    let hoveredBucketIdx = -1;
    let lastTotalErr = 0;
    let lastTotalWarn = 0;

    // Pre-allocated fixed pool of exactly MAX_DOM_NODES (60) reusable rows
    const rowPool = [];

    function showToast(message) {
      if (!toastEl) return;
      toastEl.textContent = message;
      toastEl.hidden = false;
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
      }
      toastTimer = setTimeout(function () {
        toastEl.hidden = true;
        toastTimer = null;
      }, 2800);
    }

    function showCopyFeedback(text) {
      if (!copyFeedbackEl) return;
      copyFeedbackEl.textContent = text;
      copyFeedbackEl.hidden = false;
      if (copyFeedbackTimer !== null) {
        clearTimeout(copyFeedbackTimer);
      }
      copyFeedbackTimer = setTimeout(function () {
        copyFeedbackEl.hidden = true;
        copyFeedbackTimer = null;
      }, 1600);
    }

    function copyTextToClipboard(text, label) {
      const nav = win.navigator;
      if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        nav.clipboard.writeText(text).then(
          function () {
            showCopyFeedback('Copied ' + label + '!');
          },
          function () {
            fallbackCopy(text, label);
          }
        );
      } else {
        fallbackCopy(text, label);
      }
    }

    function fallbackCopy(text, label) {
      try {
        const ta = doc.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        if (ta.style) {
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
        }
        if (doc.body && doc.body.appendChild) {
          doc.body.appendChild(ta);
          if (ta.select) ta.select();
          if (typeof doc.execCommand === 'function') {
            doc.execCommand('copy');
          }
          if (doc.body.removeChild) doc.body.removeChild(ta);
        }
        showCopyFeedback('Copied ' + label + '!');
      } catch (_err) {
        showCopyFeedback('Copy unavailable');
      }
    }

    function registerService(serviceName) {
      if (!serviceName || knownServices.has(serviceName)) return false;
      knownServices.add(serviceName);
      return true;
    }

    function renderServiceOptions() {
      if (!serviceFilterEl) return;
      const sorted = Array.from(knownServices).sort();
      serviceFilterEl.textContent = '';

      const allOpt = doc.createElement('option');
      allOpt.value = 'ALL';
      allOpt.textContent = 'All Services (' + sorted.length + ')';
      serviceFilterEl.appendChild(allOpt);

      for (let i = 0; i < sorted.length; i++) {
        const opt = doc.createElement('option');
        opt.value = sorted[i];
        opt.textContent = sorted[i];
        serviceFilterEl.appendChild(opt);
      }

      serviceFilterEl.value = activeService;
    }

    function updateBookmarkUI() {
      if (bookmarksCountEl) {
        bookmarksCountEl.textContent = formatNumber(bookmarkedIds.size);
      }
      if (bookmarksFilterBtn) {
        bookmarksFilterBtn.classList.toggle('is-active', bookmarkedOnly);
        bookmarksFilterBtn.setAttribute('aria-pressed', bookmarkedOnly ? 'true' : 'false');
      }
      if (drawerBookmarkBtn && selectedLogId !== -1) {
        const isPinned = bookmarkedIds.has(selectedLogId);
        drawerBookmarkBtn.textContent = isPinned ? '\u2605' : '\u2606';
        drawerBookmarkBtn.classList.toggle('is-bookmarked', isPinned);
        drawerBookmarkBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
      }
    }

    function rebuildTimelineBuckets() {
      timelineBuckets = new Array(TIMELINE_BUCKETS);
      for (let i = 0; i < TIMELINE_BUCKETS; i++) {
        timelineBuckets[i] = {
          index: i,
          startPos: 0,
          endPos: 0,
          startTime: '',
          endTime: '',
          info: 0,
          warn: 0,
          error: 0,
          debug: 0,
          total: 0
        };
      }

      lastTotalErr = 0;
      lastTotalWarn = 0;

      const count = filteredIndices.length;
      if (count > 0) {
        for (let pos = 0; pos < count; pos++) {
          const log = allLogs[filteredIndices[pos]];
          if (!log) continue;
          const bIdx = Math.min(TIMELINE_BUCKETS - 1, Math.floor((pos / count) * TIMELINE_BUCKETS));
          const b = timelineBuckets[bIdx];
          if (b.total === 0) {
            b.startPos = pos;
            b.startTime = log.timestamp;
          }
          b.endPos = pos;
          b.endTime = log.timestamp;
          b.total++;
          if (log.level === 'ERROR') {
            b.error++;
            lastTotalErr++;
          } else if (log.level === 'WARN') {
            b.warn++;
            lastTotalWarn++;
          } else if (log.level === 'INFO') {
            b.info++;
          } else {
            b.debug++;
          }
        }
      }

      timelineDirty = true;
    }

    function appendToTimelineTail(filteredPos, log) {
      if (timelineBuckets.length !== TIMELINE_BUCKETS) {
        rebuildTimelineBuckets();
        return;
      }
      const tail = timelineBuckets[TIMELINE_BUCKETS - 1];
      if (tail.total === 0) {
        tail.startPos = filteredPos;
        tail.startTime = log.timestamp;
      }
      tail.endPos = filteredPos;
      tail.endTime = log.timestamp;
      tail.total++;
      if (log.level === 'ERROR') {
        tail.error++;
        lastTotalErr++;
      } else if (log.level === 'WARN') {
        tail.warn++;
        lastTotalWarn++;
      } else if (log.level === 'INFO') {
        tail.info++;
      } else {
        tail.debug++;
      }
      timelineDirty = true;
    }

    function renderTimelineCanvas() {
      if (sparklineSummaryEl) {
        sparklineSummaryEl.textContent =
          formatNumber(lastTotalErr) + ' ERR / ' + formatNumber(lastTotalWarn) + ' WARN';
      }

      if (!sparklineCtx || !sparklineCanvas || !timelineDirty) return;
      timelineDirty = false;

      const dpr = win.devicePixelRatio || 1;
      const cssWidth = cachedCanvasWidth || 600;
      const cssHeight = cachedCanvasHeight || 26;
      const targetW = Math.round(cssWidth * dpr);
      const targetH = Math.round(cssHeight * dpr);
      if (sparklineCanvas.width !== targetW || sparklineCanvas.height !== targetH) {
        sparklineCanvas.width = targetW;
        sparklineCanvas.height = targetH;
      }

      const ctx = sparklineCtx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      // Baseline
      ctx.fillStyle = 'rgba(48, 54, 61, 0.7)';
      ctx.fillRect(0, cssHeight - 1, cssWidth, 1);

      let maxTotal = 1;
      for (let i = 0; i < timelineBuckets.length; i++) {
        if (timelineBuckets[i].total > maxTotal) maxTotal = timelineBuckets[i].total;
      }

      const step = cssWidth / TIMELINE_BUCKETS;
      const barWidth = Math.max(2, step - 1);
      const plotHeight = cssHeight - 3;

      for (let i = 0; i < timelineBuckets.length; i++) {
        const b = timelineBuckets[i];
        const x = i * step;

        if (i === hoveredBucketIdx) {
          ctx.fillStyle = 'rgba(88, 166, 255, 0.14)';
          ctx.fillRect(x, 0, step, cssHeight - 1);
        }

        if (b.total === 0) continue;

        const baseH = Math.max(2, (b.total / maxTotal) * plotHeight);
        ctx.fillStyle = 'rgba(88, 166, 255, 0.22)';
        ctx.fillRect(x, cssHeight - 1 - baseH, barWidth, baseH);

        const warnErr = b.warn + b.error;
        if (warnErr > 0) {
          const weH = Math.max(2, (warnErr / maxTotal) * plotHeight);
          ctx.fillStyle = 'rgba(210, 153, 34, 0.78)';
          ctx.fillRect(x, cssHeight - 1 - weH, barWidth, weH);
        }

        if (b.error > 0) {
          const errH = Math.max(2, (b.error / maxTotal) * plotHeight);
          ctx.fillStyle = '#f85149';
          ctx.fillRect(x, cssHeight - 1 - errH, barWidth, errH);
        }
      }

      // Current viewport window marker
      const totalRows = filteredIndices.length;
      if (totalRows > 0) {
        const startRatio = Math.max(0, Math.min(1, (viewport.scrollTop || 0) / (totalRows * ROW_HEIGHT)));
        const spanRatio = Math.max(0.015, Math.min(1, (viewport.clientHeight || ROW_HEIGHT) / (totalRows * ROW_HEIGHT)));
        const markerX = startRatio * cssWidth;
        const markerW = Math.max(3, Math.min(cssWidth - markerX, spanRatio * cssWidth));
        ctx.fillStyle = 'rgba(230, 237, 243, 0.16)';
        ctx.fillRect(markerX, 0, markerW, cssHeight);
        ctx.fillStyle = '#58a6ff';
        ctx.fillRect(markerX, 0, 1.5, cssHeight);
      }
    }

    function updateTimelineTooltip(bucketIdx, pointerX) {
      if (!timelineTooltipEl || !sparklineCanvas) return;
      if (bucketIdx < 0 || bucketIdx >= timelineBuckets.length) {
        timelineTooltipEl.hidden = true;
        return;
      }
      const b = timelineBuckets[bucketIdx];
      if (b.total === 0) {
        timelineTooltipEl.textContent = 'Bucket ' + (bucketIdx + 1) + ' \u00B7 Empty';
      } else {
        const startLabel = (b.startTime || '').slice(0, 8);
        const endLabel = (b.endTime || '').slice(0, 8);
        timelineTooltipEl.textContent =
          startLabel +
          '\u2013' +
          endLabel +
          ' | INFO: ' +
          b.info +
          '  WARN: ' +
          b.warn +
          '  ERROR: ' +
          b.error;
      }

      const width = cachedCanvasWidth || 600;
      const clampedX = Math.max(95, Math.min(width - 95, pointerX));
      if (timelineTooltipEl.style) {
        timelineTooltipEl.style.left = clampedX + 'px';
      }
      timelineTooltipEl.hidden = false;
    }

    function measureLayoutSizes() {
      if (sparklineCanvas) {
        cachedCanvasWidth = sparklineCanvas.clientWidth || 600;
        cachedCanvasHeight = sparklineCanvas.clientHeight || 26;
      }
      if (viewport) {
        cachedViewportHeight = viewport.clientHeight || 0;
      }
    }

    function scrubToBucket(bucketIdx) {
      if (bucketIdx < 0 || bucketIdx >= timelineBuckets.length || filteredIndices.length === 0) {
        return null;
      }
      activeSliderBucket = bucketIdx;
      if (sparklineCanvas) {
        sparklineCanvas.setAttribute('aria-valuenow', String(bucketIdx));
      }
      const b = timelineBuckets[bucketIdx];
      const targetPos =
        b.total > 0
          ? b.startPos
          : Math.min(
              filteredIndices.length - 1,
              Math.floor((bucketIdx / TIMELINE_BUCKETS) * filteredIndices.length)
            );
      const targetScrollTop = Math.max(0, targetPos * ROW_HEIGHT);
      setPinnedState(false);
      const applied = setScrollTopProgrammatic(targetScrollTop);
      timelineDirty = true;
      renderVirtualWindow();
      renderTimelineCanvas();
      return { bucketIdx, targetPos, targetScrollTop: applied };
    }

    // Create exactly MAX_DOM_NODES (60) reusable .log-row elements once
    function initNodePool() {
      logWindow.textContent = '';
      rowPool.length = 0;

      const fragment = doc.createDocumentFragment ? doc.createDocumentFragment() : null;
      const target = fragment || logWindow;

      for (let i = 0; i < MAX_DOM_NODES; i++) {
        const rootEl = doc.createElement('div');
        rootEl.className = 'log-row';
        rootEl.style.display = 'none';
        rootEl.style.transform = 'translateY(0px)';

        const lineEl = doc.createElement('span');
        lineEl.className = 'cell-line';

        const timeEl = doc.createElement('span');
        timeEl.className = 'cell-time';

        const levelEl = doc.createElement('span');
        levelEl.className = 'cell-level';

        const serviceEl = doc.createElement('span');
        serviceEl.className = 'cell-service';

        const messageEl = doc.createElement('span');
        messageEl.className = 'cell-message';

        rootEl.appendChild(lineEl);
        rootEl.appendChild(timeEl);
        rootEl.appendChild(levelEl);
        rootEl.appendChild(serviceEl);
        rootEl.appendChild(messageEl);

        const slotRecord = {
          root: rootEl,
          lineEl,
          timeEl,
          levelEl,
          serviceEl,
          messageEl,
          boundLogId: -1,
          boundFilteredPos: -1,
          boundMatcherKey: ''
        };

        rootEl.addEventListener('click', function () {
          if (slotRecord.boundFilteredPos >= 0) {
            openDetailByFilteredPos(slotRecord.boundFilteredPos);
          }
        });

        target.appendChild(rootEl);
        rowPool.push(slotRecord);
      }

      if (fragment) {
        logWindow.appendChild(fragment);
      }
      allocatedDomCount =
        typeof doc.querySelectorAll === 'function'
          ? doc.querySelectorAll('.log-row').length
          : rowPool.length;
    }

    function matchesLevel(log) {
      return activeLevels.size === 0 || activeLevels.has(log.level);
    }

    function matchesService(log) {
      return activeService === 'ALL' || log.service === activeService;
    }

    function matchesBookmark(log) {
      return !bookmarkedOnly || bookmarkedIds.has(log.id);
    }

    function matchesFacets(log) {
      return matchesLevel(log) && matchesService(log) && matchesBookmark(log);
    }

    function updateSpacerHeight() {
      spacer.style.height = filteredIndices.length * ROW_HEIGHT + 'px';
    }

    function setPinnedState(pinned) {
      isPinnedToBottom = pinned;
      if (jumpLatestBtn) {
        jumpLatestBtn.hidden = pinned;
      }
      if (pinStatusEl) {
        pinStatusEl.textContent = pinned ? 'PINNED' : 'SCROLL UNPINNED';
        pinStatusEl.className = pinned ? 'footer-status' : 'footer-status is-unpinned';
      }
    }

    function setScrollTopProgrammatic(nextTop) {
      const viewH = viewport.clientHeight || cachedViewportHeight || 0;
      const maxScroll = Math.max(0, filteredIndices.length * ROW_HEIGHT - viewH);
      const clampedTop = Math.max(0, Math.min(maxScroll, nextTop));
      isProgrammaticScroll = true;
      expectedProgrammaticScrollTop = clampedTop;
      viewport.scrollTop = clampedTop;
      lastScrollTop = clampedTop;

      if (programmaticResetRafId !== null) {
        caf(programmaticResetRafId);
      }
      programmaticResetRafId = raf(function () {
        isProgrammaticScroll = false;
        expectedProgrammaticScrollTop = null;
        programmaticResetRafId = null;
      });

      return clampedTop;
    }

    function scrollToBottom(pinned) {
      const viewH = viewport.clientHeight || cachedViewportHeight || 0;
      const maxScroll = Math.max(0, filteredIndices.length * ROW_HEIGHT - viewH);
      if (pinned) {
        setPinnedState(true);
      }
      setScrollTopProgrammatic(maxScroll);
    }

    function getDomNodeCount() {
      return allocatedDomCount || rowPool.length;
    }

    function updateTelemetry() {
      if (statTotalEl) {
        statTotalEl.textContent = formatNumber(allLogs.length);
      }
      if (statFilteredEl) {
        statFilteredEl.textContent = formatNumber(filteredIndices.length);
      }
      if (statDomNodesEl) {
        statDomNodesEl.textContent = getDomNodeCount() + ' / ' + MAX_DOM_NODES;
      }
    }

    function updateSearchUI() {
      if (searchClearBtn) {
        searchClearBtn.hidden = searchQuery.length === 0;
      }

      const hasError = activeMatcher.active && !activeMatcher.valid;
      if (searchBoxEl) {
        searchBoxEl.className = hasError ? 'search-box has-error' : 'search-box';
      }
      if (regexErrorBadge) {
        regexErrorBadge.hidden = !hasError;
        regexErrorBadge.textContent = hasError ? 'Regex error: ' + activeMatcher.error : '';
      }

      const totalMatches = matchPositions.length;
      if (matchReadoutEl) {
        if (!activeMatcher.active || hasError || totalMatches === 0) {
          matchReadoutEl.textContent = '0 / 0';
        } else {
          const displayIdx = currentMatchCursor >= 0 ? currentMatchCursor + 1 : 0;
          matchReadoutEl.textContent = formatNumber(displayIdx) + ' / ' + formatNumber(totalMatches);
        }
      }

      const disableNav = totalMatches === 0 || hasError;
      if (prevMatchBtn) prevMatchBtn.disabled = disableNav;
      if (nextMatchBtn) nextMatchBtn.disabled = disableNav;
    }

    function updateFilterPillsUI() {
      const isAll = activeLevels.size === 0;
      for (let i = 0; i < filterButtons.length; i++) {
        const btn = filterButtons[i];
        const level = btn.getAttribute('data-level');
        const active = level === 'ALL' ? isAll : activeLevels.has(level);
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    function updateStreamUI() {
      const running = streamController ? streamController.isRunning() : false;
      if (statRateEl) {
        statRateEl.textContent = running ? STREAM_RATE + '/s' : 'PAUSED';
        statRateEl.className = running ? 'stat-value stat-rate' : 'stat-value stat-rate is-paused';
      }
      if (streamIndicatorEl) {
        streamIndicatorEl.className = running ? 'status-dot is-live' : 'status-dot is-paused';
      }
      if (streamToggleBtn) {
        streamToggleBtn.className = running ? 'btn btn-stream' : 'btn btn-stream is-paused';
        streamToggleBtn.setAttribute('aria-pressed', running ? 'false' : 'true');
      }
      if (streamToggleIcon) {
        streamToggleIcon.textContent = running ? '\u275A\u275A' : '\u25B6';
      }
      if (streamToggleLabel) {
        streamToggleLabel.textContent = running ? 'Pause' : 'Resume';
      }
    }

    // Detail Drawer rendering strictly via textContent (XSS-safe)
    function renderDetailDrawer(log) {
      if (!detailDrawerEl) return;
      if (!log) {
        closeDetailDrawer();
        return;
      }

      detailDrawerEl.hidden = false;
      detailDrawerEl.setAttribute('aria-hidden', 'false');

      if (drawerIdLabelEl) drawerIdLabelEl.textContent = '#' + log.id;
      if (drawerLevelBadgeEl) {
        drawerLevelBadgeEl.textContent = log.level;
        drawerLevelBadgeEl.className = 'cell-level ' + (LEVEL_BADGE_CLASS[log.level] || 'badge-debug');
      }

      if (detailIdEl) detailIdEl.textContent = String(log.id);
      if (detailTimestampEl) detailTimestampEl.textContent = log.timestamp;
      if (detailLevelEl) detailLevelEl.textContent = log.level;
      if (detailServiceEl) detailServiceEl.textContent = log.service;
      if (detailTraceEl) detailTraceEl.textContent = log.meta && log.meta.traceId ? log.meta.traceId : '-';
      if (detailHostEl) {
        detailHostEl.textContent =
          log.meta && log.meta.host
            ? log.meta.host + (log.meta.region ? ' (' + log.meta.region + ')' : '')
            : '-';
      }
      if (detailMessageEl) detailMessageEl.textContent = log.message;
      if (detailJsonEl) detailJsonEl.textContent = JSON.stringify(log, null, 2);

      if (drawerPrevBtn) drawerPrevBtn.disabled = selectedFilteredPos <= 0;
      if (drawerNextBtn) drawerNextBtn.disabled = selectedFilteredPos >= filteredIndices.length - 1;

      updateBookmarkUI();
    }

    function openDetailByFilteredPos(filteredPos) {
      if (filteredPos < 0 || filteredPos >= filteredIndices.length) return null;
      const log = allLogs[filteredIndices[filteredPos]];
      if (!log) return null;

      drawerOpen = true;
      selectedFilteredPos = filteredPos;
      selectedLogId = log.id;

      // Ensure selected row is visible inside viewport when stepping
      const rowTop = filteredPos * ROW_HEIGHT;
      const rowBottom = rowTop + ROW_HEIGHT;
      const viewTop = viewport.scrollTop || 0;
      const viewBottom = viewTop + (viewport.clientHeight || 0);
      if (rowTop < viewTop) {
        setPinnedState(false);
        setScrollTopProgrammatic(rowTop);
      } else if (rowBottom > viewBottom && viewBottom > viewTop) {
        setPinnedState(false);
        setScrollTopProgrammatic(rowBottom - viewport.clientHeight);
      }

      renderDetailDrawer(log);
      renderVirtualWindow();
      return log;
    }

    function closeDetailDrawer() {
      drawerOpen = false;
      selectedLogId = -1;
      selectedFilteredPos = -1;
      if (detailDrawerEl) {
        detailDrawerEl.hidden = true;
        detailDrawerEl.setAttribute('aria-hidden', 'true');
      }
      renderVirtualWindow();
    }

    function stepDetailDrawer(delta) {
      if (!drawerOpen || filteredIndices.length === 0) return null;
      const nextPos = Math.max(
        0,
        Math.min(filteredIndices.length - 1, selectedFilteredPos + (delta < 0 ? -1 : 1))
      );
      if (nextPos === selectedFilteredPos) return null;
      return openDetailByFilteredPos(nextPos);
    }

    function getSelectedLog() {
      if (selectedFilteredPos >= 0 && selectedFilteredPos < filteredIndices.length) {
        const log = allLogs[filteredIndices[selectedFilteredPos]];
        if (log && log.id === selectedLogId) return log;
      }
      if (selectedLogId !== -1) {
        for (let i = 0; i < allLogs.length; i++) {
          if (allLogs[i].id === selectedLogId) return allLogs[i];
        }
      }
      return null;
    }

    function toggleBookmark(logId) {
      const targetId = typeof logId === 'number' ? logId : selectedLogId;
      if (targetId === -1 || targetId == null) return false;
      const added = !bookmarkedIds.has(targetId);
      if (added) {
        bookmarkedIds.add(targetId);
      } else {
        bookmarkedIds.delete(targetId);
      }
      updateBookmarkUI();
      if (bookmarkedOnly) {
        rebuildFilteredIndex({ preserveCursor: true });
      } else {
        renderVirtualWindow();
      }
      return added;
    }

    function toggleBookmarkedOnly() {
      bookmarkedOnly = !bookmarkedOnly;
      updateBookmarkUI();
      rebuildFilteredIndex({ preserveCursor: false });
      return bookmarkedOnly;
    }

    function setServiceFilter(service) {
      activeService = service && service !== 'ALL' ? service : 'ALL';
      if (serviceFilterEl) {
        serviceFilterEl.value = activeService;
      }
      rebuildFilteredIndex({ preserveCursor: false });
    }

    function applyPreset(presetName) {
      if (presetName === 'errors') {
        activeLevels = new Set(['ERROR']);
        activeService = 'ALL';
        bookmarkedOnly = false;
        searchQuery = '';
        useRegex = false;
        if (searchInput) searchInput.value = '';
        if (serviceFilterEl) serviceFilterEl.value = 'ALL';
        activeMatcher = createMatcher('', false);
        updateFilterPillsUI();
        updateBookmarkUI();
        if (regexToggleBtn) {
          regexToggleBtn.classList.remove('is-active');
          regexToggleBtn.setAttribute('aria-pressed', 'false');
        }
        rebuildFilteredIndex({ preserveCursor: false });
      } else if (presetName === 'slow') {
        activeLevels = new Set(['WARN', 'ERROR']);
        activeService = 'ALL';
        bookmarkedOnly = false;
        useRegex = true;
        searchQuery = 'slow|timeout|504|503|lag';
        if (searchInput) searchInput.value = searchQuery;
        if (serviceFilterEl) serviceFilterEl.value = 'ALL';
        activeMatcher = createMatcher(searchQuery, true);
        updateFilterPillsUI();
        updateBookmarkUI();
        if (regexToggleBtn) {
          regexToggleBtn.classList.add('is-active');
          regexToggleBtn.setAttribute('aria-pressed', 'true');
        }
        rebuildFilteredIndex({ preserveCursor: false });
        if (matchPositions.length > 0) {
          jumpToMatch(1);
        }
      } else {
        activeLevels.clear();
        activeService = 'ALL';
        bookmarkedOnly = false;
        useRegex = false;
        searchQuery = '';
        if (searchInput) searchInput.value = '';
        if (serviceFilterEl) serviceFilterEl.value = 'ALL';
        activeMatcher = createMatcher('', false);
        updateFilterPillsUI();
        updateBookmarkUI();
        if (regexToggleBtn) {
          regexToggleBtn.classList.remove('is-active');
          regexToggleBtn.setAttribute('aria-pressed', 'false');
        }
        rebuildFilteredIndex({ preserveCursor: false });
        scrollToBottom(true);
      }
    }

    function exportFiltered(formatOverride) {
      const format =
        formatOverride ||
        (exportFormatEl && exportFormatEl.value ? exportFormatEl.value : 'jsonl');
      const slice = new Array(filteredIndices.length);
      for (let i = 0; i < filteredIndices.length; i++) {
        slice[i] = allLogs[filteredIndices[i]];
      }

      const payload = serializeLogs(slice, format);
      const filename =
        'logstream-filtered-' + slice.length + '.' + payload.extension;

      // Trigger browser download when Blob + URL.createObjectURL are available
      if (
        typeof Blob === 'function' &&
        win.URL &&
        typeof win.URL.createObjectURL === 'function' &&
        doc.body &&
        typeof doc.body.appendChild === 'function'
      ) {
        const blob = new Blob([payload.content], { type: payload.mimeType });
        const objectUrl = win.URL.createObjectURL(blob);
        const link = doc.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        if (link.style) link.style.display = 'none';
        doc.body.appendChild(link);
        if (typeof link.click === 'function') link.click();
        if (doc.body.removeChild) doc.body.removeChild(link);
        setTimeout(function () {
          if (typeof win.URL.revokeObjectURL === 'function') {
            win.URL.revokeObjectURL(objectUrl);
          }
        }, 1000);
      }

      showToast(
        'Exported ' + formatNumber(slice.length) + ' rows as ' + payload.extension.toUpperCase()
      );

      return {
        format: payload.format,
        rowCount: slice.length,
        content: payload.content,
        filename,
        mimeType: payload.mimeType
      };
    }

    // Core fixed-pool virtualizer (strictly <= MAX_DOM_NODES = 60 even at 25% 4K zoom)
    function renderVirtualWindow() {
      const filteredCount = filteredIndices.length;
      if (emptyState) {
        emptyState.hidden = filteredCount > 0;
      }

      const viewportHeight = viewport.clientHeight || 0;
      const visibleCount = Math.min(
        MAX_DOM_NODES,
        Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
      );
      const maxStart = Math.max(0, filteredCount - visibleCount);
      const rawStart = Math.floor((viewport.scrollTop || 0) / ROW_HEIGHT) - OVERSCAN;
      const start = Math.max(0, Math.min(maxStart, rawStart));
      const end = Math.min(filteredCount, start + visibleCount);
      const activeCount = end - start;
      lastRenderedStart = start;
      lastRenderedEnd = end;

      const highlightActive = activeMatcher.active && activeMatcher.valid;
      const matcherKey = highlightActive
        ? (activeMatcher.useRegex ? 'R:' : 'S:') + activeMatcher.query
        : '';

      for (let slot = 0; slot < MAX_DOM_NODES; slot++) {
        const pooled = rowPool[slot];
        if (slot >= activeCount) {
          pooled.root.style.display = 'none';
          pooled.boundFilteredPos = -1;
          continue;
        }

        const filteredPos = start + slot;
        const logIndex = filteredIndices[filteredPos];
        const log = allLogs[logIndex];

        if (!log) {
          pooled.root.style.display = 'none';
          pooled.boundFilteredPos = -1;
          continue;
        }

        pooled.boundFilteredPos = filteredPos;
        pooled.root.style.display = 'grid';
        pooled.root.style.transform = 'translateY(' + filteredPos * ROW_HEIGHT + 'px)';

        const isMatch = highlightActive && matchSet.has(filteredPos);
        const isActiveMatch = highlightActive && filteredPos === activeMatchFilteredPos;
        const isSelected = drawerOpen && log.id === selectedLogId;
        const isBookmarked = bookmarkedIds.has(log.id);

        let rowClass = 'log-row ' + (LEVEL_ROW_CLASS[log.level] || '');
        if (isMatch) rowClass += ' is-match-row';
        if (isActiveMatch) rowClass += ' is-active-match';
        if (isSelected) rowClass += ' is-selected';
        if (isBookmarked) rowClass += ' is-bookmarked';
        if (pooled.root.className !== rowClass) {
          pooled.root.className = rowClass;
        }

        const needsContentUpdate =
          pooled.boundLogId !== log.id || pooled.boundMatcherKey !== matcherKey;

        if (needsContentUpdate) {
          // Reuse existing spans and only touch textContent / safe <mark> nodes when slot binding changes
          pooled.lineEl.textContent = String(log.id);
          pooled.timeEl.textContent = log.timestamp;

          const badgeClass = 'cell-level ' + (LEVEL_BADGE_CLASS[log.level] || 'badge-debug');
          if (pooled.levelEl.className !== badgeClass) {
            pooled.levelEl.className = badgeClass;
          }
          if (highlightActive && isMatch) {
            appendHighlightedText(doc, pooled.levelEl, log.level, activeMatcher);
            appendHighlightedText(doc, pooled.serviceEl, log.service, activeMatcher);
            appendHighlightedText(doc, pooled.messageEl, log.message, activeMatcher);
          } else {
            pooled.levelEl.textContent = log.level;
            pooled.serviceEl.textContent = log.service;
            pooled.messageEl.textContent = log.message;
          }
          pooled.boundLogId = log.id;
          pooled.boundMatcherKey = matcherKey;
        }
      }

      updateTelemetry();
    }

    // Rebuilds filteredIndices and matchPositions in a single linear pass (no object duplication)
    function rebuildFilteredIndex(options) {
      const rebuildOpts = options || {};
      const prevActiveLogId =
        activeMatchFilteredPos >= 0 && filteredIndices[activeMatchFilteredPos] !== undefined
          ? allLogs[filteredIndices[activeMatchFilteredPos]].id
          : -1;

      filteredIndices = [];
      matchPositions = [];
      matchSet = new Set();

      const canSearch = activeMatcher.active && activeMatcher.valid;
      let newSelectedPos = -1;

      for (let i = 0; i < allLogs.length; i++) {
        const log = allLogs[i];
        if (!matchesFacets(log)) continue;

        const filteredPos = filteredIndices.length;
        filteredIndices.push(i);

        if (drawerOpen && log.id === selectedLogId) {
          newSelectedPos = filteredPos;
        }

        if (canSearch && logMatchesQuery(log, activeMatcher)) {
          matchPositions.push(filteredPos);
          matchSet.add(filteredPos);
        }
      }

      if (drawerOpen) {
        selectedFilteredPos = newSelectedPos;
        if (drawerPrevBtn) drawerPrevBtn.disabled = selectedFilteredPos <= 0;
        if (drawerNextBtn) drawerNextBtn.disabled = selectedFilteredPos < 0 || selectedFilteredPos >= filteredIndices.length - 1;
      }

      // From cursor -1, Next goes to first match (0) and Previous goes to last match (total - 1)
      if (rebuildOpts.preserveCursor && prevActiveLogId !== -1 && matchPositions.length > 0) {
        let foundCursor = -1;
        for (let m = 0; m < matchPositions.length; m++) {
          const log = allLogs[filteredIndices[matchPositions[m]]];
          if (log && log.id === prevActiveLogId) {
            foundCursor = m;
            break;
          }
        }
        currentMatchCursor = foundCursor;
        activeMatchFilteredPos = foundCursor >= 0 ? matchPositions[foundCursor] : -1;
      } else {
        currentMatchCursor = -1;
        activeMatchFilteredPos = -1;
      }

      rebuildTimelineBuckets();
      updateSpacerHeight();
      updateSearchUI();

      if (isPinnedToBottom) {
        scrollToBottom(true);
      } else {
        const maxScroll = Math.max(0, filteredIndices.length * ROW_HEIGHT - viewport.clientHeight);
        if (viewport.scrollTop > maxScroll) {
          setScrollTopProgrammatic(maxScroll);
        }
      }

      renderVirtualWindow();
      renderTimelineCanvas();
    }

    function trimMemoryIfNeeded() {
      if (!memoryCapEnabled) return { trimmed: false, removedFiltered: 0 };
      if (allLogs.length < MEMORY_CAP + MEMORY_TRIM_SLACK) {
        return { trimmed: false, removedFiltered: 0 };
      }

      const dropCount = allLogs.length - MEMORY_CAP;
      const minSurvivingId = allLogs[dropCount] ? allLogs[dropCount].id : Infinity;
      const prevScrollTop = viewport.scrollTop || 0;

      // Dense slice releases evicted entries cleanly for GC
      allLogs = allLogs.slice(dropCount);

      // Prune evicted bookmarks so bookmark badge & filter stay exact
      let bookmarksChanged = false;
      if (bookmarkedIds.size > 0) {
        const toDelete = [];
        bookmarkedIds.forEach(function (id) {
          if (id < minSurvivingId) toDelete.push(id);
        });
        for (let i = 0; i < toDelete.length; i++) {
          bookmarkedIds.delete(toDelete[i]);
          bookmarksChanged = true;
        }
      }

      let removedFiltered = 0;
      const nextFiltered = [];
      for (let i = 0; i < filteredIndices.length; i++) {
        const idx = filteredIndices[i];
        if (idx < dropCount) {
          removedFiltered++;
        } else {
          nextFiltered.push(idx - dropCount);
        }
      }
      filteredIndices = nextFiltered;

      // Single-pass match rebase and cursor tracking (avoids O(M) indexOf)
      const shiftedActiveTarget =
        activeMatchFilteredPos >= 0 ? activeMatchFilteredPos - removedFiltered : -1;
      let nextActiveCursor = -1;
      const nextMatches = [];
      const nextMatchSet = new Set();
      for (let m = 0; m < matchPositions.length; m++) {
        const shiftedPos = matchPositions[m] - removedFiltered;
        if (shiftedPos >= 0) {
          if (shiftedPos === shiftedActiveTarget) {
            nextActiveCursor = nextMatches.length;
          }
          nextMatches.push(shiftedPos);
          nextMatchSet.add(shiftedPos);
        }
      }
      matchPositions = nextMatches;
      matchSet = nextMatchSet;

      if (shiftedActiveTarget >= 0 && nextActiveCursor >= 0) {
        activeMatchFilteredPos = shiftedActiveTarget;
        currentMatchCursor = nextActiveCursor;
      } else {
        activeMatchFilteredPos = -1;
        currentMatchCursor = -1;
      }

      let shouldCloseDrawer = false;
      if (drawerOpen && selectedFilteredPos >= 0) {
        selectedFilteredPos -= removedFiltered;
        if (selectedFilteredPos < 0) {
          shouldCloseDrawer = true;
        }
      }

      // Strict ordering: rebuild timeline & update spacer height BEFORE adjusting scrollTop
      rebuildTimelineBuckets();
      updateSpacerHeight();

      if (!isPinnedToBottom && removedFiltered > 0) {
        setScrollTopProgrammatic(prevScrollTop - removedFiltered * ROW_HEIGHT);
      }

      if (bookmarksChanged) {
        updateBookmarkUI();
      }
      if (shouldCloseDrawer) {
        closeDetailDrawer();
      }

      return { trimmed: true, removedFiltered };
    }

    // Incrementally processes incoming queued logs inside requestAnimationFrame
    function flushIncomingQueue() {
      flushScheduled = false;
      flushRafId = null;

      if (incomingQueue.length === 0) {
        renderTimelineCanvas();
        return;
      }

      const batch = incomingQueue;
      incomingQueue = [];

      const canSearch = activeMatcher.active && activeMatcher.valid;
      const prevFilteredCount = filteredIndices.length;
      let discoveredService = false;

      for (let i = 0; i < batch.length; i++) {
        const log = batch[i];
        const logIndex = allLogs.length;
        allLogs.push(log);

        if (registerService(log.service)) {
          discoveredService = true;
        }

        // O(1) incremental AND filter (Severity x Service x Bookmarked x Search) per incoming log
        if (matchesFacets(log)) {
          const filteredPos = filteredIndices.length;
          filteredIndices.push(logIndex);
          appendToTimelineTail(filteredPos, log);

          if (canSearch && logMatchesQuery(log, activeMatcher)) {
            matchPositions.push(filteredPos);
            matchSet.add(filteredPos);
          }
        }
      }

      if (discoveredService) {
        renderServiceOptions();
      }

      const trimResult = trimMemoryIfNeeded();
      if (!trimResult.trimmed) {
        updateSpacerHeight();
      }
      updateSearchUI();

      if (isPinnedToBottom) {
        scrollToBottom(true);
        renderVirtualWindow();
      } else if (trimResult.trimmed || lastRenderedEnd >= prevFilteredCount - OVERSCAN) {
        renderVirtualWindow();
      } else {
        updateTelemetry();
      }

      renderTimelineCanvas();
    }

    function scheduleFlush() {
      if (flushScheduled) return;
      flushScheduled = true;
      flushRafId = raf(flushIncomingQueue);
    }

    function enqueueLogs(entries) {
      if (!entries || entries.length === 0) return;
      for (let i = 0; i < entries.length; i++) {
        incomingQueue.push(entries[i]);
      }
      scheduleFlush();
    }

    // Unpins on >2px user upward scroll; re-pins when user scrolls down within 1 row of bottom; ignores programmatic scrolls
    function handleScroll() {
      const currentTop = viewport.scrollTop || 0;

      if (
        expectedProgrammaticScrollTop !== null &&
        Math.abs(currentTop - expectedProgrammaticScrollTop) <= 2
      ) {
        expectedProgrammaticScrollTop = null;
        isProgrammaticScroll = false;
        lastScrollTop = currentTop;
        return;
      }

      if (isProgrammaticScroll && expectedProgrammaticScrollTop === null) {
        lastScrollTop = currentTop;
        return;
      }

      isProgrammaticScroll = false;
      expectedProgrammaticScrollTop = null;

      const delta = currentTop - lastScrollTop;
      lastScrollTop = currentTop;

      const distanceFromBottom =
        viewport.scrollHeight - viewport.clientHeight - currentTop;

      if (delta < -UNPIN_UPWARD_DELTA) {
        setPinnedState(false);
      } else if (distanceFromBottom <= REPIN_BOTTOM_THRESHOLD) {
        setPinnedState(true);
      }

      timelineDirty = true;
      renderVirtualWindow();
      renderTimelineCanvas();
    }

    function toggleLevelFilter(level) {
      if (level === 'ALL') {
        activeLevels.clear();
      } else if (activeLevels.size === 0) {
        activeLevels.add(level);
      } else if (activeLevels.has(level)) {
        activeLevels.delete(level);
      } else {
        activeLevels.add(level);
        if (activeLevels.size >= generator.LEVELS.length) {
          activeLevels.clear();
        }
      }

      updateFilterPillsUI();
      rebuildFilteredIndex({ preserveCursor: false });
    }

    function applySearchNow(rawQuery, nextUseRegex) {
      if (searchDebounceTimer !== null) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }

      searchQuery = typeof rawQuery === 'string' ? rawQuery : searchInput ? searchInput.value : '';
      if (typeof nextUseRegex === 'boolean') {
        useRegex = nextUseRegex;
      }

      activeMatcher = createMatcher(searchQuery, useRegex);
      if (regexToggleBtn) {
        regexToggleBtn.classList.toggle('is-active', useRegex);
        regexToggleBtn.setAttribute('aria-pressed', useRegex ? 'true' : 'false');
      }

      if (activeMatcher.active && !activeMatcher.valid) {
        matchPositions = [];
        matchSet = new Set();
        currentMatchCursor = -1;
        activeMatchFilteredPos = -1;
        updateSearchUI();
        renderVirtualWindow();
        return;
      }

      rebuildFilteredIndex({ preserveCursor: false });
    }

    function scheduleSearch(rawQuery) {
      if (searchClearBtn) {
        searchClearBtn.hidden = (rawQuery || '').length === 0;
      }
      if (searchDebounceTimer !== null) {
        clearTimeout(searchDebounceTimer);
      }
      searchDebounceTimer = setTimeout(function () {
        searchDebounceTimer = null;
        applySearchNow(rawQuery, useRegex);
      }, SEARCH_DEBOUNCE_MS);
    }

    // Computes exact virtual scrollTop inside the filtered list and jumps cleanly
    function jumpToMatch(direction) {
      if (searchDebounceTimer !== null) {
        applySearchNow(searchInput ? searchInput.value : searchQuery, useRegex);
      }

      if (!activeMatcher.valid || matchPositions.length === 0) {
        return null;
      }

      const step = direction === -1 ? -1 : 1;
      const total = matchPositions.length;

      if (currentMatchCursor < 0) {
        currentMatchCursor = step === 1 ? 0 : total - 1;
      } else {
        currentMatchCursor = (currentMatchCursor + step + total) % total;
      }

      const filteredPos = matchPositions[currentMatchCursor];
      activeMatchFilteredPos = filteredPos;

      const targetScrollTop = Math.max(
        0,
        filteredPos * ROW_HEIGHT - viewport.clientHeight / 2 + ROW_HEIGHT / 2
      );

      setPinnedState(false);
      setScrollTopProgrammatic(targetScrollTop);
      timelineDirty = true;
      updateSearchUI();
      renderVirtualWindow();
      renderTimelineCanvas();

      return {
        cursor: currentMatchCursor,
        total,
        filteredPos,
        logIndex: filteredIndices[filteredPos],
        targetScrollTop,
        log: allLogs[filteredIndices[filteredPos]]
      };
    }

    function toggleStream() {
      if (!streamController) return;
      if (streamController.isRunning()) {
        streamController.pause();
      } else {
        streamController.resume();
      }
      updateStreamUI();
    }

    function bindEvents() {
      viewport.addEventListener('scroll', handleScroll, { passive: true });

      if (jumpLatestBtn) {
        jumpLatestBtn.addEventListener('click', function () {
          scrollToBottom(true);
          timelineDirty = true;
          renderVirtualWindow();
          renderTimelineCanvas();
        });
      }

      if (streamToggleBtn) {
        streamToggleBtn.addEventListener('click', toggleStream);
      }

      if (memoryCapToggle) {
        memoryCapToggle.addEventListener('change', function () {
          memoryCapEnabled = !!memoryCapToggle.checked;
          if (memoryCapEnabled) {
            trimMemoryIfNeeded();
            updateSpacerHeight();
            renderVirtualWindow();
            renderTimelineCanvas();
          }
        });
      }

      for (let i = 0; i < filterButtons.length; i++) {
        (function (btn) {
          btn.addEventListener('click', function () {
            toggleLevelFilter(btn.getAttribute('data-level'));
          });
        })(filterButtons[i]);
      }

      if (serviceFilterEl) {
        serviceFilterEl.addEventListener('change', function () {
          setServiceFilter(serviceFilterEl.value);
        });
      }

      if (bookmarksFilterBtn) {
        bookmarksFilterBtn.addEventListener('click', toggleBookmarkedOnly);
      }

      if (presetErrorsBtn) {
        presetErrorsBtn.addEventListener('click', function () {
          applyPreset('errors');
        });
      }
      if (presetSlowBtn) {
        presetSlowBtn.addEventListener('click', function () {
          applyPreset('slow');
        });
      }
      if (presetResetBtn) {
        presetResetBtn.addEventListener('click', function () {
          applyPreset('reset');
        });
      }

      if (exportBtn) {
        exportBtn.addEventListener('click', function () {
          exportFiltered();
        });
      }

      // Interactive timeline canvas hover & click scrubber
      if (sparklineCanvas) {
        sparklineCanvas.addEventListener('mousemove', function (e) {
          if (!sparklineCanvas.getBoundingClientRect) return;
          const rect = sparklineCanvas.getBoundingClientRect();
          const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
          const bIdx = Math.min(TIMELINE_BUCKETS - 1, Math.floor((x / Math.max(1, rect.width)) * TIMELINE_BUCKETS));
          if (bIdx !== hoveredBucketIdx) {
            hoveredBucketIdx = bIdx;
            timelineDirty = true;
            renderTimelineCanvas();
          }
          updateTimelineTooltip(bIdx, x);
        });

        sparklineCanvas.addEventListener('mouseleave', function () {
          hoveredBucketIdx = -1;
          if (timelineTooltipEl) timelineTooltipEl.hidden = true;
          timelineDirty = true;
          renderTimelineCanvas();
        });

        sparklineCanvas.addEventListener('click', function (e) {
          if (!sparklineCanvas.getBoundingClientRect) return;
          const rect = sparklineCanvas.getBoundingClientRect();
          const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
          const bIdx = Math.min(TIMELINE_BUCKETS - 1, Math.floor((x / Math.max(1, rect.width)) * TIMELINE_BUCKETS));
          scrubToBucket(bIdx);
        });

        sparklineCanvas.addEventListener('keydown', function (e) {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            scrubToBucket(Math.max(0, activeSliderBucket - 1));
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            scrubToBucket(Math.min(TIMELINE_BUCKETS - 1, activeSliderBucket + 1));
          }
        });
      }

      // Detail drawer controls
      if (drawerCloseBtn) {
        drawerCloseBtn.addEventListener('click', closeDetailDrawer);
      }
      if (drawerPrevBtn) {
        drawerPrevBtn.addEventListener('click', function () {
          stepDetailDrawer(-1);
        });
      }
      if (drawerNextBtn) {
        drawerNextBtn.addEventListener('click', function () {
          stepDetailDrawer(1);
        });
      }
      if (drawerBookmarkBtn) {
        drawerBookmarkBtn.addEventListener('click', function () {
          toggleBookmark(selectedLogId);
        });
      }
      if (copyRawBtn) {
        copyRawBtn.addEventListener('click', function () {
          const log = getSelectedLog();
          if (log) copyTextToClipboard(formatRawLog(log), 'raw log');
        });
      }
      if (copyJsonBtn) {
        copyJsonBtn.addEventListener('click', function () {
          const log = getSelectedLog();
          if (log) copyTextToClipboard(JSON.stringify(log, null, 2), 'JSON');
        });
      }

      if (searchInput) {
        searchInput.addEventListener('input', function () {
          scheduleSearch(searchInput.value);
        });

        searchInput.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            jumpToMatch(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            if (drawerOpen) {
              e.preventDefault();
              e.stopPropagation();
              closeDetailDrawer();
            } else if (searchInput.value.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              searchInput.value = '';
              applySearchNow('', useRegex);
            } else {
              searchInput.blur();
            }
          }
        });
      }

      if (regexToggleBtn) {
        regexToggleBtn.addEventListener('click', function () {
          applySearchNow(searchInput ? searchInput.value : searchQuery, !useRegex);
          if (searchInput) searchInput.focus();
        });
      }

      if (searchClearBtn) {
        searchClearBtn.addEventListener('click', function () {
          if (searchInput) {
            searchInput.value = '';
            searchInput.focus();
          }
          applySearchNow('', useRegex);
        });
      }

      if (nextMatchBtn) {
        nextMatchBtn.addEventListener('click', function () {
          jumpToMatch(1);
        });
      }

      if (prevMatchBtn) {
        prevMatchBtn.addEventListener('click', function () {
          jumpToMatch(-1);
        });
      }

      if (typeof win.addEventListener === 'function') {
        win.addEventListener('resize', function () {
          measureLayoutSizes();
          if (isPinnedToBottom) {
            scrollToBottom(true);
          }
          timelineDirty = true;
          renderVirtualWindow();
          renderTimelineCanvas();
        });
      }

      // Keyboard-first command flow
      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('keydown', function (e) {
          const target = e.target;
          const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
          const isEditable =
            tag === 'INPUT' ||
            tag === 'TEXTAREA' ||
            tag === 'SELECT' ||
            Boolean(target && target.isContentEditable);
          const hasModifier = e.ctrlKey || e.metaKey || e.altKey;

          if (e.key === 'Escape') {
            if (drawerOpen) {
              e.preventDefault();
              closeDetailDrawer();
            } else if (searchQuery.length > 0) {
              e.preventDefault();
              if (searchInput) searchInput.value = '';
              applySearchNow('', useRegex);
            }
            return;
          }

          if (e.key === '/' && !isEditable && !hasModifier) {
            if (searchInput) {
              e.preventDefault();
              searchInput.focus();
              if (typeof searchInput.select === 'function') {
                searchInput.select();
              }
            }
            return;
          }

          if ((e.key === 'p' || e.key === 'P') && !isEditable && !hasModifier) {
            if (e.repeat) return;
            e.preventDefault();
            toggleStream();
            return;
          }

          if ((e.key === 'b' || e.key === 'B') && !isEditable && !hasModifier) {
            if (e.repeat) return;
            e.preventDefault();
            toggleBookmarkedOnly();
            return;
          }

          if (drawerOpen && !isEditable && !hasModifier) {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              stepDetailDrawer(-1);
              return;
            }
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              stepDetailDrawer(1);
              return;
            }
          }
        });
      }
    }

    // Boot sequence
    initNodePool();
    measureLayoutSizes();
    allLogs = generator.generateInitialLogs(initialCount, { seed: opts.seed, resetId: true });
    for (let i = 0; i < allLogs.length; i++) {
      registerService(allLogs[i].service);
    }
    renderServiceOptions();
    updateFilterPillsUI();
    updateBookmarkUI();
    rebuildFilteredIndex({ preserveCursor: false });
    scrollToBottom(true);
    renderVirtualWindow();
    renderTimelineCanvas();
    bindEvents();

    if (opts.autoStartStream !== false) {
      streamController = generator.createLogStream({
        ratePerSecond: STREAM_RATE,
        batchIntervalMs: 200,
        onBatch: enqueueLogs
      });
      streamController.start();
    }
    updateStreamUI();

    return {
      getState: function () {
        return {
          totalLogs: allLogs.length,
          filteredCount: filteredIndices.length,
          matchCount: matchPositions.length,
          currentMatchCursor,
          activeMatchFilteredPos,
          activeLevels: Array.from(activeLevels),
          activeService,
          bookmarkedOnly,
          bookmarkCount: bookmarkedIds.size,
          drawerOpen,
          selectedLogId,
          selectedFilteredPos,
          isPinnedToBottom,
          isProgrammaticScroll,
          regexError: activeMatcher.valid ? '' : activeMatcher.error,
          renderedDomNodes: getDomNodeCount(),
          visibleRowCount: rowPool.filter(function (r) {
            return r.root.style.display !== 'none';
          }).length,
          scrollTop: viewport.scrollTop,
          scrollHeight: viewport.scrollHeight,
          clientHeight: viewport.clientHeight
        };
      },
      getRowPool: function () {
        return rowPool;
      },
      getFilteredLog: function (filteredPos) {
        const idx = filteredIndices[filteredPos];
        return idx !== undefined ? allLogs[idx] : null;
      },
      getMatchPositions: function () {
        return matchPositions.slice();
      },
      getTimelineBuckets: function () {
        return timelineBuckets.slice();
      },
      renderVirtualWindow,
      toggleLevelFilter,
      setServiceFilter,
      applyPreset,
      applySearchNow,
      jumpToMatch,
      openDetailByFilteredPos,
      closeDetailDrawer,
      stepDetailDrawer,
      toggleBookmark,
      toggleBookmarkedOnly,
      exportFiltered,
      scrubToBucket,
      enqueueLogs,
      flushIncomingQueue,
      handleScroll,
      scrollToBottom,
      toggleStream,
      destroy: function () {
        if (streamController) streamController.stop();
        if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
        if (copyFeedbackTimer !== null) clearTimeout(copyFeedbackTimer);
        if (toastTimer !== null) clearTimeout(toastTimer);
        if (flushRafId !== null) caf(flushRafId);
        if (programmaticResetRafId !== null) caf(programmaticResetRafId);
      }
    };
  }

  const api = {
    ROW_HEIGHT,
    MAX_DOM_NODES,
    OVERSCAN,
    MAX_VIEWPORT_ROWS,
    INITIAL_LOG_COUNT,
    STREAM_RATE,
    MEMORY_CAP,
    serializeLogs,
    createApp
  };

  root.LogStreamApp = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined' && !root.__LOGSTREAM_NO_AUTOBOOT__) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        if (document.getElementById('log-viewport')) {
          root.logStreamInstance = createApp();
        }
      });
    } else if (document.getElementById('log-viewport')) {
      root.logStreamInstance = createApp();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
