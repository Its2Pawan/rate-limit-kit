# rate-limit-kit

[![npm version](https://img.shields.io/npm/v/rate-limit-kit.svg)](https://www.npmjs.com/package/rate-limit-kit)
[![license](https://img.shields.io/npm/l/rate-limit-kit.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/rate-limit-kit.svg)](https://nodejs.org)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![types](https://img.shields.io/badge/types-included-blue.svg)](./index.d.ts)

Zero-dependency rate limiting for Node.js (>= 18). Three algorithms —
**token bucket**, **fixed window**, **sliding window** — with adapters for
**Express**, **Fastify**, and plain **`node:http`**, all via duck typing.
No framework is ever installed or imported by this package.

**Keywords:** rate-limit, rate-limiter, ratelimit, throttle, token-bucket,
fixed-window, sliding-window, express, fastify, middleware, 429, api, nodejs,
zero-dependency.

## Install

Direct from GitHub (works right now, no registry publish needed):

```bash
npm install github:Its2Pawan/rate-limit-kit
```

Pin a tag or commit for reproducible installs, e.g.
`npm install github:Its2Pawan/rate-limit-kit#v0.1.0`.

From npm (after the first tagged release is published — see
[`docs/PUBLISHING.md`](./docs/PUBLISHING.md)):

```bash
npm install rate-limit-kit
```

From GitHub Packages (`@its2pawan/rate-limit-kit`): add an `.npmrc` next to
your `package.json` — GitHub Packages requires authentication even for
public packages, so use a GitHub personal access token with the
`read:packages` scope, supplied via an environment variable (never commit
the token):

```ini
@its2pawan:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```bash
NODE_AUTH_TOKEN=<your-github-token> npm install @its2pawan/rate-limit-kit
```

ESM and CommonJS both work, and TypeScript types are included:

```js
import { rateLimit } from 'rate-limit-kit';        // ESM
const { rateLimit } = require('rate-limit-kit');   // CJS
```

## Express

```js
import express from 'express';
import { rateLimit } from 'rate-limit-kit';

const app = express();
app.set('trust proxy', 1);

app.use(rateLimit({ limit: 100, windowMs: 60_000 })); // 100 req/min per IP

app.post('/login', rateLimit({
  algorithm: 'sliding-window',
  limit: 5,
  windowMs: 15 * 60_000,
  skipSuccessfulRequests: true, // only failed logins count
  message: { error: 'too_many_attempts' },
}), handler);
```

## Fastify

```js
import Fastify from 'fastify';
import { fastifyRateLimit } from 'rate-limit-kit';

const fastify = Fastify({ trustProxy: true });
await fastify.register(fastifyRateLimit, { limit: 100, windowMs: 60_000 });

fastify.get('/', async (request) => ({ remaining: request.rateLimit.remaining }));
```

Or use the hook directly: `fastify.addHook('onRequest', createFastifyHook({ limit: 100 }))`.

## Plain http

```js
import http from 'node:http';
import { withRateLimit } from 'rate-limit-kit';

const handler = withRateLimit((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
}, { algorithm: 'token-bucket', capacity: 20, refillRate: 1, refillIntervalMs: 1000 });

http.createServer(handler).listen(3000);
```

Runnable versions live in [`examples/`](./examples) — the plain-http one needs
no installs at all: `node examples/plain-http.mjs`.

## What clients see

Every response (unless `headers: false`) carries:

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 42
X-RateLimit-Reset: 1766440000
```

Blocked requests get `429`, a `Retry-After` header (seconds), and JSON:

```json
{ "error": "Too Many Requests", "message": "Rate limit exceeded. Please retry later.", "retryAfter": 37 }
```

Customize with `message` (string or object) or a full `handler(req, res, result)`.

## API

### Limiters

```js
import { createRateLimiter, createTokenBucket, createFixedWindow, createSlidingWindow } from 'rate-limit-kit';

const limiter = createSlidingWindow({ limit: 100, windowMs: 60_000 });
const result = limiter.consume('user:123');       // { allowed, limit, remaining, count, resetTime, resetSeconds, retryAfter, key }
limiter.consume('user:123', 5);                    // cost = 5 units
limiter.peek('user:123');                          // read without consuming
limiter.refund('user:123');                        // give one unit back
limiter.reset('user:123');                         // clear one key (or all)
limiter.destroy();                                 // stop cleanup timer
```

| Option | Default | Meaning |
|---|---|---|
| `algorithm` | `'fixed-window'` | `'token-bucket'` \| `'fixed-window'` \| `'sliding-window'` |
| `limit` / `max` | `100` | Requests per window (bucket capacity for token bucket) |
| `windowMs` | `60000` | Window length |
| `capacity` | `limit` | Token bucket size (burst allowance) |
| `refillRate` | full bucket per `windowMs` | Tokens added per `refillIntervalMs` |
| `refillIntervalMs` | `1000` | Token bucket refill interval |
| `store` | `MemoryStore` | Custom synchronous store (`get/set/delete/clear`) |
| `cleanupIntervalMs` | `60000` | TTL sweep interval for the default store (`0` = off) |
| `now` | `Date.now` | Clock injection (testing) |

**Which algorithm?** Token bucket allows bursts and smooths traffic — good
default for APIs. Fixed window is cheapest but allows 2x bursts at window
edges. Sliding window (log) is exact over a rolling window and costs memory
proportional to hits per key.

### Adapters

`rateLimit(options)` (Express), `fastifyRateLimit` / `createFastifyHook(options)`
(Fastify), `withRateLimit(handler, options)` (plain http). All accept every
limiter option above, plus:

| Option | Default | Meaning |
|---|---|---|
| `keyGenerator(req)` | client IP | Per-key identity; may be async. IP = `req.ip`, else first `x-forwarded-for`, else socket address |
| `skip(req)` | — | Return `true` to bypass (may be async), e.g. health checks |
| `skipSuccessfulRequests` | `false` | Refund the hit when status < 400 |
| `skipFailedRequests` | `false` | Refund the hit when status >= 400 |
| `cost` | `1` | Units per request, or `(req) => number` for heavy routes |
| `statusCode` | `429` | Blocked status code |
| `message` | see above | 429 JSON body; `retryAfter` is added |
| `handler(req, res, result)` | — | Fully custom blocked response |
| `headers` | `true` | Send `X-RateLimit-*` / `Retry-After` |
| `limiter` | new | Bring your own limiter instance |

The result is attached as `req.rateLimit` (Express/http) or
`request.rateLimit` (Fastify), and each adapter exposes `.limiter`.

### MemoryStore

Per-key in-memory `Map` with TTL cleanup (unref'd timer, so it never keeps
your process alive). `new MemoryStore({ cleanupIntervalMs })`, with
`get/set/delete/clear/keys/size/cleanup()/destroy()`.

## FAQ

**1. Does it work across multiple servers / processes?**
The default store is per-process memory, so each instance counts separately.
For a shared limit, pass a custom `store` backed by Redis/your DB with the
synchronous `get/set/delete/clear` interface — note the algorithms read-modify-write
entries, so a truly distributed setup needs atomic operations in your store layer.

**2. How do I rate-limit by API key or user instead of IP?**
`keyGenerator: (req) => req.get('x-api-key') || req.ip` (Express) or
`(request) => request.headers['x-api-key']` (Fastify). It may return a Promise.

**3. Why is everyone behind my proxy sharing one limit?**
Your app is seeing the proxy's IP. Set `app.set('trust proxy', 1)` in Express
or `trustProxy: true` in Fastify so `req.ip` is the real client. Only trust
proxies you control — `x-forwarded-for` can be spoofed otherwise.

**4. Can heavy endpoints cost more, and can successful requests be free?**
Yes: `cost: (req) => req.url.startsWith('/export') ? 10 : 1`, and
`skipSuccessfulRequests: true` / `skipFailedRequests: true` refund the hit
after the response finishes, based on its status code.

## Links

- Author HQ: https://its2pawan.github.io/its2pawan-hq/
- Portfolio: https://its2pawan.us.ci
- GitHub: https://github.com/Its2Pawan
- Repository: https://github.com/Its2Pawan/rate-limit-kit

## Sponsor

If this saved you time, consider supporting the author:

- SOL: `8S4q4L142kkvZAxokXBUxFqXzFrZWq2NTd69xVsJZ2RJ`
- USDT (BNB): `0x13240C3a8C1416aa7Ce7B41ab61CeF7B19cf06C9`
- LTC: `LgKc1NhBS6J7J8Eh8YQkLpcz2rMasWnbD3`

## License

MIT © Pawan Kumar (Its2Pawan)
