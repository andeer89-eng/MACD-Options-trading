import assert from 'node:assert/strict';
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
) {
  const app = express();
  app.use(express.json());
  const nowMs = Date.parse('2026-06-15T15:00:00.000Z');
  const startMs = nowMs - 180 * 86_400_000;
  const store = createInMemoryOpraSnapshotStore();

  app.use(
    createQuantValidationRouter({
      opraSnapshotStore: store,
      now: () => nowMs,
      marketData: {
        fetchYahooData: async (symbol) =>
          generateSeries(175, startMs, symbol === 'SPY' ? 520 : symbol === 'MSFT' ? 410 : 200),
      },
      alpaca: {
        getConfig: () => ({ configured: true, message: 'Paper ready' }),
        getOverview: async () => ({
          configured: true,
          orders,
        }),
      },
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
