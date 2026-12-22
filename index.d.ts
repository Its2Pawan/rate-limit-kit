/** rate-limit-kit — hand-written TypeScript definitions. Zero dependencies. */

export type Algorithm = 'token-bucket' | 'fixed-window' | 'sliding-window';

export interface ConsumeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  count: number;
  /** Epoch ms when the limit resets / a token becomes available. */
  resetTime: number;
  resetSeconds: number;
  /** Seconds to wait before retrying; 0 when allowed. */
  retryAfter: number;
  key: string;
}

export interface StoreEntry {
  expiresAt?: number;
  [key: string]: unknown;
}

/** Synchronous store interface. MemoryStore and Map both satisfy it. */
export interface RateLimitStore {
  get(key: string): StoreEntry | undefined;
  set(key: string, value: StoreEntry): unknown;
  delete(key: string): boolean;
  clear?(): void;
  destroy?(): void;
}

export declare class MemoryStore implements RateLimitStore {
  constructor(options?: { cleanupIntervalMs?: number });
  readonly size: number;
  get(key: string): StoreEntry | undefined;
  set(key: string, value: StoreEntry): this;
  delete(key: string): boolean;
  clear(): void;
  keys(): IterableIterator<string>;
  cleanup(now?: number): number;
  destroy(): void;
}

export interface RateLimiterOptions {
  algorithm?: Algorithm;
  /** Max requests per window / bucket capacity. Default 100. */
  limit?: number;
  /** Alias for limit. */
  max?: number;
  /** Window length in ms. Default 60000. */
  windowMs?: number;
  /** Token bucket capacity (defaults to limit). */
  capacity?: number;
  /** Tokens added per refillIntervalMs (token bucket). */
  refillRate?: number;
  /** Token bucket refill interval in ms. Default 1000. */
  refillIntervalMs?: number;
  store?: RateLimitStore;
  cleanupIntervalMs?: number;
  /** Clock injection, mainly for tests. */
  now?: () => number;
}

export declare class RateLimiter {
  constructor(options?: RateLimiterOptions);
  readonly algorithm: Algorithm;
  readonly limit: number;
  readonly windowMs: number;
  readonly capacity: number;
  readonly refillRate: number;
  readonly refillIntervalMs: number;
  readonly store: RateLimitStore;
  consume(key?: string, cost?: number): ConsumeResult;
  peek(key?: string): ConsumeResult;
  refund(key?: string, cost?: number): void;
  decrement(key?: string, cost?: number): void;
  reset(key?: string): void;
  destroy(): void;
}

export declare function createRateLimiter(options?: RateLimiterOptions): RateLimiter;
export declare function createTokenBucket(options?: RateLimiterOptions): RateLimiter;
export declare function createFixedWindow(options?: RateLimiterOptions): RateLimiter;
export declare function createSlidingWindow(options?: RateLimiterOptions): RateLimiter;

/** Default key generator: client IP (req.ip, x-forwarded-for, socket). */
export declare function ipKeyGenerator(req: any): string;

export interface AdapterOptions extends RateLimiterOptions {
  /** Bring your own limiter instance instead of creating one. */
  limiter?: RateLimiter;
  keyGenerator?: (req: any) => string | Promise<string>;
  skip?: (req: any) => boolean | Promise<boolean>;
  /** Refund the hit when the response status is < 400. */
  skipSuccessfulRequests?: boolean;
  /** Refund the hit when the response status is >= 400. */
  skipFailedRequests?: boolean;
  /** Units consumed per request, or a function of the request. Default 1. */
  cost?: number | ((req: any) => number);
  /** Default 429. */
  statusCode?: number;
  /** 429 JSON body; `retryAfter` is added automatically. */
  message?: string | Record<string, unknown>;
  /** Custom blocked-request handler; replaces the default JSON response. */
  handler?: (req: any, res: any, result: ConsumeResult) => unknown;
  /** Send X-RateLimit-* / Retry-After headers. Default true. */
  headers?: boolean;
}

export type ExpressMiddleware = ((req: any, res: any, next: (err?: unknown) => void) => Promise<void>) & {
  limiter: RateLimiter;
};

/** Express-style middleware (duck-typed, no Express dependency). */
export declare function rateLimit(options?: AdapterOptions): ExpressMiddleware;
export declare const expressRateLimit: typeof rateLimit;

export type FastifyHook = ((request: any, reply: any) => Promise<void>) & { limiter: RateLimiter };
export declare function createFastifyHook(options?: AdapterOptions): FastifyHook;

/** Fastify plugin: `fastify.register(fastifyRateLimit, { limit: 100 })`. */
export declare function fastifyRateLimit(
  options?: AdapterOptions,
): ((fastify: any, pluginOptions?: AdapterOptions) => Promise<void>) & { limiter: RateLimiter | null };
export declare const fastifyPlugin: typeof fastifyRateLimit;

/** Wrap a plain node:http handler. */
export declare function withRateLimit(
  handler: (req: any, res: any) => unknown,
  options?: AdapterOptions,
): ((req: any, res: any) => Promise<unknown>) & { limiter: RateLimiter };
export declare const httpRateLimit: typeof withRateLimit;

export default rateLimit;
