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
    getHistoricalEquityBars: (params: {
      symbol: string;
      start: string;
      end: string;
      limit?: number;
    }) => Promise<{ bars: Array<{ timestampMs: number; close: number }>; feed: 'iex' }>;
  };
  marketData: MarketDataService;
  store: OpraSnapshotStore;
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
    // Keep the underlying reference on the same authenticated Alpaca market-data
    // boundary as the option snapshots. Yahoo fallback would silently mix feeds
    // and could distort moneyness, DTE calibration and Greeks.
    // The daily-bars adapter rejects the current New York calendar day. Setting
    // end to 00:00 UTC on the current NY date includes yesterday's completed bar
    // while remaining in the previous NY calendar day (also across DST changes).
    const nowMs = now();
    const nyParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(nowMs);
    const nyPart = (type: string) => Number(nyParts.find((part) => part.type === type)?.value);
    const nyYear = nyPart('year');
    const nyMonth = nyPart('month');
    const nyDay = nyPart('day');
    if (![nyYear, nyMonth, nyDay].every(Number.isInteger) ||
        nyYear < 1970 || nyMonth < 1 || nyMonth > 12 || nyDay < 1 || nyDay > 31) {
      throw new Error('Unable to resolve the current New York trading date for Alpaca IEX underlying marks.');
    }
    const endMs = Date.UTC(nyYear, nyMonth - 1, nyDay);
    const start = new Date(endMs - 10 * 86_400_000).toISOString();
    const end = new Date(endMs).toISOString();
    const result = await alpaca.getHistoricalEquityBars({ symbol, start, end, limit: 20 });
    const latest = [...(result.bars || [])]
      .filter((bar) => Number.isFinite(bar.timestampMs) && Number.isFinite(bar.close) && bar.close > 0)
      .sort((a, b) => b.timestampMs - a.timestampMs)[0];
    if (!latest) {
      throw new Error(`Alpaca IEX returned no valid underlying reference price for ${symbol}.`);
    }
    return {
      symbol,
      price: latest.close,
      source: 'ALPACA_IEX_1D_CLOSE',
      timestamp: new Date(latest.timestampMs).toISOString(),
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
