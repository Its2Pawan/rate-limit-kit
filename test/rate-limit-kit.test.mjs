import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import {
  createRateLimiter, createTokenBucket, createFixedWindow, createSlidingWindow,
  MemoryStore, ipKeyGenerator, rateLimit, createFastifyHook, fastifyRateLimit, withRateLimit,
} from '../src/index.mjs';

const require = createRequire(import.meta.url);
const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; };

test('fixed window allows up to limit then blocks', () => {
  const l = createFixedWindow({ limit: 3, windowMs: 60_000, cleanupIntervalMs: 0 });
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').remaining, 1);
  assert.equal(l.consume('a').remaining, 0);
  const blocked = l.consume('a');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1);
  l.destroy();
});

test('fixed window resets after windowMs', () => {
  const c = clock();
  const l = createFixedWindow({ limit: 1, windowMs: 1000, now: c.now, cleanupIntervalMs: 0 });
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, false);
  c.advance(1001);
  assert.equal(l.consume('a').allowed, true);
});

test('fixed window keys are independent', () => {
  const l = createFixedWindow({ limit: 1, cleanupIntervalMs: 0 });
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('b').allowed, true);
  assert.equal(l.consume('a').allowed, false);
});

test('max is an alias for limit', () => {
  const l = createRateLimiter({ max: 2, cleanupIntervalMs: 0 });
  assert.equal(l.limit, 2);
});

test('sliding window blocks and frees as hits age out', () => {
  const c = clock();
  const l = createSlidingWindow({ limit: 2, windowMs: 1000, now: c.now, cleanupIntervalMs: 0 });
  l.consume('a'); c.advance(500); l.consume('a');
  assert.equal(l.consume('a').allowed, false);
  c.advance(501); // first hit aged out, second still inside
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, false);
});

test('token bucket allows burst up to capacity', () => {
  const c = clock();
  const l = createTokenBucket({ capacity: 3, refillRate: 1, refillIntervalMs: 1000, now: c.now, cleanupIntervalMs: 0 });
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, false);
});

test('token bucket refills over time and caps at capacity', () => {
  const c = clock();
  const l = createTokenBucket({ capacity: 2, refillRate: 1, refillIntervalMs: 1000, now: c.now, cleanupIntervalMs: 0 });
  l.consume('a'); l.consume('a');
  c.advance(1000);
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('a').allowed, false);
  c.advance(60_000);
  assert.equal(l.peek('a').remaining, 2); // capped, not 62
});

test('token bucket default refill is full bucket per windowMs', () => {
  const c = clock();
  const l = createTokenBucket({ limit: 10, windowMs: 10_000, now: c.now, cleanupIntervalMs: 0 });
  for (let i = 0; i < 10; i++) l.consume('a');
  assert.equal(l.consume('a').allowed, false);
  c.advance(1000); // 1 token back
  assert.equal(l.consume('a').allowed, true);
});

test('cost > 1 consumes multiple units', () => {
  const l = createFixedWindow({ limit: 10, cleanupIntervalMs: 0 });
  assert.equal(l.consume('a', 4).remaining, 6);
  assert.equal(l.consume('a', 7).allowed, false);
  assert.equal(l.consume('a', 6).allowed, true);
});

test('refund gives units back (all algorithms)', () => {
  for (const make of [createFixedWindow, createSlidingWindow, createTokenBucket]) {
    const l = make({ limit: 1, capacity: 1, windowMs: 60_000, cleanupIntervalMs: 0 });
    assert.equal(l.consume('a').allowed, true);
    assert.equal(l.consume('a').allowed, false);
    l.refund('a');
    assert.equal(l.consume('a').allowed, true, make.name);
  }
});

test('peek does not consume', () => {
  const l = createFixedWindow({ limit: 2, cleanupIntervalMs: 0 });
  assert.equal(l.peek('a').remaining, 2);
  assert.equal(l.peek('a').remaining, 2);
  l.consume('a');
  assert.equal(l.peek('a').remaining, 1);
});

test('reset clears one key and all keys', () => {
  const l = createFixedWindow({ limit: 1, cleanupIntervalMs: 0 });
  l.consume('a'); l.consume('b');
  l.reset('a');
  assert.equal(l.consume('a').allowed, true);
  assert.equal(l.consume('b').allowed, false);
  l.reset();
  assert.equal(l.consume('b').allowed, true);
});

test('invalid options throw', () => {
  assert.throws(() => createRateLimiter({ algorithm: 'nope' }), TypeError);
  assert.throws(() => createRateLimiter({ limit: 0 }), TypeError);
  assert.throws(() => createRateLimiter({ windowMs: -1 }), TypeError);
  assert.throws(() => createFixedWindow({ limit: 1 }).consume('a', 0), TypeError);
});

test('MemoryStore cleanup removes expired entries only', () => {
  const s = new MemoryStore({ cleanupIntervalMs: 0 });
  s.set('old', { expiresAt: 100 });
  s.set('new', { expiresAt: 10_000 });
  s.set('forever', {});
  assert.equal(s.cleanup(1000), 1);
  assert.equal(s.size, 2);
  s.destroy();
});

test('ipKeyGenerator: req.ip, x-forwarded-for, socket, fallback', () => {
  assert.equal(ipKeyGenerator({ ip: '1.2.3.4' }), '1.2.3.4');
  assert.equal(ipKeyGenerator({ headers: { 'x-forwarded-for': '5.6.7.8, 9.9.9.9' } }), '5.6.7.8');
  assert.equal(ipKeyGenerator({ socket: { remoteAddress: '::1' } }), '::1');
  assert.equal(ipKeyGenerator({ raw: { socket: { remoteAddress: '10.0.0.1' } } }), '10.0.0.1');
  assert.equal(ipKeyGenerator({}), 'unknown');
  assert.equal(ipKeyGenerator(null), 'unknown');
});

/* --- adapter fakes (duck typing, no frameworks installed) --- */
function fakeExpressRes() {
  const { EventEmitter } = require('node:events');
  const res = new EventEmitter();
  res.headers = {}; res.statusCode = 200;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.emit('finish'); return res; };
  res.end = (body) => { res.body = body; res.emit('finish'); return res; };
  return res;
}

test('express middleware: passes, sets headers, then 429 JSON', async () => {
  const mw = rateLimit({ limit: 2, windowMs: 60_000, cleanupIntervalMs: 0 });
  const req = () => ({ ip: '1.1.1.1', headers: {} });
  let nexted = 0;
  const res1 = fakeExpressRes();
  await mw(req(), res1, () => nexted++);
  assert.equal(nexted, 1);
  assert.equal(res1.headers['x-ratelimit-limit'], '2');
  assert.equal(res1.headers['x-ratelimit-remaining'], '1');
  assert.ok(res1.headers['x-ratelimit-reset']);
  await mw(req(), fakeExpressRes(), () => nexted++);
  const res3 = fakeExpressRes();
  await mw(req(), res3, () => nexted++);
  assert.equal(nexted, 2);
  assert.equal(res3.statusCode, 429);
  assert.equal(res3.body.error, 'Too Many Requests');
  assert.ok(res3.body.retryAfter >= 1);
  assert.ok(res3.headers['retry-after']);
  mw.limiter.destroy();
});

test('express: custom keyGenerator, message, cost function and skip', async () => {
  const mw = rateLimit({
    limit: 5, cleanupIntervalMs: 0,
    keyGenerator: (req) => req.headers['x-api-key'],
    cost: (req) => (req.url === '/heavy' ? 5 : 1),
    message: { error: 'slow_down' },
    skip: (req) => req.url === '/health',
  });
  let nexted = 0;
  await mw({ url: '/health', headers: {} }, fakeExpressRes(), () => nexted++);
  await mw({ url: '/heavy', headers: { 'x-api-key': 'k1' } }, fakeExpressRes(), () => nexted++);
  const res = fakeExpressRes();
  await mw({ url: '/', headers: { 'x-api-key': 'k1' } }, res, () => nexted++);
  assert.equal(nexted, 2);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'slow_down');
});

test('express: skipSuccessfulRequests refunds 2xx hits', async () => {
  const mw = rateLimit({ limit: 1, windowMs: 60_000, skipSuccessfulRequests: true, cleanupIntervalMs: 0 });
  const req = () => ({ ip: '2.2.2.2', headers: {} });
  const res1 = fakeExpressRes();
  await mw(req(), res1, () => { res1.statusCode = 200; res1.emit('finish'); });
  let nexted = 0;
  await mw(req(), fakeExpressRes(), () => nexted++);
  assert.equal(nexted, 1);
});

test('express: skipFailedRequests refunds 4xx/5xx hits only', async () => {
  const mw = rateLimit({ limit: 1, windowMs: 60_000, skipFailedRequests: true, cleanupIntervalMs: 0 });
  const req = () => ({ ip: '3.3.3.3', headers: {} });
  const res1 = fakeExpressRes();
  await mw(req(), res1, () => { res1.statusCode = 500; res1.emit('finish'); });
  let nexted = 0;
  const res2 = fakeExpressRes();
  await mw(req(), res2, () => { nexted++; res2.statusCode = 200; res2.emit('finish'); });
  assert.equal(nexted, 1);
  const res3 = fakeExpressRes();
  await mw(req(), res3, () => nexted++);
  assert.equal(nexted, 1); // success was counted, now blocked
  assert.equal(res3.statusCode, 429);
});

test('express: custom handler replaces default 429 body', async () => {
  const mw = rateLimit({ limit: 1, cleanupIntervalMs: 0, handler: (req, res, result) => { res.statusCode = 429; res.body = `wait ${result.retryAfter}s`; } });
  const req = () => ({ ip: '4.4.4.4', headers: {} });
  await mw(req(), fakeExpressRes(), () => {});
  const res = fakeExpressRes();
  await mw(req(), res, () => {});
  assert.match(res.body, /^wait \d+s$/);
});

test('fastify hook: headers + 429 via reply.code().send()', async () => {
  const hook = createFastifyHook({ limit: 1, cleanupIntervalMs: 0 });
  const mkReply = () => {
    const reply = { headers: {}, statusCode: 200 };
    reply.header = (k, v) => { reply.headers[k.toLowerCase()] = v; return reply; };
    reply.code = (c) => { reply.statusCode = c; return reply; };
    reply.send = (b) => { reply.body = b; return reply; };
    return reply;
  };
  const req = () => ({ ip: '5.5.5.5', headers: {} });
  const r1 = mkReply(); await hook(req(), r1);
  assert.equal(r1.headers['x-ratelimit-remaining'], '0');
  const r2 = mkReply(); await hook(req(), r2);
  assert.equal(r2.statusCode, 429);
  assert.ok(r2.headers['retry-after']);
  assert.equal(r2.body.error, 'Too Many Requests');
});

test('fastify plugin registers onRequest hook and decorates', async () => {
  const hooks = {}; const decorated = {};
  const fakeFastify = {
    addHook: (name, fn) => { hooks[name] = fn; },
    decorate: (name, value) => { decorated[name] = value; },
  };
  await fastifyRateLimit()(fakeFastify, { limit: 1, cleanupIntervalMs: 0 });
  assert.equal(typeof hooks.onRequest, 'function');
  assert.ok(decorated.rateLimitKit);
  const reply = { headers: {}, header(k, v) { this.headers[k] = v; return this; }, code(c) { this.statusCode = c; return this; }, send(b) { this.body = b; return this; } };
  await hooks.onRequest({ ip: '6.6.6.6', headers: {} }, reply);
  await hooks.onRequest({ ip: '6.6.6.6', headers: {} }, reply);
  assert.equal(reply.statusCode, 429);
});

test('plain http wrapper: real server returns 429 with headers', async () => {
  const handler = withRateLimit((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, { limit: 2, windowMs: 60_000, cleanupIntervalMs: 0 });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const get = () => fetch(`http://127.0.0.1:${port}/`);
    assert.equal((await get()).status, 200);
    assert.equal((await get()).status, 200);
    const blocked = await get();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('x-ratelimit-limit'), '2');
    assert.equal(blocked.headers.get('x-ratelimit-remaining'), '0');
    assert.ok(blocked.headers.get('retry-after'));
    assert.equal((await blocked.json()).error, 'Too Many Requests');
  } finally {
    await new Promise((r) => server.close(r));
    handler.limiter.destroy();
  }
});

test('CJS entry exposes the same API', () => {
  const cjs = require('../src/index.cjs');
  for (const name of ['rateLimit', 'createTokenBucket', 'createFixedWindow', 'createSlidingWindow', 'fastifyRateLimit', 'withRateLimit', 'MemoryStore']) {
    assert.equal(typeof cjs[name], 'function', name);
  }
  const l = cjs.createFixedWindow({ limit: 1, cleanupIntervalMs: 0 });
  assert.equal(l.consume('x').allowed, true);
  assert.equal(l.consume('x').allowed, false);
});

test('custom Map store works', () => {
  const store = new Map();
  const l = createFixedWindow({ limit: 1, store });
  l.consume('a');
  assert.equal(store.size, 1);
  assert.equal(l.consume('a').allowed, false);
});
