import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createMarketDataService } from '../services/marketData.ts';
import { AlpacaApiError } from '../services/alpaca.ts';
import { createGeminiCommitteeAdapters } from '../services/geminiCommitteeAdapter.ts';
import { GeminiRequestGovernor } from '../services/geminiRequestGovernor.ts';
import {
  createCommitteeRouter,
  type CommitteeAlpacaDependency,
} from './committee.ts';
import { COMMITTEE_PROMPT_VERSION } from '../services/multiAgentCommittee.ts';

function createTestGeminiCommitteeAdapters(
  options: Parameters<typeof createGeminiCommitteeAdapters>[0] = {},
) {
  return createGeminiCommitteeAdapters({
    ...options,
    requestGovernor: new GeminiRequestGovernor({
      maxConcurrent: 2,
      maxQueue: 8,
      maxRequestsPerMinute: 600,
      requestTimeoutMs: 5_000,
    }),
  });
}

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

function createCommitteeTestMarketDataService(
  options: Parameters<typeof createMarketDataService>[0] = {},
) {
  return createMarketDataService({
    ...options,
    fetchSECCompanyFactsOverride: options.fetchSECCompanyFactsOverride ?? (async (symbol, asOfMs) => {
      const filingDate = new Date(asOfMs - 86_400_000).toISOString().slice(0, 10);
      const acceptedAt = new Date(asOfMs - 86_400_000 + 60_000).toISOString();
      const sourceUri = 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/';
      return {
        schemaVersion: '1.0.0',
        symbol,
        cik: '0000320193',
        entityName: 'Apple Inc.',
        asOf: new Date(asOfMs).toISOString(),
        asOfTimestamp: asOfMs,
        retrievedAt: new Date(asOfMs).toISOString(),
        available: true,
        status: 'PARTIAL' as const,
        facts: [
          {
            metric: 'revenue' as const, value: 42500000000, unit: 'USD' as const,
            periodStart: '2026-07-01', periodEnd: '2026-09-30', periodType: 'QUARTER' as const,
            filingDate, acceptedAt, form: '10-Q', accession: '0000320193-26-000101',
            taxonomy: 'us-gaap' as const, tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
            sourceUri,
          },
          {
            metric: 'cashAndCashEquivalents' as const, value: 65000000000, unit: 'USD' as const,
            periodEnd: '2026-09-30', periodType: 'INSTANT' as const,
            filingDate, acceptedAt, form: '10-Q', accession: '0000320193-26-000101',
            taxonomy: 'us-gaap' as const, tag: 'CashAndCashEquivalentsAtCarryingValue',
            sourceUri,
          },
        ],
        missingMetrics: ['grossProfit', 'operatingIncome', 'netIncome', 'operatingCashFlow', 'capitalExpenditures', 'currentDebt', 'longTermDebt', 'sharesOutstanding'],
        latestAcceptedAt: acceptedAt,
        notes: ['Deterministic committee test fixture.'],
      };
    }),
  });
}

function buildMockAlpaca(overrides: {
  configured?: boolean;
  quoteTimestamp?: string;
  openInterest?: number;
} = {}): CommitteeAlpacaDependency {
  const configured = overrides.configured ?? true;
  return {
    getConfig: () => ({
      configured,
      mode: 'PAPER',
      paperEndpoint: 'https://paper-api.alpaca.markets',
      dataEndpoint: 'https://data.alpaca.markets',
      message: configured ? 'Configured' : 'Unconfigured',
    }),
    getOptionContracts: async () => [
      {
        id: 'opt-1',
        symbol: 'AAPL261218C00210000',
        name: 'AAPL Dec 18 2026 210 Call',
        underlying_symbol: 'AAPL',
        expiration_date: '2026-12-18',
        type: 'call',
        strike_price: 210,
        close_price: 4.85,
        open_interest: overrides.openInterest ?? 1450,
        tradable: true,
      },
    ],
    getOptionSnapshots: async ({ symbols, feed }) => ({
      feed: feed ?? 'opra',
      fetchedAt: '2026-11-30T10:00:00.000Z',
      snapshots: symbols.map((symbol) => ({
        symbol,
        feed: feed ?? 'opra',
        bidPrice: 4.8,
        askPrice: 5.0,
        bidSize: 25,
        askSize: 30,
        quoteTimestamp: overrides.quoteTimestamp ?? '2026-11-30T09:59:45.000Z',
        quoteAgeMs: 15_000,
        spreadPercent: 4.0816,
        delta: 0.42,
        gamma: 0.035,
        theta: -0.08,
        vega: 0.24,
        impliedVolatility: 0.29,
        tradePrice: 4.9,
        tradeSize: 120,
        tradeTimestamp: overrides.quoteTimestamp ?? '2026-11-30T09:59:40.000Z',
        quoteStatus: 'FRESH',
        isUsable: true,
      })),
    }),
  };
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
  const marketData = createCommitteeTestMarketDataService({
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

    const missingOcc = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AAPL', assetClass: 'OPTION' }),
    });
    assert.equal(missingOcc.status, 400);

    const mismatchedSymbol = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'MSFT',
        assetClass: 'OPTION',
        occSymbol: 'AAPL261218C00210000',
      }),
    });
    assert.equal(mismatchedSymbol.status, 400);
  });
});

test('POST /api/research/committee fails closed with 503 when OPTION requested without Alpaca credentials', async () => {
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(),
  });
  await withCommitteeServer(
    {
      marketData,
      alpaca: buildMockAlpaca({ configured: false }),
      apiKeyOverride: 'test-key',
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          assetClass: 'OPTION',
          occSymbol: 'AAPL261218C00210000',
        }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as any;
      assert.equal(body.code, 'ALPACA_UNCONFIGURED');
    },
  );
});

test('POST /api/research/committee fails closed with 503 when GEMINI_API_KEY is missing', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const marketData = createCommitteeTestMarketDataService({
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
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(12),
  });
  await withCommitteeServer(
    {
      marketData,
      adaptersFactoryOverride: () =>
        createTestGeminiCommitteeAdapters({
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
  const marketData = createCommitteeTestMarketDataService({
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

  const adapter = createTestGeminiCommitteeAdapters({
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

  const storedReviews: Array<{ ownerId: string; input: any }> = [];
  const reviewJournal = {
    recordCommitteeReview: async (ownerId: string, input: any) => {
      storedReviews.push({ ownerId, input });
      return { event: { review: { ...input } }, replayed: false };
    },
    getCommitteeReviews: async (ownerId: string, options: any = {}) => ({
      integrity: { valid: true, headMatches: true, length: storedReviews.length, headHash: 'a'.repeat(64), brokenAtSequence: null },
      total: storedReviews.filter((item) => item.ownerId === ownerId).length,
      limit: options.limit ?? 50,
      offset: options.offset ?? 0,
      hasMore: false,
      reviews: storedReviews.filter((item) => item.ownerId === ownerId).map((item) => item.input),
      readOnly: true,
    }),
  };

  await withCommitteeServer(
    {
      marketData,
      adaptersFactoryOverride: () => adapter,
      reviewJournal: reviewJournal as any,
      verifyToken: async (token) => {
        assert.equal(token, 'valid-token');
        return { uid: 'committee_owner_1' };
      },
      now: () => fixedNow,
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ symbol: 'AAPL', direction: 'BULLISH' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as any;
      assert.equal(body.symbol, 'AAPL');
      assert.equal(body.assetClass, 'STOCK');
      assert.equal(body.model, 'gemini-4-hydrogen');
      assert.equal(body.promptVersion, COMMITTEE_PROMPT_VERSION);
      assert.equal(Array.isArray(body.limitations) && body.limitations.length >= 3, true);
      assert.equal(body.executionEligible, false);
      assert.equal(/^[a-f0-9]{64}$/.test(body.evidencePack.canonicalSha256), true);
      assert.equal(body.evidencePack.sourcesCount >= 4, true);
      assert.equal(body.fundamentalsSummary.status, 'PARTIAL');
      assert.equal(body.fundamentalsSummary.factCount, 2);
      assert.equal(body.evidencePack.sources.some((source: any) => source.kind === 'SEC_XBRL_COMPANY_FACTS'), true);
      assert.equal(body.confluenceSummary.ml4tTotalEvaluated, 8);
      assert.equal(body.committee.decision, 'ADVANCE_TO_JUDGE');
      assert.equal(body.committee.model, 'gemini-4-hydrogen');
      assert.equal(body.committee.promptVersion, COMMITTEE_PROMPT_VERSION);
      assert.equal(body.committee.assessments.length, 4);
      assert.equal(body.committee.executionEligible, false);
      assert.equal(body.judge.disposition, 'REDUCE');
      assert.equal(body.judge.assessment.conflictDetected, true);
      assert.equal(body.judge.riskMultiplierCeiling, 0.6);
      assert.equal(body.judge.executionEligible, false);
      assert.equal(body.journal.status, 'JOURNALED');
      assert.equal(body.journal.reason, null);
      assert.equal(storedReviews.length, 1);
      assert.equal(storedReviews[0].ownerId, 'committee_owner_1');
      assert.equal(storedReviews[0].input.assetClass, 'STOCK');
      assert.equal(storedReviews[0].input.committeeAssessmentsReceived, 4);
      assert.equal(storedReviews[0].input.governanceDisposition, 'REDUCE');
      assert.equal(storedReviews[0].input.candidate.assetClass, 'STOCK');

      const listed = await fetch(`${baseUrl}/api/research/committee/reviews?assetClass=STOCK&ownerId=attacker`, {
        headers: { Authorization: 'Bearer valid-token' },
      });
      assert.equal(listed.status, 200);
      const listedBody = await listed.json() as any;
      assert.equal(listedBody.readOnly, true);
      assert.equal(listedBody.reviews.length, 1);
      assert.equal(listedBody.reviews[0].reviewId, body.journal.reviewId);
      assert.equal(listed.headers.get('cache-control'), 'no-store');
      assert.equal(listed.headers.get('vary'), 'Authorization');
    },
  );
});

test('POST /api/research/committee evaluates OPTION evidence pack with verified optionReview', async () => {
  const fixedNow = Date.parse('2026-11-30T10:00:00.000Z');
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async (sym) => {
      if (sym === '^VIX' || sym === '^VIX3M') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 16, high: 17, low: 15.5, close: 16.2 }));
      }
      if (sym === '^VVIX') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 84, high: 86, low: 82, close: 84 }));
      }
      return buildValidCandles(75);
    },
  });

  const adapter = createTestGeminiCommitteeAdapters({
    model: 'gemini-4-hydrogen',
    clientOverride: {
      models: {
        generateContent: async ({ contents }) => {
          if (contents.includes('Independently adjudicate')) {
            return {
              text: JSON.stringify({
                disposition: 'APPROVE',
                summary: 'OPRA quote fresh, tight spread, healthy OI, and delta aligned with 1D trend.',
                confidence: 0.79,
                sourceRefs: ['source:0', 'source:2', 'source:3'],
                evidenceCompleteness: 'COMPLETE',
                riskMultiplier: 0.75,
                reasons: ['Liquidity, IV/Greeks, and assignment risk verified cleanly.'],
                liquidityReviewed: true,
                ivAndGreeksReviewed: true,
                assignmentAndExerciseReviewed: true,
              }),
            };
          }
          if (contents.includes('role=RISK')) {
            return {
              text: JSON.stringify({
                summary: 'Option spread and OI satisfy policy; cap risk multiplier at 0.75.',
                stance: 'NEUTRAL',
                confidence: 0.84,
                sourceRefs: ['source:0', 'source:3'],
                risks: ['Theta decay into expiry'],
                vetoNewRisk: false,
                maxRiskMultiplier: 0.75,
                riskReasons: ['OPRA spread ~4% and OI 1450'],
              }),
            };
          }
          if (contents.includes('role=BEAR')) {
            return {
              text: JSON.stringify({
                summary: 'Negative theta creates time decay drag if underlying consolidates.',
                stance: 'BEARISH',
                confidence: 0.55,
                sourceRefs: ['source:0', 'source:3'],
                risks: ['IV compression post-rally'],
              }),
            };
          }
          return {
            text: JSON.stringify({
              summary: '0.42 delta call offers convex upside exposure with manageable spread.',
              stance: 'BULLISH',
              confidence: 0.76,
              sourceRefs: ['source:0', 'source:3'],
              risks: ['Vega sensitivity'],
            }),
          };
        },
      },
    },
  });

  await withCommitteeServer(
    {
      marketData,
      alpaca: buildMockAlpaca(),
      adaptersFactoryOverride: () => adapter,
      now: () => fixedNow,
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          assetClass: 'OPTION',
          occSymbol: 'AAPL261218C00210000',
          direction: 'BULLISH',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as any;
      assert.equal(body.symbol, 'AAPL');
      assert.equal(body.assetClass, 'OPTION');
      assert.equal(body.occSymbol, 'AAPL261218C00210000');
      assert.equal(body.executionEligible, false);
      assert.equal(body.judge.disposition, 'APPROVE');
      assert.equal(body.judge.assessment.stockReview, undefined);
      assert.equal(body.judge.assessment.optionReview.occSymbol, 'AAPL261218C00210000');
      assert.equal(body.judge.assessment.optionReview.strike, 210);
      assert.equal(body.judge.assessment.optionReview.liquidityReviewed, true);
      assert.equal(body.judge.assessment.optionReview.ivAndGreeksReviewed, true);
      assert.equal(body.judge.assessment.optionReview.assignmentAndExerciseReviewed, true);
      assert.equal(body.judge.executionEligible, false);
    },
  );
});

test('POST /api/research/committee deterministically rejects stale OPTION quote in Independent Judge', async () => {
  const fixedNow = Date.parse('2026-11-30T10:00:00.000Z');
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async (sym) => {
      if (sym === '^VIX' || sym === '^VIX3M') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 16, high: 17, low: 15.5, close: 16.2 }));
      }
      if (sym === '^VVIX') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 84, high: 86, low: 82, close: 84 }));
      }
      return buildValidCandles(75);
    },
  });

  const adapter = createTestGeminiCommitteeAdapters({
    model: 'gemini-4-hydrogen',
    clientOverride: {
      models: {
        generateContent: async ({ contents }) => {
          if (contents.includes('role=RISK')) {
            return {
              text: JSON.stringify({
                summary: 'Risk review completed.',
                stance: 'NEUTRAL',
                confidence: 0.7,
                sourceRefs: ['source:0'],
                risks: ['Quote age concern'],
                vetoNewRisk: false,
                maxRiskMultiplier: 0.8,
                riskReasons: ['Proceed to judge'],
              }),
            };
          }
          return {
            text: JSON.stringify({
              summary: 'Analyst view.',
              stance: 'BULLISH',
              confidence: 0.7,
              sourceRefs: ['source:0'],
              risks: ['Gamma risk'],
            }),
          };
        },
      },
    },
  });

  await withCommitteeServer(
    {
      marketData,
      alpaca: buildMockAlpaca({ quoteTimestamp: '2026-11-30T09:50:00.000Z' }),
      adaptersFactoryOverride: () => adapter,
      now: () => fixedNow,
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          assetClass: 'OPTION',
          occSymbol: 'AAPL261218C00210000',
          direction: 'BULLISH',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as any;
      assert.equal(body.judge.disposition, 'REJECT');
      assert.equal(body.judge.riskMultiplierCeiling, 0);
      assert.equal(body.judge.reasons.includes('OPTION_QUOTE_STALE'), true);
    },
  );
});

test('POST /api/research/committee returns 502 with clean formatted error on Gemini upstream failure', async () => {
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async () => buildValidCandles(75),
  });
  const adapter = createTestGeminiCommitteeAdapters({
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

test('POST /api/research/committee falls back to indicative for OPTION when OPRA agreement is not signed, tagging CAUTION risk, and fails closed if feed=opra is explicit', async () => {
  const fixedNow = Date.parse('2026-11-30T10:00:00.000Z');
  const marketData = createCommitteeTestMarketDataService({
    fetchYahooDataOverride: async (sym) => {
      if (sym === '^VIX' || sym === '^VIX3M') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 16, high: 17, low: 15.5, close: 16.2 }));
      }
      if (sym === '^VVIX') {
        return buildValidCandles(75).map((c) => ({ ...c, open: 84, high: 86, low: 82, close: 84 }));
      }
      return buildValidCandles(75);
    },
  });

  const mockAlpaca = buildMockAlpaca();
  const baseGetSnapshots = mockAlpaca.getOptionSnapshots;
  mockAlpaca.getOptionSnapshots = async ({ symbols, feed }) => {
    if ((feed ?? 'opra') === 'opra') {
      throw new AlpacaApiError(403, 'OPRA agreement is not signed');
    }
    return baseGetSnapshots({ symbols, feed: 'indicative' });
  };

  const adapter = createTestGeminiCommitteeAdapters({
    model: 'gemini-4-hydrogen',
    clientOverride: {
      models: {
        generateContent: async ({ contents }) => {
          if (contents.includes('Independently adjudicate')) {
            return {
              text: JSON.stringify({
                disposition: 'REDUCE',
                summary: 'Indicative feed used for research only; spread and Greeks evaluated cautiously.',
                confidence: 0.65,
                sourceRefs: ['source:0', 'source:2', 'source:3'],
                evidenceCompleteness: 'COMPLETE',
                riskMultiplier: 0.5,
                reasons: ['Indicative feed lacks OPRA entitlement; sizing constrained.'],
                liquidityReviewed: true,
                ivAndGreeksReviewed: true,
                assignmentAndExerciseReviewed: true,
              }),
            };
          }
          if (contents.includes('role=RISK')) {
            return {
              text: JSON.stringify({
                summary: 'Indicative feed caution applied; cap risk multiplier at 0.7.',
                stance: 'NEUTRAL',
                confidence: 0.8,
                sourceRefs: ['source:0', 'source:3'],
                risks: ['Indicative pricing feed only'],
                vetoNewRisk: false,
                maxRiskMultiplier: 0.7,
                riskReasons: ['OPRA entitlement unavailable; research only'],
              }),
            };
          }
          return {
            text: JSON.stringify({
              summary: 'Analyst option view.',
              stance: contents.includes('role=BEAR') ? 'BEARISH' : 'BULLISH',
              confidence: 0.7,
              sourceRefs: ['source:0', 'source:3'],
              risks: ['Indicative quote variance'],
            }),
          };
        },
      },
    },
  });

  await withCommitteeServer(
    {
      marketData,
      alpaca: mockAlpaca,
      adaptersFactoryOverride: () => adapter,
      now: () => fixedNow,
    },
    async (baseUrl) => {
      // 1. Omitted feed falls back cleanly to indicative with CAUTION status
      const autoRes = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          assetClass: 'OPTION',
          occSymbol: 'AAPL261218C00210000',
          direction: 'BULLISH',
        }),
      });
      assert.equal(autoRes.status, 200);
      const autoBody = (await autoRes.json()) as any;
      assert.equal(autoBody.feed, 'indicative');
      assert.equal(autoBody.fallbackFromOpra, true);
      assert.match(autoBody.opraUnavailableReason, /OPRA agreement is not signed/);
      assert.equal(autoBody.executionEligible, false);
      assert.equal(autoBody.evidencePack.risk.status, 'CAUTION');
      assert.equal(
        autoBody.evidencePack.risk.reasons.includes('OPTION_INDICATIVE_FEED_ONLY_NO_OPRA_ENTITLEMENT'),
        true,
      );
      assert.equal(
        autoBody.evidencePack.sources.some((s: any) => s.provider === 'Alpaca Options Data (indicative)'),
        true,
      );
      assert.equal(autoBody.judge.disposition, 'REDUCE');

      // 2. Explicit feed='opra' fails closed with 502 ALPACA_UPSTREAM_ERROR
      const strictRes = await fetch(`${baseUrl}/api/research/committee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'AAPL',
          assetClass: 'OPTION',
          occSymbol: 'AAPL261218C00210000',
          direction: 'BULLISH',
          feed: 'opra',
        }),
      });
      assert.equal(strictRes.status, 502);
      const strictBody = (await strictRes.json()) as any;
      assert.equal(strictBody.code, 'ALPACA_UPSTREAM_ERROR');
      assert.match(strictBody.error, /OPRA agreement is not signed/);
    },
  );
});

