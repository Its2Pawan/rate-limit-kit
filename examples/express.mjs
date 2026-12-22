// Requires express in YOUR app (rate-limit-kit itself has zero dependencies):
//   npm install express rate-limit-kit
//   node examples/express.mjs
import express from 'express';
import { rateLimit } from '../src/index.mjs'; // in your app: from 'rate-limit-kit'

const app = express();
app.set('trust proxy', 1); // so req.ip is the real client IP behind a proxy

app.use(rateLimit({ algorithm: 'token-bucket', capacity: 20, refillRate: 1, refillIntervalMs: 1000 }));

app.get('/', (req, res) => res.json({ ok: true, remaining: req.rateLimit.remaining }));

// Stricter, per-API-key limit on a heavy route:
app.post('/heavy', rateLimit({
  limit: 5,
  windowMs: 60_000,
  keyGenerator: (req) => req.get('x-api-key') || req.ip,
  cost: 5,
  message: { error: 'slow_down', message: 'Heavy route limit reached.' },
}), (req, res) => res.json({ ok: true }));

app.listen(3000, () => console.log('express example on http://127.0.0.1:3000/'));
