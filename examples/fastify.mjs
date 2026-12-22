// Requires fastify in YOUR app (rate-limit-kit itself has zero dependencies):
//   npm install fastify rate-limit-kit
//   node examples/fastify.mjs
import Fastify from 'fastify';
import { fastifyRateLimit } from '../src/index.mjs'; // in your app: from 'rate-limit-kit'

const fastify = Fastify({ trustProxy: true });

await fastify.register(fastifyRateLimit, {
  algorithm: 'fixed-window',
  limit: 100,
  windowMs: 60_000,
  skip: (request) => request.url === '/health',
});

fastify.get('/', async (request) => ({ ok: true, remaining: request.rateLimit.remaining }));
fastify.get('/health', async () => ({ ok: true }));

await fastify.listen({ port: 3000 });
console.log('fastify example on http://127.0.0.1:3000/');
