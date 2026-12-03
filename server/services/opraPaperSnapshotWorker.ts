import {
  resolveNewYorkSessionSlot,
  type OpraSessionSlot,
  type OpraSnapshotStore,
} from './opraSnapshotRecorder.ts';

export type OpraWorkerFeed = 'opra' | 'indicative';

export interface OpraWorkerRecordOutcome {
  saved: boolean;
  duplicate: boolean;
  record: {
    nyDate: string;
    sessionSlot: OpraSessionSlot;
    feed: 'opra' | 'indicative' | 'MIXED';
    recordId: string;
    calibrationEligible: boolean;
  };
}

export interface OpraPaperSnapshotWorkerOptions {
  isPaperConfigured: () => boolean;
  store: OpraSnapshotStore;
  recordSession: (params: {
    feed: OpraWorkerFeed;
    sessionSlot: Exclude<OpraSessionSlot, 'MANUAL'>;
  }) => Promise<OpraWorkerRecordOutcome>;
  now?: () => number;
  intervalMs?: number;
  retryMs?: number;
  onError?: (error: unknown) => void;
}

export type OpraWorkerTickResult =
  | { status: 'DISABLED' }
  | { status: 'OUTSIDE_SESSION' }
  | { status: 'ALREADY_CAPTURED'; nyDate: string; sessionSlot: Exclude<OpraSessionSlot, 'MANUAL'> }
  | { status: 'RETRY_THROTTLED'; nyDate: string; sessionSlot: Exclude<OpraSessionSlot, 'MANUAL'> }
  | { status: 'RECORDED'; feed: OpraWorkerFeed; recordId: string; calibrationEligible: boolean }
  | { status: 'FAILED'; error: string };

const SLOT_KEYS = ['OPEN', 'MIDDAY', 'CLOSE'] as const;

function isOpraEntitlementError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /opra agreement is not signed|not entitled.*opra|opra.*subscription|subscription.*opra/i.test(message);
}

/**
 * Read-only Paper data collector. It captures at most one OPRA/Indicative
 * universe snapshot per New York session slot and never submits broker orders.
 */
export function createOpraPaperSnapshotWorker(options: OpraPaperSnapshotWorkerOptions) {
  const now = options.now ?? Date.now;
  const intervalMs = Math.max(15_000, options.intervalMs ?? 60_000);
  const retryMs = Math.max(intervalMs, options.retryMs ?? 5 * 60_000);
  const lastAttemptBySlot = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let tickInFlight = false;
  let startedAt: string | null = null;
  let lastTickAt: string | null = null;
  let lastTickResult: OpraWorkerTickResult | null = null;

  async function collectTick(): Promise<OpraWorkerTickResult> {
    if (!options.isPaperConfigured()) return { status: 'DISABLED' };
    const clock = resolveNewYorkSessionSlot(now());
    if (!SLOT_KEYS.includes(clock.slot as typeof SLOT_KEYS[number])) {
      return { status: 'OUTSIDE_SESSION' };
    }
    const slot = clock.slot as Exclude<OpraSessionSlot, 'MANUAL'>;
    const key = `${clock.nyDate}:${slot}`;

    try {
      const records = await options.store.listRecords(1000);
      if (records.some(record => record.nyDate === clock.nyDate && record.sessionSlot === slot)) {
        return { status: 'ALREADY_CAPTURED', nyDate: clock.nyDate, sessionSlot: slot };
      }
    } catch (error) {
      options.onError?.(error);
      return { status: 'FAILED', error: error instanceof Error ? error.message : 'OPRA snapshot store lookup failed.' };
    }

    const lastAttempt = lastAttemptBySlot.get(key) ?? 0;
    if (now() - lastAttempt < retryMs) {
      return { status: 'RETRY_THROTTLED', nyDate: clock.nyDate, sessionSlot: slot };
    }
    lastAttemptBySlot.set(key, now());

    try {
      let outcome: OpraWorkerRecordOutcome;
      let feed: OpraWorkerFeed = 'opra';
      try {
        outcome = await options.recordSession({ feed: 'opra', sessionSlot: slot });
      } catch (error) {
        if (!isOpraEntitlementError(error)) throw error;
        feed = 'indicative';
        outcome = await options.recordSession({ feed: 'indicative', sessionSlot: slot });
      }
      return {
        status: 'RECORDED',
        feed: outcome.record.feed === 'indicative' ? 'indicative' : feed,
        recordId: outcome.record.recordId,
        calibrationEligible: outcome.record.calibrationEligible,
      };
    } catch (error) {
      options.onError?.(error);
      return { status: 'FAILED', error: error instanceof Error ? error.message : 'OPRA snapshot collection failed.' };
    }
  }

  async function tick(): Promise<OpraWorkerTickResult> {
    const result = await collectTick();
    lastTickAt = new Date(now()).toISOString();
    lastTickResult = result;
    return result;
  }

  function getStatus() {
    let paperConfigured = false;
    try { paperConfigured = options.isPaperConfigured(); } catch { paperConfigured = false; }
    return {
      running: timer !== null,
      paperConfigured,
      startedAt,
      lastTickAt,
      lastTickResult,
      intervalMs,
      retryMs,
      readOnly: true as const,
      executionEligible: false as const,
    };
  }

  function runScheduledTick(): void {
    if (tickInFlight) return;
    tickInFlight = true;
    void tick().finally(() => { tickInFlight = false; });
  }

  function start(): void {
    if (timer) return;
    startedAt = new Date(now()).toISOString();
    runScheduledTick();
    timer = setInterval(runScheduledTick, intervalMs);
  }

  function stop(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop, getStatus };
}
