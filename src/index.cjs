'use strict';

/**
 * rate-limit-kit — zero-dependency rate limiting for Node.js >= 18.
 * Algorithms: token bucket, fixed window, sliding window (log).
 * Adapters: Express middleware, Fastify plugin/hook, plain http wrapper.
 * All adapters use duck typing — no framework is ever required/imported.
 */

/** @typedef {'token-bucket'|'fixed-window'|'sliding-window'} Algorithm */
/**
 * @typedef {Object} ConsumeResult
 * @property {boolean} allowed
 * @property {number} limit
 * @property {number} remaining
 * @property {number} count      Hits/tokens used in the current window (approx. for token bucket).
 * @property {number} resetTime  Epoch ms when the limit fully resets / a token is available.
 * @property {number} resetSeconds Seconds until resetTime (ceil, >= 0).
 * @property {number} retryAfter Seconds to wait before retrying (0 when allowed).
 * @property {string} key
 */

const ALGORITHMS = new Set(['token-bucket', 'fixed-window', 'sliding-window']);

function assertPositive(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`rate-limit-kit: "${name}" must be a positive finite number, got ${value}`);
  }
}

/**
 * In-memory per-key store with TTL cleanup.
 * Any object with get/set/delete/clear/keys can be supplied as a custom store
 * (e.g. a Map). For multi-process limits use your own shared store with the
 * same synchronous interface — see README FAQ.
 */
class MemoryStore {
  /** @param {{cleanupIntervalMs?: number}} [options] */
  constructor(options = {}) {
    this.map = new Map();
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
    this._timer = null;
    if (this.cleanupIntervalMs > 0) {
      this._timer = setInterval(() => this.cleanup(), this.cleanupIntervalMs);
      if (typeof this._timer.unref === 'function') this._timer.unref();
    }
  }
  get(key) { return this.map.get(key); }
  set(key, value) { this.map.set(key, value); return this; }
  delete(key) { return this.map.delete(key); }
  clear() { this.map.clear(); }
  keys() { return this.map.keys(); }
  get size() { return this.map.size; }
  /** Remove entries whose expiresAt has passed. @param {number} [now] @returns {number} removed count */
  cleanup(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of this.map) {
      if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt <= now) {
        this.map.delete(key);
        removed++;
      }
    }
    return removed;
  }
  /** Stop the cleanup timer. */
  destroy() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}

/**
 * Default key generator: client IP.
 * Checks req.ip (Express/Fastify), x-forwarded-for (first hop),
 * socket/connection remoteAddress, and req.raw.* (Fastify raw request).
 * @param {any} req
 * @returns {string}
 */
function ipKeyGenerator(req) {
  if (!req) return 'unknown';
  if (typeof req.ip === 'string' && req.ip) return req.ip;
  const headers = req.headers || (req.raw && req.raw.headers) || {};
  const xff = headers['x-forwarded-for'];
  if (xff) {
    const first = String(Array.isArray(xff) ? xff[0] : xff).split(',')[0].trim();
    if (first) return first;
  }
  const sock = req.socket || req.connection || (req.raw && (req.raw.socket || req.raw.connection));
  if (sock && sock.remoteAddress) return sock.remoteAddress;
  return 'unknown';
}

class RateLimiter {
  /**
   * @param {Object} [options]
   * @param {Algorithm} [options.algorithm='fixed-window']
   * @param {number} [options.limit] Max requests per window / bucket capacity. Alias: max.
   * @param {number} [options.max] Alias for limit.
   * @param {number} [options.windowMs=60000] Window length (fixed/sliding). For token bucket, refill period if refillRate omitted.
   * @param {number} [options.capacity] Token bucket capacity (defaults to limit).
   * @param {number} [options.refillRate] Tokens added per refillIntervalMs (token bucket).
   * @param {number} [options.refillIntervalMs=1000] Token bucket refill interval.
   * @param {MemoryStore|Map} [options.store] Custom store.
   * @param {number} [options.cleanupIntervalMs] Passed to the default MemoryStore.
   * @param {() => number} [options.now] Clock injection (testing).
   */
  constructor(options = {}) {
    this.algorithm = options.algorithm ?? 'fixed-window';
    if (!ALGORITHMS.has(this.algorithm)) {
      throw new TypeError(`rate-limit-kit: unknown algorithm "${this.algorithm}". Use token-bucket, fixed-window or sliding-window.`);
    }
    this.limit = options.limit ?? options.max ?? options.capacity ?? 100;
    assertPositive('limit', this.limit);
    this.windowMs = options.windowMs ?? 60_000;
    assertPositive('windowMs', this.windowMs);
    this.capacity = options.capacity ?? this.limit;
    assertPositive('capacity', this.capacity);
    if (this.algorithm === 'token-bucket') this.limit = this.capacity;
    this.refillIntervalMs = options.refillIntervalMs ?? 1000;
    assertPositive('refillIntervalMs', this.refillIntervalMs);
    // Default refill: full bucket per windowMs.
    this.refillRate = options.refillRate ?? (this.capacity * this.refillIntervalMs) / this.windowMs;
    assertPositive('refillRate', this.refillRate);
    this.store = options.store ?? new MemoryStore({ cleanupIntervalMs: options.cleanupIntervalMs });
    this._now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  _result(key, allowed, remaining, count, resetTime, now) {
    const resetSeconds = Math.max(0, Math.ceil((resetTime - now) / 1000));
    return {
      allowed,
      limit: this.limit,
      remaining: Math.max(0, Math.floor(remaining)),
      count,
      resetTime,
      resetSeconds,
      retryAfter: allowed ? 0 : Math.max(1, resetSeconds),
      key,
    };
  }

  /**
   * Try to consume `cost` units for `key`.
   * @param {string} key
   * @param {number} [cost=1]
   * @returns {ConsumeResult}
   */
  consume(key = 'global', cost = 1) {
    assertPositive('cost', cost);
    key = String(key);
    const now = this._now();
    if (this.algorithm === 'fixed-window') return this._fixed(key, cost, now);
    if (this.algorithm === 'sliding-window') return this._sliding(key, cost, now);
    return this._token(key, cost, now);
  }

  /** Peek without consuming. @param {string} key @returns {ConsumeResult} */
  peek(key = 'global') {
    // Implemented as consume-then-refund only when it would be allowed is
    // wrong for token refill timing, so compute per-algorithm read-only.
    key = String(key);
    const now = this._now();
    const entry = this.store.get(key);
    if (!entry) return this._result(key, true, this.limit, 0, now + this.windowMs, now);
    if (this.algorithm === 'fixed-window') {
      if (now >= entry.resetTime) return this._result(key, true, this.limit, 0, now + this.windowMs, now);
      return this._result(key, entry.count < this.limit, this.limit - entry.count, entry.count, entry.resetTime, now);
    }
    if (this.algorithm === 'sliding-window') {
      const cutoff = now - this.windowMs;
      const live = entry.hits.filter((h) => h.t > cutoff);
      const count = live.reduce((s, h) => s + h.cost, 0);
      const reset = live.length ? live[0].t + this.windowMs : now + this.windowMs;
      return this._result(key, count < this.limit, this.limit - count, count, reset, now);
    }
    const tokens = Math.min(this.capacity, entry.tokens + ((now - entry.lastRefill) / this.refillIntervalMs) * this.refillRate);
    const reset = tokens >= this.capacity ? now : now + ((this.capacity - tokens) / this.refillRate) * this.refillIntervalMs;
    return this._result(key, tokens >= 1, tokens, Math.round(this.capacity - tokens), reset, now);
  }

  /**
   * Give back `cost` units (used by skipSuccessful/FailedRequests).
   * @param {string} key @param {number} [cost=1]
   */
  refund(key = 'global', cost = 1) {
    key = String(key);
    const entry = this.store.get(key);
    if (!entry) return;
    const now = this._now();
    if (this.algorithm === 'fixed-window') {
      if (now < entry.resetTime) entry.count = Math.max(0, entry.count - cost);
    } else if (this.algorithm === 'sliding-window') {
      let left = cost;
      while (left > 0 && entry.hits.length) {
        const last = entry.hits[entry.hits.length - 1];
        const take = Math.min(last.cost, left);
        last.cost -= take;
        left -= take;
        if (last.cost <= 0) entry.hits.pop();
      }
    } else {
      this._refill(entry, now);
      entry.tokens = Math.min(this.capacity, entry.tokens + cost);
    }
  }
  /** Alias for refund(). */
  decrement(key, cost) { return this.refund(key, cost); }

  /** Remove one key, or all keys when omitted. */
  reset(key) {
    if (key === undefined) {
      if (typeof this.store.clear === 'function') this.store.clear();
    } else {
      this.store.delete(String(key));
    }
  }

  /** Stop background cleanup (if the store has a timer). */
  destroy() {
    if (this.store && typeof this.store.destroy === 'function') this.store.destroy();
  }

  _fixed(key, cost, now) {
    let entry = this.store.get(key);
    if (!entry || now >= entry.resetTime) {
      entry = { count: 0, resetTime: now + this.windowMs, expiresAt: now + this.windowMs };
      this.store.set(key, entry);
    }
    if (entry.count + cost > this.limit) {
      return this._result(key, false, this.limit - entry.count, entry.count, entry.resetTime, now);
    }
    entry.count += cost;
    return this._result(key, true, this.limit - entry.count, entry.count, entry.resetTime, now);
  }

  _sliding(key, cost, now) {
    let entry = this.store.get(key);
    if (!entry) {
      entry = { hits: [], expiresAt: now + this.windowMs };
      this.store.set(key, entry);
    }
    const cutoff = now - this.windowMs;
    entry.hits = entry.hits.filter((h) => h.t > cutoff);
    const count = entry.hits.reduce((s, h) => s + h.cost, 0);
    const reset = entry.hits.length ? entry.hits[0].t + this.windowMs : now + this.windowMs;
    if (count + cost > this.limit) {
      entry.expiresAt = reset;
      return this._result(key, false, this.limit - count, count, reset, now);
    }
    entry.hits.push({ t: now, cost });
    entry.expiresAt = now + this.windowMs;
    const newReset = entry.hits[0].t + this.windowMs;
    return this._result(key, true, this.limit - count - cost, count + cost, newReset, now);
  }

  _refill(entry, now) {
    const elapsed = now - entry.lastRefill;
    if (elapsed > 0) {
      entry.tokens = Math.min(this.capacity, entry.tokens + (elapsed / this.refillIntervalMs) * this.refillRate);
      entry.lastRefill = now;
    }
    // Bucket is irrelevant once it would be full again.
    entry.expiresAt = now + ((this.capacity - entry.tokens) / this.refillRate) * this.refillIntervalMs + this.refillIntervalMs;
  }

  _token(key, cost, now) {
    let entry = this.store.get(key);
    if (!entry) {
      entry = { tokens: this.capacity, lastRefill: now, expiresAt: now + this.windowMs };
      this.store.set(key, entry);
    }
    this._refill(entry, now);
    if (entry.tokens < cost) {
      const waitMs = ((cost - entry.tokens) / this.refillRate) * this.refillIntervalMs;
      return this._result(key, false, entry.tokens, Math.round(this.capacity - entry.tokens), now + waitMs, now);
    }
    entry.tokens -= cost;
    this._refill(entry, now); // refresh expiresAt after spending
    const fullAt = now + ((this.capacity - entry.tokens) / this.refillRate) * this.refillIntervalMs;
    return this._result(key, true, entry.tokens, Math.round(this.capacity - entry.tokens), fullAt, now);
  }
}

/** @param {ConstructorParameters<typeof RateLimiter>[0]} [options] @returns {RateLimiter} */
function createRateLimiter(options) { return new RateLimiter(options); }
/** Token bucket: bursts up to capacity, refills steadily. */
function createTokenBucket(options = {}) { return new RateLimiter({ ...options, algorithm: 'token-bucket' }); }
/** Fixed window: counter resets every windowMs. */
function createFixedWindow(options = {}) { return new RateLimiter({ ...options, algorithm: 'fixed-window' }); }
/** Sliding window log: exact rolling window. */
function createSlidingWindow(options = {}) { return new RateLimiter({ ...options, algorithm: 'sliding-window' }); }

/* ---------------- shared adapter helpers ---------------- */

function normalizeAdapterOptions(options = {}) {
  const limiter = options.limiter ?? createRateLimiter(options);
  return {
    limiter,
    keyGenerator: options.keyGenerator ?? ipKeyGenerator,
    skip: options.skip,
    skipSuccessfulRequests: Boolean(options.skipSuccessfulRequests),
    skipFailedRequests: Boolean(options.skipFailedRequests),
    cost: options.cost ?? 1,
    statusCode: options.statusCode ?? 429,
    message: options.message ?? { error: 'Too Many Requests', message: 'Rate limit exceeded. Please retry later.' },
    handler: options.handler,
    headers: options.headers !== false,
  };
}

function resolveCost(cost, req) {
  const value = typeof cost === 'function' ? cost(req) : cost;
  assertPositive('cost', value);
  return value;
}

function headerPairs(result) {
  return [
    ['X-RateLimit-Limit', String(result.limit)],
    ['X-RateLimit-Remaining', String(result.remaining)],
    ['X-RateLimit-Reset', String(Math.ceil(result.resetTime / 1000))],
  ];
}

function bodyFor(opts, result) {
  const base = typeof opts.message === 'string' ? { error: opts.message } : { ...opts.message };
  return { ...base, retryAfter: result.retryAfter };
}

function maybeRefundOnFinish(opts, key, cost, statusCode) {
  const successful = statusCode < 400;
  if ((successful && opts.skipSuccessfulRequests) || (!successful && opts.skipFailedRequests)) {
    opts.limiter.refund(key, cost);
  }
}

/* ---------------- Express ---------------- */

/**
 * Express-style middleware (duck-typed: works with Express 4/5 and any
 * framework exposing req/res/next + res.setHeader/status/json).
 * @param {Object} [options] RateLimiter options plus:
 * @param {(req:any)=>string} [options.keyGenerator]
 * @param {(req:any)=>boolean|Promise<boolean>} [options.skip]
 * @param {boolean} [options.skipSuccessfulRequests]
 * @param {boolean} [options.skipFailedRequests]
 * @param {number|((req:any)=>number)} [options.cost=1]
 * @param {string|Object} [options.message] 429 JSON body (retryAfter is added).
 * @param {(req:any,res:any,result:ConsumeResult)=>void} [options.handler] Custom 429 handler.
 * @param {boolean} [options.headers=true]
 * @returns {(req:any,res:any,next:Function)=>Promise<void>} middleware with .limiter attached
 */
function rateLimit(options = {}) {
  const opts = normalizeAdapterOptions(options);
  const middleware = async function rateLimitMiddleware(req, res, next) {
    try {
      if (opts.skip && (await opts.skip(req))) return next();
      const key = String(await opts.keyGenerator(req));
      const cost = resolveCost(opts.cost, req);
      const result = opts.limiter.consume(key, cost);
      req.rateLimit = result;
      if (opts.headers && typeof res.setHeader === 'function') {
        for (const [name, value] of headerPairs(result)) res.setHeader(name, value);
        if (!result.allowed) res.setHeader('Retry-After', String(result.retryAfter));
      }
      if (!result.allowed) {
        if (opts.handler) return opts.handler(req, res, result);
        if (typeof res.status === 'function' && typeof res.json === 'function') {
          return res.status(opts.statusCode).json(bodyFor(opts, result));
        }
        res.statusCode = opts.statusCode;
        if (typeof res.setHeader === 'function') res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(bodyFor(opts, result)));
      }
      if ((opts.skipSuccessfulRequests || opts.skipFailedRequests) && typeof res.on === 'function') {
        res.on('finish', () => maybeRefundOnFinish(opts, key, cost, res.statusCode || 200));
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
  middleware.limiter = opts.limiter;
  return middleware;
}
const expressRateLimit = rateLimit;

/* ---------------- Fastify ---------------- */

/**
 * Fastify onRequest hook (duck-typed: request.ip / reply.header/code/send).
 * @param {Object} [options] Same options as rateLimit().
 * @returns {(request:any, reply:any)=>Promise<void>} hook with .limiter attached
 */
function createFastifyHook(options = {}) {
  const opts = normalizeAdapterOptions(options);
  const hook = async function rateLimitHook(request, reply) {
    if (opts.skip && (await opts.skip(request))) return;
    const key = String(await opts.keyGenerator(request));
    const cost = resolveCost(opts.cost, request);
    const result = opts.limiter.consume(key, cost);
    request.rateLimit = result;
    // Remember for the onResponse refund (plugin mode) / finish listener.
    request._rateLimitKit = { key, cost, opts };
    if (opts.headers) {
      for (const [name, value] of headerPairs(result)) {
        if (typeof reply.header === 'function') reply.header(name, value);
        else if (reply.raw && typeof reply.raw.setHeader === 'function') reply.raw.setHeader(name, value);
      }
      if (!result.allowed) {
        if (typeof reply.header === 'function') reply.header('Retry-After', String(result.retryAfter));
        else if (reply.raw) reply.raw.setHeader('Retry-After', String(result.retryAfter));
      }
    }
    if (!result.allowed) {
      if (opts.handler) return opts.handler(request, reply, result);
      if (typeof reply.code === 'function' && typeof reply.send === 'function') {
        return reply.code(opts.statusCode).send(bodyFor(opts, result));
      }
      reply.raw.statusCode = opts.statusCode;
      reply.raw.setHeader('Content-Type', 'application/json');
      return reply.raw.end(JSON.stringify(bodyFor(opts, result)));
    }
    if ((opts.skipSuccessfulRequests || opts.skipFailedRequests) && reply.raw && typeof reply.raw.on === 'function') {
      reply.raw.on('finish', () => maybeRefundOnFinish(opts, key, cost, reply.raw.statusCode || reply.statusCode || 200));
    }
  };
  hook.limiter = opts.limiter;
  return hook;
}

/**
 * Fastify plugin: `await fastify.register(fastifyRateLimit, { limit: 100, windowMs: 60000 })`
 * or `fastify.register(fastifyRateLimit({ limit: 5 }))`.
 * @param {Object} [options]
 */
function fastifyRateLimit(options = {}) {
  const plugin = async function rateLimitPlugin(fastify, pluginOptions = {}) {
    const merged = { ...options, ...pluginOptions };
    const hook = createFastifyHook(merged);
    fastify.addHook('onRequest', hook);
    if (typeof fastify.decorate === 'function' && !fastify.rateLimitKit) {
      try { fastify.decorate('rateLimitKit', hook.limiter); } catch { /* already decorated */ }
    }
  };
  // Allow fastify-plugin style metadata without depending on fastify-plugin.
  plugin[Symbol.for('skip-override')] = true;
  plugin.limiter = null; // real limiter is created on register (options may come from register)
  return plugin;
}
const fastifyPlugin = fastifyRateLimit;

/* ---------------- Plain http ---------------- */

/**
 * Wrap a plain `http.createServer` handler.
 * @param {(req:any,res:any)=>any} handler
 * @param {Object} [options] Same options as rateLimit().
 * @returns {(req:any,res:any)=>Promise<any>} handler with .limiter attached
 */
function withRateLimit(handler, options = {}) {
  if (typeof handler !== 'function') throw new TypeError('rate-limit-kit: withRateLimit(handler, options) needs a handler function');
  const opts = normalizeAdapterOptions(options);
  const wrapped = async function rateLimitedHandler(req, res) {
    if (opts.skip && (await opts.skip(req))) return handler(req, res);
    const key = String(await opts.keyGenerator(req));
    const cost = resolveCost(opts.cost, req);
    const result = opts.limiter.consume(key, cost);
    req.rateLimit = result;
    if (opts.headers && typeof res.setHeader === 'function') {
      for (const [name, value] of headerPairs(result)) res.setHeader(name, value);
      if (!result.allowed) res.setHeader('Retry-After', String(result.retryAfter));
    }
    if (!result.allowed) {
      if (opts.handler) return opts.handler(req, res, result);
      const body = JSON.stringify(bodyFor(opts, result));
      res.writeHead(opts.statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    if ((opts.skipSuccessfulRequests || opts.skipFailedRequests) && typeof res.on === 'function') {
      res.on('finish', () => maybeRefundOnFinish(opts, key, cost, res.statusCode || 200));
    }
    return handler(req, res);
  };
  wrapped.limiter = opts.limiter;
  return wrapped;
}
const httpRateLimit = withRateLimit;

module.exports = {
  RateLimiter,
  MemoryStore,
  createRateLimiter,
  createTokenBucket,
  createFixedWindow,
  createSlidingWindow,
  ipKeyGenerator,
  rateLimit,
  expressRateLimit,
  createFastifyHook,
  fastifyRateLimit,
  fastifyPlugin,
  withRateLimit,
  httpRateLimit,
  default: rateLimit,
};
