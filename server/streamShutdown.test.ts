import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, createGracefulShutdown } from '../server.ts';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Fails fast instead of letting a hung shutdown stall the suite. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error(message);
    }),
  ]);
}

function fakeServer() {
  const calls: string[] = [];
  let finishClose: (() => void) | null = null;

  return {
    calls,
    server: {
      close(callback: () => void) {
        calls.push('server.close');
        finishClose = callback;
        return this;
      },
      closeAllConnections() {
        calls.push('closeAllConnections');
      },
    },
    finishClose() {
      assert.ok(finishClose, 'server.close must be called');
      finishClose();
    },
  };
}

describe('SSE streams during shutdown', () => {
  it('ends the open streams so the server can close instead of hanging', async () => {
    const { app, closeStreams } = await createApp({
      attachFrontend: false,
      fetchYahooDataOverride: async () => [],
      streamPulseIntervalMs: 60_000,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/stream`);
      assert.equal(res.status, 200);

      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.match(new TextDecoder().decode(first.value), /event: market-pulse/);

      // A stream that nobody ends is exactly what keeps a deploying process alive.
      closeStreams();

      const ended = await withTimeout(reader.read(), 2_000, 'the shutdown did not end the stream');
      assert.equal(ended.done, true, 'the client sees a clean end of stream');

      const health = (await (await fetch(`${baseUrl}/api/system-health`)).json()) as any;
      assert.equal(health.streams.openConnections, 0, 'the closed stream released its slot');

      await withTimeout(
        new Promise<void>((resolve) => server.close(() => resolve())),
        2_000,
        'server.close() hung on an open stream'
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ends the streams before closing the server and exits once it closes', () => {
    const fake = fakeServer();
    const exitCodes: number[] = [];
    const shutdown = createGracefulShutdown({
      server: fake.server,
      closeStreams: () => fake.calls.push('closeStreams'),
      exit: (code) => exitCodes.push(code),
      log: () => {},
    });

    shutdown('SIGTERM');
    assert.deepEqual(fake.calls, ['closeStreams', 'server.close']);
    assert.deepEqual(exitCodes, [], 'the process stays alive while requests drain');

    fake.finishClose();
    assert.deepEqual(exitCodes, [0]);

    shutdown('SIGTERM');
    assert.deepEqual(fake.calls, ['closeStreams', 'server.close'], 'a repeated signal is ignored');
  });

  it('drops the remaining connections once the grace period expires', async () => {
    const fake = fakeServer();
    const shutdown = createGracefulShutdown({
      server: fake.server,
      closeStreams: () => {},
      graceMs: 10,
      exit: () => {},
      log: () => {},
    });

    shutdown('SIGTERM');
    assert.deepEqual(fake.calls, ['server.close'], 'connections get a chance to drain first');

    await delay(40);
    assert.ok(
      fake.calls.includes('closeAllConnections'),
      'a stuck connection must not block the deploy forever'
    );
  });
});
