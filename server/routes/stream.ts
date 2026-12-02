import { Router, Request, Response } from 'express';
import type { MarketDataService } from '../services/marketData.ts';
import { normalizeClientAddress } from '../services/clientAddress.ts';

export interface StreamRejectionEvent {
  event: 'stream_rejected';
  /** Which cap refused the connection, so operators can tell a noisy client from a full process. */
  reason: 'client_cap' | 'process_cap';
  key: string;
  openConnections: number;
  maxConcurrentConnections: number;
  maxConcurrentConnectionsPerClient: number;
}

/** Live counters shared with `/api/system-health`. */
export interface StreamStats {
  open: number;
  clients: number;
  rejectedClientCap: number;
  rejectedProcessCap: number;
}

export function createStreamStats(): StreamStats {
  return { open: 0, clients: 0, rejectedClientCap: 0, rejectedProcessCap: 0 };
}

/** The part of a response a stream writer needs, so the backpressure guard is testable. */
export interface StreamResponseSink {
  writableEnded: boolean;
  destroyed: boolean;
  write(chunk: string): boolean;
  on(event: 'drain', listener: () => void): unknown;
}

/**
 * Writes SSE frames without letting a client that stopped reading grow the process
 * buffer: `write` returning false means Node still holds the chunk, so further pulses
 * are dropped until `drain` instead of queued on top of it. Dropping a pulse only
 * delays the next telemetry tick; queueing them would grow memory per slow client.
 */
export function createStreamWriter(res: StreamResponseSink) {
  let waitingForDrain = false;
  res.on('drain', () => {
    waitingForDrain = false;
  });

  return (eventName: string, payload: unknown): void => {
    if (res.writableEnded || res.destroyed || waitingForDrain) return;
    const accepted = res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    if (!accepted) waitingForDrain = true;
  };
}

/** Payload of one `market-pulse` event; identical for every client in the same tick. */
export interface StreamSnapshot {
  type: 'connected' | 'pulse';
  serverTimeUtc: string;
  uptimeSeconds: number;
  usedRequests: number;
  cachedSymbolsCount: number;
  consecutiveSuccessfulScans: number;
  lastScanTimestampIso: string | null;
  status: 'OPTIMAL' | 'DEGRADED';
}

/** One open stream: it receives pulses and has to be ended by a shutdown. */
interface StreamSubscriber {
  send: (snapshot: StreamSnapshot) => void;
  close: () => void;
}

export interface StreamRouter extends Router {
  /**
   * Ends every open stream. `server.close()` waits for all connections, so without this a
   * single SSE client keeps a deploying process alive until its own timeout.
   */
  closeAllStreams: () => void;
}

export interface StreamRouterOptions {
  pulseIntervalMs?: number;
  /**
   * Hard cap on simultaneously open streams. EventSource clients reconnect on their own,
   * so without a cap a single caller can pin as many open responses as the process allows.
   */
  maxConcurrentConnections?: number;
  /** Maximum simultaneously open SSE streams for one resolved client address. */
  maxConcurrentConnectionsPerClient?: number;
  /** Counters to maintain in place; `/api/system-health` reads the same object. */
  stats?: StreamStats;
  /** Sink for capacity rejections. Defaults to one JSON line on `console.warn`. */
  log?: (event: StreamRejectionEvent) => void;
}

export function createStreamRouter(
  marketData: MarketDataService,
  options: StreamRouterOptions = {}
): StreamRouter {
  const router = Router() as StreamRouter;
  const pulseIntervalMs = options.pulseIntervalMs ?? 15_000;
  const maxConcurrentConnections = options.maxConcurrentConnections ?? 100;
  const maxConcurrentConnectionsPerClient = options.maxConcurrentConnectionsPerClient ?? 5;
  const stats = options.stats ?? createStreamStats();
  const log = options.log ?? ((event: StreamRejectionEvent) => console.warn(JSON.stringify(event)));
  const openConnectionsByClient = new Map<string, number>();

  /**
   * Open streams, each with the writer for its response. One snapshot is built per tick
   * instead of one per connection: 100 open streams used to mean 100 timers and 100
   * telemetry reads every interval, each client seeing slightly different numbers.
   */
  const subscribers = new Set<StreamSubscriber>();
  let pulseTimer: ReturnType<typeof setInterval> | null = null;

  const buildSnapshot = (kind: StreamSnapshot['type']): StreamSnapshot => {
    const telemetry = marketData.getTelemetry();
    return {
      type: kind,
      serverTimeUtc: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      usedRequests: telemetry.totalApiRequestsCount,
      cachedSymbolsCount: telemetry.cachedSymbolsCount,
      consecutiveSuccessfulScans: telemetry.consecutiveSuccessfulScans,
      lastScanTimestampIso: telemetry.lastScanTimestampIso,
      status: telemetry.rateLimitHitsCount > 5 ? 'DEGRADED' : 'OPTIMAL',
    };
  };

  const broadcastPulse = () => {
    const snapshot = buildSnapshot('pulse');
    for (const subscriber of subscribers) subscriber.send(snapshot);
  };

  /**
   * The interval exists exactly while there is at least one subscriber, so idle streams
   * cost nothing and closing one stream cannot take the pulse away from the others.
   */
  const syncPulseTimer = () => {
    if (subscribers.size > 0) {
      if (pulseTimer) return;
      // `unref` keeps an idle stream from holding the process open during shutdown.
      const timer = setInterval(broadcastPulse, pulseIntervalMs);
      timer.unref?.();
      pulseTimer = timer;
      return;
    }
    if (!pulseTimer) return;
    clearInterval(pulseTimer);
    pulseTimer = null;
  };

  router.get('/api/stream', (req: Request, res: Response) => {
    const client = normalizeClientAddress(req.ip || req.socket.remoteAddress);
    const clientConnections = openConnectionsByClient.get(client) ?? 0;
    const reason: StreamRejectionEvent['reason'] | null =
      stats.open >= maxConcurrentConnections
        ? 'process_cap'
        : clientConnections >= maxConcurrentConnectionsPerClient
          ? 'client_cap'
          : null;
    if (reason) {
      if (reason === 'process_cap') stats.rejectedProcessCap += 1;
      else stats.rejectedClientCap += 1;
      log({
        event: 'stream_rejected',
        reason,
        key: client,
        openConnections: stats.open,
        maxConcurrentConnections,
        maxConcurrentConnectionsPerClient,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: 'Market stream is at capacity; retry shortly.' });
      return;
    }
    stats.open += 1;
    openConnectionsByClient.set(client, clientConnections + 1);
    stats.clients = openConnectionsByClient.size;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = createStreamWriter(res);
    writeEvent('market-pulse', buildSnapshot('connected'));

    const subscriber: StreamSubscriber = {
      send: (snapshot) => writeEvent('market-pulse', snapshot),
      close: () => {
        if (!res.writableEnded && !res.destroyed) res.end();
      },
    };
    subscribers.add(subscriber);
    syncPulseTimer();

    // 'close' can arrive on both the request and the response, so the release has to be
    // idempotent; otherwise the counter drifts and the cap stops protecting anything.
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      stats.open = Math.max(0, stats.open - 1);
      const remainingForClient = (openConnectionsByClient.get(client) ?? 1) - 1;
      if (remainingForClient === 0) openConnectionsByClient.delete(client);
      else openConnectionsByClient.set(client, remainingForClient);
      stats.clients = openConnectionsByClient.size;
      subscribers.delete(subscriber);
      syncPulseTimer();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
  });

  router.closeAllStreams = () => {
    // Snapshot the set: `close()` ends the response, whose 'close' handler removes the
    // subscriber again. Each close is idempotent, so a double visit is harmless.
    for (const subscriber of [...subscribers]) subscriber.close();
  };

  return router;
}
