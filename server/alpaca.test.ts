import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, sign as signJwt } from 'node:crypto';
import { createApp } from '../server.ts';
import { ExecutionLedgerConflictError } from './services/executionLedger.ts';
import { createShadowInputManifest, digestShadowInput } from './services/shadowInputManifest.ts';
import { createOptionDecisionInputDigest } from '../src/utils/optionsDecisionParity.ts';
import { createStockBotShadowStrategy } from './services/stockBotShadowStrategy.ts';
import { calculateIndicators, type Candle } from '../src/utils/trullasStrategy.ts';
import { computeHikyuuResearchDatasetDigest } from './services/hikyuuIndicatorParity.ts';
import { createAlpacaService, isValidAlpacaPaperUrl, resolveAlpacaConfig } from './services/alpaca.ts';

const TEST_FIREBASE_PROJECT_ID = 'macd-options-test';
const TEST_FIREBASE_UID = 'alpaca-owner-uid';
const firebaseKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const firebasePublicKeyPem = firebaseKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function createFirebaseTestToken(uid = TEST_FIREBASE_UID): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsignedToken = [
    encode({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' }),
    encode({
      aud: TEST_FIREBASE_PROJECT_ID,
      iss: `https://securetoken.google.com/${TEST_FIREBASE_PROJECT_ID}`,
      sub: uid,
      user_id: uid,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
      auth_time: nowSeconds,
    }),
  ].join('.');
  const signature = signJwt('RSA-SHA256', Buffer.from(unsignedToken), firebaseKeys.privateKey);
  return `${unsignedToken}.${signature.toString('base64url')}`;
}

const firebaseAuthFetchOverride: typeof fetch = async (input) => {
  if (!String(input).includes('securetoken@system.gserviceaccount.com')) {
    throw new Error('Unexpected request in Firebase certificate mock.');
  }
  return new Response(JSON.stringify({ 'test-kid': firebasePublicKeyPem }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};

function firebaseAuthHeaders(uid = TEST_FIREBASE_UID): Record<string, string> {
  return { Authorization: `Bearer ${createFirebaseTestToken(uid)}` };
}

function buildRealishCandles(count = 60): Candle[] {
  const start = Date.UTC(2026, 0, 2, 14, 30, 0);
  return Array.from({ length: count }, (_, i) => {
    const close = Number((180 + Math.sin(i * 0.2) * 6 + i * 0.25).toFixed(2));
    const open = Number((close - 0.8).toFixed(2));
    const high = Number((Math.max(open, close) + 1.5).toFixed(2));
    const low = Number((Math.min(open, close) - 1.5).toFixed(2));
    const ts = start + i * 86_400_000;
    return {
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open,
      high,
      low,
      close,
      volume: 15_000_000 + i * 100_000,
    };
  });
}

describe('Alpaca historical equity research data', () => {
  const env = {
    APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
    APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
    APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
  };
  const range = {
    symbol: 'SPY',
    start: '2026-01-01T00:00:00Z',
    end: '2026-02-01T00:00:00Z',
  };

  it('fetches split/dividend-adjusted IEX daily bars and returns UTC epoch milliseconds', async () => {
    let requestedUrl = '';
    const service = createAlpacaService({
      env,
      now: () => Date.parse('2026-02-03T15:00:00Z'),
      fetchImpl: async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({
          bars: [
            { t: '2026-01-02T05:00:00Z', o: 100, h: 103, l: 99, c: 102, v: 12345 },
            { t: '2026-01-05T05:00:00Z', o: 102, h: 104, l: 101, c: 103, v: 23456 },
          ],
          next_page_token: null,
        }), { status: 200 });
      },
    });
    const result = await service.getHistoricalEquityBars(range);
    const url = new URL(requestedUrl);
    assert.equal(url.pathname, '/v2/stocks/SPY/bars');
    assert.equal(url.searchParams.get('timeframe'), '1Day');
    assert.equal(url.searchParams.get('feed'), 'iex');
    assert.equal(url.searchParams.get('adjustment'), 'all');
    assert.equal(url.searchParams.get('sort'), 'asc');
    assert.equal(result.timezone, 'UTC');
    assert.equal(result.complete, true);
    assert.deepEqual(result.bars.map((bar) => bar.timestampMs), [
      Date.parse('2026-01-02T05:00:00Z'),
      Date.parse('2026-01-05T05:00:00Z'),
    ]);
    assert.equal(result.bars[0].volume, 12345);
  });

  it('follows page tokens and deduplicates overlapping bars', async () => {
    const requested: string[] = [];
    const service = createAlpacaService({
      env,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        requested.push(url.searchParams.get('page_token') || '');
        const first = !url.searchParams.has('page_token');
        const bar = { t: first ? '2026-01-02T05:00:00Z' : '2026-01-05T05:00:00Z',
          o: 100, h: 103, l: 99, c: 102, v: 1000 };
        return new Response(JSON.stringify({
          bars: first ? [bar] : [bar],
          next_page_token: first ? 'page-2' : null,
        }), { status: 200 });
      },
    });
    const result = await service.getHistoricalEquityBars(range);
    assert.deepEqual(requested, ['', 'page-2']);
    assert.equal(result.bars.length, 2);
    assert.equal(result.complete, true);
  });

  it('rejects timezone-naive ranges and malformed bars', async () => {
    const service = createAlpacaService({ env, fetchImpl: async () => new Response(JSON.stringify({
      bars: [{ t: '2026-01-02T05:00:00Z', o: 100, h: 99, l: 98, c: 101, v: 1 }],
    }), { status: 200 }) });
    await assert.rejects(
      service.getHistoricalEquityBars({ ...range, start: '2026-01-01', end: '2026-02-01' }),
      /explicit timezone/,
    );
    await assert.rejects(service.getHistoricalEquityBars(range), /malformed historical equity bars/);
  });

  it('rejects end ranges that include the current New York day', async () => {
    const fixedNow = Date.parse('2026-02-02T15:00:00Z');
    const service = createAlpacaService({
      env,
      now: () => fixedNow,
      fetchImpl: async () => { throw new Error('fetch must not run for an open daily bar range'); },
    });
    await assert.rejects(
      service.getHistoricalEquityBars({
        symbol: 'SPY',
        start: '2026-01-01T00:00:00Z',
        end: '2026-02-02T15:00:00Z',
      }),
      /before the current New York calendar day/,
    );
  });

  it('rejects option symbols and invalid limits', async () => {
    const service = createAlpacaService({ env, fetchImpl: async () => {
      throw new Error('fetch must not run for invalid parameters');
    } });
    await assert.rejects(service.getHistoricalEquityBars({ ...range, symbol: 'SPY260116C00600000' }),
      /US equity\/ETF symbols only/);
    await assert.rejects(service.getHistoricalEquityBars({ ...range, limit: 1 }), /between 2 and 10000/);
  });
});

describe('Alpaca historical option bars', () => {
  const env = {
    APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
    APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
    APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
  };
  const params = {
    symbols: ['AAPL261218C00200000', 'AAPL261218P00190000'],
    start: '2026-11-01T00:00:00Z',
    end: '2026-11-30T23:59:59Z',
    timeframe: '1Day' as const,
    feed: 'indicative' as const,
    limit: 1000,
  };

  it('fetches explicitly selected indicative historical bars and follows global page tokens', async () => {
    const requested: string[] = [];
    const service = createAlpacaService({
      env,
      now: () => Date.parse('2026-12-02T20:00:00Z'),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        requested.push(url.searchParams.get('page_token') || '');
        assert.equal(url.pathname, '/v1beta1/options/bars');
        assert.equal(url.searchParams.get('symbols'), params.symbols.join(','));
        assert.equal(url.searchParams.get('timeframe'), '1Day');
        assert.equal(url.searchParams.get('feed'), 'indicative');
        assert.equal(url.searchParams.get('sort'), 'asc');
        const first = !url.searchParams.has('page_token');
        const symbol = first ? params.symbols[0] : params.symbols[1];
        return new Response(JSON.stringify({
          bars: {
            [symbol]: [{
              t: first ? '2026-11-02T05:00:00Z' : '2026-11-03T05:00:00Z',
              o: 2.1, h: 2.4, l: 2.0, c: 2.3, v: 120, n: 9, vw: 2.2,
            }],
          },
          next_page_token: first ? 'next-page' : null,
        }), { status: 200 });
      },
    });

    const result = await service.getHistoricalOptionBars(params);
    assert.deepEqual(requested, ['', 'next-page']);
    assert.equal(result.complete, true);
    assert.equal(result.feed, 'indicative');
    assert.equal(result.barsBySymbol[params.symbols[0]][0].close, 2.3);
    assert.equal(result.barsBySymbol[params.symbols[1]][0].tradeCount, 9);
    assert.equal(result.barsBySymbol[params.symbols[0]][0].vwap, 2.2);
    assert.equal(result.barsBySymbol[params.symbols[1]].length, 1);
  });

  it('fails closed for malformed bars, unsupported contracts and implicit feed selection', async () => {
    const service = createAlpacaService({ env, fetchImpl: async () => new Response(JSON.stringify({
      bars: { [params.symbols[0]]: [{ t: '2026-11-02T05:00:00Z', o: 2, h: 1, l: 1, c: 2, v: 1 }] },
      next_page_token: null,
    }), { status: 200 }) });
    await assert.rejects(service.getHistoricalOptionBars({ ...params, feed: undefined as any }), /explicitly opra or indicative/);
    await assert.rejects(service.getHistoricalOptionBars({ ...params, symbols: ['AAPL'] }), /valid OCC contract symbols/);
    await assert.rejects(service.getHistoricalOptionBars(params), /malformed historical option bars/);
  });

  it('preserves OPRA entitlement errors rather than silently switching to indicative', async () => {
    const service = createAlpacaService({
      env,
      fetchImpl: async () => new Response(JSON.stringify({ message: 'OPRA subscription required' }), { status: 403 }),
    });
    await assert.rejects(service.getHistoricalOptionBars({ ...params, feed: 'opra' }), /OPRA subscription required/);
  });
});

describe('Authenticated Hikyuu parity research route', () => {
  it('re-fetches the exact Alpaca source dataset and rejects changed data', async () => {
    const bars: Array<{
      timestampMs: number; open: number; high: number; low: number; close: number; volume: number;
    }> = [];
    const candles: Candle[] = [];
    let cursor = Date.UTC(2026, 0, 2);
    while (bars.length < 40) {
      const weekday = new Date(cursor).getUTCDay();
      if (weekday !== 0 && weekday !== 6) {
        const sessionDate = new Date(cursor).toISOString().slice(0, 10);
        // All generated sessions fall in EST; Alpaca daily bar timestamps are
        // midnight New York, represented as 05:00 UTC in this fixture.
        const timestampMs = Date.parse(`${sessionDate}T05:00:00.000Z`);
        const close = 100 + bars.length * 0.2 + Math.sin(bars.length / 3) * 1.5;
        const open = close - 0.15;
        const bar = {
          timestampMs,
          open,
          high: Math.max(open, close) + 0.6,
          low: Math.min(open, close) - 0.6,
          close,
          volume: 100_000 + bars.length * 10,
        };
        bars.push(bar);
        candles.push({
          timestamp: timestampMs,
          dateStr: sessionDate,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        });
      }
      cursor += 86_400_000;
    }

    const source = {
      provider: 'alpaca',
      mode: 'PAPER',
      timeframe: '1Day',
      feed: 'iex',
      adjustment: 'all',
      timezone: 'UTC',
      start: '2026-01-01T00:00:00Z',
      end: '2026-03-01T00:00:00Z',
      fetchedAt: '2026-03-02T12:00:00Z',
      complete: true,
      amountSemantics: 'zero_placeholder_not_supplied_by_daily_bars_adapter',
    };
    const points = calculateIndicators(candles);
    const engineOutput: any = {
      engine: 'hikyuu',
      engineVersion: '3.0.0',
      symbol: 'SPY',
      timeframe: '1d',
      timezone: 'America/New_York',
      source,
      datasetDigest: '',
      bars: bars.length,
      researchOnly: true,
      indicatorRows: points.map((point) => ({
        datetime: `${point.candle.dateStr}T00:00:00`,
        symbol: 'SPY',
        ema12_value0: point.ema12,
        ema26_value0: point.ema26,
        macd_value0: point.histogram,
        macd_value1: point.macd,
        macd_value2: point.signal,
        rsi14_value0: point.rsi,
        atr_sma14_value0: point.atr,
      })),
    };
    engineOutput.datasetDigest = computeHikyuuResearchDatasetDigest({
      symbol: 'SPY',
      bars,
      source,
    });

    let mutatePrices = false;
    const alpacaCalls: string[] = [];
    const { app } = await createApp({
      attachFrontend: false,
      fetchYahooDataOverride: async () => buildRealishCandles(60),
      firebaseProjectIdOverride: TEST_FIREBASE_PROJECT_ID,
      alpacaAllowedUidsOverride: [TEST_FIREBASE_UID],
      firebaseAuthFetchOverride,
      alpacaEnvOverride: {
        APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
        APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
        APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
      },
      alpacaFetchOverride: async (input) => {
        const url = new URL(String(input));
        alpacaCalls.push(url.pathname);
        assert.equal(url.pathname, '/v2/stocks/SPY/bars');
        assert.equal(url.searchParams.get('timeframe'), '1Day');
        assert.equal(url.searchParams.get('feed'), 'iex');
        assert.equal(url.searchParams.get('adjustment'), 'all');
        assert.equal(url.searchParams.get('limit'), String(bars.length));
        const rows = bars.map((bar, index) => ({
          t: new Date(bar.timestampMs).toISOString(),
          o: bar.open,
          h: bar.high,
          l: bar.low,
          c: bar.close + (mutatePrices && index === bars.length - 1 ? 0.01 : 0),
          v: bar.volume,
        }));
        return new Response(JSON.stringify({ bars: rows, next_page_token: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Bind error');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const anonymous = await fetch(`${baseUrl}/api/alpaca/research/hikyuu/parity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engineOutput, warmupBars: 10 }),
      });
      assert.equal(anonymous.status, 401);
      assert.equal(alpacaCalls.length, 0);

      const headers = { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' };
      const verified = await fetch(`${baseUrl}/api/alpaca/research/hikyuu/parity`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ engineOutput, warmupBars: 10 }),
      });
      assert.equal(verified.status, 200);
      const verifiedBody = await verified.json() as any;
      assert.equal(verifiedBody.mode, 'PAPER');
      assert.equal(verifiedBody.researchOnly, true);
      assert.equal(verifiedBody.sourceVerified, true);
      assert.equal(verifiedBody.report.datasetDigest, engineOutput.datasetDigest);
      assert.equal(verifiedBody.report.matchedRows, bars.length);
      assert.equal(verifiedBody.report.missingRows, 0);
      assert.equal(verifiedBody.report.promotionEligible, false);

      mutatePrices = true;
      const changed = await fetch(`${baseUrl}/api/alpaca/research/hikyuu/parity`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ engineOutput, warmupBars: 10 }),
      });
      assert.equal(changed.status, 409);
      const changedBody = await changed.json() as any;
      assert.equal(changedBody.code, 'HIKYUU_DATASET_CHANGED');
      assert.equal(alpacaCalls.length, 2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Alpaca Paper Trading Enforcement & Proxy Routes', () => {
  it('enforces https://paper-api.alpaca.markets only and blocks live trading endpoints', () => {
    assert.equal(isValidAlpacaPaperUrl('https://paper-api.alpaca.markets'), true);
    assert.equal(isValidAlpacaPaperUrl('https://paper-api.alpaca.markets/'), true);
    assert.equal(isValidAlpacaPaperUrl('https://api.alpaca.markets'), false);
    assert.equal(isValidAlpacaPaperUrl('http://paper-api.alpaca.markets'), false);
    assert.equal(isValidAlpacaPaperUrl('https://evil.example.com'), false);

    const unconfigured = resolveAlpacaConfig({});
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.paperEndpoint, 'https://paper-api.alpaca.markets');

    const placeholder = resolveAlpacaConfig({
      APCA_API_KEY_ID: 'MY_ALPACA_PAPER_API_KEY_ID',
      APCA_API_SECRET_KEY: 'MY_ALPACA_PAPER_SECRET_KEY',
    });
    assert.equal(placeholder.configured, false);

    const liveViolation = resolveAlpacaConfig({
      APCA_API_KEY_ID: 'PKTEST123456',
      APCA_API_SECRET_KEY: 'SEC123456',
      APCA_API_BASE_URL: 'https://api.alpaca.markets',
    });
    assert.equal(liveViolation.configured, false);
    assert.equal(liveViolation.paperViolation, true);
  });

  it('reconciles a broker order with only its own fill activities', async () => {
    const calls: string[] = [];
    const service = createAlpacaService({
      env: {
        APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
        APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
        APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
      },
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('/v2/orders:by_client_order_id?')) {
          return new Response(JSON.stringify({
            id: 'broker-order-123',
            client_order_id: 'intent-123',
            symbol: 'AAPL',
            side: 'buy',
            qty: '3',
            filled_qty: '2',
            filled_avg_price: '190.25',
            status: 'partially_filled',
            submitted_at: '2026-11-27T12:00:00.000Z',
            updated_at: '2026-11-27T12:02:00.000Z',
          }), { status: 200 });
        }
        if (url.includes('/v2/account/activities/FILL')) {
          return new Response(JSON.stringify([
            { id: 'activity-1', order_id: 'broker-order-123', symbol: 'AAPL', side: 'buy', qty: '1', price: '190.00', transaction_time: '2026-11-27T12:01:00.000Z' },
            { id: 'activity-other', order_id: 'another-order', symbol: 'MSFT', side: 'buy', qty: '5', price: '400.00', transaction_time: '2026-11-27T12:01:30.000Z' },
            { id: 'activity-2', order_id: 'broker-order-123', symbol: 'AAPL', side: 'buy', qty: '1', price: '190.50', transaction_time: '2026-11-27T12:02:00.000Z' },
          ]), { status: 200 });
        }
        throw new Error(`Unexpected Alpaca request: ${url}`);
      },
    });

    const snapshot = await service.getExecutionSnapshot('intent-123');
    assert.equal(snapshot.order?.id, 'broker-order-123');
    assert.equal(snapshot.order?.status, 'partially_filled');
    assert.equal(snapshot.fillHistoryComplete, true);
    assert.deepEqual(snapshot.fills.map(fill => fill.id), ['activity-1', 'activity-2']);
    assert.equal(snapshot.fills.reduce((sum, fill) => sum + Number(fill.qty), 0), 2);
    assert.equal(calls.length, 2);
  });

  it('retrieves a read-only current positions snapshot from Alpaca Paper', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const service = createAlpacaService({
      env: {
        APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
        APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
        APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        calls.push({ url, method: init?.method || 'GET' });
        if (url.endsWith('/v2/positions')) {
          return new Response(JSON.stringify([
            { symbol: 'AAPL', qty: '3', side: 'long', asset_class: 'us_equity' },
          ]), { status: 200 });
        }
        throw new Error(`Unexpected Alpaca request: ${url}`);
      },
    });
    const snapshot = await service.getPositionSnapshot();
    assert.equal(snapshot.positions.length, 1);
    assert.equal(snapshot.positions[0].symbol, 'AAPL');
    assert.ok(snapshot.fetchedAt);
    assert.deepEqual(calls, [{
      url: 'https://paper-api.alpaca.markets/v2/positions',
      method: 'GET',
    }]);
  });

  it('fails closed when the Alpaca owner UID allowlist is empty', async () => {
    const { app } = await createApp({
      attachFrontend: false,
      alpacaAllowedUidsOverride: [],
      firebaseProjectIdOverride: TEST_FIREBASE_PROJECT_ID,
      firebaseAuthFetchOverride,
      alpacaEnvOverride: {},
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bind error');
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/alpaca/status`);
      assert.equal(res.status, 503);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe('HTTP routes when Alpaca env credentials are NOT configured', () => {
    let server: http.Server;
    let baseUrl = '';

    before(async () => {
      const { app } = await createApp({
        attachFrontend: false,
        fetchYahooDataOverride: async (symbol) => (symbol === 'EMPTY' ? [] : buildRealishCandles(60)),
        alpacaEnvOverride: {},
        firebaseProjectIdOverride: TEST_FIREBASE_PROJECT_ID,
        alpacaAllowedUidsOverride: [TEST_FIREBASE_UID],
        firebaseAuthFetchOverride,
      });
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Bind error');
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    });

    it('rejects anonymous Alpaca requests and allows the configured Firebase owner', async () => {
      const anonymousStatus = await fetch(`${baseUrl}/api/alpaca/status`);
      assert.equal(anonymousStatus.status, 401);

      const validToken = createFirebaseTestToken();
      const [tokenHeader, tokenClaims, tokenSignature] = validToken.split('.');
      const tamperedSignature = `${tokenSignature[0] === 'A' ? 'B' : 'A'}${tokenSignature.slice(1)}`;
      const invalidTokenRes = await fetch(`${baseUrl}/api/alpaca/status`, {
        headers: { Authorization: `Bearer ${tokenHeader}.${tokenClaims}.${tamperedSignature}` },
      });
      assert.equal(invalidTokenRes.status, 401);

      const anonymousOrder = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', qty: 1 }),
      });
      assert.equal(anonymousOrder.status, 401);

      const statusRes = await fetch(`${baseUrl}/api/alpaca/status`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as any;
      assert.equal(statusJson.configured, false);
      assert.equal(statusJson.mode, 'PAPER');
      assert.equal(statusJson.paperEndpoint, 'https://paper-api.alpaca.markets');

      const ovRes = await fetch(`${baseUrl}/api/alpaca/overview`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(ovRes.status, 200);
      const ovJson = (await ovRes.json()) as any;
      assert.equal(ovJson.configured, false);
      assert.equal(ovJson.account, null);
      assert.deepEqual(ovJson.equityPositions, []);
      assert.deepEqual(ovJson.optionPositions, []);

      const customHeaderRes = await fetch(`${baseUrl}/api/alpaca/overview`, {
        headers: { 'X-Firebase-Id-Token': validToken },
      });
      assert.equal(customHeaderRes.status, 200);

      const badCustomHeaderRes = await fetch(`${baseUrl}/api/alpaca/overview`, {
        headers: { 'X-Firebase-Id-Token': `${tokenHeader}.${tokenClaims}.${tamperedSignature}` },
      });
      assert.equal(badCustomHeaderRes.status, 401);

      const releaseGateRes = await fetch(`${baseUrl}/api/alpaca/paper-release-gate`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(releaseGateRes.status, 200);
      const releaseGate = await releaseGateRes.json() as any;
      assert.equal(releaseGate.mode, 'PAPER');
      assert.equal(releaseGate.releaseReady, false);
      assert.equal(releaseGate.certificationStatus, 'NOT_CERTIFIED');
      assert.equal(releaseGate.summary.total, 9);
      assert.equal(releaseGate.gates.find((gate: any) => gate.id === 'SAFETY')?.status, 'BLOCKED');
      assert.equal(releaseGate.gates.find((gate: any) => gate.id === 'PAPER_RELEASE')?.status, 'BLOCKED');
      assert.equal(releaseGate.brokerSideEffects, false);
      assert.equal(releaseGate.autoRemediation, false);
    });

    it('POST /api/alpaca/orders returns 503 when unconfigured (no fake fill)', async () => {
      const res = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', qty: 2, type: 'market', time_in_force: 'day' }),
      });
      assert.equal(res.status, 503);
    });

    it('POST /api/luxalgo/pinets-run executes against live fetched candles and returns 503 if market feed empty', async () => {
      const okRes = await fetch(`${baseUrl}/api/luxalgo/pinets-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', pineCode: '//@version=5\nindicator("Test", overlay=true)\nplot(ta.ema(close, 10))' }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as any;
      assert.equal(okBody.syntaxValid, true);
      assert.equal(okBody.candleCount, 60);

      const failRes = await fetch(`${baseUrl}/api/luxalgo/pinets-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'EMPTY', pineCode: '//@version=5\nindicator("Test", overlay=true)\nplot(ta.ema(close, 10))' }),
      });
      assert.equal(failRes.status, 503);
    });
  });

  describe('HTTP routes with configured Alpaca Paper credentials & mocked Alpaca API transport', () => {
    let server: http.Server;
    let baseUrl = '';
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: any }> = [];
    let includePendingNvdaClose = false;
    const submittedOrders = new Map<string, any>();
    const ledgerEvents: Array<Record<string, any>> = [];
    const capturedBotDecisions: Array<{ ownerId: string; input: any }> = [];
    let simulateAcceptedPostTimeoutFor: string | null = null;

    before(async () => {
      const botPortfolios = new Map<string, any>();
      const cycleLeases = new Map<string, any>();
      const shadowRuns = new Map<string, any[]>();
      const optionLifecycleEvents = new Map<string, any[]>();
      const optionLifecycleSyncRuns = new Map<string, any[]>();
      const cycleLeaseTokens = new Map<string, number>();
      const accountRiskLeases = new Map<string, any>();
      const accountRiskLeaseTokens = new Map<string, number>();
      const accountRiskReservations = new Map<string, Map<string, any>>();
      let tradingControl = {
        ownerId: TEST_FIREBASE_UID,
        stockBotEnabled: false,
        optionBotEnabled: false,
        killSwitchEnabled: false,
        version: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedBy: TEST_FIREBASE_UID,
      };
      const executionLedgerOverride = {
        append: async (event: Record<string, any>) => {
          ledgerEvents.push(event);
          return event;
        },
        getTradingControl: async (ownerId: string) => ownerId === TEST_FIREBASE_UID
          ? { ...tradingControl }
          : {
              ownerId,
              stockBotEnabled: false,
              optionBotEnabled: false,
              killSwitchEnabled: false,
              version: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              updatedBy: ownerId,
            },
        getBotPortfolioState: async (ownerId: string, botId: 'STOCK' | 'OPTION') => {
          const key = ownerId + ':' + botId;
          return botPortfolios.get(key) || {
            ownerId, botId, schemaVersion: 1, version: 0, portfolio: null, updatedAt: new Date().toISOString(),
          };
        },
        recordBotShadowRun: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const rows = shadowRuns.get(key) || [];
          if (rows.some((row: any) => row.record?.runId === input.runId)) throw new Error('duplicate shadow run');
          const { inputSnapshot, ...safeInput } = input;
          const record = {
            schemaVersion: 1, ...safeInput,
            source: String(input.result?.source || input.result?.inputManifest?.strategyVersion || (input.botId === 'STOCK' ? 'SERVER_STOCK_SHADOW_V1' : 'SERVER_OPTION_SHADOW_V1')),
            cycleStatus: 'COMPLETED',
            resultStatus: String(input.result?.status || 'UNKNOWN'),
            inputDigest: input.result?.configDigest || null,
            resultDigest: digestShadowInput(input.result),
            replaySnapshot: inputSnapshot ? { digest: 'b'.repeat(64) } : null,
          };
          rows.push({ record, inputSnapshot });
          shadowRuns.set(key, rows);
          return record;
        },
        listBotShadowRuns: async (ownerId: string, botId: 'STOCK' | 'OPTION', limit = 20) =>
          (shadowRuns.get(ownerId + ':' + botId) || []).slice(-Math.max(1, Math.min(100, limit))).reverse().map((row: any) => row.record),
        getBotShadowReplayInputs: async (ownerId: string, botId: 'STOCK' | 'OPTION', runId: string) => {
          const row = (shadowRuns.get(ownerId + ':' + botId) || []).find((item: any) => item.record.runId === runId);
          return row?.inputSnapshot ? { record: row.record, inputSnapshot: row.inputSnapshot } : null;
        },
        acquireAccountRiskLease: async (input: any) => {
          const key = String(input.accountId);
          const current = accountRiskLeases.get(key);
          if (current && current.expiresAt > Date.now()) return null;
          const fencingToken = (accountRiskLeaseTokens.get(key) || 0) + 1;
          accountRiskLeaseTokens.set(key, fencingToken);
          const lease = { ...input, fencingToken, expiresAt: Date.now() + input.leaseMs };
          accountRiskLeases.set(key, lease);
          return lease;
        },
        isAccountRiskLeaseValid: async (input: any) => {
          const current = accountRiskLeases.get(String(input.accountId));
          return Boolean(current &&
            current.clientOrderId === input.clientOrderId &&
            current.fencingToken === input.fencingToken &&
            current.expiresAt > Date.now());
        },
        releaseAccountRiskLease: async (input: any) => {
          const key = String(input.accountId);
          const current = accountRiskLeases.get(key);
          if (!current || current.clientOrderId !== input.clientOrderId ||
              current.fencingToken !== input.fencingToken) return false;
          accountRiskLeases.delete(key);
          return true;
        },
        listAccountRiskReservations: async (accountId: string) =>
          Array.from((accountRiskReservations.get(String(accountId)) || new Map()).values()),
        reserveAccountRiskReservation: async (input: any) => {
          const key = String(input.accountId);
          const lease = accountRiskLeases.get(key);
          if (!lease || lease.clientOrderId !== input.clientOrderId ||
              lease.fencingToken !== input.fencingToken || lease.expiresAt <= Date.now()) return false;
          const reservations = accountRiskReservations.get(key) || new Map<string, any>();
          reservations.set(input.clientOrderId, { ...input, status: 'RESERVED' });
          accountRiskReservations.set(key, reservations);
          return true;
        },
        setAccountRiskReservationStatus: async (input: any) => {
          const key = String(input.accountId);
          const lease = accountRiskLeases.get(key);
          if (!lease || lease.clientOrderId !== input.clientOrderId ||
              lease.fencingToken !== input.fencingToken || lease.expiresAt <= Date.now()) return false;
          const reservations = accountRiskReservations.get(key) || new Map<string, any>();
          const current = reservations.get(input.clientOrderId);
          if (!current) return false;
          reservations.set(input.clientOrderId, { ...current, status: input.status, brokerOrderId: input.brokerOrderId });
          accountRiskReservations.set(key, reservations);
          return true;
        },
        removeAccountRiskReservationUnderLease: async (input: any) => {
          const key = String(input.accountId);
          const lease = accountRiskLeases.get(key);
          if (!lease || lease.clientOrderId !== input.clientOrderId ||
              lease.fencingToken !== input.fencingToken || lease.expiresAt <= Date.now()) return false;
          accountRiskReservations.get(key)?.delete(input.clientOrderId);
          return true;
        },
        resolveAccountRiskReservation: async (input: any) => {
          accountRiskReservations.get(String(input.accountId))?.delete(input.clientOrderId);
          return true;
        },
        acquireTradingCycleLease: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const current = cycleLeases.get(key);
          if (current && current.expiresAt > Date.now()) return null;
          const fencingToken = (cycleLeaseTokens.get(key) || 0) + 1;
          cycleLeaseTokens.set(key, fencingToken);
          const lease = { ...input, fencingToken, expiresAt: Date.now() + input.leaseMs };
          cycleLeases.set(key, lease);
          return lease;
        },
        renewTradingCycleLease: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const current = cycleLeases.get(key);
          if (!current || current.workerId !== input.workerId || current.fencingToken !== input.fencingToken) return false;
          current.expiresAt = Date.now() + input.leaseMs;
          return true;
        },
        isTradingCycleLeaseValid: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const current = cycleLeases.get(key);
          return Boolean(current && current.workerId === input.workerId &&
            current.fencingToken === input.fencingToken && current.expiresAt > Date.now());
        },
        releaseTradingCycleLease: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const current = cycleLeases.get(key);
          if (!current || current.workerId !== input.workerId || current.fencingToken !== input.fencingToken) return false;
          cycleLeases.delete(key);
          return true;
        },
        setBotPortfolioState: async (input: any) => {
          const key = input.ownerId + ':' + input.botId;
          const current = botPortfolios.get(key) || { version: 0 };
          if (current.version !== input.expectedVersion) throw new ExecutionLedgerConflictError('Bot portfolio changed concurrently.');
          const portfolio = { ...input.portfolio, isAutoPilotActive: false };
          const next = {
            ownerId: input.ownerId, botId: input.botId, schemaVersion: 1,
            version: current.version + 1, portfolio, updatedAt: new Date().toISOString(),
          };
          botPortfolios.set(key, next);
          return next;
        },
        recordOptionLifecycleActivities: async (input: any) => {
          const rows = optionLifecycleEvents.get(input.ownerId) || [];
          let insertedCount = 0;
          let duplicateCount = 0;
          for (const activity of input.activities || []) {
            const activityId = String(activity.id || '');
            const activityType = String(activity.activity_type || '').toUpperCase();
            const symbol = String(activity.symbol || '').trim().toUpperCase();
            const activityKey = [activityId, activityType, symbol].join('|');
            const existing = rows.find((row: any) => row.activityKey === activityKey);
            if (existing) {
              duplicateCount++;
              continue;
            }
            const payload = {
              schemaVersion: 2,
              activityKey,
              activityId,
              activityType,
              activitySubType: String(activity.activity_sub_type || '').trim().toUpperCase(),
              date: String(activity.date || ''),
              symbol,
              qty: Number(activity.qty || 0),
              netAmount: Number(activity.net_amount || 0),
              price: activity.price === null || activity.price === undefined ? null : Number(activity.price),
              status: String(activity.status || ''),
              description: String(activity.description || '').slice(0, 500),
              source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
            };
            rows.push({
              ...payload,
              ownerId: input.ownerId,
              eventDigest: digestShadowInput(payload),
              firstObservedAt: input.fetchedAt,
            });
            insertedCount++;
          }
          optionLifecycleEvents.set(input.ownerId, rows);

          const eventDigests = rows.map((row: any) => row.eventDigest).sort();
          const syncPayload = {
            schemaVersion: 1,
            syncId: 'test-option-lifecycle-sync',
            ownerId: input.ownerId,
            source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
            mode: 'PAPER',
            fetchedAt: input.fetchedAt,
            historyComplete: input.historyComplete,
            historyError: String(input.historyError || '').slice(0, 500) || null,
            receivedCount: (input.activities || []).length,
            uniqueEventCount: rows.length,
            eventDigest: digestShadowInput(eventDigests),
          };
          const syncManifest = {
            ...syncPayload,
            syncDigest: digestShadowInput(syncPayload),
          };
          const syncRuns = optionLifecycleSyncRuns.get(input.ownerId) || [];
          syncRuns.unshift(syncManifest);
          optionLifecycleSyncRuns.set(input.ownerId, syncRuns);

          return {
            syncId: syncManifest.syncId,
            fetchedAt: input.fetchedAt,
            receivedCount: (input.activities || []).length,
            uniqueEventCount: rows.length,
            insertedCount,
            duplicateCount,
            historyComplete: input.historyComplete,
            historyError: syncManifest.historyError,
            eventDigest: syncManifest.eventDigest,
          };
        },
        listOptionLifecycleActivities: async (ownerId: string, options: any = {}) => ({
          events: (optionLifecycleEvents.get(ownerId) || []).slice(0, options.limit || 100),
          nextPageToken: null,
        }),
        listAllOptionLifecycleActivities: async (ownerId: string) => ({
          events: optionLifecycleEvents.get(ownerId) || [],
          complete: true,
          nextPageToken: null,
        }),
        listOptionLifecycleSyncRuns: async (ownerId: string) => ({
          syncRuns: optionLifecycleSyncRuns.get(ownerId) || [],
          nextPageToken: null,
        }),
        setTradingControl: async (ownerId: string, update: any) => {
          if (ownerId !== TEST_FIREBASE_UID) throw new Error('Unexpected test owner.');
          if (update.expectedVersion !== tradingControl.version) throw new Error('Trading control version conflict.');
          tradingControl = {
            ...tradingControl,
            stockBotEnabled: update.killSwitchEnabled ? false : update.stockBotEnabled,
            optionBotEnabled: update.killSwitchEnabled ? false : update.optionBotEnabled,
            killSwitchEnabled: update.killSwitchEnabled,
            version: tradingControl.version + 1,
            updatedAt: new Date().toISOString(),
          };
          return { ...tradingControl };
        },
        listOperationalAlerts: async (options: any = {}) => {
          const alerts = [
            {
              alertId: 'test-ledger-chain-critical', type: 'LEDGER_CHAIN_INVALID',
              severity: 'CRITICAL', status: 'ACTIVE', title: 'Ledger chain invalid',
              message: 'Hash-chain verification stopped position reconciliation.',
              source: 'POSITION_RECONCILIATION', occurrenceCount: 1,
              firstSeenAt: '2026-11-29T10:00:00.000Z', lastSeenAt: '2026-11-29T10:00:00.000Z',
              evidence: { clientOrderId: 'client-order-1', brokenAtSequence: 2 },
            },
            {
              alertId: 'test-option-lifecycle-follow-up', type: 'OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP',
              severity: 'WARNING', status: 'ACTIVE', title: 'Option lifecycle follow-up',
              message: 'Option lifecycle evidence requires review.',
              source: 'POSITION_RECONCILIATION', occurrenceCount: 2,
            },
          ];
          return alerts.filter(alert => !options.status || alert.status === options.status)
            .slice(0, options.limit || 200);
        },
        listReconciliationRuns: async ({ limit = 50 }: any = {}) => [{
          runId: 'persisted-incident-worker-run',
          startedAt: '2026-11-29T10:00:00.000Z',
          completedAt: '2026-11-29T10:01:00.000Z',
          status: 'completed',
          scanned: 4, reconciled: 4, skippedTerminal: 0, failed: 0, errorCount: 0,
        }].slice(0, limit),
        listIntegrityAudits: async () => [],
        listCoverageAudits: async () => [],
      } as any;
      const predictionJournalOverride = {
        recordBotDecision: async (ownerId: string, input: any) => {
          capturedBotDecisions.push({ ownerId, input });
          return {
            replayed: false,
            event: { eventType: 'BOT_DECISION_RECORDED', decision: input },
          };
        },
      };
      const stockShadowNow = Date.parse('2026-11-28T12:00:00.000Z');
      const stockShadowStrategy = createStockBotShadowStrategy({
        getOverview: async () => ({
          configured: true,
          mode: 'PAPER',
          fetchedAt: new Date(stockShadowNow).toISOString(),
          account: {
            id: 'paper-shadow-account',
            account_number: 'PA-SHADOW-TEST',
            status: 'ACTIVE',
            currency: 'USD',
            cash: 300_000,
            buying_power: 600_000,
            options_buying_power: 0,
            options_approved_level: 0,
            equity: 300_000,
            last_equity: 300_000,
            day_pnl: 0,
            day_pnl_pct: 0,
            pattern_day_trader: false,
            trading_blocked: false,
            account_blocked: false,
            trade_suspended_by_user: false,
          },
          positions: [],
          equityPositions: [],
          optionPositions: [],
          orders: [],
          fills: [],
          portfolioHistory: [
            { timestamp: Math.floor((stockShadowNow - 31 * 86_400_000) / 1000), equity: 300_000 },
            { timestamp: Math.floor((stockShadowNow - 8 * 86_400_000) / 1000), equity: 300_000 },
          ],
          orderHistoryComplete: true,
          portfolioHistoryComplete: true,
          fillHistoryComplete: true,
        }),
        fetchCandles: async () => buildRealishCandles(60),
        getMarketHealth: async () => null,
        now: () => stockShadowNow,
      });
      const { app } = await createApp({
        attachFrontend: false,
        fetchYahooDataOverride: async () => buildRealishCandles(60),
        firebaseProjectIdOverride: TEST_FIREBASE_PROJECT_ID,
        alpacaAllowedUidsOverride: [TEST_FIREBASE_UID],
        firebaseAuthFetchOverride,
        executionLedgerOverride,
        predictionJournalOverride: predictionJournalOverride as any,
        stockBotShadowStrategyOverride: stockShadowStrategy,
        optionBotShadowStrategyOverride: {
          evaluate: async (portfolio: Record<string, unknown>) => {
            const capturedAt = '2026-11-28T12:00:01.000Z';
            const inputManifest = createShadowInputManifest({
              assetClass: 'OPTION',
              strategyVersion: 'SERVER_OPTION_SHADOW_V3',
              capturedAt,
              config: { targetDelta: 0.12 },
              brokerSnapshot: { mode: 'PAPER', fetchedAt: '2026-11-28T12:00:00.000Z' },
              marketData: { feed: 'opra', contracts: ['AAPL261218P00200000'] },
              marketHealth: { status: 'OK' },
            });
            return {
              mode: 'SHADOW', status: 'EVALUATED', assetClass: 'OPTION',
              source: 'SERVER_OPTION_SHADOW_V3',
              startedAt: '2026-11-28T12:00:00.000Z',
              completedAt: capturedAt,
              configDigest: inputManifest.configDigest,
              inputManifest,
              replayInputs: {
                schemaVersion: 1, assetClass: 'OPTION', strategyVersion: 'SERVER_OPTION_SHADOW_V3',
                capturedAt, config: {}, brokerSnapshot: {}, marketData: {}, marketHealth: null,
              },
              receivedPortfolio: portfolio,
              risk: { status: 'OK', allowNewEntries: true, equity: 100_000, reasons: [] },
              decisions: {
                candidateEntries: [{
                  underlying: 'AAPL', symbol: 'AAPL261218P00200000',
                  strike: 200, observedDelta: 0.12, limitPrice: 2.4,
                }],
                skippedByRiskGates: [{
                  symbol: 'MSFT261218P00300000', reason: 'PROPOSED_PORTFOLIO_RISK',
                }],
                skippedByStrategyFilters: [{ underlying: 'NVDA', gate: 'HEAVY_MTF_SELLING' }],
                positionsToClose: [{ underlying: 'AAPL', symbol: 'AAPL261218P00200000', reason: 'PROFIT_TARGET' }],
              },
              execution: { ordersSubmitted: 0, brokerSideEffects: false },
            };
          },
        },
        alpacaBotExecutionEnabledOverride: true,
        alpacaEnvOverride: {
          APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
          APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
          APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
        },
        alpacaFetchOverride: async (input, init) => {
          const url = String(input);
          const method = init?.method || 'GET';
          const headers = (init?.headers || {}) as Record<string, string>;
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({ url, method, headers, body });

          if (url.startsWith('https://data.alpaca.markets/v2/stocks/')) {
            return new Response(JSON.stringify({ trade: { p: 100, t: new Date().toISOString() } }), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.endsWith('/v2/account')) {
            return new Response(
              JSON.stringify({
                id: 'acc-paper-1',
                account_number: 'PA123456',
                status: 'ACTIVE',
                currency: 'USD',
                cash: '254000.50',
                buying_power: '508001.00',
                options_buying_power: '254000.50',
                options_approved_level: 2,
                equity: '300000.00',
                last_equity: '297900.00',
                pattern_day_trader: false,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes('/v2/account/portfolio/history')) {
            const nowSeconds = Math.floor(Date.now() / 1000);
            return new Response(JSON.stringify({
              timestamp: Array.from({ length: 40 }, (_, index) => nowSeconds - (39 - index) * 86400),
              equity: Array.from({ length: 40 }, () => '300000.00'),
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }

          if (url.endsWith('/v2/positions')) {
            return new Response(
              JSON.stringify([
                {
                  asset_id: 'eq-1',
                  symbol: 'NVDA',
                  asset_class: 'us_equity',
                  qty: '10',
                  side: 'long',
                  avg_entry_price: '130.00',
                  current_price: '135.20',
                  market_value: '1352.00',
                  unrealized_pl: '52.00',
                  unrealized_plpc: '0.04',
                },
                {
                  asset_id: 'opt-1',
                  symbol: 'SPY261218P00560000',
                  asset_class: 'us_option',
                  qty: '-1',
                  side: 'short',
                  avg_entry_price: '2.40',
                  current_price: '1.15',
                  market_value: '-115.00',
                  unrealized_pl: '125.00',
                  unrealized_plpc: '0.5208',
                },
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (url.includes('/v2/orders:by_client_order_id') && method === 'GET') {
            const clientOrderId = new URL(url).searchParams.get('client_order_id') || '';
            const found = submittedOrders.get(clientOrderId);
            return found
              ? new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } })
              : new Response(JSON.stringify({ message: 'order not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
          }

          if (url.includes('/v2/orders') && method === 'GET' && new URL(url).searchParams.get('status') === 'open') {
            const requestUrl = new URL(url);
            const oldestOpenOrder = {
              id: 'ord-open-oldest-501',
              symbol: 'AAPL',
              asset_class: 'us_equity',
              side: 'buy',
              qty: '1',
              filled_qty: '0',
              filled_avg_price: null,
              limit_price: '1.00',
              type: 'limit',
              time_in_force: 'day',
              status: 'accepted',
              submitted_at: '2026-11-27T14:30:00Z',
              filled_at: null,
            };
            if (requestUrl.searchParams.has('before_order_id')) {
              return new Response(JSON.stringify([oldestOpenOrder]), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            const firstPage = Array.from({ length: 500 }, (_, i) => ({
              ...oldestOpenOrder,
              id: `ord-open-${String(i).padStart(3, '0')}`,
            }));
            if (includePendingNvdaClose) firstPage[0] = { ...oldestOpenOrder, id: 'ord-nvda-pending-close', symbol: 'NVDA', side: 'sell', qty: '8', limit_price: '135.00' };
            return new Response(JSON.stringify(firstPage), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/v2/orders') && method === 'GET') {
            const requestUrl = new URL(url);
            const oldestOrder = {
              id: 'ord-oldest-501',
              symbol: 'NVDA',
              asset_class: 'us_equity',
              side: 'buy',
              qty: '0.1',
              filled_qty: '0.1',
              filled_avg_price: '130.00',
              type: 'market',
              time_in_force: 'day',
              status: 'filled',
              submitted_at: '2026-11-18T14:36:00Z',
              filled_at: '2026-11-18T14:36:01Z',
            };
            if (requestUrl.searchParams.has('before_order_id')) {
              return new Response(JSON.stringify([oldestOrder]), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            const recentOrders = Array.from({ length: 499 }, (_, i) => ({
              id: `ord-dummy-${String(i).padStart(3, '0')}`,
              symbol: 'DUMMY',
              asset_class: 'us_equity',
              side: 'buy',
              qty: '1',
              filled_qty: '0',
              filled_avg_price: null,
              type: 'market',
              time_in_force: 'day',
              status: 'canceled',
              submitted_at: '2026-11-18T14:30:00Z',
              filled_at: null,
            }));
            return new Response(
              JSON.stringify([
                ...recentOrders,
                {
                  id: 'ord-eq-open-1',
                  symbol: 'NVDA',
                  asset_class: 'us_equity',
                  side: 'buy',
                  qty: '10',
                  filled_qty: '10',
                  filled_avg_price: '130.00',
                  type: 'market',
                  time_in_force: 'day',
                  status: 'filled',
                  submitted_at: '2026-11-18T14:35:00Z',
                  filled_at: '2026-11-18T14:35:02Z',
                },
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (url.includes('/v2/account/activities?activity_types=')) {
            const requestUrl = new URL(url);
            assert.equal(requestUrl.searchParams.get('activity_types'), 'OPASN,OPEXC,OPEXP,OPTRD,OPCA,OPCSH');
            return new Response(JSON.stringify([
              {
                id: 'activity-assignment-1',
                activity_type: 'OPASN',
                date: '2026-11-20',
                net_amount: '0',
                description: 'Option Assignment',
                symbol: 'SPY261120P00560000',
                qty: '1',
                status: 'executed',
              },
              {
                id: 'activity-assignment-1',
                activity_type: 'OPTRD',
                date: '2026-11-20',
                net_amount: '-56000',
                description: 'Option Trade',
                symbol: 'SPY',
                qty: '100',
                price: '560',
                status: 'executed',
              },
              {
                id: 'activity-expiry-1',
                activity_type: 'OPEXP',
                date: '2026-11-21',
                net_amount: '0',
                description: 'Option Expiry',
                symbol: 'SPY261121P00550000',
                qty: '-1',
                status: 'executed',
              },
              {
                id: 'activity-exercise-1',
                activity_type: 'OPEXC',
                date: '2026-11-21',
                net_amount: '0',
                description: 'Option Exercise',
                symbol: 'AAPL261121C00200000',
                qty: '-1',
                status: 'executed',
              },
              {
                id: 'activity-exercise-1',
                activity_type: 'OPTRD',
                date: '2026-11-21',
                net_amount: '-20000',
                description: 'Underlying shares purchased on exercise',
                symbol: 'AAPL',
                qty: '100',
                price: '200',
                status: 'executed',
              },
              {
                id: 'activity-corporate-action-1',
                activity_type: 'OPCA',
                activity_sub_type: 'SPLIT.FSPLIT',
                date: '2026-11-22',
                net_amount: '0',
                description: 'Option Corporate Action - remove old contract',
                symbol: 'AAPL261218C00200000',
                qty: '-1',
                status: 'executed',
              },
              {
                id: 'activity-corporate-action-1',
                activity_type: 'OPCA',
                activity_sub_type: 'SPLIT.FSPLIT',
                date: '2026-11-22',
                net_amount: '0',
                description: 'Option Corporate Action - add adjusted contract',
                symbol: 'AAPL261218C00199000',
                qty: '1',
                status: 'executed',
              },
              {
                id: 'activity-cash-settlement-1',
                activity_type: 'OPCSH',
                date: '2026-11-22',
                net_amount: '-115.88',
                description: 'Options Cash',
                symbol: '',
                qty: '0',
                status: 'executed',
              },
            ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }

          if (url.includes('/v2/account/activities/FILL')) {
            const requestUrl = new URL(url);
            const pageToken = requestUrl.searchParams.get('page_token');
            const rows = pageToken
              ? [{
                  id: 'fill-page-100',
                  activity_type: 'FILL',
                  order_id: 'ord-oldest-501',
                  symbol: 'NVDA',
                  side: 'buy',
                  qty: '0.1',
                  price: '130.00',
                  transaction_time: '2026-11-18T14:36:01Z',
                }]
              : Array.from({ length: 100 }, (_, i) => ({
                  id: `fill-page-${String(i).padStart(3, '0')}`,
                  activity_type: 'FILL',
                  order_id: 'ord-eq-open-1',
                  symbol: 'NVDA',
                  side: 'buy',
                  qty: '0.1',
                  price: '130.00',
                  transaction_time: new Date(Date.UTC(2026, 10, 18, 14, 35, 2, i)).toISOString(),
                }));
            return new Response(JSON.stringify(rows), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/v1beta1/options/snapshots')) {
            const requestUrl = new URL(url);
            const symbols = (requestUrl.searchParams.get('symbols') || '').split(',').filter(Boolean);
            const quoteTimestamp = new Date(Date.now() - 1000).toISOString();
            const snapshots = Object.fromEntries(symbols.map((symbol) => {
              const isSpy = symbol.startsWith('SPY');
              return [symbol, {
                latestQuote: {
                  bp: isSpy ? 2.40 : 0.10,
                  ap: isSpy ? 2.50 : 0.11,
                  bs: 10,
                  as: 10,
                  t: quoteTimestamp,
                },
                latestTrade: { p: isSpy ? 2.45 : 0.105, s: 5, t: quoteTimestamp },
                greeks: { delta: -0.12, gamma: 0.01, theta: -0.03, vega: 0.05 },
                impliedVolatility: 0.30,
              }];
            }));
            return new Response(JSON.stringify({ snapshots }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/v2/options/contracts')) {
            return new Response(
              JSON.stringify({
                option_contracts: [
                  {
                    id: 'c-1',
                    symbol: 'SPY261218P00560000',
                    name: 'SPY Dec 18 2026 560 Put',
                    status: 'active',
                    tradable: true,
                    underlying_symbol: 'SPY',
                    expiration_date: '2026-12-18',
                    type: 'put',
                    strike_price: '560',
                    close_price: '2.45',
                    open_interest: '4200',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (url.endsWith('/v2/orders') && method === 'POST') {
            const order = {
              id: `ord-created-${body.client_order_id}`,
              client_order_id: body.client_order_id,
              symbol: body.symbol,
              side: body.side,
              qty: body.qty,
              type: body.type,
              time_in_force: body.time_in_force || 'day',
              limit_price: body.limit_price ?? null,
              stop_price: body.stop_price ?? null,
              status: 'accepted',
            };
            submittedOrders.set(String(body.client_order_id), order);
            if (simulateAcceptedPostTimeoutFor === body.client_order_id) {
              simulateAcceptedPostTimeoutFor = null;
              throw new TypeError('simulated socket timeout after broker accepted order');
            }
            return new Response(JSON.stringify(order), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/v2/orders/') && method === 'DELETE') {
            return new Response(JSON.stringify({ id: 'ord-cancelled-11', status: 'canceled' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/v2/positions/') && method === 'DELETE') {
            return new Response(
              JSON.stringify({ id: 'ord-close-77', symbol: 'NVDA', status: 'accepted' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          return new Response(JSON.stringify({ message: 'Not mocked' }), { status: 404 });
        },
      });

      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Bind error');
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    });

    it('rejects signed-in Firebase users outside the Alpaca UID allowlist', async () => {
      const res = await fetch(`${baseUrl}/api/alpaca/overview`, {
        headers: firebaseAuthHeaders('unapproved-user'),
      });
      assert.equal(res.status, 403);
    });

    it('persists separate owner-scoped STOCK and OPTION portfolio settings without trusting autopilot flags', async () => {
      const headers = { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' };
      const initial = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`, { headers });
      assert.equal(initial.status, 200);
      const initialState = (await initial.json() as any).state;
      assert.equal(initialState.version, 0);
      assert.equal(initialState.portfolio, null);

      const saved = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          expectedVersion: 0,
          portfolio: { startingCapital: 25_000, maxOpenPositions: 4, isAutoPilotActive: true },
        }),
      });
      assert.equal(saved.status, 200);
      const savedState = (await saved.json() as any).state;
      assert.equal(savedState.version, 1);
      assert.equal(savedState.portfolio.isAutoPilotActive, false);

      const stale = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`, {
        method: 'PUT', headers,
        body: JSON.stringify({ expectedVersion: 0, portfolio: { startingCapital: 1 } }),
      });
      assert.equal(stale.status, 409);

      const options = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/OPTION`, { headers });
      assert.equal(options.status, 200);
      assert.equal((await options.json() as any).state.version, 0);

      const invalidBot = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/CRYPTO`, { headers });
      assert.equal(invalidBot.status, 400);

      const anonymous = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`);
      assert.equal(anonymous.status, 401);
    });

    it('exposes authenticated read-only STOCK shadow cycles using persisted owner portfolio state', async () => {
      const headers = { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' };
      const currentPortfolio = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`, { headers });
      assert.equal(currentPortfolio.status, 200);
      const expectedVersion = ((await currentPortfolio.json()) as any).state.version;
      const save = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/STOCK`, {
        method: 'PUT', headers,
        body: JSON.stringify({
          expectedVersion,
          portfolio: {
            maxOpenPositions: 3,
            isAutoPilotActive: true,
            activeMemory: {
              version: '2.0.0',
              episodes: [],
              learnedRules: ['Prefer high-quality bullish triple setups'],
              setupWeights: {
                'BULLISH TRIPLE': {
                  tradesCount: 0, winsCount: 0, lossesCount: 0, winRate: 0,
                  totalPnL: 0, currentWeightMultiplier: 0.9, confidenceRating: 'MODERATE',
                },
              },
              symbolStats: { AAPL: { wins: 3, losses: 1, winRate: 75, weightMultiplier: 0.92 } },
              regimeStats: {},
              ingestedLotIds: [],
              calibratedMinQualityScore: 72,
              calibratedAtrStopMultiple: 1.3,
              riskMultiplier: 0.85,
              learningIterations: 4,
              lastUpdated: '2026-11-29T06:00:00.000Z',
            },
          },
        }),
      });
      assert.equal(save.status, 200);

      const shadow = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow`, {
        method: 'POST', headers,
      });
      assert.equal(shadow.status, 200, JSON.stringify(await shadow.clone().json()));
      const body = await shadow.json() as any;
      assert.equal(body.cycle.status, 'completed');
      assert.equal(body.cycle.value.result.mode, 'SHADOW');
      assert.equal(body.cycle.value.result.status, 'EVALUATED');
      assert.equal(body.cycle.value.result.source, 'SERVER_STOCK_SHADOW_V3');
      assert.equal(body.cycle.value.result.inputManifest.strategyVersion, 'SERVER_STOCK_SHADOW_V3');
      assert.equal(body.cycle.value.result.execution.ordersSubmitted, 0);
      assert.equal(body.cycle.value.result.execution.brokerSideEffects, false);
      assert.equal(body.cycle.value.result.replayInputs, undefined);
      assert.equal(Number.isInteger(body.cycle.value.fencingToken), true);
      assert.equal(body.journal.botId, 'STOCK');
      assert.equal(body.journal.resultDigest.length, 64);
      const stockHistory = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow?limit=5`, { headers });
      assert.equal(stockHistory.status, 200);
      assert.equal(((await stockHistory.json()) as any).runs.length, 1);
      const stockReplay = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow/${body.journal.runId}/replay`, { headers });
      assert.equal(stockReplay.status, 200);
      const stockReplayBody = await stockReplay.json() as any;
      assert.equal(stockReplayBody.integrity.verified, true);
      assert.equal(stockReplayBody.inputSnapshot.config.maxOpenPositions, 3);
      assert.equal(stockReplayBody.inputSnapshot.config.activeMemory.riskMultiplier, 0.85);
      assert.equal(stockReplayBody.inputSnapshot.config.activeMemory.symbolStats.AAPL.weightMultiplier, 0.92);
      assert.equal(stockReplayBody.inputSnapshot.strategyVersion, 'SERVER_STOCK_SHADOW_V3');
      const verifiedStockReplay = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow/${body.journal.runId}/replay/verify`, { headers });
      assert.equal(verifiedStockReplay.status, 200);
      const verifiedStockReplayBody = await verifiedStockReplay.json() as any;
      assert.equal(verifiedStockReplayBody.status, 'MATCH');
      assert.equal(verifiedStockReplayBody.matched, true);
      const anonymousReplay = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow/${body.journal.runId}/replay`);
      assert.equal(anonymousReplay.status, 401);

      const anonymous = await fetch(`${baseUrl}/api/alpaca/bot/cycles/STOCK/shadow`, { method: 'POST' });
      assert.equal(anonymous.status, 401);
    });

    it('exposes authenticated read-only OPTION shadow cycles using the OPTION portfolio and lease namespace', async () => {
      const headers = { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' };
      const currentPortfolio = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/OPTION`, { headers });
      assert.equal(currentPortfolio.status, 200);
      const expectedVersion = ((await currentPortfolio.json()) as any).state.version;
      const save = await fetch(`${baseUrl}/api/alpaca/bot/portfolio/OPTION`, {
        method: 'PUT', headers,
        body: JSON.stringify({
          expectedVersion,
          portfolio: {
            targetDelta: 0.14,
            minDte: 7,
            isAutoPilotActive: true,
            activeMemory: {
              calibratedMaxDelta: 0.10,
              calibratedProfitTakePct: 75,
              learningIterations: 8,
              lastUpdated: '2026-11-28T11:00:00.000Z',
            },
          },
        }),
      });
      assert.equal(save.status, 200);

      const shadow = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/shadow`, {
        method: 'POST', headers,
      });
      assert.equal(shadow.status, 200, JSON.stringify(await shadow.clone().json()));
      const body = await shadow.json() as any;
      assert.equal(body.cycle.status, 'completed');
      assert.equal(body.cycle.value.result.mode, 'SHADOW');
      assert.equal(body.cycle.value.result.assetClass, 'OPTION');
      assert.equal(body.cycle.value.result.receivedPortfolio.targetDelta, 0.14);
      assert.equal(body.cycle.value.result.receivedPortfolio.activeMemory.calibratedMaxDelta, 0.10);
      assert.equal(body.cycle.value.result.receivedPortfolio.activeMemory.calibratedProfitTakePct, 75);
      assert.equal(body.cycle.value.result.receivedPortfolio.isAutoPilotActive, false);
      assert.equal(body.cycle.value.result.execution.ordersSubmitted, 0);
      assert.equal(body.cycle.value.result.execution.brokerSideEffects, false);
      assert.equal(Number.isInteger(body.cycle.value.fencingToken), true);
      assert.equal(body.journal.botId, 'OPTION');
      assert.equal(body.journal.resultDigest.length, 64);
      assert.equal(body.predictionCapture.status, 'CAPTURED');
      assert.equal(body.predictionCapture.attempted, 2);
      const capturedOptionRows = capturedBotDecisions.filter(row =>
        row.ownerId === TEST_FIREBASE_UID && row.input.assetClass === 'OPTION');
      assert.equal(capturedOptionRows.length, 2);
      assert.ok(capturedOptionRows.every(row =>
        row.input.botId === 'OPTION_BOT' && row.input.runId === body.journal.runId));
      assert.equal(capturedOptionRows.find(row => row.input.decisionType === 'ENTRY_PROPOSAL')?.input.contractId,
        'AAPL261218P00200000');
      assert.equal(capturedOptionRows.find(row => row.input.decisionType === 'ENTRY_BLOCKED')?.input.contractId,
        'MSFT261218P00300000');
      const optionHistory = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/shadow?limit=5`, { headers });
      assert.equal(optionHistory.status, 200);
      assert.equal(((await optionHistory.json()) as any).runs.length, 1);
      const optionReplay = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/shadow/${body.journal.runId}/replay`, { headers });
      assert.equal(optionReplay.status, 200);
      assert.equal(((await optionReplay.json()) as any).integrity.verified, true);

      const anonymous = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/shadow`, { method: 'POST' });
      assert.equal(anonymous.status, 401);
    });

    it('replays a browser-captured OPTION decision snapshot through the authenticated read-only parity endpoint', async () => {
      const headers = { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' };
      const startedAt = '2026-11-28T12:00:00.000Z';
      const snapshot = {
        schemaVersion: 1,
        assetClass: 'OPTION',
        strategyVersion: 'SERVER_OPTION_SHADOW_V3',
        capturedAt: '2026-11-28T12:00:06.000Z',
        config: {
          underlyings: ['SPY'],
          targetDelta: 0.12,
          activeMemory: null,
          minDte: 7,
          maxOpenPositions: 2,
          profitTakePercent: 75,
          tradingWarzStrictFilter: false,
        },
        brokerSnapshot: {
          configured: true,
          fetchedAt: '2026-11-28T11:59:59.000Z',
          account: {
            equity: 100000,
            cash: 50000,
            buying_power: 100000,
            options_buying_power: 50000,
            options_approved_level: 2,
          },
          equityPositions: [],
          positions: [],
          orders: [],
          portfolioHistory: [],
          orderHistoryComplete: true,
          portfolioHistoryComplete: true,
          optionPositions: [],
          fillHistoryComplete: true,
        },
        marketData: {
          provider: 'ALPACA_OPTIONS',
          underlyingProvider: 'YAHOO_FINANCE',
          underlyingInputs: [{
            symbol: 'SPY',
            status: 'READY',
            providerError: false,
            rawCandles: buildRealishCandles(60),
          }],
          underlyingErrors: [],
          feed: 'opra',
          fetchedAt: '2026-11-28T12:00:05.000Z',
          contracts: [],
          snapshots: [],
          errors: [],
          evaluationTimes: {
            underlyingFetchedAtMs: Date.parse('2026-11-28T12:00:01.000Z'),
            riskNowMs: Date.parse('2026-11-28T12:00:02.000Z'),
            contractEvaluationNowMs: Date.parse('2026-11-28T12:00:03.000Z'),
            snapshotFallbackNowMs: Date.parse('2026-11-28T12:00:04.000Z'),
            decisionNowMs: Date.parse('2026-11-28T12:00:05.000Z'),
          },
        },
        marketHealth: null,
      };
      const callsBeforeParity = calls.length;
      const response = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/parity`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ startedAt, snapshot }),
      });
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
      const body = await response.json() as any;
      assert.equal(body.assetClass, 'OPTION');
      assert.equal(body.readOnly, true);
      assert.equal(body.brokerSideEffects, false);
      assert.equal(body.inputDigest.length, 64);
      assert.equal(body.inputDigest, digestShadowInput(snapshot));
      assert.equal(await createOptionDecisionInputDigest(snapshot), body.inputDigest);
      assert.equal(body.result.status, 'EVALUATED');
      assert.equal(body.result.execution.ordersSubmitted, 0);
      assert.equal(body.result.execution.brokerSideEffects, false);
      assert.equal(calls.length, callsBeforeParity, 'shared-snapshot parity must not call Alpaca transport');

      const anonymous = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/parity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startedAt, snapshot }),
      });
      assert.equal(anonymous.status, 401);

      const invalid = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/parity`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ startedAt, snapshot: { schemaVersion: 1, assetClass: 'STOCK' } }),
      });
      assert.equal(invalid.status, 400);

      const nonMonotonicSnapshot = JSON.parse(JSON.stringify(snapshot));
      nonMonotonicSnapshot.marketData.evaluationTimes.riskNowMs =
        Date.parse('2026-11-28T12:00:00.500Z');
      const nonMonotonic = await fetch(`${baseUrl}/api/alpaca/bot/cycles/OPTION/parity`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ startedAt, snapshot: nonMonotonicSnapshot }),
      });
      assert.equal(nonMonotonic.status, 400);
    });

    it('returns authenticated read-only incident guidance and persisted worker status', async () => {
      const anonymous = await fetch(`${baseUrl}/api/alpaca/reconciliation/incidents`);
      assert.equal(anonymous.status, 401);

      const headers = firebaseAuthHeaders();
      const incidentsResponse = await fetch(`${baseUrl}/api/alpaca/reconciliation/incidents?limit=20`, { headers });
      assert.equal(incidentsResponse.status, 200);
      const report = await incidentsResponse.json() as any;
      assert.equal(report.mode, 'PAPER');
      assert.equal(report.healthStatus, 'CRITICAL');
      assert.equal(report.summary.activeCount, 2);
      assert.equal(report.summary.criticalCount, 1);
      assert.equal(report.autoRemediation, false);
      assert.equal(report.brokerSideEffects, false);
      assert.equal(report.incidents[0].alertId, 'test-ledger-chain-critical');
      assert.equal(report.incidents[0].mode, 'STOP_AND_ESCALATE');
      assert.equal(report.incidents[0].recoveryEndpoint, null);
      assert.equal(report.incidents[1].recoveryEndpoint, '/api/alpaca/option-lifecycle/reconciliation');

      const workerResponse = await fetch(`${baseUrl}/api/alpaca/reconciliation/worker-status`, { headers });
      assert.equal(workerResponse.status, 200);
      const worker = await workerResponse.json() as any;
      assert.equal(worker.readOnly, true);
      assert.equal(worker.worker.lastRun.runId, 'persisted-incident-worker-run');
      assert.equal(worker.worker.lastRunSource, 'PERSISTED_LEDGER');
      assert.equal(worker.historyAvailable, true);
    });

    it('persists explicit owner arming and makes the owner kill switch override both bots', async () => {
      const read = await fetch(`${baseUrl}/api/alpaca/trading-control`, { headers: firebaseAuthHeaders() });
      assert.equal(read.status, 200);
      const initial = (await read.json() as any).state;
      assert.equal(initial.stockBotEnabled, false);
      assert.equal(initial.optionBotEnabled, false);

      const blockedWhileDisarmed = await fetch(`${baseUrl}/api/alpaca/bot/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', time_in_force: 'day', client_order_id: 'blocked-while-disarmed' }),
      });
      assert.equal(blockedWhileDisarmed.status, 423);

      const missingConfirmation = await fetch(`${baseUrl}/api/alpaca/trading-control`, {
        method: 'PUT',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ stockBotEnabled: true, optionBotEnabled: false, killSwitchEnabled: false, expectedVersion: 0 }),
      });
      assert.equal(missingConfirmation.status, 400);

      const arm = await fetch(`${baseUrl}/api/alpaca/trading-control`, {
        method: 'PUT',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stockBotEnabled: true,
          optionBotEnabled: true,
          killSwitchEnabled: false,
          expectedVersion: 0,
          confirmArm: 'ARM',
        }),
      });
      assert.equal(arm.status, 200);
      const armed = (await arm.json() as any).state;
      assert.equal(armed.stockBotEnabled, true);
      assert.equal(armed.optionBotEnabled, true);
      assert.equal(armed.version, 1);

      const kill = await fetch(`${baseUrl}/api/alpaca/trading-control`, {
        method: 'PUT',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stockBotEnabled: true,
          optionBotEnabled: true,
          killSwitchEnabled: true,
          expectedVersion: 1,
          confirmArm: 'ARM',
        }),
      });
      assert.equal(kill.status, 200);
      const stopped = (await kill.json() as any).state;
      assert.equal(stopped.stockBotEnabled, false);
      assert.equal(stopped.optionBotEnabled, false);
      assert.equal(stopped.killSwitchEnabled, true);
      assert.equal(stopped.version, 2);

      const blocked = await fetch(`${baseUrl}/api/alpaca/bot/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', time_in_force: 'day', client_order_id: 'blocked-by-kill-switch' }),
      });
      assert.equal(blocked.status, 423);
      assert.equal(submittedOrders.has('blocked-by-kill-switch'), false);

      const blockedManual = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', time_in_force: 'day', client_order_id: 'blocked-by-kill-switch-manual' }),
      });
      assert.equal(blockedManual.status, 423, 'the kill switch must halt manual orders too');
      assert.equal((await blockedManual.json() as any).code, 'KILL_SWITCH');
      assert.equal(submittedOrders.has('blocked-by-kill-switch-manual'), false);

      const reducingWhileHalted = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'NVDA', side: 'sell', qty: 1, type: 'market', time_in_force: 'day', client_order_id: 'reducing-while-killed' }),
      });
      assert.equal(
        reducingWhileHalted.status,
        200,
        'an order that only reduces exposure must survive the kill switch',
      );

      // Clear the halt so later manual-order tests exercise the normal path.
      const reset = await fetch(`${baseUrl}/api/alpaca/trading-control`, {
        method: 'PUT',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ stockBotEnabled: false, optionBotEnabled: false, killSwitchEnabled: false, expectedVersion: 2 }),
      });
      assert.equal(reset.status, 200);
      assert.equal((await reset.json() as any).state.killSwitchEnabled, false);
    });

    it('GET /api/alpaca/overview splits equity vs option positions and passes Paper auth headers', async () => {
      const res = await fetch(`${baseUrl}/api/alpaca/overview`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.configured, true);
      assert.equal(data.mode, 'PAPER');
      assert.equal(data.account.account_number, 'PA123456');
      assert.equal(data.account.equity, 300000);
      assert.equal(data.equityPositions.length, 1);
      assert.equal(data.equityPositions[0].symbol, 'NVDA');
      assert.equal(data.optionPositions.length, 1);
      assert.equal(data.optionPositions[0].symbol, 'SPY261218P00560000');
      assert.equal(data.orders.length, 501, 'Expected order history to be paginated beyond the first 500 orders');
      assert.equal(data.fills.length, 101, 'Expected fill activity history to be paginated beyond the first 100 activities');
      assert.equal(data.orderHistoryComplete, true);
      assert.equal(data.portfolioHistoryComplete, true);
      assert.equal(data.portfolioHistory.length, 40);
      assert.equal(data.account.trading_blocked, false);
      assert.equal(data.account.account_blocked, false);
      assert.equal(data.fillHistoryComplete, true);
      assert.equal(data.optionLifecycleHistoryComplete, true);
      assert.deepEqual(data.optionLifecycleActivities.map((activity: any) => activity.activity_type), ['OPASN', 'OPTRD', 'OPEXP', 'OPEXC', 'OPTRD', 'OPCA', 'OPCA', 'OPCSH']);
      assert.equal(data.optionLifecycleActivities[0].symbol, 'SPY261120P00560000');
      assert.equal(data.optionLifecycleActivities[1].qty, 100);
      assert.equal(data.optionLifecycleActivities.find((activity: any) => activity.activity_type === 'OPCA').activity_sub_type, 'SPLIT.FSPLIT');
      assert.ok(calls.some((call) => call.url.includes('activity_types=OPASN%2COPEXC%2COPEXP%2COPTRD') || call.url.includes('activity_types=OPASN,OPEXC,OPEXP,OPTRD')));
      assert.ok(calls.some((call) => call.url.includes('before_order_id=ord-eq-open-1')));
      assert.ok(calls.some((call) => call.url.includes('page_token=fill-page-099')));

      const syncResponse = await fetch(`${baseUrl}/api/alpaca/option-lifecycle/sync`, {
        method: 'POST',
        headers: firebaseAuthHeaders(),
      });
      assert.equal(syncResponse.status, 200);
      const syncBody = await syncResponse.json() as any;
      assert.equal(syncBody.mode, 'PAPER');
      // /overview now persists the same immutable lifecycle snapshot before
      // returning the settlement preview, so this explicit idempotent sync
      // may report duplicates instead of new inserts.
      assert.equal(
        syncBody.sync.insertedCount + syncBody.sync.duplicateCount,
        8,
      );
      assert.equal(syncBody.sync.historyComplete, true);
      const lifecycleHistory = await fetch(`${baseUrl}/api/alpaca/option-lifecycle/events?limit=10`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(lifecycleHistory.status, 200);
      const lifecycleBody = await lifecycleHistory.json() as any;
      assert.equal(lifecycleBody.events.length, 8);
      assert.ok(lifecycleBody.events.some((event: any) => event.activityType === 'OPASN'));
      assert.ok(lifecycleBody.events.some((event: any) => event.activityType === 'OPTRD'));
      const reconciliationResponse = await fetch(`${baseUrl}/api/alpaca/option-lifecycle/reconciliation`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(reconciliationResponse.status, 200);
      const reconciliation = await reconciliationResponse.json() as any;
      assert.equal(reconciliation.mode, 'PAPER');
      assert.equal(reconciliation.sourceHistoryComplete, true);
      assert.equal(reconciliation.ledgerHistoryComplete, true);
      assert.equal(reconciliation.accountingApplied, false);
      assert.equal(reconciliation.positionMutationPerformed, false);
      assert.equal(reconciliation.summary.assignments, 1);
      assert.equal(reconciliation.summary.exercises, 1);
      assert.equal(reconciliation.summary.expirationsWithoutDelivery, 1);
      assert.equal(reconciliation.summary.corporateActionReplacements, 1);
      assert.equal(reconciliation.summary.cashSettlements, 1);
      // Assignment, exercise, expiry, corporate action and cash settlement all
      // retain an accounting review marker until their economic effects are posted.
      assert.equal(reconciliation.summary.requiresFollowUp, 5);
      assert.equal(reconciliation.summary.brokerLegsMatched, 2);
      assert.equal(reconciliation.summary.brokerLegsNeedingReview, 0);
      assert.equal(reconciliation.summary.premiumTransfersPending, 2);
      assert.equal(reconciliation.summary.settlementPreviewsReady, 0);
      assert.equal(reconciliation.summary.settlementPreviewsPending, 3);
      assert.equal(reconciliation.settlementPreview.length, 3);
      assert.ok(reconciliation.settlementPreview.every((item: any) =>
        item.status !== 'PREVIEW_READY' && item.accountingApplied === false
      ));
      assert.equal(reconciliation.settlementPreviewReadOnly, true);
      assert.equal(reconciliation.audit.coverage.syncManifestPresent, true);
      assert.equal(reconciliation.audit.coverage.historyComplete, true);
      assert.equal(reconciliation.audit.coverage.integrityVerified, true);
      assert.equal(reconciliation.audit.coverage.eventIntegrityVerified, true);
      assert.equal(reconciliation.audit.coverage.eventDigestMatchesSync, true);
      assert.equal(reconciliation.audit.coverage.eventCountMatchesSync, true);
      assert.equal(reconciliation.audit.coverage.reconciliationComplete, true);
      assert.equal(reconciliation.audit.summary.assignmentEvents, 1);
      assert.equal(reconciliation.audit.summary.exerciseEvents, 1);
      assert.equal(reconciliation.audit.summary.expirationEvents, 1);
      assert.equal(reconciliation.audit.summary.corporateActionEvents, 2);
      assert.equal(reconciliation.audit.summary.cashSettlementEvents, 1);
      assert.equal(reconciliation.audit.events.filter((event: any) => event.activityId === 'activity-assignment-1').length, 2);

      const accountCall = calls.find((c) => c.url.startsWith('https://paper-api.alpaca.markets/v2/account'));
      assert.ok(accountCall);
      assert.equal(accountCall.headers['APCA-API-KEY-ID'], 'PKTEST_PAPER_KEY');
      assert.equal(accountCall.headers['APCA-API-SECRET-KEY'], 'TEST_PAPER_SECRET');
    });

    it('POST /api/alpaca/orders submits equity and OCC option orders and rejects invalid/futures symbols', async () => {
      const futuresRes = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'ES=F', side: 'sell', qty: 1, type: 'market', time_in_force: 'day' }),
      });
      assert.equal(futuresRes.status, 400);

      const eqRes = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          side: 'buy',
          qty: 3,
          type: 'market',
          time_in_force: 'day',
          client_order_id: 'test-aapl-buy-003',
        }),
      });
      assert.equal(eqRes.status, 200);
      const eqBody = (await eqRes.json()) as any;
      assert.equal(eqBody.order.id, 'ord-created-test-aapl-buy-003');
      const manualIntentEvents = ledgerEvents.filter((event) => event.clientOrderId === 'test-aapl-buy-003');
      assert.deepEqual(manualIntentEvents.map((event) => event.payload.intentState), [
        'CREATED', 'RISK_APPROVED', 'SUBMISSION_PENDING', 'SUBMITTED',
      ]);
      assert.equal(manualIntentEvents[0].payload.source, 'MANUAL');

      const optRes = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'SPY261218P00560000',
          side: 'sell',
          qty: 1,
          type: 'limit',
          limit_price: 2.45,
          time_in_force: 'day',
          client_order_id: 'test-spy-short-put-001',
        }),
      });
      assert.equal(optRes.status, 409, 'Large short put must be blocked by the per-trade worst-case loss limit');
      const smallPutRes = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'XYZ261218P00005000', side: 'sell', qty: 1, type: 'limit', limit_price: 0.10, time_in_force: 'day', client_order_id: 'test-xyz-short-put-001' }),
      });
      assert.equal(smallPutRes.status, 200, 'Small short put should pass when portfolio limits are clear');
      assert.ok(calls.some((call) =>
        call.url.includes('/v2/orders?status=open') && call.url.includes('before_order_id=ord-open-499')
      ), 'Risk gate must paginate the complete working-order snapshot beyond 500 orders');

      const excessiveEquityBuy = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'MSFT', side: 'buy', qty: 5000, type: 'market', time_in_force: 'day', client_order_id: 'test-msft-large-buy-001' }),
      });
      assert.equal(excessiveEquityBuy.status, 409, 'Projected equity order notional must count against gross exposure');

      includePendingNvdaClose = true;
      const overClose = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'NVDA', side: 'sell', qty: 3, type: 'market', time_in_force: 'day', client_order_id: 'test-nvda-over-close-001' }),
      });
      assert.equal(overClose.status, 409, 'A new close must not exceed the held position after pending closes');
      includePendingNvdaClose = false;
    });

    it('recovers an accepted order after a timeout and never POSTs the same client_order_id twice', async () => {
      const clientOrderId = 'retry-safe-order-001';
      simulateAcceptedPostTimeoutFor = clientOrderId;
      const payload = {
        symbol: 'AAPL', side: 'buy', qty: 1, type: 'market',
        time_in_force: 'day', client_order_id: clientOrderId,
      };
      const postCountBefore = calls.filter((call) => call.url.endsWith('/v2/orders') && call.method === 'POST').length;
      const first = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(first.status, 200, 'accepted order should be recovered after simulated response timeout');
      const firstBody = await first.json() as any;
      assert.equal(firstBody.order.client_order_id, clientOrderId);
      assert.equal(firstBody.idempotentReplay, true);

      const second = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(second.status, 200);
      const secondBody = await second.json() as any;
      assert.equal(secondBody.order.id, firstBody.order.id);
      assert.equal(secondBody.idempotentReplay, true);

      const mismatchedReuse = await fetch(`${baseUrl}/api/alpaca/orders`, {
        method: 'POST',
        headers: { ...firebaseAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, qty: 2 }),
      });
      assert.equal(mismatchedReuse.status, 409, 'same key cannot be reused for a different order payload');

      const postCountAfter = calls.filter((call) => call.url.endsWith('/v2/orders') && call.method === 'POST').length;
      assert.equal(postCountAfter - postCountBefore, 1, 'same idempotency key must create at most one broker POST');
    });

    it('GET /api/alpaca/options/contracts & DELETE /api/alpaca/positions/:symbol work cleanly', async () => {
      const contractsRes = await fetch(`${baseUrl}/api/alpaca/options/contracts?underlying=SPY&type=put`, {
        headers: firebaseAuthHeaders(),
      });
      assert.equal(contractsRes.status, 200);
      const contractsBody = (await contractsRes.json()) as any;
      assert.equal(contractsBody.contracts.length, 1);
      assert.equal(contractsBody.contracts[0].symbol, 'SPY261218P00560000');

      const closeRes = await fetch(`${baseUrl}/api/alpaca/positions/NVDA?percentage=50`, {
        method: 'DELETE',
        headers: firebaseAuthHeaders(),
      });
      assert.equal(closeRes.status, 200);
      const closeBody = (await closeRes.json()) as any;
      assert.equal(closeBody.order.id, 'ord-close-77');

      const fullCloseRes = await fetch(`${baseUrl}/api/alpaca/positions/NVDA`, {
        method: 'DELETE',
        headers: firebaseAuthHeaders(),
      });
      assert.equal(fullCloseRes.status, 200);

      const cancelRes = await fetch(`${baseUrl}/api/alpaca/orders/order-to-cancel`, {
        method: 'DELETE',
        headers: firebaseAuthHeaders(),
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(((await cancelRes.json()) as any).cancelled, true);
      const fullCloseCall = calls.find(
        (c) => c.method === 'DELETE' && c.url.includes('/v2/positions/NVDA?cancel_orders=true')
      );
      assert.ok(fullCloseCall, 'Expected full closePosition to send cancel_orders=true to Alpaca');
    });
  });
});


describe('Alpaca broker order history snapshot', () => {
  it('returns bounded order rows and marks a naturally exhausted page complete', async () => {
    const service = createAlpacaService({
      env: {
        APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
        APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
        APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
      },
      fetchImpl: async (input) => {
        assert.match(String(input), /\/v2\/orders\?status=all&limit=500&direction=desc/);
        return new Response(JSON.stringify([{
          id: 'broker-order-1', client_order_id: 'client-order-1', symbol: 'AAPL',
        }]), { status: 200 });
      },
    });
    const snapshot = await service.getOrderHistorySnapshot();
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.orders.length, 1);
    assert.equal(snapshot.orders[0].client_order_id, 'client-order-1');
    assert.equal(typeof snapshot.fetchedAt, 'string');
  });

  it('fails closed on a broker history page at the pagination cap', async () => {
    let calls = 0;
    const service = createAlpacaService({
      env: {
        APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
        APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
        APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
      },
      fetchImpl: async () => {
        calls++;
        return new Response(JSON.stringify(Array.from({ length: 500 }, (_, i) => ({
          id: 'broker-order-' + calls + '-' + i,
          client_order_id: 'client-order-' + calls + '-' + i,
          symbol: 'AAPL',
        }))), { status: 200 });
      },
    });
    const snapshot = await service.getOrderHistorySnapshot();
    assert.equal(calls, 20);
    assert.equal(snapshot.orders.length, 10000);
    assert.equal(snapshot.complete, false);
  });
});


describe('Alpaca Paper IEX latest equity trade', () => {
  const env = {
    APCA_API_KEY_ID: 'PKTEST_PAPER_KEY',
    APCA_API_SECRET_KEY: 'TEST_PAPER_SECRET',
    APCA_API_BASE_URL: 'https://paper-api.alpaca.markets',
  };

  it('fetches an authenticated IEX latest trade and returns its source timestamp', async () => {
    const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
    let requestUrl = '';
    let requestHeaders: HeadersInit | undefined;
    const service = createAlpacaService({
      env,
      now: () => nowMs,
      fetchImpl: async (input, init) => {
        requestUrl = String(input);
        requestHeaders = init?.headers;
        return new Response(JSON.stringify({
          trade: { p: 202.35, t: new Date(nowMs - 30_000).toISOString() },
        }), { status: 200 });
      },
    });
    const result = await service.getLatestEquityTrade('aapl');
    assert.equal(requestUrl, 'https://data.alpaca.markets/v2/stocks/AAPL/trades/latest?feed=iex');
    assert.equal(new Headers(requestHeaders).get('APCA-API-KEY-ID'), 'PKTEST_PAPER_KEY');
    assert.equal(new Headers(requestHeaders).get('APCA-API-SECRET-KEY'), 'TEST_PAPER_SECRET');
    assert.deepEqual(result, {
      symbol: 'AAPL',
      price: 202.35,
      timestamp: new Date(nowMs - 30_000).toISOString(),
      feed: 'iex',
    });
  });

  it('fails closed for stale, future and non-equity market-data requests', async () => {
    const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
    for (const trade of [
      { p: 202, t: new Date(nowMs - 91_000).toISOString() },
      { p: 202, t: new Date(nowMs + 6_000).toISOString() },
    ]) {
      const service = createAlpacaService({
        env,
        now: () => nowMs,
        fetchImpl: async () => new Response(JSON.stringify({ trade }), { status: 200 }),
      });
      await assert.rejects(service.getLatestEquityTrade('AAPL'), /fresh Alpaca IEX underlying trade/);
    }

    const invalidSymbolService = createAlpacaService({
      env,
      fetchImpl: async () => { throw new Error('Network must not be called for an option contract.'); },
    });
    await assert.rejects(
      invalidSymbolService.getLatestEquityTrade('AAPL261218C00200000'),
      /US equity\/ETF symbols only/,
    );
  });
});
