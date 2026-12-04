import { Router, Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { AlpacaApiError, AlpacaService } from '../services/alpaca.ts';
import { createFirebaseAlpacaAuthMiddleware } from '../services/firebaseAuth.ts';
import type { FirebaseAuthOptions } from '../services/firebaseAuth.ts';
import { verifyExecutionLedgerChain, type createExecutionLedger } from '../services/executionLedger.ts';
import { buildPositionReconciliation } from '../services/positionReconciliation.ts';
import { getBotOrderBlockReason, getBotOptionCapabilityViolation } from '../services/tradingControl.ts';
import { ExecutionLedgerConflictError, ExecutionLedgerUnavailableError } from '../services/executionLedger.ts';
import { createOrderIntent, OrderIntentValidationError, type OrderIntentSource } from '../services/orderIntent.ts';
import { evaluateOptionShadowSnapshot, replayOptionShadowRun } from '../services/optionBotShadowReplay.ts';
import { classifyOptionLifecycleActivities } from '../services/optionLifecycleReconciliation.ts';
import { buildOptionLifecycleSettlementPreview } from '../services/optionLifecycleSettlementPreview.ts';
import { buildOptionLifecycleAudit } from '../services/optionLifecycleAudit.ts';
import { replayOptionShadowRunV2 } from '../services/optionBotShadowReplayV2.ts';
import { replayStockShadowRun } from '../services/stockBotShadowReplay.ts';
import { buildBotDecisionCaptureInputs } from '../services/botDecisionCapture.ts';
import { buildOperationalIncidentSummary } from '../services/operationalIncidentSummary.ts';
import { evaluatePaperProductionReleaseGate } from '../services/paperProductionReleaseGate.ts';
import { evaluatePaperRuntimeStatus } from '../services/paperRuntimeStatus.ts';
import { evaluatePortfolioRisk } from '../../src/utils/portfolioRiskEngine.ts';
import { compareHikyuuIndicators } from '../services/hikyuuIndicatorParity.ts';
import type { createFirestorePredictionJournal } from '../services/predictionJournalFirestore.ts';
type ExecutionLedger = ReturnType<typeof createExecutionLedger>;
type BotDecisionJournal = Pick<ReturnType<typeof createFirestorePredictionJournal>, 'recordBotDecision'>;
type StockBotShadowRunner = (ownerId: string, portfolio: any) => Promise<any>;
type OptionBotShadowRunner = (ownerId: string, portfolio: any) => Promise<any>;

function handleAlpacaError(res: Response, err: unknown) {
  if (err instanceof ExecutionLedgerUnavailableError) {
    return res.status(503).json({ error: err.message, mode: 'PAPER' });
  }
  if (err instanceof AlpacaApiError) {
    return res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      mode: 'PAPER',
    });
  }
  const message = err instanceof Error ? err.message : 'Alpaca Paper proxy request failed';
  return res.status(502).json({ error: message, mode: 'PAPER' });
}

export function createAlpacaRouter(
  alpaca: AlpacaService,
  authOptions: FirebaseAuthOptions,
  executionLedger?: ExecutionLedger,
  ledgerRequired = false,
  reconciliationWorker?: { getStatus: () => unknown },
  botExecutionEnabled = false,
  botKillSwitchEnabled = false,
  stockBotShadowRunner?: StockBotShadowRunner,
  optionBotShadowRunner?: OptionBotShadowRunner,
  botDecisionJournal?: BotDecisionJournal
): Router {
  const router = Router();
  router.use('/api/alpaca', createFirebaseAlpacaAuthMiddleware(authOptions));

  async function captureBotDecisions(
    ownerId: string,
    assetClass: 'STOCK' | 'OPTION',
    result: unknown,
    runId: string,
  ) {
    if (!botDecisionJournal) return { status: 'NOT_CONFIGURED' as const, attempted: 0, recorded: 0, replayed: 0 };
    const decisions = buildBotDecisionCaptureInputs(assetClass, result, runId);
    if (decisions.length === 0) return { status: 'NO_DECISIONS' as const, attempted: 0, recorded: 0, replayed: 0 };
    let recorded = 0;
    let replayed = 0;
    try {
      for (const decision of decisions) {
        const result = await botDecisionJournal.recordBotDecision(ownerId, decision);
        if (result.replayed) replayed++;
        else recorded++;
      }
      return {
        status: 'CAPTURED' as const,
        attempted: decisions.length,
        recorded,
        replayed,
      };
    } catch (error) {
      return {
        status: 'CAPTURE_FAILED' as const,
        attempted: decisions.length,
        recorded,
        replayed,
        error: error instanceof Error ? error.message.slice(0, 240) : 'BOT_DECISION_CAPTURE_FAILED',
      };
    }
  }

  router.get('/api/alpaca/research/hikyuu/bars', async (req: Request, res: Response) => {
    const symbol = typeof req.query.symbol === 'string' ? req.query.symbol : '';
    const start = typeof req.query.start === 'string' ? req.query.start : '';
    const end = typeof req.query.end === 'string' ? req.query.end : '';
    const rawLimit = req.query.limit === undefined ? 10000 : Number(req.query.limit);
    if (!symbol || !start || !end || !Number.isInteger(rawLimit)) {
      res.status(400).json({
        error: 'symbol, timezone-qualified start/end, and optional integer limit are required.',
        mode: 'PAPER',
        researchOnly: true,
      });
      return;
    }
    try {
      const result = await alpaca.getHistoricalEquityBars({ symbol, start, end, limit: rawLimit });
      res.json({ mode: 'PAPER', researchOnly: true, ...result });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.post('/api/alpaca/research/hikyuu/parity', async (req: Request, res: Response) => {
    const engineOutput = req.body?.engineOutput;
    const source = engineOutput && typeof engineOutput === 'object' && !Array.isArray(engineOutput)
      ? engineOutput.source
      : null;
    const barCount = engineOutput?.bars;
    const warmupBars = req.body?.warmupBars === undefined ? 35 : req.body.warmupBars;
    if (!engineOutput || typeof engineOutput !== 'object' || Array.isArray(engineOutput) ||
        typeof engineOutput.symbol !== 'string' ||
        !Number.isSafeInteger(barCount) || barCount < 2 || barCount > 5_000 ||
        !source || typeof source !== 'object' ||
        typeof source.start !== 'string' || typeof source.end !== 'string' ||
        !Number.isSafeInteger(warmupBars) || warmupBars < 0 || warmupBars >= barCount) {
      res.status(400).json({
        error: 'A complete Hikyuu engineOutput, source range, 2-5000 bars, and valid warm-up are required.',
        code: 'HIKYUU_PARITY_INVALID_REQUEST',
        mode: 'PAPER',
        researchOnly: true,
      });
      return;
    }

    try {
      // Re-fetch the original Alpaca range using the reported bar count as the
      // page limit. The parity service then verifies the canonical digest;
      // changed adjustments/feed/data cannot silently pass as the same run.
      const historical = await alpaca.getHistoricalEquityBars({
        symbol: engineOutput.symbol,
        start: source.start,
        end: source.end,
        limit: barCount,
      });
      if (!historical.complete || historical.bars.length !== barCount) {
        res.status(409).json({
          error: 'The original Alpaca daily-bar dataset is no longer available as a complete matching range.',
          code: 'HIKYUU_DATASET_CHANGED',
          mode: 'PAPER',
          researchOnly: true,
          fetchedBars: historical.bars.length,
          expectedBars: barCount,
          complete: historical.complete,
        });
        return;
      }

      const report = compareHikyuuIndicators({
        symbol: engineOutput.symbol,
        bars: historical.bars,
        engineOutput,
        warmupBars,
      });
      res.json({
        mode: 'PAPER',
        researchOnly: true,
        sourceVerified: true,
        alpacaDataFetchedAt: historical.fetchedAt,
        report,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'HIKYUU_PARITY_DATASET_DIGEST_MISMATCH') {
        res.status(409).json({
          error: 'The Alpaca data or source provenance has changed since Hikyuu calculated these indicators.',
          code: 'HIKYUU_DATASET_CHANGED',
          mode: 'PAPER',
          researchOnly: true,
        });
        return;
      }
      if (err instanceof Error && err.message.startsWith('HIKYUU_PARITY_')) {
        res.status(400).json({
          error: err.message,
          code: err.message,
          mode: 'PAPER',
          researchOnly: true,
        });
        return;
      }
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/status', async (req: Request, res: Response) => {
    try {
      const verify = req.query.verify === 'true';
      const status = await alpaca.getStatus(verify);
      res.json(status);
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/overview', async (req: Request, res: Response) => {
    try {
      const overview = await alpaca.getOverview();
      const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
      if (!overview.configured || overview.mode !== 'PAPER' || overview.paperViolation || !overview.account) {
        res.json({
          ...overview,
          optionLifecycleSettlementPreview: [],
          optionLifecycleSettlementPreviewIntegrityVerified: false,
          optionLifecycleSettlementPreviewHistoryComplete: false,
        });
        return;
      }
      if (!ownerId || !executionLedger ||
          typeof executionLedger.listAllOptionLifecycleActivities !== 'function' ||
          typeof executionLedger.listOptionLifecycleSyncRuns !== 'function') {
        res.json({
          ...overview,
          optionLifecycleSettlementPreview: [],
          optionLifecycleSettlementPreviewIntegrityVerified: false,
          optionLifecycleSettlementPreviewHistoryComplete: false,
        });
        return;
      }

      try {
        if (typeof executionLedger.recordOptionLifecycleActivities !== 'function') {
          throw new Error('Persistent OPTION lifecycle ingestion is unavailable.');
        }

        // Reuse the broker snapshot already fetched for /overview. This keeps
        // the UI poll from fetching Alpaca a second time and ensures the
        // immutable lifecycle ledger is populated before building a preview.
        let syncHistory = await executionLedger.listOptionLifecycleSyncRuns(ownerId, { limit: 1 });
        let latestSync = syncHistory.syncRuns[0] || null;
        const latestSyncAt = latestSync ? Date.parse(String(latestSync.fetchedAt || '')) : NaN;
        const currentHistoryComplete = overview.optionLifecycleHistoryComplete === true;
        const syncAgeMs = Number.isFinite(latestSyncAt)
          ? Date.parse(overview.fetchedAt) - latestSyncAt
          : Number.POSITIVE_INFINITY;
        const shouldRefreshLifecycleLedger = !latestSync ||
          !Number.isFinite(syncAgeMs) ||
          syncAgeMs < -60_000 ||
          syncAgeMs > 5 * 60_000 ||
          latestSync.historyComplete !== currentHistoryComplete;

        if (shouldRefreshLifecycleLedger) {
          await executionLedger.recordOptionLifecycleActivities({
            ownerId,
            activities: overview.optionLifecycleActivities || [],
            fetchedAt: overview.fetchedAt,
            historyComplete: currentHistoryComplete,
            historyError: overview.optionLifecycleHistoryError,
          });
          syncHistory = await executionLedger.listOptionLifecycleSyncRuns(ownerId, { limit: 1 });
          latestSync = syncHistory.syncRuns[0] || null;
        }

        const ledgerHistory = await executionLedger.listAllOptionLifecycleActivities(
          ownerId,
          { maxPages: 100, maxRecords: 50_000 },
        );
        const audit = buildOptionLifecycleAudit({
          ownerId,
          events: ledgerHistory.events as any[],
          syncManifest: latestSync as any,
          brokerPositions: (overview.positions || []).map((position: any) => ({
            symbol: position.symbol,
            qty: position.qty,
            side: position.side,
            asset_class: position.asset_class,
          })),
          asOf: new Date(overview.fetchedAt),
          historyTruncated: !ledgerHistory.complete,
          currentBrokerHistoryComplete: overview.optionLifecycleHistoryComplete === true,
          currentBrokerHistoryError: overview.optionLifecycleHistoryError,
        });
        const groups = classifyOptionLifecycleActivities(ledgerHistory.events as any[]);
        const settlementHistoryVerified = Boolean(
          ledgerHistory.complete &&
          latestSync?.historyComplete === true &&
          overview.optionLifecycleHistoryComplete === true &&
          audit.coverage.integrityVerified &&
          audit.coverage.reconciliationComplete
        );
        const settlementPreview = buildOptionLifecycleSettlementPreview({
          groups,
          orders: overview.orders || [],
          fills: overview.fills || [],
          lifecycleHistoryComplete: settlementHistoryVerified,
          orderHistoryComplete: overview.orderHistoryComplete === true,
          fillHistoryComplete: overview.fillHistoryComplete === true,
          brokerPositions: overview.positions || [],
          asOf: overview.fetchedAt,
        });
        res.json({
          ...overview,
          optionLifecycleSettlementPreview: settlementPreview,
          optionLifecycleSettlementPreviewIntegrityVerified: audit.coverage.integrityVerified,
          optionLifecycleSettlementPreviewHistoryComplete: settlementHistoryVerified,
        });
      } catch (settlementError) {
        res.json({
          ...overview,
          optionLifecycleSettlementPreview: [],
          optionLifecycleSettlementPreviewIntegrityVerified: false,
          optionLifecycleSettlementPreviewHistoryComplete: false,
          optionLifecycleSettlementPreviewError: settlementError instanceof Error
            ? settlementError.message
            : 'OPTION lifecycle audit is unavailable for journal settlement.',
        });
      }
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.post('/api/alpaca/option-lifecycle/sync', async (req: Request, res: Response) => {
    if (!executionLedger || typeof executionLedger.recordOptionLifecycleActivities !== 'function') {
      res.status(503).json({ error: 'Persistent option lifecycle event storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const overview = await alpaca.getOverview();
      if (!overview.configured || overview.mode !== 'PAPER' || overview.paperViolation) {
        res.status(503).json({ error: 'A verified Alpaca Paper account is required for lifecycle synchronization.', mode: 'PAPER' });
        return;
      }
      const sync = await executionLedger.recordOptionLifecycleActivities({
        ownerId,
        activities: overview.optionLifecycleActivities || [],
        fetchedAt: overview.fetchedAt,
        historyComplete: overview.optionLifecycleHistoryComplete === true,
        historyError: overview.optionLifecycleHistoryError,
      });
      res.json({ mode: 'PAPER', sync });
    } catch (err) {
      if (err instanceof ExecutionLedgerConflictError) {
        res.status(409).json({ error: err.message, code: 'OPTION_LIFECYCLE_IMMUTABLE_CONFLICT', mode: 'PAPER' });
        return;
      }
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/option-lifecycle/events', async (req: Request, res: Response) => {
    if (!executionLedger || typeof executionLedger.listOptionLifecycleActivities !== 'function') {
      res.status(503).json({ error: 'Persistent option lifecycle event storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    const rawLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) {
      res.status(400).json({ error: 'limit must be an integer between 1 and 500.', mode: 'PAPER' });
      return;
    }
    const pageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken : undefined;
    try {
      const result = await executionLedger.listOptionLifecycleActivities(ownerId, { limit: rawLimit, pageToken });
      res.json({ mode: 'PAPER', ...result });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/option-lifecycle/reconciliation', async (req: Request, res: Response) => {
    if (!executionLedger ||
        typeof executionLedger.listAllOptionLifecycleActivities !== 'function' ||
        typeof executionLedger.listOptionLifecycleSyncRuns !== 'function') {
      res.status(503).json({ error: 'Persistent option lifecycle history is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const [ledgerHistory, syncHistory, overview] = await Promise.all([
        executionLedger.listAllOptionLifecycleActivities(ownerId, { maxPages: 100, maxRecords: 50_000 }),
        executionLedger.listOptionLifecycleSyncRuns(ownerId, { limit: 1 }),
        alpaca.getOverview(),
      ]);
      if (!overview.configured || overview.mode !== 'PAPER' || overview.paperViolation || !overview.account) {
        res.status(503).json({
          error: 'A verified Alpaca Paper account snapshot is required for lifecycle reconciliation.',
          mode: 'PAPER',
        });
        return;
      }

      const latestSync = syncHistory.syncRuns[0] || null;
      const audit = buildOptionLifecycleAudit({
        ownerId,
        events: ledgerHistory.events as any[],
        syncManifest: latestSync as any,
        brokerPositions: (overview.positions || []).map((position: any) => ({
          symbol: position.symbol,
          qty: position.qty,
          side: position.side,
          asset_class: position.asset_class,
        })),
        asOf: new Date(overview.fetchedAt),
        historyTruncated: !ledgerHistory.complete,
        currentBrokerHistoryComplete: overview.optionLifecycleHistoryComplete === true,
        currentBrokerHistoryError: overview.optionLifecycleHistoryError,
      });

      const groups = classifyOptionLifecycleActivities(ledgerHistory.events as any[]);
      const settlementPreview = buildOptionLifecycleSettlementPreview({
        groups,
        orders: overview.orders,
        fills: overview.fills,
        lifecycleHistoryComplete: ledgerHistory.complete &&
          latestSync?.historyComplete === true && overview.optionLifecycleHistoryComplete === true,
        orderHistoryComplete: overview.orderHistoryComplete === true,
        fillHistoryComplete: overview.fillHistoryComplete === true,
      });
      const count = (classification: string) => groups.filter(group => group.classification === classification).length;
      const summary = {
        groups: groups.length,
        assignments: count('ASSIGNMENT_WITH_UNDERLYING_TRADE'),
        exercises: count('EXERCISE_WITH_UNDERLYING_TRADE'),
        pendingUnderlyingTrades: count('PENDING_UNDERLYING_TRADE'),
        expirationsWithoutDelivery: count('EXPIRED_WITHOUT_DELIVERY'),
        corporateActionReplacements: count('CORPORATE_ACTION_REPLACEMENT'),
        corporateActions: count('CORPORATE_ACTION'),
        cashSettlements: count('CASH_SETTLEMENT'),
        underlyingTradesWithoutOptionEvent: count('UNDERLYING_TRADE_ONLY'),
        unclassified: count('UNCLASSIFIED'),
        underlyingShareDelta: groups.reduce((sum, group) => sum + group.underlyingShareDelta, 0),
        cashDelta: groups.reduce((sum, group) => sum + group.cashDelta, 0),
        requiresFollowUp: groups.filter(group => group.requiresFollowUp).length,
        brokerLegsMatched: groups.filter(group => group.settlementEvidence.status === 'BROKER_LEGS_MATCHED').length,
        brokerLegsNeedingReview: groups.filter(group => group.settlementEvidence.status === 'REVIEW_REQUIRED').length,
        premiumTransfersPending: groups.filter(group =>
          group.settlementEvidence.premiumTransferStatus === 'NOT_COMPUTED_FIFO_OPTION_LOT_REQUIRED'
        ).length,
        settlementPreviewsReady: settlementPreview.filter(item => item.status === 'PREVIEW_READY').length,
        settlementPreviewsPending: settlementPreview.filter(item => item.status !== 'PREVIEW_READY').length,
        settlementPremiumCashDeltaPreview: settlementPreview.reduce(
          (sum, item) => sum + (item.premiumCashDelta ?? 0), 0,
        ),
      };

      res.json({
        mode: 'PAPER',
        audit,
        sourceHistoryComplete: latestSync?.historyComplete ?? null,
        sourceHistoryFetchedAt: latestSync?.fetchedAt ?? null,
        sourceHistoryError: latestSync?.historyError ?? null,
        ledgerHistoryComplete: ledgerHistory.complete,
        ledgerEventCount: ledgerHistory.events.length,
        nextPageToken: ledgerHistory.nextPageToken,
        summary,
        groups,
        settlementPreview,
        settlementPreviewReadOnly: true,
        accountingApplied: false,
        positionMutationPerformed: false,
      });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.post('/api/alpaca/bot/cycles/STOCK/shadow', async (req: Request, res: Response) => {
    if (!executionLedger || !stockBotShadowRunner) {
      res.status(503).json({ error: 'Server-side STOCK shadow strategy is not configured.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const stored = await executionLedger.getBotPortfolioState(ownerId, 'STOCK');
      const cycle = await stockBotShadowRunner(ownerId, stored.portfolio || {});
      if (cycle?.status === 'skipped' || cycle?.status === 'aborted') {
        res.status(409).json({ mode: 'PAPER', ownerId, cycle });
        return;
      }
      const result = cycle?.value?.result;
      if (!result || typeof result !== 'object' || Array.isArray(result) || !Number.isInteger(cycle?.fencingToken)) {
        throw new Error('STOCK shadow cycle returned an invalid result; no journal record was written.');
      }
      const replayInputs = result.replayInputs;
      const journalResult = { ...result };
      delete journalResult.replayInputs;
      const runId = randomUUID();
      const journal = await executionLedger.recordBotShadowRun({
        ownerId, botId: 'STOCK', runId,
        startedAt: String(result.startedAt || new Date().toISOString()),
        completedAt: String(result.completedAt || new Date().toISOString()),
        fencingToken: cycle.fencingToken,
        portfolioVersion: stored.version,
        result: journalResult,
        ...(replayInputs ? { inputSnapshot: replayInputs } : {}),
      });
      const predictionCapture = await captureBotDecisions(ownerId, 'STOCK', result, runId);
      const responseCycle = {
        ...cycle,
        value: { ...cycle.value, result: journalResult },
      };
      res.json({ mode: 'PAPER', ownerId, cycle: responseCycle, journal, predictionCapture });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.post('/api/alpaca/bot/cycles/OPTION/shadow', async (req: Request, res: Response) => {
    if (!executionLedger || !optionBotShadowRunner) {
      res.status(503).json({ error: 'Server-side OPTION shadow strategy is not configured.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const stored = await executionLedger.getBotPortfolioState(ownerId, 'OPTION');
      const cycle = await optionBotShadowRunner(ownerId, stored.portfolio || {});
      if (cycle?.status === 'skipped' || cycle?.status === 'aborted') {
        res.status(409).json({ mode: 'PAPER', ownerId, cycle });
        return;
      }
      const result = cycle?.value?.result;
      if (!result || typeof result !== 'object' || Array.isArray(result) || !Number.isInteger(cycle?.fencingToken)) {
        throw new Error('OPTION shadow cycle returned an invalid result; no journal record was written.');
      }
      const replayInputs = result.replayInputs;
      const journalResult = { ...result };
      delete journalResult.replayInputs;
      const runId = randomUUID();
      const journal = await executionLedger.recordBotShadowRun({
        ownerId, botId: 'OPTION', runId,
        startedAt: String(result.startedAt || new Date().toISOString()),
        completedAt: String(result.completedAt || new Date().toISOString()),
        fencingToken: cycle.fencingToken,
        portfolioVersion: stored.version,
        result: journalResult,
        ...(replayInputs ? { inputSnapshot: replayInputs } : {}),
      });
      const predictionCapture = await captureBotDecisions(ownerId, 'OPTION', result, runId);
      const responseCycle = {
        ...cycle,
        value: { ...cycle.value, result: journalResult },
      };
      res.json({ mode: 'PAPER', ownerId, cycle: responseCycle, journal, predictionCapture });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.post('/api/alpaca/bot/cycles/OPTION/parity', async (req: Request, res: Response) => {
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body as Record<string, unknown>
        : {};
      if (!body.snapshot || typeof body.startedAt !== 'string') {
        res.status(400).json({ error: 'A complete OPTION snapshot and startedAt timestamp are required.', mode: 'PAPER' });
        return;
      }
      const evaluation = await evaluateOptionShadowSnapshot(body.snapshot as any, body.startedAt);
      res.json({
        mode: 'PAPER',
        assetClass: 'OPTION',
        readOnly: true,
        brokerSideEffects: false,
        inputDigest: evaluation.inputDigest,
        resultDigest: evaluation.resultDigest,
        result: evaluation.result,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Shared OPTION snapshot evaluation failed.',
        mode: 'PAPER',
        assetClass: 'OPTION',
        readOnly: true,
        brokerSideEffects: false,
      });
    }
  });

  router.get('/api/alpaca/bot/cycles/:botId/shadow', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent shadow run journal is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    const botId = String(req.params.botId || '').toUpperCase();
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (botId !== 'STOCK' && botId !== 'OPTION') {
      res.status(400).json({ error: 'botId must be STOCK or OPTION.', mode: 'PAPER' });
      return;
    }
    try {
      const requestedLimit = Number(req.query.limit || 20);
      const runs = await executionLedger.listBotShadowRuns(ownerId, botId, requestedLimit);
      res.json({ mode: 'PAPER', botId, runs });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/bot/cycles/:botId/shadow/:runId/replay', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent shadow replay storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    const botId = String(req.params.botId || '').toUpperCase();
    const runId = String(req.params.runId || '');
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (botId !== 'STOCK' && botId !== 'OPTION') {
      res.status(400).json({ error: 'botId must be STOCK or OPTION.', mode: 'PAPER' });
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      res.status(400).json({ error: 'runId is invalid.', mode: 'PAPER' });
      return;
    }
    try {
      const replay = await executionLedger.getBotShadowReplayInputs(ownerId, botId, runId);
      if (!replay) {
        res.status(404).json({ error: 'Shadow replay snapshot was not found for this owner and run.', mode: 'PAPER' });
        return;
      }
      res.json({
        mode: 'PAPER',
        botId,
        runId,
        inputSnapshot: replay.inputSnapshot,
        integrity: {
          verified: true,
          snapshotDigest: (replay.record.replaySnapshot as any)?.digest || null,
          inputManifest: (replay.record.result as any)?.inputManifest || null,
        },
      });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/bot/cycles/:botId/shadow/:runId/replay/verify', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent shadow replay storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    const botId = String(req.params.botId || '').toUpperCase();
    const runId = String(req.params.runId || '');
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (botId !== 'STOCK' && botId !== 'OPTION') {
      res.status(400).json({ error: 'botId must be STOCK or OPTION.', mode: 'PAPER' });
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      res.status(400).json({ error: 'runId is invalid.', mode: 'PAPER' });
      return;
    }
    try {
      const replay = await executionLedger.getBotShadowReplayInputs(ownerId, botId, runId);
      if (!replay) {
        res.status(404).json({ error: 'Shadow replay snapshot was not found for this owner and run.', mode: 'PAPER' });
        return;
      }
      const supportedVersions = botId === 'OPTION'
        ? ['SERVER_OPTION_SHADOW_V2', 'SERVER_OPTION_SHADOW_V3']
        : ['SERVER_STOCK_SHADOW_V2', 'SERVER_STOCK_SHADOW_V3'];
      const recordedVersion = String(replay.inputSnapshot.strategyVersion || '');
      if (!supportedVersions.includes(recordedVersion)) {
        res.status(422).json({
          error: 'This historical shadow run uses an unsupported replay strategy version.',
          supportedVersions,
          recordedVersion,
          mode: 'PAPER',
        });
        return;
      }
      const verification = botId === 'OPTION'
        ? recordedVersion === 'SERVER_OPTION_SHADOW_V2'
          ? await replayOptionShadowRunV2(replay.record as any, replay.inputSnapshot as any)
          : await replayOptionShadowRun(replay.record as any, replay.inputSnapshot as any)
        : await replayStockShadowRun(replay.record as any, replay.inputSnapshot as any);
      res.status(verification.matched ? 200 : 409).json({
        mode: 'PAPER',
        botId,
        runId,
        status: verification.matched ? 'MATCH' : 'MISMATCH',
        matched: verification.matched,
        expectedResultDigest: verification.expectedResultDigest,
        replayResultDigest: verification.replayResultDigest,
        result: verification.result,
      });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/bot/portfolio/:botId', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent bot portfolio storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    const botId = String(req.params.botId || '').toUpperCase();
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (botId !== 'STOCK' && botId !== 'OPTION') {
      res.status(400).json({ error: 'botId must be STOCK or OPTION.', mode: 'PAPER' });
      return;
    }
    try {
      const state = await executionLedger.getBotPortfolioState(ownerId, botId);
      res.json({ mode: 'PAPER', state });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.put('/api/alpaca/bot/portfolio/:botId', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent bot portfolio storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    const botId = String(req.params.botId || '').toUpperCase();
    const body = req.body || {};
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (botId !== 'STOCK' && botId !== 'OPTION') {
      res.status(400).json({ error: 'botId must be STOCK or OPTION.', mode: 'PAPER' });
      return;
    }
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 0 ||
        !body.portfolio || typeof body.portfolio !== 'object' || Array.isArray(body.portfolio)) {
      res.status(400).json({ error: 'Portfolio update requires an integer expectedVersion and an object portfolio.', mode: 'PAPER' });
      return;
    }
    try {
      const state = await executionLedger.setBotPortfolioState({
        ownerId,
        botId,
        expectedVersion: body.expectedVersion,
        portfolio: body.portfolio,
      });
      res.json({ mode: 'PAPER', state });
    } catch (err) {
      if (err instanceof ExecutionLedgerConflictError) {
        res.status(409).json({ error: err.message, code: 'BOT_PORTFOLIO_VERSION_CONFLICT', mode: 'PAPER' });
        return;
      }
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/paper-runtime', async (req: Request, res: Response) => {
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const [rawStatus, ownerControl] = await Promise.all([
        alpaca.getStatus(true),
        executionLedger ? executionLedger.getTradingControl(ownerId) : Promise.resolve(null),
      ]);
      const status = rawStatus as {
        configured?: boolean;
        verified?: boolean;
        mode?: string;
        paperEndpoint?: string;
        paperViolation?: boolean;
        message?: string;
      };
      const runtime = evaluatePaperRuntimeStatus({
        brokerConfigured: status.configured === true,
        brokerVerified: status.verified === true,
        brokerMode: String(status.mode || 'UNKNOWN'),
        paperEndpoint: String(status.paperEndpoint || ''),
        paperViolation: status.paperViolation === true,
        executionMasterEnabled: botExecutionEnabled,
        globalKillSwitchEnabled: botKillSwitchEnabled,
        ownerControl,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ...runtime,
        assessedAt: new Date().toISOString(),
        brokerMessage: status.message,
        ledgerConfigured: Boolean(executionLedger),
        readOnly: true,
        brokerSideEffects: false,
      });
    } catch (error) {
      handleAlpacaError(res, error);
    }
  });

  router.get('/api/alpaca/trading-control', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent trading control storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    try {
      const state = await executionLedger.getTradingControl(ownerId);
      res.json({ mode: 'PAPER', state });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.put('/api/alpaca/trading-control', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent trading control storage is required.', mode: 'PAPER' });
      return;
    }
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    const body = req.body || {};
    if (typeof body.stockBotEnabled !== 'boolean' ||
        typeof body.optionBotEnabled !== 'boolean' ||
        typeof body.killSwitchEnabled !== 'boolean' ||
        !Number.isInteger(body.expectedVersion) || body.expectedVersion < 0) {
      res.status(400).json({ error: 'Trading control requires boolean bot states and an integer expectedVersion.', mode: 'PAPER' });
      return;
    }
    if ((body.stockBotEnabled || body.optionBotEnabled) && body.confirmArm !== 'ARM') {
      res.status(400).json({ error: 'Explicit confirmArm="ARM" is required to enable an autonomous bot.', mode: 'PAPER' });
      return;
    }
    try {
      const state = await executionLedger.setTradingControl(ownerId, {
        stockBotEnabled: body.stockBotEnabled,
        optionBotEnabled: body.optionBotEnabled,
        killSwitchEnabled: body.killSwitchEnabled,
        expectedVersion: body.expectedVersion,
      });
      res.json({ mode: 'PAPER', state });
    } catch (err) {
      if (err instanceof ExecutionLedgerConflictError) {
        res.status(409).json({ error: err.message, code: 'TRADING_CONTROL_VERSION_CONFLICT', mode: 'PAPER' });
        return;
      }
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/options/snapshots', async (req: Request, res: Response) => {
    try {
      const rawSymbols = String(req.query.symbols || '');
      const symbols = rawSymbols.split(',').map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
      if (symbols.length < 1 || symbols.length > 100) {
        res.status(400).json({ error: 'symbols must contain between 1 and 100 OCC option contracts.', mode: 'PAPER' });
        return;
      }
      const feed = req.query.feed === undefined ? 'opra' : String(req.query.feed);
      if (feed !== 'opra' && feed !== 'indicative') {
        res.status(400).json({ error: 'feed must be opra or indicative.', mode: 'PAPER' });
        return;
      }
      const result = await alpaca.getOptionSnapshots({ symbols, feed });
      res.json({ mode: 'PAPER', ...result });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/options/contracts', async (req: Request, res: Response) => {
    try {
      const underlying = String(req.query.underlying || 'SPY');
      const type = req.query.type === 'call' ? 'call' : 'put';
      const minDte = req.query.minDte ? Number(req.query.minDte) : undefined;
      const maxDte = req.query.maxDte ? Number(req.query.maxDte) : undefined;
      const maxStrike = req.query.maxStrike ? Number(req.query.maxStrike) : undefined;
      const minStrike = req.query.minStrike ? Number(req.query.minStrike) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : undefined;

      const contracts = await alpaca.getOptionContracts({
        underlying,
        type,
        minDte,
        maxDte,
        maxStrike,
        minStrike,
        limit,
      });

      res.json({
        mode: 'PAPER',
        underlying: underlying.trim().toUpperCase(),
        count: contracts.length,
        contracts,
      });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  const submitOrder = async (
    req: Request,
    res: Response,
    source: OrderIntentSource = 'MANUAL',
  ) => {
    let intent: ReturnType<typeof createOrderIntent> | null = null;
    try {
      if (!executionLedger) {
        res.status(503).json({
          error: ledgerRequired
            ? 'Persistent execution ledger is required but not configured.'
            : 'Persistent account-level risk serialization is required for every Alpaca order.',
          mode: 'PAPER',
        });
        return;
      }

      const brokerStatus = await alpaca.getStatus();
      if (!brokerStatus.configured) {
        res.status(503).json({
          error: brokerStatus.message || 'Alpaca Paper credentials are not configured.',
          mode: 'PAPER',
        });
        return;
      }

      const rawOrder = req.body || {};
      const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
      // The kill switch is a trading halt for every order source, not a
      // bot-only flag: manual submissions used to bypass it entirely.
      let ownerKillSwitch = false;
      try {
        ownerKillSwitch = (await executionLedger.getTradingControl(ownerId)).killSwitchEnabled === true;
      } catch {
        res.status(503).json({
          error: 'Trading control state is unavailable; order submission is disabled.',
          mode: 'PAPER',
        });
        return;
      }
      if (executionLedger) {
        intent = createOrderIntent({ ownerId, source, order: rawOrder });
        await executionLedger.append({
          eventType: 'ORDER_INTENT_CREATED',
          clientOrderId: intent.clientOrderId,
          symbol: intent.symbol,
          occurredAt: intent.createdAt,
          payload: {
            intentState: 'CREATED',
            intentId: intent.intentId,
            ownerId: intent.ownerId,
            source: intent.source,
            assetClass: intent.assetClass,
            side: intent.side,
            qty: intent.qty,
            type: intent.type,
            timeInForce: intent.timeInForce,
            limitPrice: intent.limitPrice,
            stopPrice: intent.stopPrice,
            orderClass: intent.orderClass,
            takeProfitLimitPrice: intent.takeProfitLimitPrice,
            stopLossStopPrice: intent.stopLossStopPrice,
            stopLossLimitPrice: intent.stopLossLimitPrice,
          },
        });
      }

      const lifecycle = intent && executionLedger ? {
        // Resolved inside the service, once the order is known to add or reduce risk.
        tradingHalt: {
          source,
          globalKillSwitch: botKillSwitchEnabled,
          ownerKillSwitch,
        },
        onAcquireAccountRiskLease: async (accountId: string) => {
          const lease = await executionLedger.acquireAccountRiskLease({
            accountId,
            clientOrderId: intent!.clientOrderId,
            leaseMs: 120_000,
          });
          return lease ? { fencingToken: lease.fencingToken } : null;
        },
        onVerifyAccountRiskLease: (accountId: string, fencingToken: number) =>
          executionLedger.isAccountRiskLeaseValid({
            accountId,
            clientOrderId: intent!.clientOrderId,
            fencingToken,
          }),
        onReleaseAccountRiskLease: (accountId: string, fencingToken: number) =>
          executionLedger.releaseAccountRiskLease({
            accountId,
            clientOrderId: intent!.clientOrderId,
            fencingToken,
          }),
        onListAccountRiskReservations: (accountId: string) =>
          executionLedger.listAccountRiskReservations(accountId),
        onReserveAccountRiskReservation: (reservation: any) =>
          executionLedger.reserveAccountRiskReservation({
            ...reservation,
            source: intent!.source,
          }),
        onSetAccountRiskReservationStatus: (input: any) =>
          executionLedger.setAccountRiskReservationStatus(input),
        onRemoveAccountRiskReservation: (input: any) =>
          executionLedger.removeAccountRiskReservationUnderLease(input),
        onRiskApproved: () => executionLedger.append({
          eventType: 'ORDER_RISK_APPROVED',
          clientOrderId: intent!.clientOrderId,
          symbol: intent!.symbol,
          occurredAt: new Date().toISOString(),
          payload: { intentState: 'RISK_APPROVED', intentId: intent!.intentId, source: intent!.source },
        }),
        onSubmissionPending: () => executionLedger.append({
          eventType: 'ORDER_SUBMISSION_PENDING',
          clientOrderId: intent!.clientOrderId,
          symbol: intent!.symbol,
          occurredAt: new Date().toISOString(),
          payload: { intentState: 'SUBMISSION_PENDING', intentId: intent!.intentId, source: intent!.source },
        }),
      } : undefined;

      const result = await alpaca.submitOrder(rawOrder, lifecycle);
      if (executionLedger && intent) {
        const returnedClientOrderId = String(result.order?.client_order_id || '');
        if (returnedClientOrderId !== intent.clientOrderId) {
          await executionLedger.append({
            eventType: 'ORDER_SUBMISSION_UNKNOWN',
            clientOrderId: intent.clientOrderId,
            symbol: intent.symbol,
            occurredAt: new Date().toISOString(),
            payload: {
              intentState: 'UNKNOWN',
              intentId: intent.intentId,
              source: intent.source,
              error: 'Broker response client_order_id did not match the persisted order intent; manual reconciliation is required.',
            },
          });
          res.status(502).json({
            error: 'Broker order identity mismatch. Submission is recorded as UNKNOWN and requires reconciliation.',
            mode: 'PAPER',
            clientOrderId: intent.clientOrderId,
          });
          return;
        }
      }
      if (executionLedger && intent) {
        try {
          const order = result.order;
          await executionLedger.append({
            eventType: result.idempotentReplay ? 'ORDER_REPLAYED' : 'ORDER_SUBMITTED',
            clientOrderId: intent.clientOrderId,
            brokerOrderId: String(order.id),
            symbol: String(order.symbol || intent.symbol).toUpperCase(),
            occurredAt: String(order.submitted_at || new Date().toISOString()),
            payload: {
              intentState: 'SUBMITTED',
              intentId: intent.intentId,
              source: intent.source,
              status: String(order.status || 'accepted'),
              side: String(order.side || intent.side),
              qty: Number(order.qty ?? intent.qty),
              type: String(order.type || intent.type),
            },
          });
        } catch {
          res.status(503).json({
            error: 'Order state is known to Alpaca but persistent intent recording failed. Retry with the same client_order_id.',
            mode: 'PAPER',
            brokerOrderId: result.order.id,
            clientOrderId: result.order.client_order_id || intent.clientOrderId,
          });
          return;
        }
      }
      res.json(result);
    } catch (err) {
      if (err instanceof OrderIntentValidationError) {
        res.status(400).json({ error: err.message, mode: 'PAPER' });
        return;
      }
      if (err instanceof ExecutionLedgerConflictError) {
        res.status(409).json({ error: err.message, code: 'ORDER_INTENT_STATE_CONFLICT', mode: 'PAPER' });
        return;
      }
      if (err instanceof ExecutionLedgerUnavailableError) {
        handleAlpacaError(res, err);
        return;
      }
      if (intent && executionLedger) {
        const isDefinitiveRejection = err instanceof AlpacaApiError && err.status >= 400 && err.status < 500;
        try {
          await executionLedger.append({
            eventType: isDefinitiveRejection ? 'ORDER_REJECTED' : 'ORDER_SUBMISSION_UNKNOWN',
            clientOrderId: intent.clientOrderId,
            symbol: intent.symbol,
            occurredAt: new Date().toISOString(),
            payload: {
              intentState: isDefinitiveRejection ? 'REJECTED' : 'UNKNOWN',
              intentId: intent.intentId,
              source: intent.source,
              error: err instanceof Error ? err.message.slice(0, 500) : 'Unknown submission failure',
            },
          });
        } catch (ledgerError) {
          handleAlpacaError(res, ledgerError);
          return;
        }
      }
      handleAlpacaError(res, err);
    }
  };

  // Manual order entry remains separate. Autonomous bots must use the gated route below.
  router.post('/api/alpaca/orders', (req: Request, res: Response) => submitOrder(req, res, 'MANUAL'));

  router.post('/api/alpaca/bot/orders', async (req: Request, res: Response) => {
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent trading control storage is required for bot orders.', mode: 'PAPER' });
      return;
    }
    let ownerControl;
    try {
      ownerControl = await executionLedger.getTradingControl(ownerId);
    } catch {
      res.status(503).json({ error: 'Trading control state is unavailable; autonomous orders are disabled.', mode: 'PAPER' });
      return;
    }
    const symbol = String(req.body?.symbol || '').toUpperCase();
    const orderClass = String(req.body?.order_class || '').trim().toLowerCase();
    const rawLegs = Array.isArray(req.body?.legs) ? req.body.legs : undefined;
    const isMlegOptionOrder =
      orderClass === 'mleg' &&
      Array.isArray(rawLegs) &&
      rawLegs.some((leg: any) => /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(String(leg?.symbol || '').toUpperCase()));
    const isOptionOrder = isMlegOptionOrder || /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);
    const ownerArmed = isOptionOrder ? ownerControl.optionBotEnabled : ownerControl.stockBotEnabled;
    const blockReason = getBotOrderBlockReason({
      enabled: botExecutionEnabled && ownerArmed,
      killSwitchEnabled: botKillSwitchEnabled || ownerControl.killSwitchEnabled,
    });
    if (blockReason === 'KILL_SWITCH') {
      res.status(423).json({ error: 'Autonomous trading is blocked by the server kill switch.', code: blockReason, mode: 'PAPER' });
      return;
    }
    if (blockReason === 'NOT_ARMED') {
      res.status(423).json({ error: 'Autonomous trading is not armed on the server. Bot orders are disabled.', code: blockReason, mode: 'PAPER' });
      return;
    }
    const optionViolation = getBotOptionCapabilityViolation({
      symbol: String(req.body?.symbol || ''),
      side: String(req.body?.side || ''),
      orderClass: orderClass || undefined,
      legs: rawLegs,
    });
    if (optionViolation) {
      res.status(403).json({
        error: 'The autonomous options bot supports long calls/puts, cash-secured short puts, and defined-risk vertical credit spreads (Bull Put / Bear Call Spread); naked short calls remain blocked.',
        code: optionViolation,
        mode: 'PAPER',
      });
      return;
    }
    await submitOrder(req, res, isOptionOrder ? 'OPTION_BOT' : 'STOCK_BOT');
  });

  router.get('/api/alpaca/reconciliation/alerts', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const status = req.query.status === 'RESOLVED' ? 'RESOLVED' :
        req.query.status === 'ACTIVE' ? 'ACTIVE' : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        res.status(400).json({ error: 'limit must be an integer from 1 to 200.', mode: 'PAPER' });
        return;
      }
      const alerts = await executionLedger.listOperationalAlerts({ status, limit });
      res.json({
        mode: 'PAPER',
        count: alerts.length,
        activeCount: alerts.filter(alert => alert.status === 'ACTIVE').length,
        alerts,
        readOnly: true,
      });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Operational alerts are unavailable.',
        mode: 'PAPER',
      });
    }
  });

  router.post('/api/alpaca/reconciliation/integrity-audit', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    const maxOrders = req.body?.maxOrders === undefined ? 5000 : Number(req.body.maxOrders);
    if (!Number.isSafeInteger(maxOrders) || maxOrders < 1 || maxOrders > 10000) {
      res.status(400).json({ error: 'maxOrders must be an integer from 1 to 10000.', mode: 'PAPER' });
      return;
    }
    const startedAt = new Date().toISOString();
    const auditId = 'integrity-' + randomUUID();
    const counts = { VALID: 0, INVALID: 0, UNVERIFIABLE: 0, MISSING_LEDGER: 0, INDEX_MISMATCH: 0 };
    const evidence: Array<Record<string, string | number | boolean>> = [];
    let scanned = 0;
    let pageToken = '';
    const seenPageTokens = new Set<string>();
    let coverageComplete = true;
    try {
      while (scanned < maxOrders) {
        const page = await executionLedger.listTrackedOrdersPage({
          limit: Math.min(500, maxOrders - scanned),
          pageToken: pageToken || undefined,
        });
        for (let offset = 0; offset < page.orders.length; offset += 3) {
          const batch = page.orders.slice(offset, offset + 3);
          const results = await Promise.all(batch.map(async order => {
            try {
              if (!order.clientOrderId || !order.symbol) {
                return { clientOrderId: String(order.clientOrderId || ''), symbol: String(order.symbol || ''), classification: 'UNVERIFIABLE', eventCount: 0 };
              }
              const events = await executionLedger.readEvents(order.clientOrderId);
              if (createHash('sha256').update(order.clientOrderId).digest('hex') !== order.indexKey ||
                  events.some(event => event.clientOrderId !== order.clientOrderId) ||
                  events.some(event => String(event.symbol || '').toUpperCase() !== String(order.symbol || '').toUpperCase())) {
                return { clientOrderId: order.clientOrderId, symbol: order.symbol, classification: 'INDEX_MISMATCH', eventCount: events.length };
              }
              if (events.length === 0) {
                return { clientOrderId: order.clientOrderId, symbol: order.symbol, classification: 'MISSING_LEDGER', eventCount: 0 };
              }
              const verification = verifyExecutionLedgerChain(events);
              return {
                clientOrderId: order.clientOrderId, symbol: order.symbol,
                classification: verification.valid ? 'VALID' : 'INVALID',
                eventCount: events.length,
                ...(verification.brokenAtSequence != null ? { brokenAtSequence: verification.brokenAtSequence } : {}),
                headHash: verification.headHash,
              };
            } catch {
              return { clientOrderId: order.clientOrderId, symbol: order.symbol, classification: 'UNVERIFIABLE', eventCount: 0 };
            }
          }));
          for (const result of results) {
            scanned++;
            counts[result.classification as keyof typeof counts]++;
            if (result.classification !== 'VALID' && evidence.length < 250) evidence.push(result);
          }
        }
        pageToken = page.nextPageToken;
        if (!pageToken) break;
        if (seenPageTokens.has(pageToken)) throw new Error('Firestore returned a repeated order-index page token; audit stopped fail-closed.');
        seenPageTokens.add(pageToken);
      }
      if (pageToken) coverageComplete = false;
      const completedAt = new Date().toISOString();
      const exceptions = counts.INVALID + counts.UNVERIFIABLE + counts.MISSING_LEDGER + counts.INDEX_MISMATCH;
      const report = {
        auditId, runType: 'ACCOUNT_INTEGRITY_AUDIT', startedAt, completedAt,
        status: coverageComplete ? 'completed' : 'partial',
        integrityStatus: exceptions === 0 ? 'CLEAN' : 'FINDINGS',
        coverageComplete, coverageScope: 'INDEXED_ORDERS_ONLY',
        maxOrders, scanned, counts, exceptionCount: exceptions,
        evidence, evidenceTruncated: exceptions > evidence.length, readOnly: true,
      };
      await executionLedger.recordIntegrityAudit(report);
      res.json({ mode: 'PAPER', ...report });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Account integrity audit could not be completed.',
        mode: 'PAPER', auditId, scanned, partialResultNotPersisted: true,
      });
    }
  });

  router.post('/api/alpaca/reconciliation/coverage-audit', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    const maxOrders = req.body?.maxOrders === undefined ? 5000 : Number(req.body.maxOrders);
    if (!Number.isSafeInteger(maxOrders) || maxOrders < 1 || maxOrders > 10000) {
      res.status(400).json({ error: 'maxOrders must be an integer from 1 to 10000.', mode: 'PAPER' });
      return;
    }
    const auditId = 'coverage-' + randomUUID();
    const startedAt = new Date().toISOString();
    try {
      const broker = await alpaca.getOrderHistorySnapshot();
      let indexScanned = 0;
      let pageToken = '';
      const seenTokens = new Set<string>();
      const indexIds = new Map<string, { symbol: string; indexKey: string }>();
      let indexComplete = true;
      while (indexScanned < maxOrders) {
        const page = await executionLedger.listTrackedOrdersPage({
          limit: Math.min(500, maxOrders - indexScanned),
          pageToken: pageToken || undefined,
        });
        for (const order of page.orders) {
          indexScanned++;
          if (order.clientOrderId) indexIds.set(order.clientOrderId, { symbol: String(order.symbol || '').toUpperCase(), indexKey: order.indexKey });
        }
        pageToken = page.nextPageToken;
        if (!pageToken) break;
        if (seenTokens.has(pageToken)) throw new Error('Firestore returned a repeated order-index page token; coverage audit stopped fail-closed.');
        seenTokens.add(pageToken);
      }
      if (pageToken) indexComplete = false;

      const brokerIds = new Map<string, { symbol: string; brokerOrderId: string }>();
      let brokerMissingClientOrderId = 0;
      for (const order of broker.orders) {
        const clientOrderId = String(order?.client_order_id || '');
        if (!clientOrderId) { brokerMissingClientOrderId++; continue; }
        brokerIds.set(clientOrderId, {
          symbol: String(order?.symbol || '').toUpperCase(),
          brokerOrderId: String(order?.id || ''),
        });
      }

      const brokerMissingFromIndex: Array<Record<string, string>> = [];
      const indexMissingFromBroker: Array<Record<string, string>> = [];
      const symbolMismatches: Array<Record<string, string>> = [];
      for (const [clientOrderId, order] of brokerIds) {
        const indexed = indexIds.get(clientOrderId);
        if (!indexed) {
          if (brokerMissingFromIndex.length < 250) brokerMissingFromIndex.push({
            clientOrderId, brokerOrderId: order.brokerOrderId, symbol: order.symbol,
          });
        } else if (indexed.symbol !== order.symbol && symbolMismatches.length < 250) {
          symbolMismatches.push({ clientOrderId, brokerSymbol: order.symbol, indexSymbol: indexed.symbol });
        }
      }
      for (const [clientOrderId, order] of indexIds) {
        if (!brokerIds.has(clientOrderId) && indexMissingFromBroker.length < 250) {
          indexMissingFromBroker.push({ clientOrderId, symbol: order.symbol });
        }
      }

      const brokerMissingCount = [...brokerIds.keys()].filter(id => !indexIds.has(id)).length;
      const indexMissingCount = [...indexIds.keys()].filter(id => !brokerIds.has(id)).length;
      const mismatchCount = [...brokerIds.keys()].filter(id => {
        const indexed = indexIds.get(id);
        return indexed && indexed.symbol !== brokerIds.get(id)!.symbol;
      }).length;
      const coverageComplete = broker.complete && indexComplete;
      const completedAt = new Date().toISOString();
      const findings = brokerMissingCount + indexMissingCount + mismatchCount + brokerMissingClientOrderId;
      const report = {
        auditId, runType: 'BROKER_INDEX_COVERAGE_AUDIT', startedAt, completedAt,
        status: coverageComplete ? 'completed' : 'partial',
        coverageComplete,
        coverageScope: 'ALPACA_PAPER_ORDER_HISTORY_VS_FIRESTORE_ORDER_INDEX',
        brokerHistoryComplete: broker.complete,
        indexComplete,
        brokerOrderCount: broker.orders.length,
        brokerOrdersWithClientOrderId: brokerIds.size,
        brokerMissingClientOrderId,
        indexOrderCount: indexScanned,
        matchedOrderCount: [...brokerIds.keys()].filter(id => indexIds.has(id)).length,
        brokerMissingFromIndexCount: brokerMissingCount,
        indexMissingFromBrokerCount: indexMissingCount,
        symbolMismatchCount: mismatchCount,
        findingsCount: findings,
        evidence: { brokerMissingFromIndex, indexMissingFromBroker, symbolMismatches },
        evidenceLimitPerCategory: 250,
        evidenceTruncated: brokerMissingCount > brokerMissingFromIndex.length ||
          indexMissingCount > indexMissingFromBroker.length || mismatchCount > symbolMismatches.length,
        readOnly: true,
      };
      await executionLedger.recordCoverageAudit(report);
      res.json({ mode: 'PAPER', ...report });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Broker/index coverage audit could not be completed.',
        mode: 'PAPER', auditId, partialResultNotPersisted: true,
      });
    }
  });

  router.get('/api/alpaca/reconciliation/coverage-audits', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: 'limit must be an integer from 1 to 100.', mode: 'PAPER' });
      return;
    }
    try {
      const audits = await executionLedger.listCoverageAudits({ limit });
      res.json({ mode: 'PAPER', count: audits.length, audits, readOnly: true });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Broker/index coverage audit history is unavailable.',
        mode: 'PAPER',
      });
    }
  });

  router.get('/api/alpaca/reconciliation/integrity-audits', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: 'limit must be an integer from 1 to 100.', mode: 'PAPER' });
      return;
    }
    try {
      const audits = await executionLedger.listIntegrityAudits({ limit });
      res.json({ mode: 'PAPER', count: audits.length, audits, readOnly: true });
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : 'Integrity audit history is unavailable.', mode: 'PAPER' });
    }
  });

  router.get('/api/alpaca/reconciliation/runs', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        res.status(400).json({ error: 'limit must be an integer from 1 to 100.', mode: 'PAPER' });
        return;
      }
      const runs = await executionLedger.listReconciliationRuns({ limit });
      res.json({ mode: 'PAPER', count: runs.length, runs, readOnly: true });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Reconciliation run history is unavailable.',
        mode: 'PAPER',
      });
    }
  });

  router.get('/api/alpaca/paper-release-gate', async (req: Request, res: Response) => {
    const ownerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
    if (!ownerId) {
      res.status(401).json({ error: 'Verified Alpaca owner identity is missing.', mode: 'PAPER' });
      return;
    }
    let overview: any = null;
    let overviewError: string | null = null;
    try {
      overview = await alpaca.getOverview();
    } catch (error) {
      overviewError = error instanceof Error ? error.message.slice(0, 240) : 'PAPER_OVERVIEW_UNAVAILABLE';
    }

    let ownerControl: any = null;
    let activeAlerts: Record<string, any>[] = [];
    let latestIntegrityAudit: Record<string, any> | null = null;
    let latestCoverageAudit: Record<string, any> | null = null;
    let latestReconciliationRun: Record<string, any> | null = null;
    let workerHistoryAvailable = false;
    if (executionLedger) {
      try {
        const [control, alerts, integrity, coverage, runs] = await Promise.all([
          executionLedger.getTradingControl(ownerId),
          executionLedger.listOperationalAlerts({ status: 'ACTIVE', limit: 200 }),
          executionLedger.listIntegrityAudits({ limit: 1 }),
          executionLedger.listCoverageAudits({ limit: 1 }),
          executionLedger.listReconciliationRuns({ limit: 1 }),
        ]);
        ownerControl = control;
        activeAlerts = alerts;
        latestIntegrityAudit = integrity[0] || null;
        latestCoverageAudit = coverage[0] || null;
        latestReconciliationRun = runs[0] || null;
        workerHistoryAvailable = true;
      } catch {
        workerHistoryAvailable = false;
      }
    }

    let risk: ReturnType<typeof evaluatePortfolioRisk> | null = null;
    if (overview?.account && overview.fetchedAt) {
      try {
        risk = evaluatePortfolioRisk({
          account: overview.account,
          positions: [
            ...(Array.isArray(overview.equityPositions) ? overview.equityPositions : []),
            ...(Array.isArray(overview.optionPositions) ? overview.optionPositions : []),
          ],
          openOrders: Array.isArray(overview.orders) ? overview.orders : [],
          equityHistory: Array.isArray(overview.portfolioHistory) ? overview.portfolioHistory : [],
          fetchedAt: String(overview.fetchedAt),
          now: new Date(),
        });
      } catch {
        risk = null;
      }
    }

    const workerStatus: Record<string, any> = reconciliationWorker?.getStatus() || {};
    const latestProcessRun = workerStatus.lastRun || null;
    const processRunAt = Date.parse(String(latestProcessRun?.completedAt || latestProcessRun?.startedAt || ''));
    const persistedRunAt = Date.parse(String(latestReconciliationRun?.completedAt || latestReconciliationRun?.startedAt || ''));
    const useProcessRun = Boolean(latestProcessRun) &&
      (!latestReconciliationRun || !Number.isFinite(persistedRunAt) ||
        (Number.isFinite(processRunAt) && processRunAt >= persistedRunAt));
    const latestWorkerRun = useProcessRun ? latestProcessRun : latestReconciliationRun;

    const report = evaluatePaperProductionReleaseGate({
      broker: {
        configured: overview?.configured === true,
        mode: String(overview?.mode || 'UNKNOWN'),
        paperViolation: overview?.paperViolation === true,
        fetchedAt: typeof overview?.fetchedAt === 'string' ? overview.fetchedAt : undefined,
        accountAvailable: Boolean(overview?.account),
        orderHistoryComplete: overview?.orderHistoryComplete === true,
        portfolioHistoryComplete: overview?.portfolioHistoryComplete === true,
        fillHistoryComplete: overview?.fillHistoryComplete === true,
        optionLifecycleHistoryComplete: overview?.optionLifecycleHistoryComplete === true,
      },
      deployment: { botExecutionEnabled, killSwitchEnabled: botKillSwitchEnabled },
      ownerControl,
      risk: risk ? {
        allowNewEntries: risk.allowNewEntries,
        status: risk.status,
        reasons: risk.reasons,
        evaluatedAt: risk.evaluatedAt,
      } : null,
      ledger: {
        configured: Boolean(executionLedger),
        latestIntegrityAudit,
        latestCoverageAudit,
        latestReconciliationRun,
      },
      operations: {
        activeAlerts,
        workerConfigured: Boolean(reconciliationWorker),
        workerRunning: workerStatus.running === true,
        workerHistoryAvailable,
        latestWorkerRun,
      },
      paperSmokeTest: null,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...report,
      mode: 'PAPER',
      brokerOverviewAvailable: Boolean(overview),
      brokerOverviewError: overviewError,
      readOnly: true,
    });
  });

  router.get('/api/alpaca/reconciliation/incidents', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    const limit = req.query.limit === undefined ? 200 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'limit must be an integer from 1 to 200.', mode: 'PAPER' });
      return;
    }
    try {
      const [alerts, persistedRuns] = await Promise.all([
        executionLedger.listOperationalAlerts({ limit }),
        executionLedger.listReconciliationRuns({ limit: 1 }).catch(() => []),
      ]);
      const workerStatus = reconciliationWorker?.getStatus() || { running: false, unavailable: true };
      const report = buildOperationalIncidentSummary({
        alerts,
        worker: workerStatus,
        latestPersistedRun: persistedRuns[0] || null,
      });
      res.json({
        ...report,
        alertCount: alerts.length,
        readOnly: true,
      });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Operational incident summary is unavailable.',
        mode: 'PAPER',
        readOnly: true,
      });
    }
  });

  router.get('/api/alpaca/reconciliation/worker-status', async (_req: Request, res: Response) => {
    const processStatus: Record<string, any> = reconciliationWorker?.getStatus() || { running: false, unavailable: true };
    let persistedRun: Record<string, any> | null = null;
    let historyAvailable = Boolean(executionLedger);
    let historyError: string | null = null;
    if (executionLedger) {
      try {
        const runs = await executionLedger.listReconciliationRuns({ limit: 1 });
        persistedRun = runs[0] || null;
      } catch (error) {
        historyAvailable = false;
        historyError = error instanceof Error ? error.message.slice(0, 240) : 'PERSISTED_WORKER_HISTORY_UNAVAILABLE';
      }
    }
    const processLastRun = processStatus.lastRun || null;
    const processRunAt = Date.parse(String(processLastRun?.completedAt || processLastRun?.startedAt || ''));
    const persistedRunAt = Date.parse(String(persistedRun?.completedAt || persistedRun?.startedAt || ''));
    const useProcessRun = Boolean(processLastRun) &&
      (!persistedRun || !Number.isFinite(persistedRunAt) ||
        (Number.isFinite(processRunAt) && processRunAt >= persistedRunAt));
    res.json({
      mode: 'PAPER',
      ledgerConfigured: Boolean(executionLedger),
      historyAvailable,
      historyError,
      worker: {
        ...processStatus,
        lastRun: useProcessRun ? processLastRun : persistedRun,
        lastPersistedRun: persistedRun,
        lastRunSource: useProcessRun ? 'PROCESS_MEMORY' : persistedRun ? 'PERSISTED_LEDGER' : 'NONE',
      },
      readOnly: true,
    });
  });

  router.get('/api/alpaca/reconciliation/positions', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const snapshot = await alpaca.getPositionSnapshot();
      const tracked = await executionLedger.listTrackedOrders();
      const ledgerOrders: Array<{ clientOrderId: string; events: any[] }> = [];
      for (let offset = 0; offset < tracked.length; offset += 3) {
        const batch = tracked.slice(offset, offset + 3);
        const results = await Promise.all(batch.map(async order => ({
          clientOrderId: order.clientOrderId,
          events: await executionLedger.readEvents(order.clientOrderId),
        })));
        for (const result of results) {
          const verification = verifyExecutionLedgerChain(result.events);
          if (!verification.valid) {
            await executionLedger.upsertOperationalAlert({
              alertId: 'ledger-chain-' + createHash('sha256').update(result.clientOrderId).digest('hex').slice(0, 48),
              type: 'LEDGER_CHAIN_INVALID',
              severity: 'CRITICAL',
              title: 'Execution ledger integrity failure',
              message: 'A per-order SHA-256 event chain failed verification; position reconciliation was stopped.',
              source: 'POSITION_RECONCILIATION',
              evidence: { clientOrderId: result.clientOrderId, brokenAtSequence: verification.brokenAtSequence ?? 0 },
            }).catch(() => undefined);
            res.status(409).json({
              error: 'An execution ledger hash chain is invalid; position reconciliation was not classified.',
              mode: 'PAPER',
              clientOrderId: result.clientOrderId,
              verification,
            });
            return;
          }
          ledgerOrders.push(result);
        }
      }
      let optionLifecycleEvidence: Parameters<typeof buildPositionReconciliation>[0]['optionLifecycle'];
      const lifecycleOwnerId = (req as Request & { alpacaUid?: string }).alpacaUid || '';
      if (lifecycleOwnerId &&
          typeof executionLedger.listAllOptionLifecycleActivities === 'function' &&
          typeof executionLedger.listOptionLifecycleSyncRuns === 'function') {
        const [lifecycleHistory, syncHistory] = await Promise.all([
          executionLedger.listAllOptionLifecycleActivities(lifecycleOwnerId, { maxPages: 100, maxRecords: 50_000 }),
          executionLedger.listOptionLifecycleSyncRuns(lifecycleOwnerId, { limit: 1 }),
        ]);
        const latestSync = syncHistory.syncRuns[0] || null;
        optionLifecycleEvidence = {
          events: lifecycleHistory.events as any[],
          sourceHistoryComplete: latestSync?.historyComplete === true,
          ledgerHistoryComplete: lifecycleHistory.complete,
          fetchedAt: latestSync?.fetchedAt ? String(latestSync.fetchedAt) : null,
          asOf: String(snapshot.fetchedAt || ''),
        };
      }

      const reconciliation = buildPositionReconciliation({
        brokerPositions: snapshot.positions.map((position: any) => ({
          symbol: String(position?.symbol || ''),
          qty: position?.qty,
          side: position?.side,
          asset_class: position?.asset_class,
        })),
        orders: ledgerOrders,
        ...(optionLifecycleEvidence ? { optionLifecycle: optionLifecycleEvidence } : {}),
      });
      const completedAt = new Date().toISOString();
      const positionNonMatched = reconciliation.summary.unattributedOrExternalActivity +
        reconciliation.summary.unexplainedVariance;
      const nonMatched = positionNonMatched + (reconciliation.optionLifecycle.requiresFollowUp ? 1 : 0);
      const currentPositionAlertIds = new Set<string>();
      for (const row of reconciliation.rows) {
        const alertId = 'position-' + createHash('sha256').update(row.symbol).digest('hex').slice(0, 48);
        currentPositionAlertIds.add(alertId);
        if ([
          'LEDGER_NET_EQUALS_BROKER',
          'LIFECYCLE_NET_EQUALS_BROKER',
          'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER',
        ].includes(row.classification)) {
          await executionLedger.resolveOperationalAlert(alertId, 'Position quantity now matches verified application fills and/or option-lifecycle underlying-share activity.');
        } else {
          const unexplained = row.classification === 'UNEXPLAINED_VARIANCE';
          await executionLedger.upsertOperationalAlert({
            alertId,
            type: unexplained ? 'POSITION_QUANTITY_VARIANCE' : 'UNATTRIBUTED_POSITION',
            severity: unexplained ? 'WARNING' : 'INFO',
            title: unexplained ? 'Position quantity variance detected' : 'Position has no application fill provenance',
            message: unexplained
              ? 'Broker quantity differs from net application-ledger fills. External activity or missing provenance may explain the difference.'
              : 'Broker reports a position with no matching application-ledger fill history.',
            source: 'POSITION_RECONCILIATION',
            evidence: {
              symbol: row.symbol,
              brokerQty: row.brokerQty,
              ledgerNetFillQty: row.ledgerNetFillQty,
              unexplainedQty: row.unexplainedQty,
              classification: row.classification,
              snapshotAt: snapshot.fetchedAt,
            },
          });
        }
      }
      const lifecycleAlertId = 'option-lifecycle-accounting-follow-up';
      if (reconciliation.optionLifecycle.requiresFollowUp) {
        await executionLedger.upsertOperationalAlert({
          alertId: lifecycleAlertId,
          type: 'OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP',
          severity: 'WARNING',
          title: 'Option lifecycle accounting requires follow-up',
          message: 'Underlying OPTRD share movements are included only when the lifecycle evidence is complete and fresh. Option contract closure, adjusted deliverables, cash settlement and realized P&L are not posted by this position reconciliation.',
          source: 'POSITION_RECONCILIATION',
          evidence: reconciliation.optionLifecycle as unknown as Record<string, string | number | boolean | null>,
        });
      } else {
        await executionLedger.resolveOperationalAlert(
          lifecycleAlertId,
          'No unresolved or incomplete option lifecycle evidence remains in the current position snapshot.'
        );
      }
      const activeAlerts = await executionLedger.listOperationalAlerts({ status: 'ACTIVE', limit: 200 });
      for (const alert of activeAlerts) {
        if (alert.source === 'POSITION_RECONCILIATION' &&
            ['POSITION_QUANTITY_VARIANCE', 'UNATTRIBUTED_POSITION'].includes(String(alert.type)) &&
            !currentPositionAlertIds.has(String(alert.alertId))) {
          await executionLedger.resolveOperationalAlert(
            String(alert.alertId),
            'The symbol is no longer present in the current broker/ledger comparison.'
          );
        }
      }
      await executionLedger.resolveOperationalAlert(
        'position-reconciliation-unavailable',
        'A new position reconciliation completed successfully.'
      );
      const runId = 'positions-' + randomUUID();
      await executionLedger.recordReconciliationRun({
        runId,
        runType: 'POSITION_SNAPSHOT',
        startedAt: snapshot.fetchedAt,
        completedAt,
        status: nonMatched === 0 ? 'completed' : 'partial',
        scanned: snapshot.positions.length,
        reconciled: reconciliation.summary.matchedPositionProvenance,
        skippedTerminal: 0,
        failed: nonMatched,
        errorCount: nonMatched,
        errors: [
          ...reconciliation.rows
            .filter(row => ![
              'LEDGER_NET_EQUALS_BROKER',
              'LIFECYCLE_NET_EQUALS_BROKER',
              'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER',
            ].includes(row.classification))
            .slice(0, 100)
            .map(row => ({ clientOrderId: row.symbol, error: row.classification })),
          ...(reconciliation.optionLifecycle.requiresFollowUp
            ? [{ clientOrderId: '__option_lifecycle__', error: 'OPTION_LIFECYCLE_FOLLOW_UP_REQUIRED' }]
            : []),
        ],
        summary: reconciliation.summary,
        rows: reconciliation.rows.slice(0, 500).map(row => ({
          symbol: row.symbol,
          assetClass: row.assetClass,
          brokerQty: row.brokerQty,
          ledgerNetFillQty: row.ledgerNetFillQty,
          lifecycleNetQty: row.lifecycleNetQty,
          reconciledNetQty: row.reconciledNetQty,
          unexplainedQty: row.unexplainedQty,
          appFillCount: row.appFillCount,
          lifecycleActivityCount: row.lifecycleActivityCount,
          lifecycleCashDelta: row.lifecycleCashDelta,
          classification: row.classification,
        })),
      });
      res.json({
        mode: 'PAPER',
        fetchedAt: snapshot.fetchedAt,
        brokerPositionCount: snapshot.positions.length,
        ledgerOrderCount: ledgerOrders.length,
        reconciliation,
        optionLifecycle: reconciliation.optionLifecycle,
        runId,
        readOnly: true,
      });
    } catch (error) {
      if (executionLedger) {
        await executionLedger.upsertOperationalAlert({
          alertId: 'position-reconciliation-unavailable',
          type: 'POSITION_RECONCILIATION_UNAVAILABLE',
          severity: 'CRITICAL',
          title: 'Position reconciliation unavailable',
          message: error instanceof Error ? error.message : 'Position reconciliation could not be completed.',
          source: 'POSITION_RECONCILIATION',
        }).catch(() => undefined);
      }
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Position reconciliation could not be completed.',
        mode: 'PAPER',
        conclusive: false,
      });
    }
  });

  router.post('/api/alpaca/reconciliation/backfill-index', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const requestedLimit = req.body?.maxEvents === undefined ? 500_000 : Number(req.body.maxEvents);
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 1_000_000) {
        res.status(400).json({ error: 'maxEvents must be an integer between 1 and 1000000.', mode: 'PAPER' });
        return;
      }
      const result = await executionLedger.backfillTrackedOrderIndex({ maxEvents: requestedLimit });
      res.json({ mode: 'PAPER', ...result });
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.get('/api/alpaca/reconciliation/status', (_req: Request, res: Response) => {
    if (!reconciliationWorker) {
      res.status(503).json({ error: 'Automated reconciliation worker is not configured.', mode: 'PAPER' });
      return;
    }
    res.json({ mode: 'PAPER', ...reconciliationWorker.getStatus() as object });
  });

  router.get('/api/alpaca/orders/:clientOrderId/ledger', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const events = await executionLedger.readEvents(req.params.clientOrderId);
      res.json({ mode: 'PAPER', clientOrderId: req.params.clientOrderId, events, verification: verifyExecutionLedgerChain(events) });
    } catch {
      res.status(503).json({ error: 'Persistent execution ledger is temporarily unavailable.', mode: 'PAPER' });
    }
  });

  router.post('/api/alpaca/orders/:clientOrderId/reconcile', async (req: Request, res: Response) => {
    if (!executionLedger) {
      res.status(503).json({ error: 'Persistent execution ledger is not configured.', mode: 'PAPER' });
      return;
    }
    try {
      const clientOrderId = String(req.params.clientOrderId || '');
      const snapshot = await alpaca.getExecutionSnapshot(clientOrderId);
      if (!snapshot.order) {
        res.status(404).json({ error: 'Order was not found by client_order_id at Alpaca.', mode: 'PAPER' });
        return;
      }
      if (!snapshot.fillHistoryComplete) {
        res.status(503).json({
          error: 'Alpaca fill activity history is incomplete; reconciliation was not committed.',
          mode: 'PAPER',
          brokerOrderId: snapshot.order.id,
        });
        return;
      }

      const order = snapshot.order;
      const brokerOrderId = String(order.id);
      const symbol = String(order.symbol || '').toUpperCase();
      const brokerFilledQty = Number(order.filled_qty || 0);
      const activityFilledQty = snapshot.fills.reduce((sum, fill) => sum + Number(fill?.qty || 0), 0);
      if (!Number.isFinite(brokerFilledQty) || brokerFilledQty < 0 ||
          Math.abs(activityFilledQty - brokerFilledQty) > 0.000001) {
        res.status(503).json({
          error: 'Broker order filled_qty does not match the complete fill-activity quantity; reconciliation was not committed.',
          mode: 'PAPER',
          brokerOrderId,
          brokerFilledQty,
          activityFilledQty,
        });
        return;
      }
      let fillsRecorded = 0;
      for (const fill of snapshot.fills) {
        const activityId = String(fill?.id || '');
        const qty = Number(fill?.qty);
        const price = Number(fill?.price);
        const occurredAt = String(fill?.transaction_time || '');
        if (!activityId || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0 || !occurredAt) {
          throw new Error('Alpaca returned an invalid fill activity; reconciliation stopped.');
        }
        await executionLedger.append({
          eventType: 'FILL_RECORDED',
          clientOrderId,
          brokerOrderId,
          symbol,
          occurredAt,
          payload: {
            activityId,
            side: String(fill.side || order.side || ''),
            qty,
            price,
          },
        });
        fillsRecorded++;
      }

      const status = String(order.status || 'unknown').toLowerCase();
      const eventType = status === 'canceled' || status === 'cancelled'
        ? 'ORDER_CANCELED' as const
        : status === 'rejected' ? 'ORDER_REJECTED' as const : 'RECONCILIATION' as const;
      const stateEvent = await executionLedger.append({
        eventType,
        clientOrderId,
        brokerOrderId,
        symbol,
        occurredAt: String(order.updated_at || order.filled_at || order.canceled_at || order.submitted_at || new Date().toISOString()),
        payload: {
          status,
          qty: Number(order.qty || 0),
          filledQty: Number(order.filled_qty || 0),
          filledAvgPrice: order.filled_avg_price == null ? null : Number(order.filled_avg_price),
        },
      });
      const events = await executionLedger.readEvents(clientOrderId);
      const verification = verifyExecutionLedgerChain(events);
      if (!verification.valid) {
        res.status(409).json({ error: 'Execution ledger hash-chain verification failed after reconciliation.', mode: 'PAPER', verification });
        return;
      }
      res.json({
        mode: 'PAPER',
        clientOrderId,
        brokerOrderId,
        brokerStatus: status,
        brokerFilledQty: Number(order.filled_qty || 0),
        brokerFillActivityCount: snapshot.fills.length,
        fillsRecorded,
        stateEventSequence: stateEvent.sequence,
        verification,
      });
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : 'Broker reconciliation failed.',
        mode: 'PAPER',
      });
    }
  });

  router.delete('/api/alpaca/positions/:symbol', async (req: Request, res: Response) => {
    try {
      const qty = req.query.qty ? Number(req.query.qty) : undefined;
      const percentage = req.query.percentage ? Number(req.query.percentage) : undefined;
      const cancel_orders =
        req.query.cancel_orders === 'true'
          ? true
          : req.query.cancel_orders === 'false'
          ? false
          : undefined;
      const result = await alpaca.closePosition(req.params.symbol, { qty, percentage, cancel_orders });
      res.json(result);
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  router.delete('/api/alpaca/orders/:orderId', async (req: Request, res: Response) => {
    try {
      const result = await alpaca.cancelOrder(req.params.orderId);
      res.json(result);
    } catch (err) {
      handleAlpacaError(res, err);
    }
  });

  return router;
}
