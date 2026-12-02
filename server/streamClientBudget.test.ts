import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server.ts';
import {
  createMarketStreamController,
  type MarketStreamController,
  type StreamRejection,
} from '../src/utils/marketStream.ts';

async function startApp() {
  const { app } = await createApp({
    attachFrontend: false,
    fetchYahooDataOverride: async () => [],
    streamPulseIntervalMs: 60_000,
  });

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

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the client');
    await delay(5);
  }
}

/**
 * Virtual retry clock: firing a timer jumps a simulated minute instantly, so the test sees
 * the whole retry policy without waiting 60 real seconds. Every attempt is still a real
 * HTTP request against the real limiter and the real stream caps.
 */
function virtualSchedule() {
  const timers: { callback: () => void; at: number }[] = [];
  let now = 0;

  return {
    timers,
    get now() {
      return now;
    },
    schedule: (callback: () => void, delayMs: number) => {
      now += delayMs;
      const entry = { callback, at: now };
      timers.push(entry);
      return () => {
        const index = timers.indexOf(entry);
        if (index >= 0) timers.splice(index, 1);
      };
    },
  };
}

describe('client backoff against the real stream limits', () => {
  it('waits out Retry-After on a 429 instead of spending the 10 attempts/minute budget', async () => {
    const { baseUrl, close } = await startApp();
    const clock = virtualSchedule();
    let controller: MarketStreamController | undefined;

    try {
      // Spend the whole budget first, so the client's very first attempt is refused.
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/api/stream`);
        assert.equal(res.status, 200, `priming request ${i + 1}`);
        await res.body?.cancel().catch(() => {});
      }

      const statuses: number[] = [];
      const rejections: StreamRejection[] = [];
      let everConnected = false;

      controller = createMarketStreamController({
        url: `${baseUrl}/api/stream`,
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          statuses.push(response.status);
          return response;
        },
        onMessage: () => {},
        onConnectedChange: (connected) => {
          if (connected) everConnected = true;
        },
        onRejected: (rejection) => rejections.push(rejection),
        schedule: clock.schedule,
        random: () => 0.5,
      });

      await waitUntil(() => statuses.length >= 1);
      assert.equal(statuses[0], 429, 'the exhausted budget must refuse the first attempt');
      assert.equal(rejections[0]?.retryAfterMs, 60_000, 'the limiter asked for a whole minute');
      assert.deepEqual(
        clock.timers.map((entry) => entry.at),
        [60_000],
        'and the client waits exactly that long'
      );
      assert.equal(clock.now, 60_000);

      // One attempt in the whole first minute: far below the 10 attempts/minute budget,
      // instead of the ~3 s retry loop `EventSource` would run.
      assert.equal(statuses.length, 1);

      clock.timers[0].callback();
      await waitUntil(() => statuses.length >= 2);
      assert.equal(statuses[1], 429, 'still throttled a minute later');
      assert.deepEqual(
        clock.timers.slice(1).map((entry) => entry.at),
        [120_000],
        'the next wait is never shorter than the header'
      );
      assert.equal(everConnected, false);
      assert.deepEqual(
        rejections.map((rejection) => rejection.status),
        [429, 429]
      );
    } finally {
      controller?.dispose();
      await close();
    }
  });

  it('waits out Retry-After on a 503 from the stream cap', async () => {
    const { baseUrl, close } = await startApp();
    const clock = virtualSchedule();
    let controller: MarketStreamController | undefined;
    const held: Response[] = [];

    try {
      // Hold every connection this client may open, so the next attempt hits the cap.
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/stream`);
        assert.equal(res.status, 200, `held stream ${i + 1}`);
        held.push(res);
      }

      const statuses: number[] = [];
      const rejections: StreamRejection[] = [];
      const payloads: string[] = [];
      let connected = false;

      controller = createMarketStreamController({
        url: `${baseUrl}/api/stream`,
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          statuses.push(response.status);
          return response;
        },
        onMessage: (event) => payloads.push(event.data),
        onConnectedChange: (isConnected) => {
          connected = isConnected;
        },
        onRejected: (rejection) => rejections.push(rejection),
        schedule: clock.schedule,
        random: () => 0.5,
      });

      await waitUntil(() => statuses.length >= 1);
      assert.equal(statuses[0], 503);
      assert.equal(rejections[0]?.retryAfterMs, 5_000, 'the capacity answer carries Retry-After: 5');
      assert.deepEqual(clock.timers.map((entry) => entry.at), [5_000]);

      // Free a slot, then let the retry run: the client recovers on the server's schedule.
      held.pop()?.body?.cancel().catch(() => {});
      await delay(50);

      clock.timers[0].callback();
      await waitUntil(() => statuses.length >= 2);
      assert.equal(statuses[1], 200);
      await waitUntil(() => payloads.length >= 1);
      assert.equal(connected, true);
      assert.equal(JSON.parse(payloads[0]).type, 'connected');
    } finally {
      controller?.dispose();
      for (const res of held) await res.body?.cancel().catch(() => {});
      await close();
    }
  });
});
