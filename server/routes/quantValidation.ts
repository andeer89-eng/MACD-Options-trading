import { Router, type Request, type Response } from 'express';
import type { AlpacaOrderItem } from '../services/alpaca.ts';
import type { MarketDataService } from '../services/marketData.ts';
import type { OpraSnapshotStore } from '../services/opraSnapshotRecorder.ts';
import {
  buildOpraIvHistoryReport,
  type OpraIvDeltaBucket,
  type OpraIvDteBucket,
} from '../services/opraIvHistory.ts';
import { auditOpraSnapshotHistory } from '../services/opraDataQualityAudit.ts';
import {
  buildOptionsReplayEvidence,
  DEFAULT_OPTIONS_REPLAY_MAX_CAPTURE_DISTANCE_MS,
} from '../services/optionsReplayEvidence.ts';
import type { OptionsReplayPolicyInput } from '../../src/utils/optionsHistoricalReplay.ts';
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
import { extractFirebaseIdToken, FirebaseAuthUnavailableError } from '../services/firebaseAuth.ts';
import { buildCommitteeStockCounterfactualOutcome } from '../services/committeeReviewCounterfactualOutcome.ts';
import {
  CommitteeReviewJournalError,
  type CommitteeReviewJournal,
  type CommitteeReviewAssetClass,
} from '../services/committeeReviewJournal.ts';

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
    getHistoricalOptionBars?: (params: {
      symbols: string[];
      start: string;
      end: string;
      timeframe: '1Min' | '5Min' | '15Min' | '30Min' | '1Hour' | '4Hour' | '1Day' | '1Week';
      feed: 'opra' | 'indicative';
      limit?: number;
    }) => Promise<any>;
  };
  committeeReviewJournal?: Pick<CommitteeReviewJournal, 'getCommitteeReviews'> &
    Partial<Pick<CommitteeReviewJournal,
      'getPendingCommitteeReviewOutcomes' | 'recordCommitteeReviewOutcome' | 'getCommitteeReviewOutcomes'>>;
  verifyToken?: (token: string) => Promise<{ uid: string }>;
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

  router.get('/api/research/options/historical-bars', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    if (!options.verifyToken) {
      res.status(503).json({ error: 'Firebase authentication is not configured.' });
      return;
    }
    const { token } = extractFirebaseIdToken(req);
    if (!token) {
      res.status(401).json({ error: 'Firebase authentication required.' });
      return;
    }
    try {
      const identity = await options.verifyToken(token);
      if (!identity?.uid || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for options research data.' });
        return;
      }
    } catch (error) {
      if (error instanceof FirebaseAuthUnavailableError) {
        res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
      } else {
        res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
      }
      return;
    }
    if (!options.alpaca.getConfig().configured || typeof options.alpaca.getHistoricalOptionBars !== 'function') {
      res.status(503).json({ error: 'Alpaca Paper historical options data is not configured.' });
      return;
    }
    const symbolsRaw = typeof req.query.symbols === 'string' ? req.query.symbols : '';
    const symbols = [...new Set(symbolsRaw.split(',').map(value => value.trim().toUpperCase()).filter(Boolean))];
    if (symbols.length < 1 || symbols.length > 10 || symbols.some(symbol => !/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol))) {
      res.status(400).json({ error: 'Provide 1-10 comma-separated OCC option symbols.', code: 'INVALID_OPTION_SYMBOLS' });
      return;
    }
    const start = typeof req.query.start === 'string' ? req.query.start : '';
    const end = typeof req.query.end === 'string' ? req.query.end : '';
    const timeframe = typeof req.query.timeframe === 'string' ? req.query.timeframe : '';
    const feed = typeof req.query.feed === 'string' ? req.query.feed : '';
    const allowedTimeframes = new Set(['1Min', '5Min', '15Min', '30Min', '1Hour', '4Hour', '1Day', '1Week']);
    if (!start || !end || !allowedTimeframes.has(timeframe) || (feed !== 'opra' && feed !== 'indicative')) {
      res.status(400).json({ error: 'start, end, supported timeframe, and explicit feed=opra|indicative are required.' });
      return;
    }
    const limit = req.query.limit === undefined ? 10000 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      res.status(400).json({ error: 'limit must be an integer between 1 and 10000.' });
      return;
    }
    try {
      const result = await options.alpaca.getHistoricalOptionBars({
        symbols,
        start,
        end,
        timeframe: timeframe as '1Min' | '5Min' | '15Min' | '30Min' | '1Hour' | '4Hour' | '1Day' | '1Week',
        feed,
        limit,
      });
      res.status(200).json({
        ...result,
        provider: 'ALPACA_HISTORICAL_OPTIONS',
        readOnly: true,
        executionEligible: false,
        note: feed === 'indicative'
          ? 'Indicative historical options data is not OPRA NBBO; it may be used for exploratory backtests with feed provenance retained.'
          : 'OPRA historical data is consolidated BBO; verify entitlement and coverage before treating the dataset as complete.',
      });
    } catch (error) {
      const status = typeof (error as any)?.status === 'number' ? (error as any).status : 502;
      res.status(status).json({ error: error instanceof Error ? error.message : 'Historical options request failed.' });
    }
  });

  router.post('/api/research/options/replay', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    if (!options.verifyToken) {
      res.status(503).json({ error: 'Firebase authentication is not configured.' });
      return;
    }
    const { token } = extractFirebaseIdToken(req);
    if (!token) {
      res.status(401).json({ error: 'Firebase authentication required.' });
      return;
    }
    try {
      const identity = await options.verifyToken(token);
      if (!identity?.uid || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for options replay.' });
        return;
      }
    } catch (error) {
      if (error instanceof FirebaseAuthUnavailableError) {
        res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
      } else {
        res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
      }
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const occSymbol = String(body.occSymbol ?? '').trim().toUpperCase();
    if (!/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(occSymbol)) {
      res.status(400).json({ error: 'occSymbol must be a full OCC option symbol.', code: 'INVALID_OPTION_SYMBOL' });
      return;
    }
    const entrySide = body.entrySide === 'BUY' || body.entrySide === 'SELL' ? body.entrySide : null;
    if (!entrySide) {
      res.status(400).json({ error: 'entrySide must be BUY or SELL.', code: 'INVALID_ENTRY_SIDE' });
      return;
    }
    const contracts = Number(body.contracts);
    if (!Number.isInteger(contracts) || contracts < 1 || contracts > 100) {
      res.status(400).json({ error: 'contracts must be an integer between 1 and 100.', code: 'INVALID_CONTRACT_COUNT' });
      return;
    }
    const entryAtMs = Date.parse(String(body.entryAt ?? ''));
    const exitAtMs = Date.parse(String(body.exitAt ?? ''));
    if (!Number.isFinite(entryAtMs) || !Number.isFinite(exitAtMs) || entryAtMs >= exitAtMs) {
      res.status(400).json({ error: 'entryAt and exitAt must be valid ISO timestamps with entry before exit.', code: 'INVALID_REPLAY_WINDOW' });
      return;
    }
    const nowMs = now();
    if (exitAtMs > nowMs) {
      res.status(400).json({ error: 'exitAt cannot be in the future.', code: 'EXIT_IN_FUTURE' });
      return;
    }
    if (entryAtMs < nowMs - 730 * 86_400_000) {
      res.status(400).json({ error: 'entryAt is outside the supported 730-day replay history.', code: 'ENTRY_OUTSIDE_REPLAY_HISTORY' });
      return;
    }
    let maxCaptureDistanceMs = DEFAULT_OPTIONS_REPLAY_MAX_CAPTURE_DISTANCE_MS;
    if (body.maxCaptureDistanceMs !== undefined) {
      const parsed = Number(body.maxCaptureDistanceMs);
      if (!Number.isInteger(parsed) || parsed < 60_000 || parsed > 3_600_000) {
        res.status(400).json({ error: 'maxCaptureDistanceMs must be an integer between 60000 and 3600000.', code: 'INVALID_CAPTURE_DISTANCE' });
        return;
      }
      maxCaptureDistanceMs = parsed;
    }
    const policyRaw = body.policy;
    if (policyRaw !== undefined && (policyRaw === null || typeof policyRaw !== 'object' || Array.isArray(policyRaw))) {
      res.status(400).json({ error: 'policy must be an object when provided.', code: 'INVALID_REPLAY_POLICY' });
      return;
    }

    try {
      const records = await options.opraSnapshotStore.listRecords(1000);
      const result = buildOptionsReplayEvidence({
        records,
        request: {
          occSymbol,
          entrySide,
          entryAtMs,
          exitAtMs,
          contracts,
          policy: policyRaw as Omit<OptionsReplayPolicyInput, 'contracts'> | undefined,
          maxCaptureDistanceMs,
        },
      });
      res.status(200).json({
        ...result,
        provider: 'OPRA_PERSISTED_SNAPSHOTS',
        note: result.status === 'FILLED'
          ? 'Fills simulated from executable OPRA bid/ask only, including spread, adverse slippage and commissions; no bar close is used.'
          : 'Replay refused to infer a fill from non-executable evidence; inspect failureReason and evidence.',
      });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Options replay evidence is unavailable.',
      });
    }
  });

  router.get('/api/research/options/iv-history', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    if (!options.verifyToken) {
      res.status(503).json({ error: 'Firebase authentication is not configured.' });
      return;
    }
    const { token } = extractFirebaseIdToken(req);
    if (!token) {
      res.status(401).json({ error: 'Firebase authentication required.' });
      return;
    }
    try {
      const identity = await options.verifyToken(token);
      if (!identity?.uid || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for Options IV history.' });
        return;
      }
    } catch (error) {
      if (error instanceof FirebaseAuthUnavailableError) {
        res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
      } else {
        res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
      }
      return;
    }

    const underlying = typeof req.query.underlying === 'string'
      ? req.query.underlying.trim().toUpperCase()
      : '';
    const optionType = typeof req.query.optionType === 'string'
      ? req.query.optionType.toUpperCase()
      : '';
    const dteBucket = typeof req.query.dteBucket === 'string' ? req.query.dteBucket : '';
    const deltaBucket = typeof req.query.deltaBucket === 'string' ? req.query.deltaBucket : '';
    const dteBuckets = new Set(['7-30', '31-60', '61-90', '91-180', '181-365']);
    const deltaBuckets = new Set(['10-25', '25-40', '40-60', '60-75', '75-100']);
    if (!/^[A-Z][A-Z0-9.\\-]{0,9}$/.test(underlying) ||
        (optionType !== 'CALL' && optionType !== 'PUT') ||
        !dteBuckets.has(dteBucket) || !deltaBuckets.has(deltaBucket)) {
      res.status(400).json({
        error: 'Provide underlying, optionType=CALL|PUT, dteBucket and deltaBucket from the supported buckets.',
        code: 'INVALID_IV_SURFACE_QUERY',
      });
      return;
    }
    const lookbackCalendarDays = req.query.lookbackCalendarDays === undefined
      ? 365
      : Number(req.query.lookbackCalendarDays);
    if (!Number.isInteger(lookbackCalendarDays) || lookbackCalendarDays < 30 || lookbackCalendarDays > 730) {
      res.status(400).json({ error: 'lookbackCalendarDays must be an integer between 30 and 730.' });
      return;
    }

    try {
      const records = await options.opraSnapshotStore.listRecords(1000);
      const report = buildOpraIvHistoryReport({
        records,
        underlying,
        optionType: optionType as 'CALL' | 'PUT',
        dteBucket: dteBucket as OpraIvDteBucket,
        deltaBucket: deltaBucket as OpraIvDeltaBucket,
        asOfMs: now(),
        lookbackCalendarDays,
      });
      res.status(200).json({ ...report, readOnly: true });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Unable to build historical OPRA IV report.',
      });
    }
  });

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
    '/api/research/quant-validation/triple-barrier/committee-reviews',
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Authorization');
      if (!options.committeeReviewJournal || !options.verifyToken) {
        res.status(503).json({ error: 'Authenticated Committee review journal is not configured.' });
        return;
      }

      const { token } = extractFirebaseIdToken(req);
      if (!token) {
        res.status(401).json({ error: 'Firebase authentication required.' });
        return;
      }
      let uid: string;
      try {
        uid = (await options.verifyToken(token)).uid;
      } catch (error) {
        if (error instanceof FirebaseAuthUnavailableError) {
          res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
        } else {
          res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
        }
        return;
      }
      if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for Committee research data.' });
        return;
      }

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body as Record<string, unknown>
        : {};
      if (!Object.keys(body).every((key) => ['assetClass', 'symbol', 'limit', 'offset'].includes(key))) {
        res.status(400).json({ error: 'Only assetClass, symbol, limit and offset are accepted.' });
        return;
      }
      const rawAssetClass = body.assetClass;
      if (rawAssetClass !== undefined && rawAssetClass !== 'STOCK' && rawAssetClass !== 'OPTION') {
        res.status(400).json({ error: 'assetClass must be STOCK or OPTION.' });
        return;
      }
      const rawSymbol = body.symbol;
      const symbol = rawSymbol === undefined ? undefined
        : typeof rawSymbol === 'string' ? rawSymbol.trim().toUpperCase() : '';
      if (symbol !== undefined && !SYMBOL_REGEX.test(symbol)) {
        res.status(400).json({ error: 'symbol must be a valid ticker symbol.' });
        return;
      }
      const limit = body.limit === undefined ? 50 : body.limit;
      const offset = body.offset === undefined ? 0 : body.offset;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
        res.status(400).json({ error: 'limit must be 1-100 and offset must be 0-100000.' });
        return;
      }

      try {
        const reviews = await options.committeeReviewJournal.getCommitteeReviews(uid, {
          ...(rawAssetClass ? { assetClass: rawAssetClass as CommitteeReviewAssetClass } : {}),
          ...(symbol ? { symbol } : {}),
          limit,
          offset,
        });
        if (!reviews.integrity.valid || !reviews.integrity.headMatches) {
          res.status(409).json({ error: 'Committee review journal integrity verification failed.' });
          return;
        }

        const incompleteCount = reviews.reviews.filter((review) =>
          review.governanceDisposition === 'INCOMPLETE').length;
        const missingCandidateCount = reviews.reviews.filter((review) =>
          review.assetClass === 'STOCK' &&
          review.governanceDisposition !== 'INCOMPLETE' &&
          (review.candidate === null || review.candidate?.assetClass !== 'STOCK')).length;
        const optionReviewCount = reviews.reviews.filter((review) => review.assetClass === 'OPTION').length;
        const eligibleReviews = reviews.reviews.filter((review) =>
          review.assetClass === 'STOCK' &&
          review.governanceDisposition !== 'INCOMPLETE' &&
          review.candidate?.assetClass === 'STOCK');

        const candidates: StockTripleBarrierCandidateInput[] = [];
        for (const review of eligibleReviews) {
          const candidate = review.candidate;
          if (!candidate || candidate.assetClass !== 'STOCK') continue;
          const data = candidate.data;
          candidates.push({
            candidateId: review.reviewId,
            assetClass: 'STOCK',
            symbol: review.symbol,
            signalTimestamp: data.signalTimestamp,
            signalDate: data.signalDate,
            decisionTimestamp: review.createdAt,
            direction: data.direction,
            entryReferencePrice: data.entryReferencePrice,
            stopPrice: data.stopPrice,
            atr: data.atr,
            ...(data.tp1Price !== undefined ? { tp1Price: data.tp1Price } : {}),
            ...(data.tp2Price !== undefined ? { tp2Price: data.tp2Price } : {}),
            ...(data.confluenceScore !== undefined ? { confluenceScore: data.confluenceScore } : {}),
            ...(data.ml4tScore !== undefined ? { ml4tScore: data.ml4tScore } : {}),
            ...(data.macroSafety !== undefined ? { macroSafety: data.macroSafety } : {}),
            disposition: review.governanceDisposition as 'APPROVE' | 'REDUCE' | 'REJECT',
            ...(review.judgeConfidence !== null ? { confidence: review.judgeConfidence } : {}),
            sourceLabel: 'PERSISTED_COMMITTEE_REVIEW_JOURNAL',
          });
        }

        const uniqueSymbols = [...new Set(candidates.map((candidate) => candidate.symbol))];
        const fetchedSymbols = uniqueSymbols.slice(0, 12);
        const symbolsSkippedByFetchLimit = uniqueSymbols.slice(12);
        const candlesBySymbol: Record<string, Candle[]> = {};
        await Promise.all(fetchedSymbols.map(async (ticker) => {
          try {
            const fetched = await options.marketData.fetchYahooData(ticker, '1d', '1y', 60);
            candlesBySymbol[ticker] = selectClosedCandles(fetched, now());
          } catch {
            candlesBySymbol[ticker] = [];
          }
        }));

        const symbolsWithoutClosedDailyData = fetchedSymbols.filter((ticker) =>
          !Array.isArray(candlesBySymbol[ticker]) || candlesBySymbol[ticker].length === 0);
        const evaluableSymbols = new Set(fetchedSymbols.filter((ticker) =>
          Array.isArray(candlesBySymbol[ticker]) && candlesBySymbol[ticker].length > 0));
        const evaluableCandidates = candidates.filter((candidate) => evaluableSymbols.has(candidate.symbol));
        const candidatesExcludedForMarketData = candidates.length - evaluableCandidates.length;

        const report = evaluateStockCommitteeAblation({
          candidates: evaluableCandidates,
          candlesBySymbol,
          evaluationMode: 'LIVE_JOURNAL_RECORDS',
          nowMs: now(),
        });
        latestAblationReport = report;

        res.status(200).json({
          schemaVersion: '1.0.0',
          readOnly: true,
          executionEligible: false,
          outcomePersistence: 'NOT_STORED',
          reviewIntegrity: reviews.integrity,
          totalReviews: reviews.total,
          page: { limit: reviews.limit, offset: reviews.offset, hasMore: reviews.hasMore },
          scannedReviews: reviews.reviews.length,
          labeledStockCandidates: evaluableCandidates.length,
          candidatesExcludedForMarketData,
          symbolsWithoutClosedDailyData,
          symbolsSkippedByFetchLimit,
          incompleteReviewsExcluded: incompleteCount,
          stockReviewsWithoutCandidateExcluded: missingCandidateCount,
          optionReviewCount,
          optionOutcomes: {
            status: 'NOT_COMPUTED',
            count: optionReviewCount,
            reason: 'OCC lifecycle or reconciled broker-fill evidence is required; underlying-price substitution is prohibited.',
          },
          report,
        });
      } catch (error) {
        if (error instanceof CommitteeReviewJournalError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        res.status(503).json({ error: 'Committee review Triple-Barrier analysis is temporarily unavailable.' });
      }
    },
  );

  router.post(
    '/api/research/quant-validation/triple-barrier/committee-reviews/label-matured',
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Authorization');
      const journal = options.committeeReviewJournal;
      if (!journal || typeof journal.getPendingCommitteeReviewOutcomes !== 'function' ||
          typeof journal.recordCommitteeReviewOutcome !== 'function') {
        res.status(503).json({ error: 'Committee counterfactual outcome journal is not configured.' });
        return;
      }

      const { token } = extractFirebaseIdToken(req);
      if (!token) {
        res.status(401).json({ error: 'Firebase authentication required.' });
        return;
      }
      if (!options.verifyToken) {
        res.status(503).json({ error: 'Firebase authentication is not configured.' });
        return;
      }
      let uid: string;
      try {
        uid = (await options.verifyToken(token)).uid;
      } catch (error) {
        if (error instanceof FirebaseAuthUnavailableError) {
          res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
        } else {
          res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
        }
        return;
      }
      if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for Committee counterfactual outcomes.' });
        return;
      }

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body as Record<string, unknown>
        : {};
      if (!Object.keys(body).every((key) => key === 'limit')) {
        res.status(400).json({ error: 'Only a limit field is accepted.' });
        return;
      }
      const resultLimit = body.limit === undefined ? 25 : body.limit;
      if (typeof resultLimit !== 'number' || !Number.isSafeInteger(resultLimit) ||
          resultLimit < 1 || resultLimit > 25) {
        res.status(400).json({ error: 'limit must be an integer from 1 to 25.' });
        return;
      }

      try {
        // Read a bounded oldest-first batch once before writing. Open early
        // reviews are counted but do not prevent later matured rows in the batch
        // from receiving labels in this same pass.
        const pending = await journal.getPendingCommitteeReviewOutcomes(uid, { limit: 500, offset: 0 });
        const candlesBySymbol = new Map<string, Candle[]>();
        const labeled: Array<{ reviewId: string; symbol: string; outcome: unknown; replayed: boolean }> = [];
        const errors: Array<{ reviewId: string; symbol: string; code: string }> = [];
        let stillOpen = 0;
        let unavailable = 0;
        let scanned = 0;

        for (const review of pending.reviews) {
          if (labeled.length >= resultLimit) break;
          scanned++;
          if (review.assetClass !== 'STOCK' || !review.candidate || review.candidate.assetClass !== 'STOCK' ||
              review.governanceDisposition === 'INCOMPLETE') {
            unavailable++;
            continue;
          }
          let candles = candlesBySymbol.get(review.symbol);
          if (!candles) {
            try {
              const fetched = await options.marketData.fetchYahooData(review.symbol, '1d', '1y', 60);
              candles = selectClosedCandles(fetched, now());
              candlesBySymbol.set(review.symbol, candles);
            } catch {
              candles = [];
              candlesBySymbol.set(review.symbol, candles);
            }
          }
          if (candles.length === 0) {
            errors.push({ reviewId: review.reviewId, symbol: review.symbol, code: 'HISTORICAL_DATA_UNAVAILABLE' });
            unavailable++;
            continue;
          }
          const observedAt = now();
          const outcome = buildCommitteeStockCounterfactualOutcome({
            review,
            candles,
            observedAt,
          });
          if (!outcome) {
            stillOpen++;
            continue;
          }
          try {
            const saved = await journal.recordCommitteeReviewOutcome(uid, review.reviewId, outcome);
            if (saved.event.eventType !== 'COMMITTEE_REVIEW_OUTCOME_RECORDED') {
              throw new Error('Unexpected Committee journal event type.');
            }
            labeled.push({
              reviewId: review.reviewId,
              symbol: review.symbol,
              outcome: saved.event.outcome,
              replayed: saved.replayed,
            });
          } catch (error) {
            errors.push({
              reviewId: review.reviewId,
              symbol: review.symbol,
              code: error instanceof CommitteeReviewJournalError
                ? `JOURNAL_${error.status}`
                : 'OUTCOME_PERSISTENCE_FAILED',
            });
          }
        }

        res.status(200).json({
          schemaVersion: '1.0.0',
          readOnly: true,
          counterfactualOnly: true,
          brokerSideEffects: false,
          syntheticFillsCreated: false,
          outcomePersistence: 'APPEND_ONLY_HASH_CHAIN',
          policyVersion: 'X1_fixed_v1',
          dataSource: 'YAHOO_FINANCE_DAILY',
          journalIntegrity: pending.integrity,
          pendingTotal: pending.total,
          pendingScanned: scanned,
          page: { limit: pending.limit, offset: pending.offset, hasMore: pending.hasMore },
          labeled: labeled.length,
          stillOpen,
          unavailable,
          labeledReviews: labeled,
          errors,
          optionOutcomes: {
            status: 'NOT_COMPUTED',
            reason: 'OCC lifecycle or reconciled broker-fill evidence is required; underlying-price substitution is prohibited.',
          },
        });
      } catch (error) {
        if (error instanceof CommitteeReviewJournalError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        res.status(503).json({ error: 'Committee counterfactual outcome labeling is temporarily unavailable.' });
      }
    },
  );

  router.get(
    '/api/research/quant-validation/triple-barrier/committee-review-outcomes',
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Authorization');
      const journal = options.committeeReviewJournal;
      if (!journal || typeof journal.getCommitteeReviewOutcomes !== 'function' || !options.verifyToken) {
        res.status(503).json({ error: 'Committee counterfactual outcome listing is not configured.' });
        return;
      }
      const { token } = extractFirebaseIdToken(req);
      if (!token) {
        res.status(401).json({ error: 'Firebase authentication required.' });
        return;
      }
      let uid: string;
      try {
        uid = (await options.verifyToken(token)).uid;
      } catch (error) {
        if (error instanceof FirebaseAuthUnavailableError) {
          res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
        } else {
          res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
        }
        return;
      }
      if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for Committee counterfactual outcomes.' });
        return;
      }
      const parseInteger = (raw: unknown, fallback: number, max: number): number | null => {
        if (raw === undefined) return fallback;
        if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
      };
      const limit = parseInteger(req.query.limit, 50, 100);
      const offset = parseInteger(req.query.offset, 0, 100_000);
      if (limit === null || limit < 1 || offset === null) {
        res.status(400).json({ error: 'limit must be 1-100 and offset must be 0-100000.' });
        return;
      }
      try {
        const outcomes = await journal.getCommitteeReviewOutcomes(uid, { limit, offset });
        res.status(200).json({
          ...outcomes,
          readOnly: true,
          counterfactualOnly: true,
          brokerExecutionIncluded: false,
        });
      } catch (error) {
        if (error instanceof CommitteeReviewJournalError) {
          res.status(error.status).json({ error: error.message });
        } else {
          res.status(503).json({ error: 'Committee counterfactual outcomes are temporarily unavailable.' });
        }
      }
    },
  );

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
