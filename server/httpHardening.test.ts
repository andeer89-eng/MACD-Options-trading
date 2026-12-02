import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type CreateAppOptions } from '../server.ts';
import type { Candle } from '../src/utils/trullasStrategy.ts';

function buildCandles(count = 60): Candle[] {
  const start = Date.UTC(2026, 0, 2, 14, 30, 0);
  return Array.from({ length: count }, (_, i) => {
    const close = Number((180 + Math.sin(i * 0.2) * 6 + i * 0.25).toFixed(2));
    const open = Number((close - 0.8).toFixed(2));
    const ts = start + i * 86_400_000;
    return {
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open,
      high: Number((Math.max(open, close) + 1.5).toFixed(2)),
      low: Number((Math.min(open, close) - 1.5).toFixed(2)),
      close,
      volume: 15_000_000 + i * 100_000,
    };
  });
}

const candles = buildCandles(60);

async function startApp(options: CreateAppOptions = {}) {
  const { app } = await createApp({
    attachFrontend: false,
    fetchYahooDataOverride: async () => candles,
    ...options,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function postScan(baseUrl: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ tickers: ['AAPL'], timeframe: '1d' }),
  });
}

function postOptimize(baseUrl: string) {
  return fetch(`${baseUrl}/api/optimize-strategy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      symbol: 'aapl',
      timeframe: '1d',
      range: '1y',
      initialBalance: 10000,
      riskPerTradePct: 1.5,
      targetMode: 'tranches',
      minQualityScore: 55,
    }),
  });
}

describe('HTTP security headers', () => {
  it('hardens every API response and hides the server banner', async () => {
    const { baseUrl, close } = await startApp();
    try {
      const res = await fetch(`${baseUrl}/api/system-health`);
      assert.equal(res.status, 200);

      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.match(res.headers.get('permissions-policy') ?? '', /camera=\(\)/);
      assert.match(res.headers.get('permissions-policy') ?? '', /microphone=\(\)/);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
      assert.equal(res.headers.get('x-powered-by'), null);

      // Production-only headers must not leak into the dev server response.
      assert.equal(res.headers.get('strict-transport-security'), null);
      assert.equal(res.headers.get('content-security-policy'), null);
      assert.equal(res.headers.get('x-frame-options'), null);
    } finally {
      await close();
    }
  });

  it('applies the headers to unmatched /api/* JSON 404 responses too', async () => {
    const { baseUrl, close } = await startApp();
    try {
      const res = await fetch(`${baseUrl}/api/definitely-not-a-route`);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-powered-by'), null);
    } finally {
      await close();
    }
  });
});

describe('Rate limiting on expensive public routes', () => {
  it('allows 8 POST /api/scan calls, then answers 429 with Retry-After', async () => {
    const { baseUrl, close } = await startApp();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 8; i++) {
        const res = await postScan(baseUrl);
        statuses.push(res.status);
        await res.arrayBuffer();
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200]);

      const blocked = await postScan(baseUrl);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get('retry-after'), '60');
      assert.equal(blocked.headers.get('cache-control'), 'no-store');
      // Rate-limited responses still carry the hardening headers.
      assert.equal(blocked.headers.get('x-content-type-options'), 'nosniff');

      const body = (await blocked.json()) as any;
      assert.equal(body.retryAfterSeconds, 60);
      assert.match(body.error, /Rate limit exceeded for \/api\/scan/);
    } finally {
      await close();
    }
  });

  it('limits the optimizer sweep to 20 POST /api/optimize-strategy calls per window', async () => {
    const { baseUrl, close } = await startApp();
    try {
      for (let i = 0; i < 20; i++) {
        const res = await postOptimize(baseUrl);
        assert.equal(res.status, 200, `optimizer request ${i + 1}`);
        await res.arrayBuffer();
      }

      const blocked = await postOptimize(baseUrl);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get('retry-after'), '60');
      const body = (await blocked.json()) as any;
      assert.match(body.error, /Rate limit exceeded for \/api\/optimize-strategy/);
    } finally {
      await close();
    }
  });

  it('ignores X-Forwarded-For when no proxy is trusted, so the header cannot buy a new bucket', async () => {
    const { baseUrl, close } = await startApp();
    try {
      for (let i = 0; i < 8; i++) {
        const res = await postScan(baseUrl, { 'X-Forwarded-For': `203.0.113.${i + 10}` });
        assert.equal(res.status, 200);
        await res.arrayBuffer();
      }

      const spoofed = await postScan(baseUrl, { 'X-Forwarded-For': '203.0.113.250' });
      assert.equal(spoofed.status, 429, 'spoofed forwarded address must not reset the bucket');
      await spoofed.arrayBuffer();
    } finally {
      await close();
    }
  });

  it('separates clients by forwarded address when a single proxy hop is trusted', async () => {
    const { baseUrl, close } = await startApp({ trustProxyOverride: 1 });
    try {
      for (let i = 0; i < 8; i++) {
        const res = await postScan(baseUrl, { 'X-Forwarded-For': '198.51.100.1' });
        assert.equal(res.status, 200, `request ${i + 1} from the first client`);
        await res.arrayBuffer();
      }

      const sameClient = await postScan(baseUrl, { 'X-Forwarded-For': '198.51.100.1' });
      assert.equal(sameClient.status, 429);
      await sameClient.arrayBuffer();

      const otherClient = await postScan(baseUrl, { 'X-Forwarded-For': '198.51.100.2' });
      assert.equal(otherClient.status, 200, 'a different forwarded client keeps its own bucket');
      await otherClient.arrayBuffer();
    } finally {
      await close();
    }
  });
});
