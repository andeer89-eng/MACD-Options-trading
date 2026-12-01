export type GeminiRequestKind = 'AGENT' | 'JUDGE';
export type GeminiRequestStatus =
  | 'SUCCESS'
  | 'FAILED'
  | 'TIMEOUT'
  | 'QUEUE_TIMEOUT'
  | 'QUEUE_REJECTED';

export interface GeminiRequestContext {
  cycleId: string;
  model: string;
  promptVersion: string;
  role: string;
  kind: GeminiRequestKind;
  deadlineAt: number;
}

export interface GeminiRequestUsageRecord {
  cycleId: string;
  model: string;
  promptVersion: string;
  role: string;
  kind: GeminiRequestKind;
  status: GeminiRequestStatus;
  requestedAt: number;
  startedAt: number | null;
  finishedAt: number;
  queueWaitMs: number;
  durationMs: number | null;
  errorCode?: string;
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface GeminiRequestGovernorOptions {
  maxConcurrent?: number;
  maxQueue?: number;
  requestTimeoutMs?: number;
  maxRequestsPerMinute?: number;
  rateLimitWindowMs?: number;
  maxHistoryEntries?: number;
  now?: () => number;
}

export class GeminiRequestGovernorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GeminiRequestGovernorError';
    this.code = code;
  }
}

type ReleasePermit = () => void;
type Waiter = {
  context: GeminiRequestContext;
  requestedAt: number;
  expiresAt: number;
  timeoutCode: 'GEMINI_REQUEST_TIMEOUT' | 'GEMINI_CYCLE_DEADLINE_EXCEEDED';
  resolve: (release: ReleasePermit) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function positiveInt(value: number | undefined, fallback: number, max: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Math.min(Number(value), max)
    : fallback;
}

function readTokenUsage(value: unknown): Pick<
  GeminiRequestUsageRecord,
  'promptTokenCount' | 'candidatesTokenCount' | 'totalTokenCount'
> {
  if (!value || typeof value !== 'object') return {};
  const metadata = (value as Record<string, unknown>).usageMetadata;
  if (!metadata || typeof metadata !== 'object') return {};
  const raw = metadata as Record<string, unknown>;
  const result: Pick<
    GeminiRequestUsageRecord,
    'promptTokenCount' | 'candidatesTokenCount' | 'totalTokenCount'
  > = {};
  if (Number.isSafeInteger(raw.promptTokenCount) && Number(raw.promptTokenCount) >= 0) {
    result.promptTokenCount = Number(raw.promptTokenCount);
  }
  if (Number.isSafeInteger(raw.candidatesTokenCount) && Number(raw.candidatesTokenCount) >= 0) {
    result.candidatesTokenCount = Number(raw.candidatesTokenCount);
  }
  if (Number.isSafeInteger(raw.totalTokenCount) && Number(raw.totalTokenCount) >= 0) {
    result.totalTokenCount = Number(raw.totalTokenCount);
  }
  return result;
}

/**
 * Process-local, bounded request governor for all Gemini Committee roles and Judge calls.
 *
 * A timed-out caller does not release its concurrency permit until the underlying
 * provider promise actually settles. This prevents a hung provider request from
 * being hidden by Promise.race and replaced with another live upstream call.
 */
export class GeminiRequestGovernor {
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly requestTimeoutMs: number;
  readonly maxRequestsPerMinute: number;
  readonly rateLimitWindowMs: number;
  private readonly maxHistoryEntries: number;
  private readonly now: () => number;
  private active = 0;
  private queue: Waiter[] = [];
  private history: GeminiRequestUsageRecord[] = [];
  private startedAtTimestamps: number[] = [];
  private dispatchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: GeminiRequestGovernorOptions = {}) {
    this.maxConcurrent = positiveInt(options.maxConcurrent, 2, 32);
    this.maxQueue = Number.isSafeInteger(options.maxQueue) && Number(options.maxQueue) >= 0
      ? Math.min(Number(options.maxQueue), 500)
      : 8;
    this.requestTimeoutMs = positiveInt(options.requestTimeoutMs, 25_000, 180_000);
    this.maxRequestsPerMinute = positiveInt(options.maxRequestsPerMinute, 12, 600);
    this.rateLimitWindowMs = positiveInt(options.rateLimitWindowMs, 60_000, 300_000);
    this.maxHistoryEntries = positiveInt(options.maxHistoryEntries, 1000, 10_000);
    this.now = options.now ?? Date.now;
  }

  get activeRequests(): number {
    return this.active;
  }

  get queuedRequests(): number {
    return this.queue.length;
  }

  getUsageSnapshot(cycleId?: string): GeminiRequestUsageRecord[] {
    return this.history
      .filter((record) => cycleId === undefined || record.cycleId === cycleId)
      .map((record) => ({ ...record }));
  }

  clearUsageForTests(): void {
    this.history = [];
  }

  private append(record: GeminiRequestUsageRecord): void {
    this.history.push(record);
    if (this.history.length > this.maxHistoryEntries) {
      this.history.splice(0, this.history.length - this.maxHistoryEntries);
    }
  }

  private rateLimitWaitMs(): number {
    const cutoff = this.now() - this.rateLimitWindowMs;
    this.startedAtTimestamps = this.startedAtTimestamps.filter((startedAt) => startedAt > cutoff);
    if (this.startedAtTimestamps.length < this.maxRequestsPerMinute) return 0;
    const earliest = this.startedAtTimestamps[0];
    return Math.max(1, earliest + this.rateLimitWindowMs - this.now());
  }

  private recordRequestStart(): void {
    this.startedAtTimestamps.push(this.now());
  }

  private scheduleRateLimitedDispatch(delayMs: number): void {
    if (this.dispatchTimer !== null || this.queue.length === 0) return;
    this.dispatchTimer = setTimeout(() => {
      this.dispatchTimer = null;
      this.dispatch();
    }, Math.max(1, delayMs));
  }

  private clearDispatchTimerWhenIdle(): void {
    if (this.queue.length === 0 && this.dispatchTimer !== null) {
      clearTimeout(this.dispatchTimer);
      this.dispatchTimer = null;
    }
  }

  private releasePermit(): ReleasePermit {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.dispatch();
    };
  }

  private dispatch(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const rateWaitMs = this.rateLimitWaitMs();
      if (rateWaitMs > 0) {
        this.scheduleRateLimitedDispatch(rateWaitMs);
        break;
      }
      const waiter = this.queue.shift()!;
      clearTimeout(waiter.timer);
      if (waiter.expiresAt <= this.now()) {
        waiter.reject(new GeminiRequestGovernorError(
          waiter.timeoutCode,
          waiter.timeoutCode === 'GEMINI_CYCLE_DEADLINE_EXCEEDED'
            ? 'The Committee/Judge cycle deadline expired while waiting for Gemini capacity.'
            : 'The Gemini request timed out while waiting for capacity.',
        ));
        this.clearDispatchTimerWhenIdle();
        continue;
      }
      this.active += 1;
      this.recordRequestStart();
      waiter.resolve(this.releasePermit());
    }
    this.clearDispatchTimerWhenIdle();
  }

  private acquire(context: GeminiRequestContext, requestedAt: number): Promise<ReleasePermit> {
    const requestDeadlineAt = requestedAt + this.requestTimeoutMs;
    const cycleIsEarlier = context.deadlineAt <= requestDeadlineAt;
    const expiresAt = Math.min(requestDeadlineAt, context.deadlineAt);
    const timeoutCode = cycleIsEarlier
      ? 'GEMINI_CYCLE_DEADLINE_EXCEEDED'
      : 'GEMINI_REQUEST_TIMEOUT';

    if (!Number.isFinite(context.deadlineAt) || context.deadlineAt <= requestedAt || expiresAt <= this.now()) {
      return Promise.reject(new GeminiRequestGovernorError(
        'GEMINI_CYCLE_DEADLINE_EXCEEDED',
        'The Committee/Judge cycle deadline has already expired.',
      ));
    }
    const rateWaitMs = this.rateLimitWaitMs();
    if (this.active < this.maxConcurrent && rateWaitMs === 0) {
      this.active += 1;
      this.recordRequestStart();
      return Promise.resolve(this.releasePermit());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new GeminiRequestGovernorError(
        'GEMINI_REQUEST_QUEUE_FULL',
        'Gemini request queue is full; reject this analysis rather than overloading the provider.',
      ));
    }

    return new Promise<ReleasePermit>((resolve, reject) => {
      const waiter: Waiter = {
        context,
        requestedAt,
        expiresAt,
        timeoutCode,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          this.clearDispatchTimerWhenIdle();
          reject(new GeminiRequestGovernorError(
            timeoutCode,
            timeoutCode === 'GEMINI_CYCLE_DEADLINE_EXCEEDED'
              ? 'The Committee/Judge cycle deadline expired while waiting for Gemini capacity.'
              : 'The Gemini request timed out while waiting for capacity.',
          ));
        }, Math.max(1, expiresAt - this.now())),
      };
      this.queue.push(waiter);
    });
  }

  async run<T>(
    context: GeminiRequestContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    const requestedAt = this.now();
    const requestDeadlineAt = requestedAt + this.requestTimeoutMs;
    const cycleIsEarlier = context.deadlineAt <= requestDeadlineAt;
    const effectiveDeadlineAt = Math.min(requestDeadlineAt, context.deadlineAt);
    let release: ReleasePermit;

    try {
      release = await this.acquire(context, requestedAt);
    } catch (error) {
      const finishedAt = this.now();
      const code = error instanceof GeminiRequestGovernorError ? error.code : 'GEMINI_QUEUE_ERROR';
      const status: GeminiRequestStatus = code === 'GEMINI_REQUEST_QUEUE_FULL'
        ? 'QUEUE_REJECTED'
        : 'QUEUE_TIMEOUT';
      this.append({
        cycleId: context.cycleId,
        model: context.model,
        promptVersion: context.promptVersion,
        role: context.role,
        kind: context.kind,
        status,
        requestedAt,
        startedAt: null,
        finishedAt,
        queueWaitMs: Math.max(0, finishedAt - requestedAt),
        durationMs: null,
        errorCode: code,
      });
      throw error;
    }

    const startedAt = this.now();
    const queueWaitMs = Math.max(0, startedAt - requestedAt);
    const requestPromise = Promise.resolve().then(operation);
    let recorded = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const record = (
      status: GeminiRequestStatus,
      errorCode?: string,
      result?: unknown,
    ) => {
      if (recorded) return;
      recorded = true;
      const finishedAt = this.now();
      this.append({
        cycleId: context.cycleId,
        model: context.model,
        promptVersion: context.promptVersion,
        role: context.role,
        kind: context.kind,
        status,
        requestedAt,
        startedAt,
        finishedAt,
        queueWaitMs,
        durationMs: Math.max(0, finishedAt - startedAt),
        ...(errorCode ? { errorCode } : {}),
        ...(status === 'SUCCESS' ? readTokenUsage(result) : {}),
      });
    };

    const settledPromise = requestPromise.then(
      (result) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        release();
        record('SUCCESS', undefined, result);
        return result;
      },
      (error: unknown) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        release();
        const code = error && typeof error === 'object' &&
          typeof (error as Record<string, unknown>).code === 'string'
          ? String((error as Record<string, unknown>).code)
          : 'GEMINI_UPSTREAM_ERROR';
        record('FAILED', code);
        throw error;
      },
    );

    const timeoutMs = Math.max(1, effectiveDeadlineAt - this.now());
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        const code = cycleIsEarlier
          ? 'GEMINI_CYCLE_DEADLINE_EXCEEDED'
          : 'GEMINI_REQUEST_TIMEOUT';
        record('TIMEOUT', code);
        reject(new GeminiRequestGovernorError(
          code,
          code === 'GEMINI_CYCLE_DEADLINE_EXCEEDED'
            ? 'The Committee/Judge cycle deadline expired during a Gemini request.'
            : 'The Gemini provider request exceeded its configured timeout.',
        ));
      }, timeoutMs);
    });

    return Promise.race([settledPromise, timeoutPromise]);
  }
}

function envInt(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum
    ? value
    : fallback;
}

/** Shared by every Committee adapter created in this Node.js process. */
export const GEMINI_COMMITTEE_REQUEST_GOVERNOR = new GeminiRequestGovernor({
  maxConcurrent: envInt('GEMINI_COMMITTEE_MAX_CONCURRENT', 2, 1, 32),
  maxQueue: envInt('GEMINI_COMMITTEE_MAX_QUEUE', 8, 0, 500),
  maxRequestsPerMinute: envInt('GEMINI_COMMITTEE_MAX_REQUESTS_PER_MINUTE', 12, 1, 600),
  requestTimeoutMs: envInt('GEMINI_COMMITTEE_REQUEST_TIMEOUT_MS', 25_000, 1000, 180_000),
  maxHistoryEntries: 1000,
});
