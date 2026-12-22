import pkg from './index.cjs';

export const {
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
} = pkg;

export default pkg.rateLimit;
