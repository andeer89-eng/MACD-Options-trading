import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import test from 'node:test';
import { createInMemoryOpraSnapshotStore } from '../services/opraSnapshotRecorder.ts';
import { createQuantValidationRouter } from './quantValidation.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

function generateSeries(count: number, startMs: number, basePrice: number): Candle[] {
  const out: Candle[] = [];
  let px = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.25) * 2.8 + Math.cos(i * 0.14) * 1.4;
    const open = Number(px.toFixed(2));
    const close = Number(Math.max(10, px + wave * 0.4 + 0.15).toFixed(2));
    const ts = startMs + i * 86_400_000;
    out.push({
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open,
      high: Number((Math.max(open, close) + 1.2).toFixed(2)),
      low: Number((Math.min(open, close) - 1.1).toFixed(2)),
      close,
      volume: 1_000_000,
    });
    px = close;
  }
  return out;
}

async function withServer(
  run: (baseUrl: string) => Promise<void>,
  orders: any[] = [],
  research: {
    committeeReviewJournal?: any;
    verifyToken?: (token: string) => Promise<{ uid: string }>;
    fetchYahooData?: (symbol: string, timeframe?: string, range?: string, minCandles?: number) => Promise<Candle[]>;
    getHistoricalOptionBars?: (params: any) => Promise<any>;
    opraRecords?: any[];
  } = {},
) {
  const app = express();
  app.use(express.json());
  const nowMs = Date.parse('2026-06-15T15:00:00.000Z');
  const startMs = nowMs - 180 * 86_400_000;
  const store = createInMemoryOpraSnapshotStore();
  for (const record of research.opraRecords ?? []) {
    await store.saveIfAbsent(record);
  }

  app.use(
    createQuantValidationRouter({
      opraSnapshotStore: store,
      now: () => nowMs,
      marketData: {
        fetchYahooData: async (symbol, timeframe, range, minCandles) => research.fetchYahooData
          ? research.fetchYahooData(symbol, timeframe, range, minCandles)
          : generateSeries(175, startMs, symbol === 'SPY' ? 520 : symbol === 'MSFT' ? 410 : 200),
      },
      alpaca: {
        getConfig: () => ({ configured: true, message: 'Paper ready' }),
        getOverview: async () => ({
          configured: true,
          orders,
        }),
        getHistoricalOptionBars: research.getHistoricalOptionBars,
      },
      committeeReviewJournal: research.committeeReviewJournal,
      verifyToken: research.verifyToken,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function opraReplayRecord(capturedAt: string, bid: number, ask: number): any {
  const occSymbol = 'AAPL261218C00200000';
  return {
    schemaVersion: '1.0.0',
    recordId: `rec-${capturedAt}`,
    nyDate: capturedAt.slice(0, 10),
    sessionSlot: 'OPEN',
    capturedAt,
    feed: 'opra',
    requestedUnderlyings: ['AAPL'],
    dteRange: { min: 7, max: 60 },
    moneynessBandPct: 10,
    calibrationEligible: true,
    calibrationExclusionReasons: [],
    dataQualityStatus: 'OK',
    snapshotCount: 1,
    batchCount: 1,
    contracts: [{
      occSymbol,
      underlyingSymbol: 'AAPL',
      optionType: 'CALL',
      expirationDate: '2026-12-18',
      strikePrice: 200,
      dte: 28,
      moneynessPct: 0,
      feed: 'opra',
      calibrationEligible: true,
      bidPrice: bid,
      askPrice: ask,
      bidSize: 25,
      askSize: 25,
      spreadPercent: Number((((ask - bid) / ((ask + bid) / 2)) * 100).toFixed(2)),
      quoteTimestamp: capturedAt,
      quoteAgeMs: 1_500,
      quoteStatus: 'FRESH',
      impliedVolatility: 0.31,
      delta: 0.52,
      gamma: 0.01,
      theta: -0.05,
      vega: 0.11,
      openInterest: 1_200,
      closePrice: 2.05,
      tradable: true,
      contractMetadataTimestamp: capturedAt,
      underlyingPrice: 205,
      underlyingSource: 'ALPACA_IEX_LATEST_TRADE',
      underlyingTimestamp: capturedAt,
    }],
    errors: [],
    duplicateOfDigest: null,
    canonicalSha256: createHash('sha256').update(occSymbol + capturedAt).digest('hex'),
  };
}

test('options historical replay endpoint fills from persisted OPRA bid/ask and refuses missing evidence', async () => {
  const records = [
    opraReplayRecord('2026-06-10T15:00:00.000Z', 2, 2.1),
    opraReplayRecord('2026-06-12T18:00:00.000Z', 3, 3.1),
  ];
  await withServer(async (baseUrl) => {
    const requestBody = {
      occSymbol: 'AAPL261218C00200000',
      entrySide: 'BUY',
      contracts: 1,
      entryAt: '2026-06-10T15:00:00.000Z',
      exitAt: '2026-06-12T18:00:00.000Z',
    };
    const unauthenticated = await fetch(`${baseUrl}/api/research/options/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${baseUrl}/api/research/options/replay`, {
      method: 'POST',
      headers: { Authorization: 'Bearer replay-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json() as any;
    assert.equal(body.status, 'FILLED');
    assert.equal(body.provider, 'OPRA_PERSISTED_SNAPSHOTS');
    assert.equal(body.readOnly, true);
    assert.equal(body.executionEligible, false);
    assert.equal(body.replay.executionBasis, 'QUOTE_BID_ASK');
    assert.equal(body.replay.barCloseUsed, false);
    assert.equal(body.replay.entryFillPrice, 2.11);
    assert.equal(body.replay.exitFillPrice, 2.99);
    assert.equal(body.replay.netPnlDollars, 86.7);
    assert.equal(body.entryEvidence.recordId, 'rec-2026-06-10T15:00:00.000Z');
    assert.equal(body.exitEvidence.feed, 'opra');

    const missing = await fetch(`${baseUrl}/api/research/options/replay`, {
      method: 'POST',
      headers: { Authorization: 'Bearer replay-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestBody, exitAt: '2026-06-14T18:00:00.000Z' }),
    });
    assert.equal(missing.status, 200);
    const missingBody = await missing.json() as any;
    assert.equal(missingBody.status, 'INELIGIBLE');
    assert.equal(missingBody.failureReason, 'EXIT_QUOTE_UNAVAILABLE');
    assert.equal(missingBody.replay, null);

    const future = await fetch(`${baseUrl}/api/research/options/replay`, {
      method: 'POST',
      headers: { Authorization: 'Bearer replay-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestBody, exitAt: '2026-06-16T18:00:00.000Z' }),
    });
    assert.equal(future.status, 400);
  }, [], {
    opraRecords: records,
    verifyToken: async (token) => {
      if (token !== 'replay-token') throw new Error('invalid token');
      return { uid: 'replay-owner-1' };
    },
  });
});

test('historical option bars endpoint requires Firebase auth and preserves explicit provider feed provenance', async () => {
  const validToken = async (token: string) => {
    if (token !== 'valid-paper-user-token') throw new Error('invalid token');
    return { uid: 'paper-user-1' };
  };
  const received: { input?: any } = {};
  const research = {
    verifyToken: validToken,
    getHistoricalOptionBars: async (input: any) => {
      received.input = input;
      return {
        symbols: input.symbols,
        timeframe: input.timeframe,
        feed: input.feed,
        start: input.start,
        end: input.end,
        fetchedAt: '2026-12-02T20:00:00.000Z',
        barsBySymbol: { [input.symbols[0]]: [{ symbol: input.symbols[0], timestampMs: 1796245200000, open: 2, high: 2.2, low: 1.9, close: 2.1, volume: 100, tradeCount: 8, vwap: 2.05 }] },
        complete: true,
      };
    },
  };
  await withServer(async (baseUrl) => {
    const path = '/api/research/options/historical-bars?symbols=AAPL261218C00200000&start=2026-11-01T00%3A00%3A00Z&end=2026-11-30T23%3A59%3A59Z&timeframe=1Day&feed=indicative';
    const unauthenticated = await fetch(baseUrl + path);
    assert.equal(unauthenticated.status, 401);

    const invalidSymbolResponse = await fetch(
      baseUrl + path.replace('AAPL261218C00200000', 'AAPL'),
      { headers: { Authorization: 'Bearer valid-paper-user-token' } },
    );
    assert.equal(invalidSymbolResponse.status, 400);
    assert.equal(received.input, undefined, 'invalid non-OCC symbols must be rejected before provider access');

    const response = await fetch(baseUrl + path, {
      headers: { Authorization: 'Bearer valid-paper-user-token' },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.provider, 'ALPACA_HISTORICAL_OPTIONS');
    assert.equal(body.feed, 'indicative');
    assert.equal(body.readOnly, true);
    assert.equal(body.executionEligible, false);
    const capturedRequest = (received as any).input as any;
    assert.ok(capturedRequest, 'authenticated valid OCC request must reach the historical-data provider');
    assert.equal(capturedRequest.feed, 'indicative');
    assert.equal(capturedRequest.symbols[0], 'AAPL261218C00200000');
    assert.equal(body.barsBySymbol['AAPL261218C00200000'][0].close, 2.1);
  }, [], research);
});

test('historical OPRA IV endpoint requires auth and returns explicit insufficient-history state', async () => {
  const verifyToken = async (token: string) => {
    if (token !== 'valid-paper-user-token') throw new Error('invalid token');
    return { uid: 'paper-user-1' };
  };
  await withServer(async (baseUrl) => {
    const path = '/api/research/options/iv-history?underlying=AAPL&optionType=CALL&dteBucket=31-60&deltaBucket=25-40';
    const unauthenticated = await fetch(baseUrl + path);
    assert.equal(unauthenticated.status, 401);
    const invalid = await fetch(baseUrl + '/api/research/options/iv-history?underlying=AAPL&optionType=CALL&dteBucket=bad&deltaBucket=25-40', {
      headers: { Authorization: 'Bearer valid-paper-user-token' },
    });
    assert.equal(invalid.status, 400);
    const response = await fetch(baseUrl + path, {
      headers: { Authorization: 'Bearer valid-paper-user-token' },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.status, 'INSUFFICIENT_HISTORY');
    assert.equal(body.ivRankPct, null);
    assert.equal(body.ivPercentilePct, null);
    assert.equal(body.feed, 'opra');
    assert.equal(body.executionEligible, false);
    assert.equal(body.readOnly, true);
  }, [], { verifyToken });
});

test('quantValidation router serves summary, parity audit, stress suite, triple barrier ablation, and shortfall monitor', async () => {
  const baseOrderTs = Date.parse('2026-06-15T14:00:00.000Z');
  await withServer(
    async (baseUrl) => {
      const sumRes = await fetch(`${baseUrl}/api/research/quant-validation/summary`);
      assert.equal(sumRes.status, 200);
      const sumBody = (await sumRes.json()) as any;
      assert.equal(sumBody.executionEligible, false);
      assert.equal(sumBody.stressSuite.overallStatus, 'PASS');
      assert.equal(sumBody.opraAudit.auditStatus, 'FAIL'); // 0 sessions initially

      const parityRes = await fetch(`${baseUrl}/api/research/quant-validation/parity-audit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbols: ['AAPL', 'MSFT'], sampleStep: 8 }),
      });
      assert.equal(parityRes.status, 200);
      const parityBody = (await parityRes.json()) as any;
      assert.equal(parityBody.report.parityStatus, 'PASS');
      assert.equal(parityBody.report.parityAgreementPct, 100);

      const badStressRes = await fetch(`${baseUrl}/api/research/quant-validation/stress-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stressShockPct: 0.1 }),
      });
      assert.equal(badStressRes.status, 400);

      const tbRes = await fetch(
        `${baseUrl}/api/research/quant-validation/triple-barrier/evaluate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols: ['AAPL', 'MSFT'], sampleStep: 6 }),
        },
      );
      assert.equal(tbRes.status, 200);
      const tbBody = (await tbRes.json()) as any;
      assert.equal(tbBody.report.evaluationMode, 'HISTORICAL_SIGNAL_ABLATION');
      assert.ok(tbBody.report.baselineAll.closedCount > 0);

      const sfRes = await fetch(`${baseUrl}/api/research/quant-validation/shortfall/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposals: [
            {
              decisionId: 'prop-1',
              botId: 'STOCK_BOT',
              assetClass: 'STOCK',
              symbol: 'AAPL',
              action: 'BUY',
              intendedQty: 10,
              arrivalPrice: 200,
              createdAtMs: baseOrderTs - 5000,
            },
          ],
        }),
      });
      assert.equal(sfRes.status, 200);
      const sfBody = (await sfRes.json()) as any;
      assert.equal(sfBody.report.status, 'OK');
      assert.equal(sfBody.report.stockSummary.matchedFilledCount, 1);
      assert.equal(sfBody.report.stockSummary.meanShortfallBps, 25);
    },
    [
      {
        id: 'paper-ord-1',
        client_order_id: 'prop-1',
        symbol: 'AAPL',
        asset_class: 'us_equity',
        side: 'buy',
        qty: 10,
        filled_qty: 10,
        filled_avg_price: 200.5,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 201,
        stop_price: null,
        status: 'filled',
        submitted_at: new Date(baseOrderTs).toISOString(),
        filled_at: new Date(baseOrderTs + 1000).toISOString(),
      },
    ],
  );
});


test('Committee-review Triple-Barrier endpoint derives owner-scoped STOCK cohorts and leaves OPTION unresolved', async () => {
  const nowMs = Date.parse('2026-06-15T15:00:00.000Z');
  const startMs = nowMs - 180 * 86_400_000;
  const candles = generateSeries(175, startMs, 200);
  const approvedBar = candles[80];
  const rejectedBar = candles[90];
  const toCandidate = (bar: Candle) => ({
    direction: 'long' as const,
    signalTimestamp: bar.timestamp,
    signalDate: bar.dateStr,
    entryReferencePrice: bar.close,
    stopPrice: bar.close - 2,
    atr: 2,
    tp1Price: bar.close + 1,
    tp2Price: bar.close + 2,
    confluenceScore: 82,
    ml4tScore: 74,
    macroSafety: 'CAUTIOUS',
  });
  const sha = 'a'.repeat(64);
  const makeReview = (
    id: string,
    disposition: 'APPROVE' | 'REJECT' | 'INCOMPLETE',
    candidate: any,
    assetClass: 'STOCK' | 'OPTION' = 'STOCK',
  ) => ({
    schemaVersion: '1.0.0',
    reviewId: id,
    assetClass,
    symbol: 'AAPL',
    ...(assetClass === 'OPTION' ? { contractId: 'AAPL261218C00250000' } : {}),
    createdAt: nowMs - 30_000,
    recordedAt: nowMs - 20_000,
    evidencePackId: sha,
    evidencePackSha256: sha,
    signalTimestamp: candidate?.data?.signalTimestamp ?? nowMs - 20 * 86_400_000,
    signalDate: candidate?.data?.signalDate ?? '2026-05-26',
    committeeDecision: 'ADVANCE_TO_JUDGE',
    committeeAssessmentsReceived: 4,
    committeeReasons: [],
    governanceDisposition: disposition,
    judgeDisposition: disposition === 'INCOMPLETE' ? null : disposition,
    judgeSummary: disposition === 'INCOMPLETE' ? null : 'Fixture Judge summary',
    judgeConfidence: disposition === 'INCOMPLETE' ? null : 0.7,
    riskMultiplier: disposition === 'INCOMPLETE' || disposition === 'REJECT' ? 0 : 0.5,
    model: 'gemini-test',
    promptVersion: 'committee-v3',
    sourceRefs: ['source:0'],
    candidate,
  });

  const reviews = [
    makeReview('1'.repeat(64), 'APPROVE', { assetClass: 'STOCK', data: toCandidate(approvedBar) }),
    makeReview('2'.repeat(64), 'REJECT', { assetClass: 'STOCK', data: toCandidate(rejectedBar) }),
    makeReview('3'.repeat(64), 'INCOMPLETE', null),
    makeReview('5'.repeat(64), 'APPROVE', null),
    makeReview('4'.repeat(64), 'APPROVE', {
      assetClass: 'OPTION',
      data: {
        contractId: 'AAPL261218C00250000',
        signalTimestamp: nowMs - 60_000,
        signalDate: '2026-06-15',
        entryPremium: 5.1,
        underlyingPrice: 200,
        bid: 5,
        ask: 5.2,
        feed: 'opra',
        quoteAt: nowMs - 60_000,
        delta: 0.5,
        gamma: 0.02,
        theta: -0.05,
        vega: 0.1,
        impliedVolatility: 0.3,
      },
    }, 'OPTION'),
  ];

  const calls: Array<{ ownerId: string; options: any }> = [];
  const journal = {
    getCommitteeReviews: async (ownerId: string, options: any) => {
      calls.push({ ownerId, options });
      return {
        integrity: {
          valid: true,
          headMatches: true,
          length: reviews.length,
          headHash: sha,
          brokenAtSequence: null,
        },
        total: reviews.length,
        limit: options.limit,
        offset: options.offset,
        hasMore: false,
        reviews,
        readOnly: true,
      };
    },
  };
  const marketCalls: string[] = [];

  await withServer(async (baseUrl) => {
    const unauthenticated = await fetch(
      `${baseUrl}/api/research/quant-validation/triple-barrier/committee-reviews`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(
      `${baseUrl}/api/research/quant-validation/triple-barrier/committee-reviews`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ assetClass: 'STOCK', limit: 20, offset: 0, ownerId: 'attacker' }),
      },
    );
    assert.equal(response.status, 400);

    const evaluated = await fetch(
      `${baseUrl}/api/research/quant-validation/triple-barrier/committee-reviews`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ assetClass: 'STOCK', symbol: 'AAPL', limit: 20, offset: 0 }),
      },
    );
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.headers.get('cache-control'), 'no-store');
    assert.equal(evaluated.headers.get('vary'), 'Authorization');
    const body = await evaluated.json() as any;
    assert.equal(body.readOnly, true);
    assert.equal(body.executionEligible, false);
    assert.equal(body.outcomePersistence, 'NOT_STORED');
    assert.equal(body.totalReviews, 5);
    assert.equal(body.scannedReviews, 5);
    assert.equal(body.labeledStockCandidates, 2);
    assert.equal(body.incompleteReviewsExcluded, 1);
    assert.equal(body.stockReviewsWithoutCandidateExcluded, 1);
    assert.equal(body.optionReviewCount, 1);
    assert.equal(body.optionOutcomes.status, 'NOT_COMPUTED');
    assert.equal(body.optionOutcomes.count, 1);
    assert.equal(body.report.committeeAccepted.totalCandidates, 1);
    assert.equal(body.report.committeeRejectedCounterfactual.totalCandidates, 1);
    assert.equal(body.report.evaluationMode, 'LIVE_JOURNAL_RECORDS');

    assert.deepEqual(calls, [{
      ownerId: 'committee_owner_1',
      options: { assetClass: 'STOCK', symbol: 'AAPL', limit: 20, offset: 0 },
    }]);
    assert.deepEqual(marketCalls, ['AAPL']);
  }, [], {
    committeeReviewJournal: journal,
    verifyToken: async (token) => {
      assert.equal(token, 'valid-token');
      return { uid: 'committee_owner_1' };
    },
    fetchYahooData: async (symbol, timeframe, range, minCandles) => {
      marketCalls.push(symbol);
      assert.equal(timeframe, '1d');
      assert.equal(range, '1y');
      assert.equal(minCandles, 60);
      return candles;
    },
  });
});

