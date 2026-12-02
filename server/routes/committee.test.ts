import test from 'node:test';
import assert from 'node:assert/strict';
import express, { type Express } from 'express';
import type { AddressInfo } from 'node:net';
import { createMarketDataService } from '../services/marketData.ts';
import { AlpacaApiError } from '../services/alpaca.ts';
import { createGeminiCommitteeAdapters } from '../services/geminiCommitteeAdapter.ts';
import { GeminiRequestGovernor } from '../services/geminiRequestGovernor.ts';
import {
  createCommitteeRouter,
  type CommitteeAlpacaDependency,
} from './committee.ts';
import { COMMITTEE_PROMPT_VERSION, type CommitteeAgent } from '../services/multiAgentCommittee.ts';
import type { IndependentJudge } from '../services/independentJudge.ts';
import { createApp } from '../../server.ts';
import { FirestorePredictionJournalError } from '../services/predictionJournalFirestore.ts';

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

async function withExpressServer(app: Express, fn: (baseUrl: string) => Promise<void>) {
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

async function withCommitteeServer(
  options: Parameters<typeof createCommitteeRouter>[0],
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(createCommitteeRouter(options));
  await withExpressServer(app, fn);
}

type JudgeLabelPendingQuery = { limit?: number; offset?: number };

function buildJudgeLabelJournal(options: {
  decisions?: any[];
  total?: number;
  hasMore?: boolean;
  attempts?: Record<string, { count: number; lastAttemptedAt: number }>;
  label?: (decisionId: string, outcome: any) => Promise<any>;
} = {}) {
  const decisions = options.decisions ?? [];
  const queries: JudgeLabelPendingQuery[] = [];
  return {
    queries,
    journal: {
      recordCommitteeJudgeDecision: async () => { throw new Error('unused'); },
      getPendingCommitteeJudgeOutcomes: async (_uid: string, query: JudgeLabelPendingQuery = {}) => {
        queries.push(query);
        return {
          integrity: { valid: true, headMatches: true, length: decisions.length, headHash: 'c'.repeat(64) },
          total: options.total ?? decisions.length,
          limit: query.limit ?? 25,
          offset: query.offset ?? 0,
          hasMore: options.hasMore ?? false,
          decisions,
          attempts: options.attempts,
        };
      },
      labelCommitteeJudgeOutcome: async (_uid: string, decisionId: string, outcome: any) => (
        options.label
          ? options.label(decisionId, outcome)
          : { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED', outcome } }
      ),
    } as any,
  };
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

test('createApp wires the authenticated prediction journal into Committee/Judge decision capture', async () => {
  const runAgent: CommitteeAgent = async (role, pack, context) => ({
    role,
    assetClass: context.assetClass,
    packSha256: pack.canonicalSha256,
    generatedAt: context.generatedAt,
    finding: {
      summary: `${role} wiring-test assessment.`,
      stance: role === 'BEAR' ? 'BEARISH' : role === 'RISK' ? 'NEUTRAL' : 'BULLISH',
      confidence: 0.7,
      sourceRefs: [context.allowedSourceRefs[0]],
      risks: ['Wiring test risk.'],
    },
    ...(role === 'RISK'
      ? { riskControls: { vetoNewRisk: false, maxRiskMultiplier: 0.8, reasons: ['Wiring test risk budget.'] } }
      : {}),
  });
  const judge: IndependentJudge = async (pack, committee, context) => ({
    schemaVersion: '1.0.0',
    packId: pack.packId,
    packSha256: pack.canonicalSha256,
    assetClass: pack.assetClass,
    committeeGeneratedAt: committee.generatedAt,
    generatedAt: context.generatedAt,
    disposition: 'APPROVE',
    summary: 'Wiring-test independent review.',
    confidence: 0.75,
    sourceRefs: [context.allowedSourceRefs[0]],
    conflictDetected: false,
    evidenceCompleteness: 'COMPLETE',
    riskMultiplier: 0.5,
    reasons: ['Wiring-test review completed.'],
    stockReview: { thesisInvalidationReviewed: true, fundamentalsReviewed: true },
  });

  const captured: Array<{ ownerId: string; input: any }> = [];
  const { app } = await createApp({
    attachFrontend: false,
    fetchYahooDataOverride: async (symbol) => {
      const candles = buildValidCandles(75);
      if (symbol === '^VVIX') return candles.map((c) => ({ ...c, open: 84, high: 86, low: 82, close: 84 }));
      if (symbol === '^VIX' || symbol === '^VIX3M') {
        return candles.map((c) => ({ ...c, open: 16, high: 17, low: 15.5, close: 16.2 }));
      }
      return candles;
    },
    // SEC and CBOE evidence is irrelevant here; overriding both keeps the test offline.
    fetchSECCompanyFactsOverride: async () => {
      throw new Error('offline wiring test: SEC evidence not expected');
    },
    fetchCboeRawChainOverride: async () => null,
    committeeAdaptersFactoryOverride: () => ({
      model: 'wiring-test-model',
      runAgent,
      judge,
      getLastUpstreamError: () => null,
    }),
    committeeVerifyTokenOverride: async () => ({ uid: 'committee_wiring_owner' }),
    predictionJournalOverride: {
      recordCommitteeJudgeDecision: async (ownerId: string, input: any) => {
        captured.push({ ownerId, input });
        return {
          replayed: false,
          event: { eventType: 'COMMITTEE_JUDGE_DECISION_RECORDED', decision: { ...input } },
        };
      },
    } as any,
  });

  await withExpressServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ symbol: 'AAPL', direction: 'BULLISH' }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.journalCapture.counterfactualOnly, true);
    assert.equal(body.journalCapture.status, 'PERSISTED');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].ownerId, 'committee_wiring_owner');
    assert.equal(captured[0].input.symbol, 'AAPL');
    assert.equal(body.journalCapture.decisionId, captured[0].input.decisionId);
    assert.equal(body.journalCapture.candidateId, captured[0].input.candidateId);
  });
});

const JUDGE_LABEL_DECISION_AT = Date.parse('2026-01-05T21:00:00.000Z');
const JUDGE_LABEL_OBSERVED_AT = Date.parse('2026-02-01T21:00:00.000Z');

function buildJudgeLabelCandles(closes: number[], spread = 0.2) {
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1];
    const timestamp = JUDGE_LABEL_DECISION_AT + idx * 86_400_000;
    return {
      timestamp,
      dateStr: new Date(timestamp).toISOString().slice(0, 10),
      open,
      high: Number((Math.max(open, close) + spread).toFixed(2)),
      low: Number((Math.min(open, close) - spread).toFixed(2)),
      close,
      volume: 1_000_000,
    };
  });
}

function buildPendingJudgeDecision(decisionId: string, symbol: string) {
  return {
    decisionId,
    candidateId: 'c'.repeat(64),
    assetClass: 'STOCK',
    symbol,
    direction: 'BULLISH',
    createdAt: JUDGE_LABEL_DECISION_AT,
    packId: 'pack-fixture',
    packSha256: 'd'.repeat(64),
    asOf: JUDGE_LABEL_DECISION_AT - 60_000,
    sourceCount: 1,
    committeeGeneratedAt: JUDGE_LABEL_DECISION_AT - 30_000,
    committeeDecision: 'ADVANCE_TO_JUDGE',
    committeeRiskMultiplierCeiling: 0.5,
    committeeReasons: ['Fixture reason.'],
    committeeAssessments: [],
    judge: {
      generatedAt: JUDGE_LABEL_DECISION_AT - 10_000,
      disposition: 'APPROVE',
      riskMultiplier: 0.5,
      confidence: 0.7,
      summary: 'Fixture judge summary.',
      evidenceCompleteness: 'COMPLETE',
      sourceRefs: [],
      reasons: [],
    },
    model: 'fixture-model',
    promptVersion: 'fixture-prompt-v1',
    outcomeContext: {
      schemaVersion: '1.0.0',
      assetClass: 'STOCK',
      signalTimestamp: JUDGE_LABEL_DECISION_AT - 60_000,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      policyVersion: 'X1_fixed_v1',
    },
  };
}

test('judge outcome maturation fails closed without an outcome-capable journal', async () => {
  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal: { recordCommitteeJudgeDecision: async () => { throw new Error('unused'); } } as any,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
  });
});

test('judge outcome maturation requires auth and rejects unknown body fields', async () => {
  const { journal } = buildJudgeLabelJournal();
  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
  }, async (baseUrl) => {
    const missingAuth = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingAuth.status, 401);

    const extraKey = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ cursor: 0 }),
    });
    assert.equal(extraKey.status, 400);

  });
});

test('judge outcome maturation labels matured decisions and reports open and unavailable bars', async () => {
  const labeled: Array<{ uid: string; decisionId: string; outcome: any }> = [];
  const decisions = [
    buildPendingJudgeDecision('e'.repeat(64), 'AAPL'),
    buildPendingJudgeDecision('f'.repeat(64), 'NVDA'),
    buildPendingJudgeDecision('a1'.repeat(32), 'MSFT'),
  ];
  const journal = {
    recordCommitteeJudgeDecision: async () => { throw new Error('unused'); },
    getPendingCommitteeJudgeOutcomes: async (uid: string, query: { limit?: number; offset?: number }) => ({
      integrity: { valid: true, headMatches: true, length: 3, headHash: 'b'.repeat(64) },
      total: decisions.length,
      limit: query.limit,
      offset: query.offset,
      hasMore: false,
      decisions,
    }),
    labelCommitteeJudgeOutcome: async (uid: string, decisionId: string, outcome: any) => {
      labeled.push({ uid, decisionId, outcome });
      return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED', outcome } };
    },
  } as any;

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol) => {
        if (symbol === 'AAPL') return buildJudgeLabelCandles([100, 101, 103, 106, 107, 108]);
        if (symbol === 'NVDA') return buildJudgeLabelCandles([100, 100.5, 101]);
        return [];
      },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ limit: 5 }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.counterfactualOnly, true);
    assert.equal(body.syntheticFillsCreated, false);
    assert.equal(body.pendingTotal, 3);
    assert.equal(body.scanned, 3);
    assert.equal(body.labeled, 1);
    assert.equal(body.stillOpen, 1);
    assert.equal(body.unavailable, 1);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].symbol, 'MSFT');
    assert.equal(body.errors[0].code, 'HISTORICAL_DATA_UNAVAILABLE');
    assert.deepEqual(body.optionOutcomes.status, 'NOT_COMPUTED');

    assert.equal(labeled.length, 1);
    assert.equal(labeled[0].uid, 'committee_owner');
    assert.equal(labeled[0].decisionId, decisions[0].decisionId);
    assert.equal(labeled[0].outcome.effectiveDisposition, 'APPROVE');
    assert.equal(labeled[0].outcome.status, 'CLOSED');
    assert.equal(labeled[0].outcome.counterfactual, true);
    assert.equal(labeled[0].outcome.exitReason, 'tp1');
    assert.equal(labeled[0].outcome.labelSource, 'COMMITTEE_JUDGE_TRIPLE_BARRIER_COUNTERFACTUAL_V1');
  });
});

test('judge outcome maturation reports one journal rejection without aborting the pass', async () => {
  const decisions = [
    buildPendingJudgeDecision('1'.repeat(64), 'AAPL'),
    buildPendingJudgeDecision('2'.repeat(64), 'MSFT'),
  ];
  const { journal } = buildJudgeLabelJournal({
    decisions,
    label: async (decisionId, outcome) => {
      if (decisionId === decisions[0].decisionId) {
        throw new FirestorePredictionJournalError(
          'Committee/Judge outcome validation failed: COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED.',
          409,
        );
      }
      return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED', outcome } };
    },
  });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([100, 101, 103, 106, 107, 108]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.scanned, 2);
    // scanned 2 = 1 labeled + 1 journal rejection, so the quiet counters need no
    // separate assertions: any miscount would break this sum.
    assert.equal(body.labeled, 1);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].decisionId, decisions[0].decisionId);
    assert.equal(body.errors[0].symbol, 'AAPL');
    assert.equal(body.errors[0].code, 'JOURNAL_409');
    assert.equal(body.labeledDecisions[0].decisionId, decisions[1].decisionId);
  });
});

test('judge outcome maturation isolates a failing market data fetch', async () => {
  const decisions = [
    buildPendingJudgeDecision('3'.repeat(64), 'AAPL'),
    buildPendingJudgeDecision('4'.repeat(64), 'MSFT'),
  ];
  const { journal } = buildJudgeLabelJournal({ decisions });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => {
        if (symbol === 'AAPL') throw new Error('yahoo unavailable');
        return buildJudgeLabelCandles([100, 101, 103, 106]);
      },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.scanned, 2);
    assert.equal(body.labeled, 1);
    assert.equal(body.unavailable, 1);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].symbol, 'AAPL');
    assert.equal(body.errors[0].code, 'HISTORICAL_DATA_UNAVAILABLE');
    assert.equal(body.labeledDecisions[0].decisionId, decisions[1].decisionId);
  });
});

test('judge outcome maturation rejects an ineligible authenticated account', async () => {
  const { journal, queries } = buildJudgeLabelJournal();

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee owner' }),
    journal,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 403);
    assert.equal(queries.length, 0);
  });
});

test('judge outcome maturation enforces limit and offset bounds', async () => {
  const { journal, queries } = buildJudgeLabelJournal();

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
  }, async (baseUrl) => {
    const post = (body: unknown) => fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify(body),
    });

    for (const limit of [0, -1, 1.5, '5', 26, null]) {
      const res = await post({ limit });
      assert.equal(res.status, 400, `limit ${JSON.stringify(limit)} must be rejected`);
    }

    for (const offset of [-1, 1.5, '5', 100_001, null]) {
      const res = await post({ offset });
      assert.equal(res.status, 400, `offset ${JSON.stringify(offset)} must be rejected`);
    }

    for (const paging of [{ limit: 1 }, { limit: 25 }, { offset: 0 }, { offset: 100_000 }]) {
      const res = await post(paging);
      const body = (await res.json()) as any;
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.labeled, 0);
      assert.deepEqual(queries[queries.length - 1], { limit: 100, offset: paging.offset ?? 0 });
    }
  });
});

test('judge outcome maturation stops at the requested label count', async () => {
  const decisions = [
    buildPendingJudgeDecision('5'.repeat(64), 'AAPL'),
    buildPendingJudgeDecision('6'.repeat(64), 'MSFT'),
  ];
  const fetched: string[] = [];
  const { journal, queries } = buildJudgeLabelJournal({ decisions });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => {
        fetched.push(symbol);
        return buildJudgeLabelCandles([100, 101, 103, 106]);
      },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ limit: 1 }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 1);
    assert.equal(body.scanned, 1);
    assert.equal(body.errors.length, 0);
    assert.equal(body.labeledDecisions[0].decisionId, decisions[0].decisionId);
    assert.deepEqual(fetched, ['AAPL']);
    assert.deepEqual(queries, [{ limit: 100, offset: 0 }]);
  });
});

test('judge outcome maturation advances the page only when the window wrote no outcome', async () => {
  const { journal, queries } = buildJudgeLabelJournal({ total: 250, hasMore: true });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ offset: 100 }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.pendingTotal, 250);
    assert.equal(body.pageOffset, 100);
    assert.equal(body.nextOffset, 200);
    assert.equal(body.hasMore, true);
    assert.deepEqual(queries, [{ limit: 100, offset: 100 }]);
  });
});

test('judge outcome maturation keeps the offset when a pass only wrote terminal skips', async () => {
  const decision = buildPendingJudgeDecision('9'.repeat(64), 'AAPL');
  const { journal } = buildJudgeLabelJournal({ decisions: [decision], total: 200, hasMore: true });
  journal.skipCommitteeJudgeDecisionOutcome = async () => (
    { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' } }
  );

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([50, 51, 52]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 0);
    assert.equal(body.skipped, 1);
    assert.equal(body.pageOffset, 0);
    // The skipped row left the window, so the next page starts where it started.
    assert.equal(body.nextOffset, 0);
  });
});

test('judge outcome maturation keeps the offset stable while it writes outcomes', async () => {
  const decisions = [buildPendingJudgeDecision('7'.repeat(64), 'AAPL')];
  const { journal, queries } = buildJudgeLabelJournal({ decisions, total: 250, hasMore: true });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([100, 101, 103, 106]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ offset: 50 }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 1);
    assert.equal(body.pageOffset, 50);
    // The labeled decision left the pending list, so a full-window jump would
    // skip the rows that shifted left into the window.
    assert.equal(body.nextOffset, 50);
    assert.equal(body.hasMore, true);
    assert.deepEqual(queries, [{ limit: 100, offset: 50 }]);
  });
});

test('judge outcome maturation reports no next page once nothing is pending', async () => {
  const decisions = [buildPendingJudgeDecision('8'.repeat(64), 'AAPL')];
  const { journal } = buildJudgeLabelJournal({ decisions });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([100, 101, 103, 106]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ offset: 50 }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 1);
    assert.equal(body.pageOffset, 50);
    assert.equal(body.hasMore, false);
    // Outcomes were written, but the queue is empty: following nextOffset must
    // not cost an empty round trip.
    assert.equal(body.nextOffset, null);
  });
});

test('judge outcome maturation skips non-STOCK decisions instead of counting them open', async () => {
  const evaluable = buildPendingJudgeDecision('a'.repeat(64), 'MSFT');
  const option = { ...buildPendingJudgeDecision('9'.repeat(64), 'AAPL'), assetClass: 'OPTION' };
  const fetched: string[] = [];
  const { journal } = buildJudgeLabelJournal({ decisions: [option, evaluable] });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => {
        fetched.push(symbol);
        return buildJudgeLabelCandles([100, 101, 103, 106]);
      },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.scanned, 2);
    assert.equal(body.labeled, 1);
    assert.equal(body.stillOpen, 0);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].decisionId, option.decisionId);
    assert.equal(body.errors[0].code, 'UNSUPPORTED_ASSET_CLASS');
    // An unsupported decision must not cost a market-data fetch.
    assert.deepEqual(fetched, ['MSFT']);
  });
});

test('judge outcome maturation records a terminal skip for a price-basis refusal', async () => {
  const decision = buildPendingJudgeDecision('7'.repeat(64), 'AAPL');
  const skips: Array<{ uid: string; decisionId: string; reason: string }> = [];
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });
  journal.skipCommitteeJudgeDecisionOutcome = async (uid: string, decisionId: string, reason: string) => {
    skips.push({ uid, decisionId, reason });
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([50, 51, 52]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 0);
    assert.equal(body.skipped, 1);
    assert.equal(body.skipFailures, 0);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].code, 'PRICE_BASIS_MISMATCH');
    assert.equal(body.errors[0].terminal, true);
    assert.deepEqual(skips, [{
      uid: 'committee_owner',
      decisionId: decision.decisionId,
      reason: 'PRICE_BASIS_MISMATCH',
    }]);
  });
});

test('judge outcome maturation keeps a price-basis refusal pending when the journal cannot record skips', async () => {
  const decision = buildPendingJudgeDecision('8'.repeat(64), 'AAPL');
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([50, 51, 52]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.skipped, 0);
    assert.equal(body.skipFailures, 0);
    assert.equal(body.errors[0].code, 'PRICE_BASIS_MISMATCH');
    assert.equal(body.errors[0].terminal, false);
  });
});

test('judge outcome maturation refuses a corroborated 3:2 split', async () => {
  const decision = buildPendingJudgeDecision('b2'.repeat(32), 'AAPL');
  const skips: Array<{ decisionId: string; reason: string }> = [];
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });
  journal.skipCommitteeJudgeDecisionOutcome = async (_uid: string, decisionId: string, reason: string) => {
    skips.push({ decisionId, reason });
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      // A 3:2 split re-bases the whole adjusted history, so the bar at the
      // decision and the following series both sit at 2/3 of the entry price.
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([66.67, 66.67, 67.5, 68]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 0);
    assert.equal(body.stillOpen, 0);
    assert.equal(body.skipped, 1);
    assert.equal(body.skipFailures, 0);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].code, 'PRICE_BASIS_MISMATCH');
    assert.equal(body.errors[0].terminal, true);
    assert.deepEqual(skips, [{ decisionId: decision.decisionId, reason: 'PRICE_BASIS_MISMATCH' }]);
  });
});

test('judge outcome maturation reports a failed terminal skip separately', async () => {
  const decision = buildPendingJudgeDecision('c3'.repeat(32), 'AAPL');
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });
  journal.skipCommitteeJudgeDecisionOutcome = async () => {
    throw new FirestorePredictionJournalError(
      'Prediction journal integrity verification failed; Committee/Judge decision skip is blocked.',
      409,
    );
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([50, 51, 52]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 0);
    assert.equal(body.skipped, 0);
    assert.equal(body.skipFailures, 1);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].code, 'PRICE_BASIS_MISMATCH');
    assert.equal(body.errors[0].terminal, false);
  });
});

test('judge outcome maturation records one attempt for an unavailable decision', async () => {
  const decisions = [
    buildPendingJudgeDecision('d4'.repeat(32), 'AAPL'),
    buildPendingJudgeDecision('e5'.repeat(32), 'MSFT'),
  ];
  const attempts: Array<{ decisionId: string; reason: string }> = [];
  const { journal } = buildJudgeLabelJournal({ decisions });
  journal.recordCommitteeJudgeLabelAttempt = async (_uid: string, decisionId: string, reason: string) => {
    attempts.push({ decisionId, reason });
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => (
        symbol === 'MSFT' ? buildJudgeLabelCandles([100, 101, 103, 106]) : []
      ),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 1);
    assert.equal(body.unavailable, 1);
    assert.equal(body.skipped, 0);
    assert.equal(body.attemptFailures, 0);
    assert.equal(body.errors[0].code, 'HISTORICAL_DATA_UNAVAILABLE');
    assert.notEqual(body.errors[0].terminal, true);
    assert.deepEqual(attempts, [{ decisionId: decisions[0].decisionId, reason: 'HISTORICAL_DATA_UNAVAILABLE' }]);
  });
});

test('judge outcome maturation terminalizes an unavailable decision after the attempt limit', async () => {
  const decision = buildPendingJudgeDecision('f6'.repeat(32), 'AAPL');
  const healthy = buildPendingJudgeDecision('f7'.repeat(32), 'MSFT');
  const skips: Array<{ decisionId: string; reason: string }> = [];
  const { journal } = buildJudgeLabelJournal({
    decisions: [decision, healthy],
    attempts: { [decision.decisionId]: { count: 2, lastAttemptedAt: 0 } },
  });
  journal.skipCommitteeJudgeDecisionOutcome = async (_uid: string, decisionId: string, reason: string) => {
    skips.push({ decisionId, reason });
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => (
        symbol === 'MSFT' ? buildJudgeLabelCandles([100, 101, 103, 106]) : []
      ),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 1);
    assert.equal(body.unavailable, 1);
    assert.equal(body.skipped, 1);
    assert.equal(body.skipFailures, 0);
    assert.equal(body.errors[0].code, 'HISTORICAL_DATA_UNAVAILABLE');
    assert.equal(body.errors[0].terminal, true);
    assert.deepEqual(skips, [{ decisionId: decision.decisionId, reason: 'MARKET_DATA_UNAVAILABLE' }]);
  });
});

test('judge outcome maturation waits for the retry backoff before another attempt', async () => {
  const decision = buildPendingJudgeDecision('a7'.repeat(32), 'AAPL');
  const attempts: string[] = [];
  const { journal } = buildJudgeLabelJournal({
    decisions: [decision],
    attempts: { [decision.decisionId]: { count: 1, lastAttemptedAt: JUDGE_LABEL_OBSERVED_AT - 60 * 60_000 } },
  });
  journal.recordCommitteeJudgeLabelAttempt = async (_uid: string, decisionId: string) => {
    attempts.push(decisionId);
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => (
        symbol === 'MSFT' ? buildJudgeLabelCandles([100, 101, 103, 106]) : []
      ),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.unavailable, 1);
    assert.deepEqual(attempts, []);
  });
});

test('judge outcome maturation does not count attempts while the provider is failing', async () => {
  const decision = buildPendingJudgeDecision('b8'.repeat(32), 'AAPL');
  const attempts: string[] = [];
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });
  journal.recordCommitteeJudgeLabelAttempt = async (_uid: string, decisionId: string) => {
    attempts.push(decisionId);
    return { replayed: false, event: { eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' } };
  };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      // Every lookup fails, so this pass looks like a provider outage.
      fetchYahooDataOverride: async () => { throw new Error('provider unavailable'); },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.unavailable, 1);
    assert.equal(body.attemptFailures, 0);
    assert.deepEqual(attempts, []);
  });
});

test('judge outcome maturation reports a failed attempt recording without settling the decision', async () => {
  const decisions = [
    buildPendingJudgeDecision('d5'.repeat(32), 'AAPL'),
    buildPendingJudgeDecision('d6'.repeat(32), 'MSFT'),
  ];
  const { journal } = buildJudgeLabelJournal({ decisions });
  journal.recordCommitteeJudgeLabelAttempt = async () => { throw new Error('journal unavailable'); };

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => (
        symbol === 'MSFT' ? buildJudgeLabelCandles([100, 101, 103, 106]) : []
      ),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.attemptFailures, 1);
    assert.equal(body.skipped, 0);
    assert.equal(body.unavailable, 1);
    assert.notEqual(body.errors[0].terminal, true);
  });
});

test('judge outcome maturation retries a failed symbol only after the backoff', async () => {
  const decision = buildPendingJudgeDecision('c9'.repeat(32), 'AAPL');
  const fetched: string[] = [];
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      fetchYahooDataOverride: async (symbol: string) => {
        fetched.push(symbol);
        return [];
      },
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const post = () => fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const first = (await (await post()).json()) as any;
    assert.equal(first.unavailable, 1);
    const second = (await (await post()).json()) as any;
    assert.equal(second.unavailable, 1);
    // The second pass is inside the symbol backoff, so it costs no lookup.
    assert.deepEqual(fetched, ['AAPL']);
  });
});

test('judge outcome maturation refuses a label on a different price basis', async () => {
  const decision = buildPendingJudgeDecision('0'.repeat(64), 'AAPL');
  const { journal } = buildJudgeLabelJournal({ decisions: [decision] });

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({
      // 2:1 split between the decision (entry reference 100) and the series.
      fetchYahooDataOverride: async () => buildJudgeLabelCandles([50, 51, 52, 53]),
    }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
    now: () => JUDGE_LABEL_OBSERVED_AT,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcomes/label-matured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.labeled, 0);
    assert.equal(body.stillOpen, 0);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].code, 'PRICE_BASIS_MISMATCH');
  });
});

test('judge decision skips are listed read-only for the authenticated owner', async () => {
  const seen: Array<{ uid: string; query: { limit?: number; offset?: number } }> = [];
  const journal = {
    recordCommitteeJudgeDecision: async () => { throw new Error('unused'); },
    getCommitteeJudgeOutcomeSkips: async (uid: string, query: { limit?: number; offset?: number }) => {
      seen.push({ uid, query });
      return {
        integrity: { valid: true, headMatches: true, length: 2, headHash: 'b'.repeat(64) },
        total: 1,
        limit: query.limit,
        offset: query.offset,
        hasMore: false,
        skips: [{ decisionId: 'a'.repeat(64), reason: 'PRICE_BASIS_MISMATCH' }],
      };
    },
  } as any;

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
  }, async (baseUrl) => {
    const url = `${baseUrl}/api/research/committee/decisions/outcome-skips`;
    const res = await fetch(`${url}?limit=10&offset=0`, { headers: { Authorization: 'Bearer valid-token' } });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.readOnly, true);
    assert.equal(body.total, 1);
    assert.equal(body.skips[0].reason, 'PRICE_BASIS_MISMATCH');
    assert.deepEqual(seen, [{ uid: 'committee_owner', query: { limit: 10, offset: 0 } }]);

    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(`${url}?limit=101`, {
      headers: { Authorization: 'Bearer valid-token' },
    })).status, 400);
    assert.equal((await fetch(`${url}?offset=-1`, {
      headers: { Authorization: 'Bearer valid-token' },
    })).status, 400);
  });
});

test('judge decision skip listing fails closed without a capable journal', async () => {
  const { journal } = buildJudgeLabelJournal();

  await withCommitteeServer({
    marketData: createCommitteeTestMarketDataService({ fetchYahooDataOverride: async () => [] }),
    verifyToken: async () => ({ uid: 'committee_owner' }),
    journal,
  }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/research/committee/decisions/outcome-skips`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(res.status, 503);
  });
});
