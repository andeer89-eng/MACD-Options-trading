import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createStreamRouter, type StreamSnapshot } from './routes/stream.ts';
import type { MarketDataService } from './services/marketData.ts';

/** Telemetry source that counts reads, so a per-connection snapshot is visible. */
function fakeMarketData() {
  let telemetryCalls = 0;
  return {
    get telemetryCalls() {
      return telemetryCalls;
    },
    getTelemetry() {
      telemetryCalls += 1;
      return {
        totalApiRequestsCount: telemetryCalls,
        cachedSymbolsCount: 3,
        consecutiveSuccessfulScans: 1,
        lastScanTimestampIso: null,
        rateLimitHitsCount: 0,
      };
    },
  };
}

async function startRouter(marketData: ReturnType<typeof fakeMarketData>, pulseIntervalMs: number) {
  const app = express();
  app.use(
    createStreamRouter(marketData as unknown as MarketDataService, { pulseIntervalMs })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Fails fast when a pulse never arrives, instead of hanging the suite. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error(message);
    }),
  ]);
}

/** Reads `market-pulse` payloads from one stream in order. */
function readPulses(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return {
    async next(): Promise<StreamSnapshot> {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended before the next pulse');
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
          if (!dataLine) continue;
          return JSON.parse(dataLine.slice('data: '.length)) as StreamSnapshot;
        }
      }
    },
    close: () => reader.cancel().catch(() => {}),
  };
}

describe('GET /api/stream pulse fan-out', () => {
  it('builds one snapshot per tick and writes it to every open stream', async () => {
    const marketData = fakeMarketData();
    const { baseUrl, close } = await startRouter(marketData, 500);
    const readers: ReturnType<typeof readPulses>[] = [];

    try {
      // Staggered connections would give per-connection timers staggered tick times.
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${baseUrl}/api/stream`);
        assert.equal(res.status, 200, `stream ${i + 1}`);
        readers.push(readPulses(res));
        await delay(15);
      }

      const connected = await Promise.all(readers.map((reader) => reader.next()));
      for (const snapshot of connected) assert.equal(snapshot.type, 'connected');
      assert.equal(marketData.telemetryCalls, 3, 'one snapshot per accepted connection');

      const pulses = await Promise.all(readers.map((reader) => reader.next()));
      assert.deepEqual(pulses[1], pulses[0], 'the same tick writes the same snapshot');
      assert.deepEqual(pulses[2], pulses[0], 'and to every stream');

      assert.equal(marketData.telemetryCalls, 4, 'three streams reused a single snapshot');
    } finally {
      for (const reader of readers) await reader.close();
      await close();
    }
  });

  it('stops building snapshots once the last stream closes', async () => {
    const marketData = fakeMarketData();
    const { baseUrl, close } = await startRouter(marketData, 30);
    let reader: ReturnType<typeof readPulses> | undefined;

    try {
      reader = readPulses(await fetch(`${baseUrl}/api/stream`));
      await reader.next();

      await reader.close();
      await delay(80);
      const afterClose = marketData.telemetryCalls;

      await delay(150);
      assert.equal(
        marketData.telemetryCalls,
        afterClose,
        'an idle router must not keep polling telemetry'
      );
    } finally {
      await reader?.close();
      await close();
    }
  });

  it('keeps pulsing the streams that stay open when another closes', async () => {
    const marketData = fakeMarketData();
    const { baseUrl, close } = await startRouter(marketData, 40);
    let reader: ReturnType<typeof readPulses> | undefined;
    let closing: Response | undefined;

    try {
      closing = await fetch(`${baseUrl}/api/stream`);
      reader = readPulses(await fetch(`${baseUrl}/api/stream`));

      await reader.next();
      await reader.next();
      await closing.body?.cancel();
      // Give the server time to process the close before expecting further pulses.
      await delay(60);
      await closing.body?.cancel().catch(() => {});

      const first = await withTimeout(reader.next(), 2_000, 'the surviving stream went silent');
      const second = await withTimeout(reader.next(), 2_000, 'the pulses stopped after a close');
      assert.equal(first.type, 'pulse');
      assert.equal(second.type, 'pulse');
    } finally {
      await closing?.body?.cancel().catch(() => {});
      await reader?.close();
      await close();
    }
  });
});
