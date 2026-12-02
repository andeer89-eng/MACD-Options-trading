import type { NextFunction, Request, Response } from 'express';
import { normalizeClientAddress } from './clientAddress.ts';

export interface RateLimitExceededEvent {
  event: 'rate_limit_exceeded';
  route: string;
  /** Normalized client address that owns the throttled bucket. */
  key: string;
  max: number;
  windowMs: number;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  /** Length of the counting window in milliseconds. */
  windowMs: number;
  /** Maximum number of requests allowed per key inside one window. */
  max: number;
  /** Injectable clock so tests do not have to sleep. */
  now?: () => number;
  /** Sink for throttling events. Defaults to one JSON line on `console.warn`. */
  log?: (event: RateLimitExceededEvent) => void;
}

function defaultLog(event: RateLimitExceededEvent): void {
  console.warn(JSON.stringify(event));
}

interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_BUCKETS = 5_000;

function clientKey(req: Request): string {
  // `req.ip` already respects the app's `trust proxy` setting: with trust proxy disabled
  // it is the socket peer (the proxy itself), with a hop count it is the forwarded
  // client. Reading `X-Forwarded-For` here would let any caller forge its own bucket.
  return normalizeClientAddress(req.ip || req.socket?.remoteAddress);
}

/**
 * Fixed-window rate limiter. Kept in-process on purpose: this server is a single
 * Node process, so a shared store would add an operational dependency for no gain.
 *
 * Buckets are keyed per normalized client address, so behind a reverse proxy the app
 * must set `trust proxy` (see `resolveTrustProxySetting`); otherwise every caller shares
 * the proxy's bucket and one noisy client throttles the whole desk.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const { windowMs, max } = options;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? defaultLog;
  const buckets = new Map<string, Bucket>();

  return function rateLimiter(req: Request, res: Response, next: NextFunction): void {
    const current = now();

    if (buckets.size > MAX_TRACKED_BUCKETS) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= current) buckets.delete(key);
      }
    }

    const key = clientKey(req);
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= current) {
      buckets.set(key, { count: 1, resetAt: current + windowMs });
      next();
      return;
    }

    bucket.count += 1;
    if (bucket.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - current) / 1000));
      log({ event: 'rate_limit_exceeded', route: req.originalUrl, key, max, windowMs, retryAfterSeconds });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: `Rate limit exceeded for ${req.originalUrl}. Retry in ${retryAfterSeconds}s.`,
        retryAfterSeconds,
      });
      return;
    }

    next();
  };
}
