import { Router, type Request, type Response } from 'express';
import type { AlpacaOrderItem } from '../services/alpaca.ts';
import type { MarketDataService } from '../services/marketData.ts';
import type { OpraSnapshotStore } from '../services/opraSnapshotRecorder.ts';
import { auditOpraSnapshotHistory } from '../services/opraDataQualityAudit.ts';
import {
  buildHistoricalStockCounterfactualBenchmark,
  evaluateOptionCounterfactualOutcomes,
  evaluateStockCommitteeAblation,
  type CommitteeAblationReport,
  type OptionTripleBarrierCandidateInput,
  type StockTripleBarrierCandidateInput,
} from '../services/tripleBarrierLabeller.ts';
import {
  evaluateImplementationShortfall,
  type ImplementationShortfallReport,
  type ShadowExecutionReference,
} from '../services/implementationShortfallMonitor.ts';
import {
  runBacktestShadowParityAudit,
  type StrategyParityAuditReport,
} from '../../src/utils/strategyParityAudit.ts';
import { runCrossBotPortfolioStressSuite } from '../../src/utils/crossBotStressSuite.ts';
import type { PortfolioRiskPosition } from '../../src/utils/portfolioRiskEngine.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

export interface QuantValidationRouterOptions {
  opraSnapshotStore: OpraSnapshotStore;
  marketData: Pick<MarketDataService, 'fetchYahooData'>;
  alpaca: {
    getConfig: () => { configured: boolean; message: string };
    getOverview: () => Promise<{
      configured: boolean;
      orders?: AlpacaOrderItem[];
      error?: string;
    }>;
  };
  now?: () => number;
}

const SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const DEFAULT_PARITY_SYMBOLS = ['AAPL', 'MSFT', 'NVDA'];
const DEFAULT_ABLATION_SYMBOLS = ['AAPL', 'MSFT', 'SPY'];

function normalizeSymbolList(raw: unknown, fallback: string[], max = 6): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return fallback;
  const cleaned = [
    ...new Set(
      raw
        .map((s) => String(s || '').trim().toUpperCase())
        .filter((s) => SYMBOL_REGEX.test(s)),
    ),
  ].slice(0, max);
  return cleaned.length > 0 ? cleaned : fallback;
}

function selectClosedCandles(candles: Candle[], nowMs: number): Candle[] {
  const oneDayMs = 86_400_000;
  return (Array.isArray(candles) ? candles : []).filter(
    (c) =>
      c &&
      Number.isFinite(Number(c.timestamp)) &&
      Number(c.timestamp) + oneDayMs <= nowMs &&
      Number.isFinite(Number(c.close)) &&
      Number(c.close) > 0,
  );
}

export function createQuantValidationRouter(options: QuantValidationRouterOptions): Router {
  const router = Router();
  const now = options.now ?? Date.now;

  let latestParityReport: StrategyParityAuditReport | null = null;
  let latestAblationReport: CommitteeAblationReport | null = null;
  let latestShortfallReport: ImplementationShortfallReport | null = null;

  router.get('/api/research/quant-validation/summary', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const records = await options.opraSnapshotStore.listRecords(100);
      const opraAudit = auditOpraSnapshotHistory(records, { nowMs: now() });
      const stressSuite = runCrossBotPortfolioStressSuite({ nowMs: now() });
      const alpacaCfg = options.alpaca.getConfig();

      res.status(200).json({
        schemaVersion: '1.0.0',
        generatedAt: new Date(now()).toISOString(),
        readOnly: true,
        executionEligible: false,
        alpacaPaperConfigured: alpacaCfg.configured,
        opraAudit,
        stressSuite,
        latestParityReport,
        latestAblationReport,
        latestShortfallReport,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to compile Quant Validation summary.',
      });
    }
  });

  router.post('/api/research/quant-validation/parity-audit', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (body.symbols !== undefined && !Array.isArray(body.symbols)) {
      res.status(400).json({ error: 'symbols must be an array of ticker symbols.' });
      return;
    }

    const symbols = normalizeSymbolList(body.symbols, DEFAULT_PARITY_SYMBOLS, 6);
    const sampleStep =
      body.sampleStep !== undefined ? Math.max(1, Math.min(30, Math.floor(Number(body.sampleStep)))) : 5;
    const minConfluenceScore =
      body.minConfluenceScore !== undefined
        ? Math.max(0, Math.min(100, Number(body.minConfluenceScore)))
        : 55;

    try {
      const nowMs = now();
      const [spyRaw, ...symbolSeries] = await Promise.all([
        options.marketData.fetchYahooData('SPY', '1d', '1y', 90).catch(() => [] as Candle[]),
        ...symbols.map(async (sym) => ({
          symbol: sym,
          candles: selectClosedCandles(
            await options.marketData.fetchYahooData(sym, '1d', '1y', 90),
            nowMs,
          ),
        })),
      ]);

      const spyCandles = selectClosedCandles(spyRaw, nowMs);
      const validSeries = symbolSeries.filter((s) => s.candles.length >= 65);
      if (validSeries.length === 0) {
        res.status(502).json({
          error: 'Insufficient closed daily OHLCV bars to evaluate Backtest-Shadow parity.',
          code: 'INSUFFICIENT_MARKET_DATA',
        });
        return;
      }

      const report = runBacktestShadowParityAudit({
        seriesBySymbol: validSeries,
        macroInputs: spyCandles.length >= 25 ? { spyCandles } : null,
        minConfluenceScore,
        warmupBars: 60,
        sampleStep,
        maxObservationsPerSymbol: 15,
        minimumRequiredSamples: 10,
        nowMs,
      });

      latestParityReport = report;
      res.status(200).json({
        executionEligible: false,
        readOnly: true,
        report,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Backtest-Shadow parity evaluation failed.',
      });
    }
  });

  router.post('/api/research/quant-validation/stress-test', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    let customStressShockPct: number | undefined;
    if (body.stressShockPct !== undefined) {
      const shock = Number(body.stressShockPct);
      if (!Number.isFinite(shock) || shock >= 0 || shock < -0.5) {
        res.status(400).json({
          error: 'stressShockPct must be a finite negative decimal between -0.50 and -0.01.',
        });
        return;
      }
      customStressShockPct = shock;
    }

    if (body.customPositions !== undefined && !Array.isArray(body.customPositions)) {
      res.status(400).json({ error: 'customPositions must be an array of positions.' });
      return;
    }

    const customPositions = Array.isArray(body.customPositions)
      ? (body.customPositions as PortfolioRiskPosition[]).slice(0, 50)
      : undefined;
    const customEquity =
      body.customEquity !== undefined && Number.isFinite(Number(body.customEquity))
        ? Number(body.customEquity)
        : undefined;

    const report = runCrossBotPortfolioStressSuite({
      nowMs: now(),
      customStressShockPct,
      customPositions,
      customEquity,
    });

    res.status(200).json({
      executionEligible: false,
      readOnly: true,
      report,
    });
  });

  router.post(
    '/api/research/quant-validation/triple-barrier/evaluate',
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

      try {
        const nowMs = now();
        let report: CommitteeAblationReport;

        if (Array.isArray(body.stockCandidates) && body.stockCandidates.length > 0) {
          const candidates = body.stockCandidates as StockTripleBarrierCandidateInput[];
          const uniqueSymbols = [
            ...new Set(candidates.map((c) => String(c.symbol || '').trim().toUpperCase())),
          ].filter((s) => SYMBOL_REGEX.test(s));

          const candlesBySymbol: Record<string, Candle[]> =
            body.candlesBySymbol && typeof body.candlesBySymbol === 'object'
              ? { ...(body.candlesBySymbol as Record<string, Candle[]>) }
              : {};

          await Promise.all(
            uniqueSymbols
              .filter((sym) => !Array.isArray(candlesBySymbol[sym]))
              .slice(0, 12)
              .map(async (sym) => {
                const fetched = await options.marketData.fetchYahooData(sym, '1d', '1y', 60);
                candlesBySymbol[sym] = selectClosedCandles(fetched, nowMs);
              }),
          );

          report = evaluateStockCommitteeAblation({
            candidates,
            candlesBySymbol,
            evaluationMode: 'LIVE_JOURNAL_RECORDS',
            nowMs,
          });
        } else {
          const symbols = normalizeSymbolList(body.symbols, DEFAULT_ABLATION_SYMBOLS, 6);
          const sampleStep =
            body.sampleStep !== undefined ? Math.max(2, Math.min(20, Math.floor(Number(body.sampleStep)))) : 5;

          const [spyRaw, ...series] = await Promise.all([
            options.marketData.fetchYahooData('SPY', '1d', '1y', 90).catch(() => [] as Candle[]),
            ...symbols.map(async (sym) => ({
              symbol: sym,
              candles: selectClosedCandles(
                await options.marketData.fetchYahooData(sym, '1d', '1y', 90),
                nowMs,
              ),
            })),
          ]);

          const validSeries = series.filter((s) => s.candles.length >= 75);
          if (validSeries.length === 0) {
            res.status(502).json({
              error: 'Insufficient closed daily OHLCV history to label 15D Triple-Barrier candidates.',
              code: 'INSUFFICIENT_MARKET_DATA',
            });
            return;
          }

          const spyCandles = selectClosedCandles(spyRaw, nowMs);
          const benchmark = buildHistoricalStockCounterfactualBenchmark({
            seriesBySymbol: validSeries,
            macroInputs: spyCandles.length >= 25 ? { spyCandles } : null,
            warmupBars: 55,
            horizonGuardBars: 17,
            sampleStep,
          });

          report = evaluateStockCommitteeAblation({
            candidates: benchmark.candidates,
            candlesBySymbol: benchmark.candlesBySymbol,
            evaluationMode: 'HISTORICAL_SIGNAL_ABLATION',
            nowMs,
          });
        }

        const optionSummary = Array.isArray(body.optionCandidates)
          ? evaluateOptionCounterfactualOutcomes(
              body.optionCandidates as OptionTripleBarrierCandidateInput[],
              nowMs,
            )
          : null;

        latestAblationReport = report;
        res.status(200).json({
          executionEligible: false,
          readOnly: true,
          report,
          ...(optionSummary ? { optionSummary } : {}),
        });
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : 'Triple-Barrier counterfactual evaluation failed.',
        });
      }
    },
  );

  router.post(
    '/api/research/quant-validation/shortfall/evaluate',
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (body.proposals !== undefined && !Array.isArray(body.proposals)) {
        res.status(400).json({ error: 'proposals must be an array when supplied.' });
        return;
      }

      const proposals = Array.isArray(body.proposals)
        ? (body.proposals as ShadowExecutionReference[]).filter(
            (p) =>
              p &&
              typeof p.decisionId === 'string' &&
              typeof p.symbol === 'string' &&
              (p.assetClass === 'STOCK' || p.assetClass === 'OPTION') &&
              (p.action === 'BUY' || p.action === 'SELL') &&
              Number.isFinite(Number(p.intendedQty)) &&
              Number(p.intendedQty) > 0 &&
              Number.isFinite(Number(p.arrivalPrice)) &&
              Number(p.arrivalPrice) > 0,
          )
        : [];

      const matchWindowHours =
        body.matchWindowHours !== undefined
          ? Math.max(0.25, Math.min(48, Number(body.matchWindowHours)))
          : 4;

      const alpacaCfg = options.alpaca.getConfig();
      let paperOrders: AlpacaOrderItem[] = [];
      let alpacaError: string | null = null;

      if (alpacaCfg.configured) {
        try {
          const overview = await options.alpaca.getOverview();
          paperOrders = Array.isArray(overview.orders) ? overview.orders : [];
          if (overview.error) alpacaError = overview.error;
        } catch (err) {
          alpacaError =
            err instanceof Error ? err.message : 'Unable to fetch Alpaca Paper orders.';
        }
      }

      const report = evaluateImplementationShortfall({
        proposals,
        paperOrders,
        matchWindowMs: Math.round(matchWindowHours * 3_600_000),
        nowMs: now(),
      });

      latestShortfallReport = report;
      res.status(200).json({
        executionEligible: false,
        readOnly: true,
        alpacaPaperConfigured: alpacaCfg.configured,
        ...(alpacaError ? { alpacaError } : {}),
        paperOrderCount: paperOrders.length,
        paperFilledOrderCount: paperOrders.filter((o) => Number(o.filled_qty) > 0).length,
        recentPaperOrders: paperOrders.slice(0, 10).map((o) => ({
          id: o.id,
          client_order_id: o.client_order_id ?? null,
          symbol: o.symbol,
          asset_class: o.asset_class,
          side: o.side,
          qty: o.qty,
          filled_qty: o.filled_qty,
          filled_avg_price: o.filled_avg_price,
          status: o.status,
          submitted_at: o.submitted_at,
          filled_at: o.filled_at,
        })),
        report,
      });
    },
  );

  return router;
}
