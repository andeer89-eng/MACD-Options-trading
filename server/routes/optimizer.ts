import { Router, Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import type { AlpacaService } from '../services/alpaca.ts';
import { createBacktestRunManifest, verifyBacktestRunManifest } from '../../src/utils/backtestRunManifest.ts';
import { validateBacktestParams } from '../../src/utils/serverSecurity.ts';
import {
  runBacktest,
  resolveBacktestCostModel,
  BacktestConfig,
  BacktestStrategyMode,
  type BacktestCostModel,
} from '../../src/utils/backtestEngine.ts';
import { optimizeStrategyParameters } from '../../src/utils/strategyOptimizer.ts';
import { dropFormingBar } from '../../src/utils/closedBarGuard.ts';
import type { MarketDataService } from '../services/marketData.ts';

const VALID_SYMBOL_REGEX = /^[A-Za-z0-9.^=\-_]{1,20}$/;
const ALLOWED_TARGET_MODES = ['tranches', 'tp1', 'tp2'] as const;
function resolveDailyHistoryStart(range: string, end: Date): Date | null {
  const normalized = String(range || '').trim().toLowerCase();
  if (normalized === 'ytd') return new Date(Date.UTC(end.getUTCFullYear(), 0, 1));
  const days: Record<string, number> = {
    '1mo': 45,
    '3mo': 120,
    '6mo': 210,
    '1y': 390,
    '2y': 760,
    '5y': 1_850,
  };
  const calendarDays = days[normalized];
  return calendarDays ? new Date(end.getTime() - calendarDays * 86_400_000) : null;
}

const ALLOWED_STRATEGY_MODES: readonly BacktestStrategyMode[] = [
  'trullas_divergence',
  'ttm_squeeze_stack',
  'stacked_ema_pullback',
];

export function createOptimizerRouter(
  marketData: MarketDataService,
  alpaca?: Pick<AlpacaService, 'getHistoricalEquityBars' | 'getStatus'>,
): Router {
  const router = Router();

  router.post('/api/backtest', async (req: Request, res: Response) => {
    marketData.incrementApiRequests();
    try {
      const {
        symbol = 'AAPL',
        timeframe = '1d',
        range = '1y',
        initialBalance = 10000,
        riskPerTradePct = 1.5,
        targetMode = 'tranches',
        minQualityScore = 55,
        strategyMode = 'trullas_divergence',
        costModel,
      } = req.body || {};

      if (typeof symbol !== 'string' || !VALID_SYMBOL_REGEX.test(symbol.trim())) {
        return res.status(400).json({ error: 'Invalid or missing symbol parameter.' });
      }
      if (!ALLOWED_TARGET_MODES.includes(targetMode)) {
        return res.status(400).json({ error: 'Invalid targetMode. Must be one of: tranches, tp1, tp2.' });
      }
      if (!ALLOWED_STRATEGY_MODES.includes(strategyMode)) {
        return res.status(400).json({
          error: 'Invalid strategyMode. Must be one of: trullas_divergence, ttm_squeeze_stack, stacked_ema_pullback.',
        });
      }

      const validation = validateBacktestParams({
        initialBalance,
        riskPerTradePct,
        minQualityScore,
      });
      if (!validation.ok) {
        return res.status(400).json({ error: validation.error });
      }

      // Alpaca Paper IEX daily bars are the authoritative stock backtest source
      // when the broker is configured. Yahoo remains an explicitly unverified
      // research fallback and produces a non-promotion-eligible manifest.
      const manifestCreatedAt = new Date().toISOString();
      let candles: Awaited<ReturnType<MarketDataService['fetchYahooData']>>;
      let dataProvenance: {
        provider: string;
        snapshotId: string;
        retrievedAt: string;
        lastBarAt: string;
        isComplete: boolean;
        isStale: boolean;
        adjustmentMode: 'RAW' | 'SPLIT_ADJUSTED' | 'TOTAL_RETURN';
      };
      const cleanSymbol = symbol.trim().toUpperCase();
      const alpacaStatus = alpaca ? await alpaca.getStatus() : null;
      if (alpaca && timeframe === '1d' && alpacaStatus?.configured === true) {
        const now = new Date(manifestCreatedAt);
        const endDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const startDate = resolveDailyHistoryStart(String(range), endDate);
        if (!startDate) {
          return res.status(400).json({ error: 'Unsupported daily backtest range for Alpaca Paper history.' });
        }
        const historical = await alpaca.getHistoricalEquityBars({
          symbol: cleanSymbol,
          start: startDate.toISOString(),
          end: endDate.toISOString(),
          limit: Math.min(10_000, Math.max(2, Math.ceil((endDate.getTime() - startDate.getTime()) / 86_400_000) + 10)),
        });
        if (!historical.complete || historical.bars.length < 25) {
          return res.status(503).json({
            error: 'Alpaca Paper historical daily bars are incomplete or insufficient; refusing to substitute Yahoo data silently.',
            code: 'ALPACA_PAPER_HISTORY_INCOMPLETE',
            mode: 'PAPER',
            fetchedBars: historical.bars.length,
            complete: historical.complete,
          });
        }
        candles = historical.bars.map(bar => ({
          timestamp: bar.timestampMs,
          dateStr: new Date(bar.timestampMs).toISOString().slice(0, 10),
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        }));
        const lastBarAt = new Date(candles[candles.length - 1].timestamp).toISOString();
        const canonicalDataset = candles.map(candle => [
          candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
        ]);
        dataProvenance = {
          provider: 'ALPACA_PAPER_IEX',
          snapshotId: createHash('sha256').update(JSON.stringify(canonicalDataset)).digest('hex'),
          retrievedAt: historical.fetchedAt,
          lastBarAt,
          isComplete: historical.complete,
          isStale: Date.parse(manifestCreatedAt) - Date.parse(lastBarAt) > 5 * 86_400_000,
          adjustmentMode: 'TOTAL_RETURN',
        };
      } else {
        candles = dropFormingBar(
          await marketData.fetchYahooData(cleanSymbol, timeframe, range, 25),
          timeframe,
        );
        const lastBarAt = candles.length > 0
          ? new Date(candles[candles.length - 1].timestamp).toISOString()
          : '';
        const canonicalDataset = candles.map(candle => [
          candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
        ]);
        dataProvenance = {
          provider: 'YAHOO_CHART_UNVERIFIED',
          snapshotId: createHash('sha256').update(JSON.stringify(canonicalDataset)).digest('hex'),
          retrievedAt: manifestCreatedAt,
          lastBarAt,
          isComplete: false,
          isStale: !lastBarAt || Date.parse(manifestCreatedAt) - Date.parse(lastBarAt) > 5 * 86_400_000,
          adjustmentMode: 'RAW',
        };
      }

      if (candles.length < 25) {
        return res.status(503).json({
          error: `Insufficient historical bars for ${cleanSymbol} (${candles.length} fetched; need >= 25).`,
        });
      }

      // Broker commissions and spread change the edge, so the caller may replace
      // the default 5 bps assumption instead of silently inheriting it.
      let resolvedCostModel: BacktestCostModel | undefined;
      if (costModel !== undefined) {
        try {
          resolvedCostModel = resolveBacktestCostModel(costModel);
        } catch (err: any) {
          return res.status(400).json({ error: err.message });
        }
      }

      const config: BacktestConfig = {
        symbol: cleanSymbol,
        timeframe,
        range,
        initialBalance: validation.values.initialBalance,
        riskPerTradePct: validation.values.riskPerTradePct,
        targetMode,
        minQualityScore: validation.values.minQualityScore,
        strategyMode,
        costModel: resolvedCostModel,
      };

      const result = runBacktest(candles, config);
      const manifest = await createBacktestRunManifest({
        result,
        runId: randomUUID(),
        createdAt: manifestCreatedAt,
        strategyVersion: 'MACD_OPTIONS_TRADING_STOCK_STRATEGIES_V1',
        simulatorVersion: 'BACKTEST_ENGINE_V1',
        marketUniverse: [cleanSymbol],
        dataProvenance,
      });
      const manifestVerification = await verifyBacktestRunManifest(manifest);
      res.json({
        ...result,
        manifest,
        manifestVerification,
        dataQualityEligible: manifest.dataQualityEligible,
        dataQualityReasons: manifest.dataQualityReasons,
        mode: 'PAPER',
      });
    } catch (err: any) {
      console.error('[Backtest API Error]:', err);
      res.status(500).json({
        error: 'Failed to run backtest simulation',
        message: err.message,
      });
    }
  });

  router.post('/api/optimize-strategy', async (req: Request, res: Response) => {
    marketData.incrementApiRequests();
    try {
      const {
        symbol,
        timeframe = '1d',
        range = '1y',
        initialBalance = 10000,
        riskPerTradePct = 1.5,
        targetMode = 'tranches',
        minQualityScore = 55,
      } = req.body || {};

      if (typeof symbol !== 'string' || !VALID_SYMBOL_REGEX.test(symbol.trim())) {
        return res.status(400).json({ error: 'Invalid or missing symbol parameter.' });
      }
      if (!ALLOWED_TARGET_MODES.includes(targetMode)) {
        return res.status(400).json({ error: 'Invalid targetMode. Must be one of: tranches, tp1, tp2.' });
      }

      const paramValidation = validateBacktestParams({
        initialBalance,
        riskPerTradePct,
        minQualityScore,
      });
      if (!paramValidation.ok) {
        return res.status(400).json({ error: paramValidation.error });
      }

      const cleanSymbol = symbol.trim().toUpperCase();
      let candles: Awaited<ReturnType<MarketDataService['fetchYahooData']>>;
      let sourceProvider: string;
      let sourceSnapshotId: string;
      let sourceRetrievedAt: string;
      let sourceComplete: boolean;
      let sourceLastBarAt: string;
      let sourceStale: boolean;
      const optimizerStartedAt = new Date();
      const alpacaStatus = alpaca ? await alpaca.getStatus() : null;
      if (alpaca && timeframe === '1d' && alpacaStatus?.configured === true) {
        const now = new Date();
        const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const start = resolveDailyHistoryStart(String(range), end);
        if (!start) return res.status(400).json({ error: 'Unsupported daily optimization range for Alpaca Paper history.' });
        const historical = await alpaca.getHistoricalEquityBars({
          symbol: cleanSymbol,
          start: start.toISOString(),
          end: end.toISOString(),
          limit: Math.min(10_000, Math.max(2, Math.ceil((end.getTime() - start.getTime()) / 86_400_000) + 10)),
        });
        if (!historical.complete || historical.bars.length < 25) {
          return res.status(503).json({
            error: 'Alpaca Paper historical daily bars are incomplete or insufficient; optimization is blocked.',
            code: 'ALPACA_PAPER_HISTORY_INCOMPLETE',
            mode: 'PAPER',
            fetchedBars: historical.bars.length,
            complete: historical.complete,
          });
        }
        candles = historical.bars.map(bar => ({
          timestamp: bar.timestampMs,
          dateStr: new Date(bar.timestampMs).toISOString().slice(0, 10),
          open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
        }));
        const canonicalDataset = candles.map(candle => [
          candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
        ]);
        sourceProvider = 'ALPACA_PAPER_IEX';
        sourceSnapshotId = createHash('sha256').update(JSON.stringify(canonicalDataset)).digest('hex');
        sourceRetrievedAt = historical.fetchedAt;
        sourceComplete = historical.complete;
        sourceLastBarAt = new Date(candles[candles.length - 1].timestamp).toISOString();
        sourceStale = Date.parse(optimizerStartedAt.toISOString()) - Date.parse(sourceLastBarAt) > 5 * 86_400_000;
      } else {
        candles = dropFormingBar(
          await marketData.fetchYahooData(cleanSymbol, timeframe, range, 25),
          timeframe,
        );
        const canonicalDataset = candles.map(candle => [
          candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
        ]);
        sourceProvider = 'YAHOO_CHART_UNVERIFIED';
        sourceSnapshotId = createHash('sha256').update(JSON.stringify(canonicalDataset)).digest('hex');
        sourceRetrievedAt = optimizerStartedAt.toISOString();
        sourceComplete = false;
        sourceLastBarAt = candles.length > 0
          ? new Date(candles[candles.length - 1].timestamp).toISOString()
          : '';
        sourceStale = !sourceLastBarAt ||
          Date.parse(sourceRetrievedAt) - Date.parse(sourceLastBarAt) > 5 * 86_400_000;
      }
      if (candles.length < 25) {
        return res.status(503).json({
          error: `Insufficient historical bars for ${cleanSymbol} optimization (${candles.length} fetched).`,
        });
      }

      const config: BacktestConfig = {
        symbol: cleanSymbol,
        timeframe,
        range,
        initialBalance: paramValidation.values.initialBalance,
        riskPerTradePct: paramValidation.values.riskPerTradePct,
        targetMode,
        minQualityScore: paramValidation.values.minQualityScore,
      };

      const optimizationReport = optimizeStrategyParameters(candles, config);
      const dataQualityReasons: string[] = [];
      if (sourceProvider !== 'ALPACA_PAPER_IEX') dataQualityReasons.push('MARKET_DATA_PROVIDER_NOT_ALPACA_PAPER_IEX');
      if (!sourceComplete) dataQualityReasons.push('MARKET_DATA_HISTORY_INCOMPLETE_OR_UNVERIFIED');
      if (sourceStale) dataQualityReasons.push('MARKET_DATA_SNAPSHOT_STALE');
      res.json({
        ...optimizationReport,
        mode: 'PAPER',
        dataProvenance: {
          provider: sourceProvider,
          snapshotId: sourceSnapshotId,
          retrievedAt: sourceRetrievedAt,
          lastBarAt: sourceLastBarAt,
          isComplete: sourceComplete,
          isStale: sourceStale,
          adjustmentMode: sourceProvider === 'ALPACA_PAPER_IEX' ? 'TOTAL_RETURN' : 'RAW',
        },
        dataQualityEligible: dataQualityReasons.length === 0,
        dataQualityReasons,
      });
    } catch (err: any) {
      console.error('[Strategy Optimizer API Error]:', err);
      res.status(500).json({ error: 'Failed to run strategy optimization', message: err.message });
    }
  });

  return router;
}
