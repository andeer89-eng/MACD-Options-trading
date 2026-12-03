import 'dotenv/config';
import express, { Express } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import firebaseConfig from './firebase-applet-config.json' with { type: 'json' };
import {
  createMarketDataService,
  MarketDataServiceOptions,
} from './server/services/marketData.ts';
import { createAlpacaService, FetchLike } from './server/services/alpaca.ts';
import { createMarketRouter } from './server/routes/market.ts';
import { createOptimizerRouter } from './server/routes/optimizer.ts';
import { createHealthRouter } from './server/routes/health.ts';
import { createPythonRouter } from './server/routes/python.ts';
import { createStreamRouter, createStreamStats, type StreamRejectionEvent } from './server/routes/stream.ts';
import { createAlpacaRouter } from './server/routes/alpaca.ts';
import { createWatchlistTriggerRouter } from './server/routes/watchlist.ts';
import { createWatchlistEvaluationRouter } from './server/routes/watchlistEvaluation.ts';
import { createPredictionCalibrationRouter } from './server/routes/predictionCalibration.ts';
import { createCommitteeRouter, type CommitteeAdapters } from './server/routes/committee.ts';
import { createExecutionLedger } from './server/services/executionLedger.ts';
import { createLocalExecutionLedger } from './server/services/localExecutionLedger.ts';
import { createExecutionReconciliationWorker } from './server/services/executionReconciliationWorker.ts';
import { createStockBotShadowStrategy } from './server/services/stockBotShadowStrategy.ts';
import { createOptionBotShadowStrategy } from './server/services/optionBotShadowStrategy.ts';
import { createTradingOrchestrator } from './server/services/tradingOrchestrator.ts';
import { createRateLimiter } from './server/services/rateLimit.ts';
import { createSecurityHeaders } from './server/services/securityHeaders.ts';
import { resolveTrustProxySetting } from './server/services/clientAddress.ts';
import { createFirestorePredictionJournal } from './server/services/predictionJournalFirestore.ts';
import { createFirestoreCommitteeReviewJournal } from './server/services/committeeReviewJournal.ts';
import { createFirebaseIdTokenVerifier } from './server/services/firebaseAuth.ts';
import { createAlpacaIexUnderlyingSpotProvider, createOpraSnapshotsRouter } from './server/routes/opraSnapshots.ts';
import { createQuantValidationRouter } from './server/routes/quantValidation.ts';
import {
  createFirestoreOpraSnapshotStore,
  createInMemoryOpraSnapshotStore,
  createOpraForwardSnapshotRecorder,
  type OpraSnapshotStore,
} from './server/services/opraSnapshotRecorder.ts';
import { createOpraPaperSnapshotWorker } from './server/services/opraPaperSnapshotWorker.ts';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const isProduction = process.env.NODE_ENV === 'production';

type PredictionJournalAdapter = Pick<ReturnType<typeof createFirestorePredictionJournal>,
  'getCalibrationSnapshot' | 'getPendingPredictions' | 'getBotDecisions' |
  'recordPrediction' | 'recordBotPrediction' | 'recordBotDecision' | 'labelOutcome' |
  'recordCommitteeJudgeDecision'> &
  Partial<Pick<ReturnType<typeof createFirestorePredictionJournal>,
    'getBotDecisionOutcomes' | 'getPendingBotDecisionOutcomes' | 'labelBotDecisionOutcome' |
    'getPendingCommitteeJudgeOutcomes' | 'labelCommitteeJudgeOutcome' | 'skipCommitteeJudgeDecisionOutcome' |
    'getCommitteeJudgeOutcomeSkips' | 'recordCommitteeJudgeLabelAttempt'>>;

export interface CreateAppOptions extends MarketDataServiceOptions {
  attachFrontend?: boolean;
  /** Express `trust proxy` value; falls back to the TRUST_PROXY env var. */
  trustProxyOverride?: string | number | boolean;
  /** Forces the production branches (headers, ledger default, static SPA) regardless of NODE_ENV. */
  productionOverride?: boolean;
  streamPulseIntervalMs?: number;
  streamMaxConcurrentConnectionsOverride?: number;
  streamMaxConcurrentConnectionsPerClientOverride?: number;
  /** Sink for `/api/stream` capacity rejections; defaults to a JSON line on console.warn. */
  streamLogOverride?: (event: StreamRejectionEvent) => void;
  alpacaFetchOverride?: FetchLike;
  alpacaEnvOverride?: Record<string, string | undefined>;
  firebaseProjectIdOverride?: string;
  alpacaAllowedUidsOverride?: string[];
  alpacaBotExecutionEnabledOverride?: boolean;
  alpacaTradingKillSwitchOverride?: boolean;
  firebaseAuthFetchOverride?: typeof fetch;
  executionLedgerRequiredOverride?: boolean;
  reconciliationIntervalMs?: number;
  reconciliationLeaseMs?: number;
  watchlistTriggerWorkerTokenOverride?: string;
  watchlistEvaluationWorkerTokenOverride?: string;
  watchlistEvaluationMaxMarketDataAgeMsOverride?: number;
  firebaseServiceAccountJsonOverride?: string;
  executionLedgerOverride?: ReturnType<typeof createExecutionLedger>;
  predictionJournalOverride?: PredictionJournalAdapter;
  stockBotShadowStrategyOverride?: { evaluate: (portfolio: any, options?: { signal?: AbortSignal }) => Promise<any> };
  optionBotShadowStrategyOverride?: { evaluate: (portfolio: any, options?: { signal?: AbortSignal }) => Promise<any> };
  committeeApiKeyOverride?: string;
  committeeAdaptersFactoryOverride?: () => CommitteeAdapters;
  committeeReviewJournalOverride?: ReturnType<typeof createFirestoreCommitteeReviewJournal>;
  committeeVerifyTokenOverride?: (token: string) => Promise<{ uid: string }>;
  opraSnapshotStoreOverride?: OpraSnapshotStore;
}

export async function createApp(options: CreateAppOptions = {}): Promise<{
  app: Express;
  startBackgroundWorkers: () => void;
  /** Ends every open SSE stream so a shutdown is not held open by clients. */
  closeStreams: () => void;
}> {
  const app = express();
  const production = options.productionOverride ?? isProduction;
  app.disable('x-powered-by');
  // Without this, every caller behind a reverse proxy shares the proxy socket address and
  // therefore one rate-limit bucket. `true` is downgraded to a single hop on purpose.
  app.set('trust proxy', resolveTrustProxySetting(options.trustProxyOverride ?? process.env.TRUST_PROXY));
  app.use(createSecurityHeaders({ production }));

  // Public endpoints that trigger full-universe scans or backtest simulations.
  // Keyed per normalized client address with a short window: enough to stop a single
  // caller from saturating the upstream feeds, loose enough for normal desk usage.
  // Mounted before the JSON parser so a rejected request never buffers its body.
  app.use('/api/scan', createRateLimiter({ windowMs: 60_000, max: 8 }));
  app.use(
    ['/api/backtest', '/api/luxalgo/pinets-run', '/api/optimize-strategy'],
    createRateLimiter({ windowMs: 60_000, max: 20 })
  );
  // The SSE stream holds a response open, so it is limited by connection attempts per
  // minute; the router itself caps how many streams may stay open at once.
  app.use('/api/stream', createRateLimiter({ windowMs: 60_000, max: 10 }));
  app.use(express.json({ limit: '2mb' }));

  const marketData = createMarketDataService({
    fetchYahooDataOverride: options.fetchYahooDataOverride,
    fetchSECFilingsOverride: options.fetchSECFilingsOverride,
    fetchSECCompanyFactsOverride: options.fetchSECCompanyFactsOverride,
    fetchCboeRawChainOverride: options.fetchCboeRawChainOverride,
  });
  const alpaca = createAlpacaService({
    fetchImpl: options.alpacaFetchOverride,
    env: options.alpacaEnvOverride,
  });

  const streamStats = createStreamStats();

  app.use(createMarketRouter(marketData));
  app.use(createOptimizerRouter(marketData, alpaca));
  app.use(createHealthRouter(marketData, { streamStats }));
  app.use(createPythonRouter());
  const streamRouter = createStreamRouter(marketData, {
    pulseIntervalMs: options.streamPulseIntervalMs,
    maxConcurrentConnections: options.streamMaxConcurrentConnectionsOverride,
    maxConcurrentConnectionsPerClient: options.streamMaxConcurrentConnectionsPerClientOverride,
    stats: streamStats,
    log: options.streamLogOverride,
  });
  app.use(streamRouter);
  const allowedAlpacaUids = options.alpacaAllowedUidsOverride ??
    (process.env.ALPACA_ALLOWED_UIDS || '').split(',').map((uid) => uid.trim()).filter(Boolean);
  const firebaseProjectId = options.firebaseProjectIdOverride || process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId;
  const serviceAccountJson = options.firebaseServiceAccountJsonOverride ?? process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const executionLedgerRequired = options.executionLedgerRequiredOverride ??
    (process.env.EXECUTION_LEDGER_REQUIRED === 'true' || (production && process.env.EXECUTION_LEDGER_REQUIRED !== 'false'));
  const runningUnderTestHarness = Boolean(
    options.productionOverride ||
    options.alpacaEnvOverride ||
    options.firebaseAuthFetchOverride ||
    process.env.NODE_ENV === 'test',
  );
  const executionLedger = options.executionLedgerOverride ?? (serviceAccountJson
    ? createExecutionLedger({
        projectId: firebaseProjectId,
        databaseId: firebaseConfig.firestoreDatabaseId,
        serviceAccountJson,
      })
    : (!executionLedgerRequired
        ? createLocalExecutionLedger({
            persistencePath: runningUnderTestHarness ? null : undefined,
          })
        : undefined));
  const configuredInterval = Number(process.env.EXECUTION_RECONCILIATION_INTERVAL_MS);
  const configuredLease = Number(process.env.EXECUTION_RECONCILIATION_LEASE_MS);
  const reconciliationWorker = executionLedger
    ? createExecutionReconciliationWorker({
        alpaca,
        ledger: executionLedger,
        intervalMs: options.reconciliationIntervalMs ??
          (Number.isFinite(configuredInterval) && configuredInterval >= 30_000 ? configuredInterval : 60_000),
        concurrency: 3,
        leaseMs: options.reconciliationLeaseMs ??
          (Number.isFinite(configuredLease) && configuredLease >= 120_000 ? configuredLease : undefined),
      })
    : undefined;

  const predictionJournal = options.predictionJournalOverride ?? (serviceAccountJson
    ? createFirestorePredictionJournal({
        projectId: firebaseProjectId,
        databaseId: firebaseConfig.firestoreDatabaseId,
        serviceAccountJson,
        fetchImpl: options.firebaseAuthFetchOverride,
      })
    : undefined);

  const committeeReviewJournal = options.committeeReviewJournalOverride ?? (serviceAccountJson
    ? createFirestoreCommitteeReviewJournal({
        projectId: firebaseProjectId,
        databaseId: firebaseConfig.firestoreDatabaseId,
        serviceAccountJson,
        fetchImpl: options.firebaseAuthFetchOverride,
      })
    : undefined);
  const verifyFirebaseToken = options.committeeVerifyTokenOverride ?? createFirebaseIdTokenVerifier({
    projectId: firebaseProjectId,
    fetchImpl: options.firebaseAuthFetchOverride,
  });


  app.use(createCommitteeRouter({
    marketData,
    alpaca,
    apiKeyOverride: options.committeeApiKeyOverride,
    adaptersFactoryOverride: options.committeeAdaptersFactoryOverride,
    reviewJournal: committeeReviewJournal,
    journal: predictionJournal,
    verifyToken: verifyFirebaseToken,
  }));

  const opraSnapshotStore: OpraSnapshotStore = options.opraSnapshotStoreOverride ?? (serviceAccountJson
    ? createFirestoreOpraSnapshotStore({
        projectId: firebaseProjectId,
        databaseId: firebaseConfig.firestoreDatabaseId,
        serviceAccountJson,
        fetchImpl: options.firebaseAuthFetchOverride,
      })
    : createInMemoryOpraSnapshotStore());

  const opraSnapshotRecorder = createOpraForwardSnapshotRecorder({
    store: opraSnapshotStore,
    getUnderlyingSpot: createAlpacaIexUnderlyingSpotProvider(alpaca),
    getOptionContracts: (params) => alpaca.getOptionContracts(params),
    getOptionSnapshots: (params) => alpaca.getOptionSnapshots(params),
  });
  const opraPaperSnapshotWorker = createOpraPaperSnapshotWorker({
    // Historical capture is enabled only when durable Firestore persistence and
    // the Alpaca Paper adapter are configured. The adapter rejects live trading.
    isPaperConfigured: () => Boolean(serviceAccountJson) && alpaca.getConfig().configured,
    store: opraSnapshotStore,
    recordSession: (params) => opraSnapshotRecorder.recordSession(params),
    onError: (error) => console.warn('[OPRA Paper Snapshot Worker]', error),
  });

  app.use(createOpraSnapshotsRouter({
    alpaca,
    marketData,
    store: opraSnapshotStore,
    worker: opraPaperSnapshotWorker,
  }));

  app.use(createQuantValidationRouter({
    opraSnapshotStore,
    marketData,
    alpaca,
    committeeReviewJournal,
    verifyToken: verifyFirebaseToken,
  }));

  app.use(createPredictionCalibrationRouter({
    projectId: firebaseProjectId,
    databaseId: firebaseConfig.firestoreDatabaseId,
    serviceAccountJson,
    fetchImpl: options.firebaseAuthFetchOverride,
    journal: predictionJournal,
    marketData,
  }));

  app.use(createWatchlistTriggerRouter({
    projectId: firebaseProjectId,
    databaseId: firebaseConfig.firestoreDatabaseId,
    serviceAccountJson,
    workerToken: options.watchlistTriggerWorkerTokenOverride ?? process.env.WATCHLIST_TRIGGER_WORKER_TOKEN,
  }));

  app.use(createWatchlistEvaluationRouter({
    marketData,
    projectId: firebaseProjectId,
    databaseId: firebaseConfig.firestoreDatabaseId,
    serviceAccountJson,
    workerToken: options.watchlistEvaluationWorkerTokenOverride ?? process.env.WATCHLIST_EVALUATION_WORKER_TOKEN,
    maxMarketDataAgeMs: options.watchlistEvaluationMaxMarketDataAgeMsOverride,
  }));

  const initialAlpacaStatus = await alpaca.getStatus();
  const botExecutionEnabled = options.alpacaBotExecutionEnabledOverride ?? (
    process.env.ALPACA_BOT_EXECUTION_ENABLED === 'true' ||
    (process.env.ALPACA_BOT_EXECUTION_ENABLED !== 'false' && initialAlpacaStatus.configured)
  );
  const botKillSwitchEnabled = options.alpacaTradingKillSwitchOverride ??
    process.env.ALPACA_TRADING_KILL_SWITCH === 'true';

  const stockBotShadowStrategy = options.stockBotShadowStrategyOverride ?? createStockBotShadowStrategy({
    getOverview: () => alpaca.getOverview(),
    fetchCandles: (symbol) => marketData.fetchYahooData(symbol, '1d', '6mo', 30),
    getMarketHealth: () => marketData.fetchMarketHealthReport(false),
  });
  const optionBotShadowStrategy = options.optionBotShadowStrategyOverride ?? createOptionBotShadowStrategy({
    getOverview: () => alpaca.getOverview(),
    getUnderlyingCandles: (symbol) => marketData.fetchYahooData(symbol, '1d', '6mo', 5),
    getOptionContracts: (params) => alpaca.getOptionContracts(params),
    getOptionSnapshots: (params) => alpaca.getOptionSnapshots(params),
    getMarketHealth: () => marketData.fetchMarketHealthReport(false),
  });
  const optionBotShadowOrchestrator = executionLedger
    ? createTradingOrchestrator({ leaseStore: executionLedger })
    : undefined;
  const runOptionBotShadowCycle = optionBotShadowOrchestrator
    ? (ownerId: string, portfolio: any) => optionBotShadowOrchestrator.runCycle({
        ownerId,
        botId: 'OPTION',
        // Shadow mode is read-only and never submits broker orders; it does not require trading arming.
        isArmed: async () => true,
        execute: async ({ signal, assertLease, verifyLease, fencingToken }) => {
          assertLease();
          const result = await optionBotShadowStrategy.evaluate(portfolio, { signal });
          await verifyLease();
          return { result, fencingToken };
        },
      })
    : undefined;

  const stockBotShadowOrchestrator = executionLedger
    ? createTradingOrchestrator({ leaseStore: executionLedger })
    : undefined;
  const runStockBotShadowCycle = stockBotShadowOrchestrator
    ? (ownerId: string, portfolio: any) => stockBotShadowOrchestrator.runCycle({
        ownerId,
        botId: 'STOCK',
        // Shadow mode is read-only and never submits broker orders; it does not require trading arming.
        isArmed: async () => true,
        execute: async ({ signal, assertLease, verifyLease, fencingToken }) => {
          assertLease();
          const result = await stockBotShadowStrategy.evaluate(portfolio, { signal });
          await verifyLease();
          return { result, fencingToken };
        },
      })
    : undefined;

  app.use(createAlpacaRouter(alpaca, {
    projectId: firebaseProjectId,
    allowedUids: allowedAlpacaUids,
    fetchImpl: options.firebaseAuthFetchOverride,
  }, executionLedger, executionLedgerRequired, reconciliationWorker, botExecutionEnabled, botKillSwitchEnabled, runStockBotShadowCycle, runOptionBotShadowCycle, predictionJournal));

  // Ensure unmatched /api/* routes and API parse errors always return JSON, never Vite SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });
  app.use(
    '/api',
    (
      err: any,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(err?.status || 500).json({ error: err?.message || 'Internal API error' });
    }
  );

  if (options.attachFrontend) {
    if (!production) {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  return {
    app,
    startBackgroundWorkers: () => {
      reconciliationWorker?.start();
      opraPaperSnapshotWorker.start();
    },
    closeStreams: () => {
      opraPaperSnapshotWorker.stop();
      streamRouter.closeAllStreams();
    },
  };
}

export interface GracefulShutdownOptions {
  /** `close` stops accepting connections and calls back once they are all done. */
  server: { close: (callback: () => void) => unknown; closeAllConnections?: () => void };
  /** Ends the open SSE responses, which never finish on their own. */
  closeStreams: () => void;
  /** How long in-flight requests get before the remaining sockets are dropped. */
  graceMs?: number;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

/**
 * Builds the SIGTERM/SIGINT handler. `server.close()` alone waits for every connection,
 * and an SSE response stays open until someone ends it, so a deploy with one browser tab
 * open would hang until the platform kills the process. Ending the streams first lets
 * `close()` finish and makes the clients reconnect right away.
 */
export function createGracefulShutdown(options: GracefulShutdownOptions) {
  const graceMs = options.graceMs ?? 10_000;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? ((message: string) => console.log(message));
  let shuttingDown = false;

  return (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[Trullas Scanner Server] ${signal} received; ending streams and draining requests.`);

    options.closeStreams();
    const force = setTimeout(() => {
      log('[Trullas Scanner Server] Shutdown grace period elapsed; dropping remaining connections.');
      options.server.closeAllConnections?.();
    }, graceMs);
    force.unref?.();

    options.server.close(() => {
      clearTimeout(force);
      log('[Trullas Scanner Server] Shutdown complete.');
      exit(0);
    });
  };
}

async function startServer() {
  const { app, startBackgroundWorkers, closeStreams } = await createApp({ attachFrontend: true });
  startBackgroundWorkers();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Trullas Scanner Server] Running on http://0.0.0.0:${PORT}`);
  });

  const shutdown = createGracefulShutdown({ server, closeStreams });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isDirectEntry = (() => {
  try {
    const currentFile = fileURLToPath(import.meta.url);
    const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
    return currentFile === entryArg;
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  startServer();
}
