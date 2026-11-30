import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createMarketDataService } from '../services/marketData.ts';
import { createGeminiCommitteeAdapters } from '../services/geminiCommitteeAdapter.ts';
import { createCommitteeRouter } from './committee.ts';

function buildValidCandles(count = 75) {
  const start = Date.parse('2026-08-01T00:00:00.000Z');
  return Array.from({ length: count }, (_, idx) => {
    const close = Number((180 + idx * 0.4 + Math.sin(idx * 0.35) * 2.5).toFixed(2));
    const ts = start + idx * 86_400_000;
    return {
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open: Number((close - 0.5).toFixed(2)),
      high: Number((close + 1.4).toFixed(2)),
      low: Number((close - 1.2).toFixed(2)),
      close,
      volume: 15_000_000 + idx * 50_000,
    };
  });
}

async function withCommitteeServer(
  options: Parameters<typeof createCommitteeRouter>[0],
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(createCommitteeRouter(options));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test('POST /api/research/committee rejects invalid inputs with HTTP 400', async () => {
  const marketData = createMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(),
  });
  await withCommitteeServer({ marketData, apiKeyOverride: 'test-key' }, async (baseUrl) => {
    const badSymbol = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'INVALID SYMBOL!' }),
    });
    assert.equal(badSymbol.status, 400);

    const extraKey = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AAPL', candles: [] }),
    });
    assert.equal(extraKey.status, 400);

    const badAsset = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AAPL', assetClass: 'OPTION' }),
    });
    assert.equal(badAsset.status, 400);
  });
});

test('POST /api/research/committee fails closed with 503 when GEMINI_API_KEY is missing', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const marketData = createMarketDataService({
      fetchYahooDataOverride: async () => buildValidCandles(),
    });
    await withCommitteeServer({ marketData, apiKeyOverride: '' }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', direction: 'BULLISH' }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as any;
      assert.equal(body.code, 'GEMINI_API_KEY_MISSING');
    });
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  }
});

test('POST /api/research/committee returns 422 when historical OHLCV bars are insufficient', async () => {
  const marketData = createMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(12),
  });
  await withCommitteeServer(
    {
      marketData,
      adaptersFactoryOverride: () =>
        createGeminiCommitteeAdapters({
          clientOverride: {
            models: {
              generateContent: async () => ({ text: '{}' }),
            },
          },
        }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', direction: 'BULLISH' }),
      });
      assert.equal(res.status, 422);
      const body = (await res.json()) as any;
      assert.equal(body.code, 'INSUFFICIENT_MARKET_DATA');
    },
  );
});

test('POST /api/research/committee builds verified Evidence Pack and runs 4-agent Committee + Independent Judge', async () => {
  const fixedNow = Date.parse('2026-11-30T10:00:00.000Z');
  const marketData = createMarketDataService({
    fetchYahooDataOverride: async (sym) => {
      if (sym === '^VIX' || sym === '^VIX3M') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 16, high: 17, low: 15.5, close: 16.2 }));
      }
      if (sym === '^VVIX') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 84, high: 86, low: 82, close: 84 }));
      }
      return buildValidCandles(75);
    },
    fetchSECFilingsOverride: async (symbol) => ({
      symbol,
      available: true,
      filings: [
        {
          form: '10-Q',
          filingDate: '2026-11-01',
          reportDate: '2026-09-30',
          description: 'Quarterly Report',
          accessionNumber: '0000320193-26-000101',
          url: 'https://www.sec.gov/edgar/browse/?CIK=0000320193',
        },
      ],
    }),
  });

  const adapter = createGeminiCommitteeAdapters({
    model: 'gemini-4-hydrogen',
    clientOverride: {
      models: {
        generateContent: async ({ contents }) => {
          if (contents.includes('Independently adjudicate')) {
            return {
              text: JSON.stringify({
                disposition: 'REDUCE',
                summary: 'Bull momentum supported by ML4T factors, moderated by Bear mean-reversion risk.',
                confidence: 0.72,
                sourceRefs: ['source:0', 'source:1', 'source:2'],
                evidenceCompleteness: 'COMPLETE',
                riskMultiplier: 0.6,
                reasons: ['Bull and Bear thesis conflict detected; sizing scaled down.'],
                thesisInvalidationReviewed: true,
                fundamentalsReviewed: true,
              }),
            };
          }
          if (contents.includes('role=RISK')) {
            return {
              text: JSON.stringify({
                summary: 'Risk parameters acceptable with caution sizing ceiling.',
                stance: 'NEUTRAL',
                confidence: 0.8,
                sourceRefs: ['source:0', 'source:1'],
                risks: ['Short-term volatility expansion'],
                vetoNewRisk: false,
                maxRiskMultiplier: 0.85,
                riskReasons: ['ATR within manageable limits'],
              }),
            };
          }
          if (contents.includes('role=BEAR')) {
            return {
              text: JSON.stringify({
                summary: 'Extended run raises pullback probability near resistance.',
                stance: 'BEARISH',
                confidence: 0.61,
                sourceRefs: ['source:0', 'source:1'],
                risks: ['Pullback to 20d EMA'],
              }),
            };
          }
          return {
            text: JSON.stringify({
              summary: 'Positive 1D trend supported by Confluence 360° and ML4T causal consensus.',
              stance: 'BULLISH',
              confidence: 0.78,
              sourceRefs: ['source:0', 'source:1', 'source:2'],
              risks: ['Macro sensitivity to rates'],
            }),
          };
        },
      },
    },
  });

  await withCommitteeServer(
    {
      marketData,
      adaptersFactoryOverride: () => adapter,
      now: () => fixedNow,
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'AAPL', direction: 'BULLISH' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as any;
      assert.equal(body.symbol, 'AAPL');
      assert.equal(body.model, 'gemini-4-hydrogen');
      assert.equal(body.executionEligible, false);
      assert.equal(/^[a-f0-9]{64}$/.test(body.evidencePack.canonicalSha256), true);
      assert.equal(body.evidencePack.sourcesCount >= 3, true);
      assert.equal(body.confluenceSummary.ml4tTotalEvaluated, 8);
      assert.equal(body.committee.decision, 'ADVANCE_TO_JUDGE');
      assert.equal(body.committee.assessments.length, 4);
      assert.equal(body.committee.executionEligible, false);
      assert.equal(body.judge.disposition, 'REDUCE');
      assert.equal(body.judge.assessment.conflictDetected, true);
      assert.equal(body.judge.riskMultiplierCeiling, 0.6);
      assert.equal(body.judge.executionEligible, false);
    },
  );
});

test('POST /api/research/committee returns 502 with clean formatted error on Gemini upstream failure', async () => {
  const marketData = createMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(75),
  });
  const adapter = createGeminiCommitteeAdapters({
    clientOverride: {
      models: {
        generateContent: async () => {
          throw new Error(
            JSON.stringify({
              error: {
                code: 429,
                message: 'You exceeded your current quota.\n* Quota exceeded',
                status: 'RESOURCE_EXHAUSTED',
                details: [{ '@type': 'type.googleapis.com/google.rpc.Help' }],
              },
            }),
          );
        },
      },
    },
  });

  await withCommitteeServer({ marketData, adaptersFactoryOverride: () => adapter }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'MSFT', direction: 'BULLISH' }),
    });
    assert.equal(res.status, 502);
    const body = (await res.json()) as any;
    assert.equal(body.code, 'GEMINI_UPSTREAM_ERROR');
    assert.equal(body.error.includes('Quota Gemini API depășită'), true);
    assert.equal(body.error.includes('google.rpc.Help'), false);
  });
});
