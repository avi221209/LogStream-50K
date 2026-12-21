(function (root) {
  'use strict';

  const LEVELS = Object.freeze(['INFO', 'WARN', 'ERROR', 'DEBUG']);

  const SERVICES = Object.freeze([
    'api-gateway',
    'auth-service',
    'billing-worker',
    'pg-primary',
    'redis-cache',
    'ingest-pipeline',
    'scheduler',
    'edge-proxy',
    'search-indexer',
    'notification-svc'
  ]);

  const REGIONS = Object.freeze(['ap-south-1', 'us-east-1', 'eu-west-1']);

  const ROUTES = Object.freeze([
    '/v1/orders',
    '/v1/sessions',
    '/v1/payments/charge',
    '/v2/search',
    '/v1/webhooks/stripe',
    '/v1/users/profile',
    '/v1/events/batch',
    '/healthz',
    '/v1/invoices/export',
    '/v1/metrics/push'
  ]);

  const INFO_TEMPLATES = Object.freeze([
    (r, s) => `POST ${ROUTES[r % ROUTES.length]} 200 OK latency=${12 + (s % 88)}ms trace=${hexId(s)}`,
    (r, s) => `GET ${ROUTES[r % ROUTES.length]} 200 OK latency=${4 + (s % 42)}ms bytes=${512 + (s % 16384)}`,
    (r, s) => `Session refreshed for user=usr_${10000 + (s % 89999)} ttl=3600s trace=${hexId(s)}`,
    (r, s) => `Batch commit completed rows=${10 + (s % 240)} duration=${8 + (s % 65)}ms shard=${r % 8}`,
    (r, s) => `Cache hit key=cfg:tenant_${100 + (s % 900)} latency=${1 + (s % 4)}ms region=ap-south-1`,
    (r, s) => `Webhook delivered attempt=1 status=202 endpoint=partner_${r % 12} trace=${hexId(s)}`,
    (r, s) => `Connection pool healthy active=${4 + (s % 18)} idle=${6 + (s % 14)} max=32`,
    (r, s) => `Job completed queue=default job_id=job_${hexId(s)} runtime=${25 + (s % 410)}ms`
  ]);

  const DEBUG_TEMPLATES = Object.freeze([
    (r, s) => `SQL SELECT * FROM events WHERE tenant_id=${100 + (s % 900)} LIMIT 50 took=${1 + (s % 12)}ms`,
    (r, s) => `Cache miss key=perm:usr_${10000 + (s % 89999)} fallback=pg-primary trace=${hexId(s)}`,
    (r, s) => `Token signature verified alg=RS256 kid=k${(r % 4) + 1} skew=${s % 90}ms`,
    (r, s) => `GC minor pause duration=${1 + (s % 7)}ms heap_used=${210 + (s % 420)}MB`,
    (r, s) => `Worker heartbeat ack node=wrk-${(r % 6) + 1} load=${(0.15 + (s % 180) / 100).toFixed(2)}`,
    (r, s) => `Serializer encoded payload_items=${1 + (s % 30)} codec=msgpack bytes=${128 + (s % 4096)}`
  ]);

  const WARN_TEMPLATES = Object.freeze([
    (r, s) => `Slow query detected table=audit_logs duration=${420 + (s % 1400)}ms trace=${hexId(s)}`,
    (r, s) => `Retry scheduled attempt=${1 + (r % 3)}/3 upstream=${SERVICES[r % SERVICES.length]} backoff=${150 * ((r % 3) + 1)}ms`,
    (r, s) => `Rate limit approaching tenant=t_${200 + (s % 500)} usage=${82 + (s % 16)}% window=60s`,
    (r, s) => `Memory pressure warning heap_used=${78 + (s % 15)}% rss=${1420 + (s % 380)}MB`,
    (r, s) => `TLS certificate expires in ${5 + (r % 20)} days host=edge-${(r % 4) + 1}.internal`,
    (r, s) => `Replication lag elevated replica=pg-read-${(r % 2) + 1} lag=${650 + (s % 1900)}ms`
  ]);

  const ERROR_TEMPLATES = Object.freeze([
    (r, s) => `Upstream timeout after 5000ms route=${ROUTES[r % ROUTES.length]} status=504 trace=${hexId(s)}`,
    (r, s) => `Connection pool exhausted db=pg-primary waiting=${5 + (s % 34)} active=32 max=32`,
    (r, s) => `Circuit breaker OPEN service=${SERVICES[r % SERVICES.length]} error_rate=${28 + (s % 55)}% cooldown=30s`,
    (r, s) => `Unhandled exception ECONNRESET socket hang up worker=billing-${(r % 4) + 1} trace=${hexId(s)}`,
    (r, s) => `HTTP 503 Service Unavailable downstream=payments-api retryable=true trace=${hexId(s)}`,
    (r, s) => `Dead-letter enqueue failed topic=invoice.events partition=${r % 12} code=BROKER_TIMEOUT`
  ]);

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function pad3(n) {
    if (n < 10) return '00' + n;
    if (n < 100) return '0' + n;
    return String(n);
  }

  function hexId(seed) {
    return ((seed * 2654435761) >>> 0).toString(16).padStart(8, '0').slice(0, 8);
  }

  // Fast local HH:MM:SS.mmm formatter avoiding Date.toISOString() overhead across 50k rows
  function formatTimestamp(ms) {
    const d = new Date(ms);
    return (
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes()) +
      ':' +
      pad2(d.getSeconds()) +
      '.' +
      pad3(d.getMilliseconds())
    );
  }

  // Deterministic-friendly fast PRNG (Mulberry32)
  function createRng(seed) {
    let state = seed >>> 0;
    return function nextInt(max) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const u = (t ^ (t >>> 14)) >>> 0;
      return max ? u % max : u;
    };
  }

  const defaultRng = createRng((Date.now() ^ 0x51a7c3) >>> 0);
  let nextLogId = 1;

  function pickLevel(roll) {
    // Realistic production mix: ~62% INFO, ~18% DEBUG, ~13% WARN, ~7% ERROR
    if (roll < 62) return 'INFO';
    if (roll < 80) return 'DEBUG';
    if (roll < 93) return 'WARN';
    return 'ERROR';
  }

  function createLogEntry(timestampMs, rng) {
    const r = rng || defaultRng;
    const id = nextLogId++;
    const level = pickLevel(r(100));
    const service = SERVICES[r(SERVICES.length)];
    const seedA = r(100000);
    const seedB = r(1000000);

    let message;
    if (level === 'INFO') {
      message = INFO_TEMPLATES[seedA % INFO_TEMPLATES.length](seedA, seedB);
    } else if (level === 'DEBUG') {
      message = DEBUG_TEMPLATES[seedA % DEBUG_TEMPLATES.length](seedA, seedB);
    } else if (level === 'WARN') {
      message = WARN_TEMPLATES[seedA % WARN_TEMPLATES.length](seedA, seedB);
    } else {
      message = ERROR_TEMPLATES[seedA % ERROR_TEMPLATES.length](seedA, seedB);
    }

    return {
      id,
      timestamp: formatTimestamp(timestampMs != null ? timestampMs : Date.now()),
      level,
      service,
      message,
      meta: {
        traceId: hexId(seedB),
        host: service + '-' + ((seedA % 4) + 1),
        region: REGIONS[seedA % REGIONS.length],
        pid: 1000 + (seedB % 8999)
      }
    };
  }

  function generateInitialLogs(count, options) {
    const total = typeof count === 'number' && count >= 0 ? Math.floor(count) : 50000;
    const opts = options || {};
    const rng = typeof opts.seed === 'number' ? createRng(opts.seed) : defaultRng;
    const now = typeof opts.endTimeMs === 'number' ? opts.endTimeMs : Date.now();
    // Spread 50,000 logs chronologically over roughly the last ~33 minutes (~40ms spacing)
    const stepMs = 40;
    const startMs = now - total * stepMs;

    if (opts.resetId) {
      nextLogId = 1;
    }

    const logs = new Array(total);
    for (let i = 0; i < total; i++) {
      logs[i] = createLogEntry(startMs + i * stepMs, rng);
    }
    return logs;
  }

  function createLogStream(options) {
    const opts = options || {};
    const ratePerSecond = typeof opts.ratePerSecond === 'number' ? opts.ratePerSecond : 25;
    const batchIntervalMs = typeof opts.batchIntervalMs === 'number' ? opts.batchIntervalMs : 200;
    const onBatch = typeof opts.onBatch === 'function' ? opts.onBatch : function () {};

    let timerId = null;
    let running = false;
    let carry = 0;

    function emitTick() {
      const exactCount = (ratePerSecond * batchIntervalMs) / 1000 + carry;
      const batchSize = Math.floor(exactCount);
      carry = exactCount - batchSize;
      if (batchSize <= 0) return;

      const now = Date.now();
      const batch = new Array(batchSize);
      const spacing = batchSize > 1 ? batchIntervalMs / batchSize : 0;
      for (let i = 0; i < batchSize; i++) {
        batch[i] = createLogEntry(now - Math.round((batchSize - 1 - i) * spacing));
      }
      onBatch(batch);
    }

    function start() {
      if (running) return;
      running = true;
      timerId = setInterval(emitTick, batchIntervalMs);
    }

    function pause() {
      if (!running) return;
      running = false;
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    function resume() {
      start();
    }

    function stop() {
      pause();
      carry = 0;
    }

    return {
      start,
      pause,
      resume,
      stop,
      isRunning: function () {
        return running;
      },
      getRate: function () {
        return running ? ratePerSecond : 0;
      },
      getTargetRate: function () {
        return ratePerSecond;
      }
    };
  }

  const api = {
    LEVELS,
    SERVICES,
    formatTimestamp,
    createLogEntry,
    generateInitialLogs,
    createLogStream
  };

  root.LogGenerator = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
