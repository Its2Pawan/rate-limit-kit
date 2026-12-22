# rate-limit-kit v0.1.0 — Release Notes

First public release of **rate-limit-kit**: zero-dependency rate limiting for Node.js >= 18, with Express, Fastify, and plain `node:http` adapters via duck typing. No framework is installed or imported by this package.

## Features

- Three algorithms: token bucket (bursts + smoothing), fixed window (cheapest), and sliding window (exact rolling window).
- Adapters: `rateLimit()` for Express, `fastifyRateLimit` / `createFastifyHook()` for Fastify, and `withRateLimit()` for plain `node:http`.
- Core limiter API: `createRateLimiter`, `createTokenBucket`, `createFixedWindow`, `createSlidingWindow`, with `consume()` (optional cost), `peek()`, `refund()`, `reset()`, and `destroy()`.
- Standard response behaviour: `X-RateLimit-Limit` / `X-RateLimit-Remaining` / `X-RateLimit-Reset` headers, `429` with `Retry-After` and JSON body, customizable `message`, `statusCode`, or a full `handler`.
- Per-key identity via `keyGenerator` (IP by default, or API key / user; may be async), `skip()`, `skipSuccessfulRequests` / `skipFailedRequests`, and per-route `cost`.
- `MemoryStore` with TTL cleanup on an unref'd timer; custom synchronous stores (`get/set/delete/clear`) supported.
- ESM + CommonJS entry points and bundled TypeScript types.

## Install

Registry (npm — use once v0.1.0 is published there):

```bash
npm install rate-limit-kit@0.1.0
```

Direct from Git (works before / without an npm release):

```bash
npm install github:Its2Pawan/rate-limit-kit#v0.1.0
# or, from a local clone:
git clone https://github.com/Its2Pawan/rate-limit-kit.git
cd rate-limit-kit
npm test
```

## Honest limits

- This is a first `0.1.0` release; the API may still change before `1.0.0`.
- The default store is per-process memory: multiple servers/processes each count separately. A shared limit needs your own Redis/DB-backed store, and a truly distributed setup needs atomic operations in that store layer.
- Fixed window allows up to 2x bursts at window edges; sliding window costs memory proportional to hits per key.
- Behind a proxy, everyone shares one limit unless you configure `trust proxy` / `trustProxy` — and only trust proxies you control, since `x-forwarded-for` can be spoofed.

## Author

Built by **Pawan Kumar (Its2Pawan)**.

- GitHub: https://github.com/Its2Pawan
- HQ: https://its2pawan.github.io/its2pawan-hq/
- Portfolio: https://its2pawan.us.ci
- Sponsor: https://github.com/sponsors/ALLAY-XD-20

## License

MIT — see `LICENSE` in the repository.
