import { Router, type Request, type Response } from 'express';
import type { AlpacaServiceOptions } from '../services/alpaca.ts';
import type { MarketDataService } from '../services/marketData.ts';
import {
  DEFAULT_OPRA_UNIVERSE_15,
  createOpraForwardSnapshotRecorder,
  verifyOpraSnapshotRecord,
  type OpraSessionSlot,
  type OpraSnapshotStore,
} from '../services/opraSnapshotRecorder.ts';

export interface OpraSnapshotsRouterOptions {
  alpaca: {
    getConfig: () => { configured: boolean; message: string };
    getOptionContracts: (params: {
      underlying: string;
      type?: 'put' | 'call';
      minDte?: number;
      maxDte?: number;
      minStrike?: number;
      maxStrike?: number;
      limit?: number;
    }) => Promise<any[]>;
    getOptionSnapshots: (params: {
      symbols: string[];
      feed?: 'opra' | 'indicative';
    }) => Promise<{ feed: 'opra' | 'indicative'; fetchedAt: string; snapshots: any[] }>;
    getLatestEquityTrade: (symbol: string) => Promise<{
      symbol: string;
      price: number;
      timestamp: string;
      feed: 'iex';
    }>;
  };
  marketData: MarketDataService;
  store: OpraSnapshotStore;
  worker?: { getStatus: () => Record<string, unknown> };
  now?: () => number;
}

function extractOpraEntitlementReason(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (
    /opra agreement is not signed|not entitled.*opra|opra.*subscription|subscription.*opra/i.test(
      message,
    )
  ) {
    return message;
  }
  return null;
}

export function createAlpacaIexUnderlyingSpotProvider(
  alpaca: OpraSnapshotsRouterOptions['alpaca'],
  now: () => number = Date.now,
) {
  return async (symbol: string) => {
    // Use the same authenticated IEX trade stream as the execution risk gate.
    // A previous daily close is not a current underlying spot for an OPRA
    // snapshot and can misstate moneyness, Greeks and calibration eligibility.
    const trade = await alpaca.getLatestEquityTrade(symbol);
    const price = Number(trade.price);
    const timestamp = Date.parse(String(trade.timestamp || ''));
    const ageMs = now() - timestamp;
    if (trade.feed !== 'iex' || !Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(timestamp) || ageMs < -5_000 || ageMs > 90_000) {
      throw new Error(`Alpaca IEX underlying trade is missing, invalid or stale for ${symbol}.`);
    }
    return {
      symbol: String(trade.symbol || symbol).trim().toUpperCase(),
      price,
      source: 'ALPACA_IEX_LATEST_TRADE',
      timestamp: new Date(timestamp).toISOString(),
    };
  };
}

export function createOpraSnapshotsRouter(options: OpraSnapshotsRouterOptions): Router {
  const router = Router();
  const now = options.now ?? Date.now;

  const recorder = createOpraForwardSnapshotRecorder({
    store: options.store,
    now,
    getOptionContracts: (params) => options.alpaca.getOptionContracts(params),
    getOptionSnapshots: (params) => options.alpaca.getOptionSnapshots(params),
    getUnderlyingSpot: createAlpacaIexUnderlyingSpotProvider(options.alpaca, now),
  });

  router.get('/api/research/opra-snapshots', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const limitParam = Number(req.query.limit ?? 20);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(100, Math.floor(limitParam))) : 20;
    try {
      const records = await options.store.listRecords(limit);
      res.status(200).json({
        schemaVersion: '1.0.0',
        defaultUniverse: [...DEFAULT_OPRA_UNIVERSE_15],
        count: records.length,
        workerStatus: options.worker?.getStatus() ?? null,
        records: records.map((record) => ({
          recordId: record.recordId,
          nyDate: record.nyDate,
          sessionSlot: record.sessionSlot,
          capturedAt: record.capturedAt,
          feed: record.feed,
          calibrationEligible: record.calibrationEligible,
          calibrationExclusionReasons: record.calibrationExclusionReasons,
          dataQualityStatus: record.dataQualityStatus,
          snapshotCount: record.snapshotCount,
          batchCount: record.batchCount,
          canonicalSha256: record.canonicalSha256,
          integrityVerified: verifyOpraSnapshotRecord(record),
          errorCount: record.errors.length,
        })),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to list OPRA forward snapshots.',
      });
    }
  });

  router.post('/api/research/opra-snapshots/record', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const cfg = options.alpaca.getConfig();
    if (!cfg.configured) {
      res.status(503).json({
        error: cfg.message || 'Alpaca Paper credentials are required to collect OPRA forward snapshots.',
        code: 'ALPACA_UNCONFIGURED',
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const hasExplicitFeed = body.feed !== undefined;
    if (hasExplicitFeed && body.feed !== 'opra' && body.feed !== 'indicative') {
      res.status(400).json({
        error: 'feed must be opra or indicative when specified.',
        code: 'INVALID_OPTION_FEED',
      });
      return;
    }
    const explicitFeed: 'opra' | 'indicative' | null = hasExplicitFeed
      ? (body.feed as 'opra' | 'indicative')
      : null;

    const allowedSlots: OpraSessionSlot[] = ['OPEN', 'MIDDAY', 'CLOSE', 'MANUAL'];
    const sessionSlot =
      typeof body.sessionSlot === 'string' && allowedSlots.includes(body.sessionSlot as OpraSessionSlot)
        ? (body.sessionSlot as OpraSessionSlot)
        : undefined;

    const captureParams = {
      symbols: Array.isArray(body.symbols) ? body.symbols : undefined,
      minDte: body.minDte !== undefined ? Number(body.minDte) : undefined,
      maxDte: body.maxDte !== undefined ? Number(body.maxDte) : undefined,
      moneynessBandPct:
        body.moneynessBandPct !== undefined ? Number(body.moneynessBandPct) : undefined,
      sessionSlot,
    };

    try {
      let fallbackFromOpra = false;
      let opraUnavailableReason: string | null = null;
      let outcome;

      try {
        outcome = await recorder.recordSession({
          ...captureParams,
          feed: explicitFeed ?? 'opra',
        });
      } catch (err) {
        const entitlementReason = explicitFeed === null ? extractOpraEntitlementReason(err) : null;
        if (!entitlementReason) {
          throw err;
        }
        fallbackFromOpra = true;
        opraUnavailableReason = entitlementReason;
        outcome = await recorder.recordSession({
          ...captureParams,
          feed: 'indicative',
        });
      }

      res.status(outcome.saved ? 201 : 200).json({
        saved: outcome.saved,
        duplicate: outcome.duplicate,
        fallbackFromOpra,
        ...(opraUnavailableReason ? { opraUnavailableReason } : {}),
        eligibleForCalibrationCount: outcome.eligibleForCalibrationCount,
        indicativeExcludedCount: outcome.indicativeExcludedCount,
        record: {
          recordId: outcome.record.recordId,
          nyDate: outcome.record.nyDate,
          sessionSlot: outcome.record.sessionSlot,
          capturedAt: outcome.record.capturedAt,
          feed: outcome.record.feed,
          calibrationEligible: outcome.record.calibrationEligible,
          calibrationExclusionReasons: outcome.record.calibrationExclusionReasons,
          dataQualityStatus: outcome.record.dataQualityStatus,
          snapshotCount: outcome.record.snapshotCount,
          batchCount: outcome.record.batchCount,
          canonicalSha256: outcome.record.canonicalSha256,
          errors: outcome.record.errors,
        },
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'OPRA forward snapshot capture failed.',
        code: 'OPRA_CAPTURE_FAILED',
      });
    }
  });

  return router;
}

export type { AlpacaServiceOptions };
