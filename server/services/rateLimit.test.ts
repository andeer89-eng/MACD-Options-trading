import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { createRateLimiter, type RateLimitExceededEvent } from './rateLimit.ts';
import { normalizeClientAddress, resolveTrustProxySetting } from './clientAddress.ts';

interface CallResult {
  passed: boolean;
  status: number;
  payload: any;
  headers: Record<string, string>;
}

function makeRequest(ip: string, originalUrl = '/api/scan'): Request {
  return { ip, socket: { remoteAddress: ip }, originalUrl } as unknown as Request;
}

function makeResponse() {
  const headers: Record<string, string> = {};
  const state = { status: 200, payload: undefined as any };
  const res = {
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
      return res;
    },
    status(code: number) {
      state.status = code;
      return res;
    },
    json(payload: unknown) {
      state.payload = payload;
      return res;
    },
  } as unknown as Response;
  return { res, headers, state };
}

function call(limiter: ReturnType<typeof createRateLimiter>, ip: string): CallResult {
  const { res, headers, state } = makeResponse();
  let passed = false;
  limiter(makeRequest(ip), res, (() => {
    passed = true;
  }) as NextFunction);
  return { passed, status: state.status, payload: state.payload, headers };
}

describe('createRateLimiter fixed window', () => {
  it('allows exactly 8 requests per window, then answers 429 with Retry-After', () => {
    const clock = { value: 1_000_000 };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 8, now: () => clock.value });

    for (let i = 1; i <= 8; i++) {
      const result = call(limiter, '203.0.113.9');
      assert.equal(result.passed, true, `request ${i} should pass`);
      assert.equal(result.status, 200);
    }

    const blocked = call(limiter, '203.0.113.9');
    assert.equal(blocked.passed, false);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '60');
    assert.equal(blocked.headers['cache-control'], 'no-store', 'a throttled response must not be cached');
    assert.equal(blocked.payload.retryAfterSeconds, 60);
    assert.match(blocked.payload.error, /Rate limit exceeded for \/api\/scan/);
  });

  it('counts Retry-After down as the window elapses', () => {
    const clock = { value: 5_000_000 };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 8, now: () => clock.value });

    for (let i = 0; i < 8; i++) call(limiter, '198.51.100.4');
    clock.value += 45_000;

    const blocked = call(limiter, '198.51.100.4');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '15');
    assert.equal(blocked.payload.retryAfterSeconds, 15);
  });

  it('opens a fresh window once windowMs has passed', () => {
    const clock = { value: 0 };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 8, now: () => clock.value });

    for (let i = 0; i < 8; i++) call(limiter, '192.0.2.10');
    assert.equal(call(limiter, '192.0.2.10').status, 429);

    clock.value = 59_999;
    assert.equal(call(limiter, '192.0.2.10').status, 429, 'still inside the first window');

    clock.value = 60_000;
    const fresh = call(limiter, '192.0.2.10');
    assert.equal(fresh.passed, true, 'window boundary resets the counter');
    assert.equal(fresh.status, 200);
  });

  it('isolates buckets per client address', () => {
    const clock = { value: 10 };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 8, now: () => clock.value });

    for (let i = 0; i < 9; i++) call(limiter, '192.0.2.1');
    assert.equal(call(limiter, '192.0.2.1').status, 429);

    const other = call(limiter, '192.0.2.2');
    assert.equal(other.passed, true, 'a different client keeps its own bucket');
    assert.equal(other.status, 200);
  });

  it('treats IPv4-mapped IPv6 and loopback aliases as the same client', () => {
    const clock = { value: 20 };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 3, now: () => clock.value });

    for (let i = 0; i < 3; i++) call(limiter, '::ffff:203.0.113.77');
    assert.equal(call(limiter, '203.0.113.77').status, 429);

    for (let i = 0; i < 3; i++) call(limiter, '::1');
    assert.equal(call(limiter, '127.0.0.1').status, 429);
  });

  it('logs one structured event per throttled request, with the bucket key', () => {
    const clock = { value: 0 };
    const events: RateLimitExceededEvent[] = [];
    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 1,
      now: () => clock.value,
      log: (event) => events.push(event),
    });

    assert.equal(call(limiter, '203.0.113.5').passed, true);
    assert.equal(events.length, 0, 'allowed requests are not logged');

    clock.value = 15_000;
    assert.equal(call(limiter, '203.0.113.5').status, 429);
    assert.deepEqual(events, [
      {
        event: 'rate_limit_exceeded',
        route: '/api/scan',
        key: '203.0.113.5',
        max: 1,
        windowMs: 60_000,
        retryAfterSeconds: 45,
      },
    ]);
  });

  it('writes the default event as one JSON line on console.warn', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
    const lines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      call(limiter, '198.51.100.9');
      call(limiter, '198.51.100.9');
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(lines.length, 1, 'only the throttled request is logged');
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.event, 'rate_limit_exceeded');
    assert.equal(parsed.route, '/api/scan');
    assert.equal(parsed.key, '198.51.100.9');
    assert.equal(parsed.max, 1);
    assert.equal(parsed.retryAfterSeconds, 60);
  });

  
});

describe('client address normalization', () => {
  it('normalizes IPv4-mapped IPv6 addresses and loopback', () => {
    assert.equal(normalizeClientAddress('::ffff:10.0.0.7'), '10.0.0.7');
    assert.equal(normalizeClientAddress('::FFFF:10.0.0.7'), '10.0.0.7');
    assert.equal(normalizeClientAddress('::1'), '127.0.0.1');
    assert.equal(normalizeClientAddress(' 10.0.0.8 '), '10.0.0.8');
    assert.equal(normalizeClientAddress(''), 'unknown');
    assert.equal(normalizeClientAddress(null), 'unknown');
    assert.equal(normalizeClientAddress(undefined), 'unknown');
  });
});

describe('trust proxy resolution', () => {
  it('never turns an unset or falsy value into a trusted chain', () => {
    assert.equal(resolveTrustProxySetting(undefined), false);
    assert.equal(resolveTrustProxySetting(null), false);
    assert.equal(resolveTrustProxySetting(''), false);
    assert.equal(resolveTrustProxySetting('false'), false);
    assert.equal(resolveTrustProxySetting('0'), false);
    assert.equal(resolveTrustProxySetting(0), false);
    assert.equal(resolveTrustProxySetting(false), false);
  });

  it('downgrades `true` to a single hop instead of trusting the whole chain', () => {
    assert.equal(resolveTrustProxySetting(true), 1);
    assert.equal(resolveTrustProxySetting('true'), 1);
  });

  it('accepts hop counts and named or CIDR subnets', () => {
    assert.equal(resolveTrustProxySetting(2), 2);
    assert.equal(resolveTrustProxySetting('2'), 2);
    assert.equal(resolveTrustProxySetting('loopback'), 'loopback');
    assert.equal(resolveTrustProxySetting('10.0.0.0/8, 172.16.0.0/12'), '10.0.0.0/8, 172.16.0.0/12');
  });
});
