// Runnable with zero installs:  node examples/plain-http.mjs
// Then:  for i in 1 2 3 4 5 6; do curl -i http://127.0.0.1:3000/; done
import http from 'node:http';
import { withRateLimit } from '../src/index.mjs';

const handler = withRateLimit((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, remaining: req.rateLimit.remaining }));
}, { algorithm: 'sliding-window', limit: 5, windowMs: 60_000 });

const port = Number(process.env.PORT || 3000);
http.createServer(handler).listen(port, () => {
  console.log(`plain-http example on http://127.0.0.1:${port}/ (limit 5/min per IP)`);
});
