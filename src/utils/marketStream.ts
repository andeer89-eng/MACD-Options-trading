/**
 * Market stream client built on `fetch`.
 *
 * `EventSource` hides the HTTP status and reconnects on its own roughly every 3 s, so a
 * `429` from the limiter or a `503` from the stream caps was invisible: the app retried
 * blind and spent the 10 attempts/minute budget within half a minute, locking itself out.
 * Reading `text/event-stream` with `fetch` exposes the status and the `Retry-After`
 * header, so the client waits at least as long as the server asks before retrying.
 *
 * Only a `text/event-stream` response that actually delivers a pulse counts as healthy:
 * a proxy or captive portal answering `200` with HTML would otherwise restart the
 * backoff at 1 s on every attempt and burn the budget just like `EventSource` did.
 */

export interface RetryDelayOptions {
  /** Delay before the first retry; doubles on every consecutive failure. */
  baseDelayMs?: number;
  /** Ceiling for the delay, so a long outage does not push retries hours away. */
  maxDelayMs?: number;
  /** Fractional jitter around each delay; 0.2 means ±20%. Spreads out synchronized reconnects. */
  jitterRatio?: number;
  /** Injectable RNG so tests get deterministic delays. */
  random?: () => number;
}

export function nextRetryDelay(attempt: number, options: RetryDelayOptions = {}): number {
  const base = options.baseDelayMs ?? 1_000;
  const max = options.maxDelayMs ?? 30_000;
  const exponent = Math.max(0, Math.floor(attempt));
  const delay = Math.min(base * 2 ** exponent, max);

  const jitterRatio = options.jitterRatio ?? 0.2;
  if (jitterRatio <= 0) return delay;

  // Without jitter every client wakes up on the same second after a deploy and hits the
  // connection budget together; the spreading keeps the retries below the limit.
  const random = options.random ?? Math.random;
  const offset = (random() * 2 - 1) * jitterRatio;
  return Math.round(Math.min(max, Math.max(0, delay * (1 + offset))));
}

/** Longest wait a server may impose through `Retry-After`, so one header cannot stall every client for hours. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Reads `Retry-After` as either delay-seconds or an HTTP date. Returns `null` when the
 * header is missing or unreadable, so the caller falls back to its own backoff.
 */
export function retryAfterMs(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1_000)));
  }

  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - nowMs));
}

/** The part of a `Response` the controller needs; keeps the tests free of real sockets. */
export interface StreamResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}

export type StreamFetch = (
  url: string,
  init: { signal: AbortSignal; cache?: RequestCache; headers?: Record<string, string> }
) => Promise<StreamResponseLike>;

export interface StreamRejection {
  /** Status that refused the connection: `429` from the limiter, `503` when the stream is at capacity. */
  status: number;
  /** Wait requested by `Retry-After`, or `null` when the header was absent or unreadable. */
  retryAfterMs: number | null;
  /** Delay actually used, which is never shorter than `retryAfterMs`. */
  delayMs: number;
}

export interface MarketStreamControllerOptions extends RetryDelayOptions {
  /** Endpoint serving `text/event-stream`. */
  url: string;
  /** Injectable transport; defaults to the global `fetch`. */
  fetchImpl?: StreamFetch;
  eventName?: string;
  onMessage: (event: MessageEvent) => void;
  onConnectedChange?: (connected: boolean) => void;
  /** Called for every refused connection, so a throttled stream is visible instead of silent. */
  onRejected?: (rejection: StreamRejection) => void;
  /** Injectable timer for tests; returns a cancel function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
  /** Injectable clock for HTTP-date `Retry-After` values. */
  now?: () => number;
}

export interface MarketStreamController {
  dispose: () => void;
}

interface ParsedEvent {
  event: string;
  data: string;
}

/** A `200` is only a stream when the type says so; proxies answer with their own HTML. */
function isEventStream(response: StreamResponseLike): boolean {
  const contentType = response.headers.get('Content-Type') ?? '';
  return contentType.toLowerCase().includes('text/event-stream');
}

/** Splits one SSE frame into its event name and data payload. */
function parseEvent(frame: string): ParsedEvent | null {
  let event = 'message';
  const data: string[] = [];

  // Frames may be separated by CRLF; the trailing CR belongs to the separator, not the value.
  const lines = frame.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }

  return data.length === 0 ? null : { event, data: data.join('\n') };
}

export function createMarketStreamController(
  options: MarketStreamControllerOptions
): MarketStreamController {
  const eventName = options.eventName ?? 'market-pulse';
  const fetchImpl: StreamFetch =
    options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const schedule = options.schedule ?? ((callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  });
  const now = options.now ?? Date.now;

  let cancelRetry: (() => void) | null = null;
  let inFlight: AbortController | null = null;
  /** Bumped for every connection, so a stale stream cannot report or schedule anything. */
  let generation = 0;
  let attempt = 0;
  let disposed = false;
  let connected = false;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    options.onConnectedChange?.(next);
  };

  const readEvents = async (
    body: ReadableStream<Uint8Array> | null,
    connectionGeneration: number
  ): Promise<void> => {
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        if (connectionGeneration !== generation) return;

        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const parsed = parseEvent(frame);
          if (!parsed || parsed.event !== eventName) continue;
          // Only a real pulse proves the stream works, so the backoff restarts here and
          // not on a bare 200 that may be a proxy's login page.
          attempt = 0;
          setConnected(true);
          options.onMessage({ data: parsed.data } as MessageEvent);
        }
      }
    } finally {
      // Releases the socket when the loop stopped before the server closed the stream.
      await reader.cancel().catch(() => {});
    }
  };

  const connect = async (): Promise<void> => {
    cancelRetry = null;
    if (disposed) return;

    const connectionGeneration = ++generation;
    const requestAbort = new AbortController();
    inFlight = requestAbort;
    let settled = false;

    const finish = (status: number | null, retryAfter: number | null) => {
      if (settled) return;
      settled = true;
      // `dispose()` bumps the generation too, so a stale connection schedules nothing.
      if (connectionGeneration !== generation) return;
      inFlight = null;
      setConnected(false);
      if (cancelRetry) return;

      const backoff = nextRetryDelay(attempt, options);
      attempt += 1;
      // `Retry-After` is a floor, not a replacement: the refused attempt already counts
      // against the server's window, so retrying earlier only earns another refusal.
      const delayMs = retryAfter === null ? backoff : Math.max(backoff, retryAfter);
      cancelRetry = schedule(() => {
        void connect();
      }, delayMs);
      if (status !== null) {
        options.onRejected?.({ status, retryAfterMs: retryAfter, delayMs });
      }
    };

    try {
      const response = await fetchImpl(options.url, {
        signal: requestAbort.signal,
        cache: 'no-store',
        headers: { Accept: 'text/event-stream' },
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        finish(response.status, retryAfterMs(response.headers.get('Retry-After'), now()));
        return;
      }

      if (connectionGeneration !== generation) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      if (!isEventStream(response)) {
        await response.body?.cancel().catch(() => {});
        // Not a stream, so not a healthy connection: back off like any other failure.
        finish(null, null);
        return;
      }

      await readEvents(response.body, connectionGeneration);

      // A healthy stream that ends means the server restarted or a proxy timed out.
      finish(null, null);
    } catch {
      // `dispose()` and replaced connections abort the request; that is not a failure.
      if (requestAbort.signal.aborted) return;
      finish(null, null);
    }
  };

  void connect();

  return {
    dispose() {
      disposed = true;
      generation += 1;
      cancelRetry?.();
      cancelRetry = null;
      inFlight?.abort();
      inFlight = null;
    },
  };
}
