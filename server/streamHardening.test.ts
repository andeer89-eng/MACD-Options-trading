import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type CreateAppOptions } from '../server.ts';
import { createStreamWriter, type StreamRejectionEvent } from './routes/stream.ts';

async function startApp(options: CreateAppOptions = {}) {
  const { app } = await createApp({
    attachFrontend: false,
    fetchYahooDataOverride: async () => [],
    ...options,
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

describe('GET /api/stream connection limits', () => {
  it('caps streams per client without letting one client block another, and releases slots on close', async () => {
    const { baseUrl, close } = await startApp({
      trustProxyOverride: 1,
      streamPulseIntervalMs: 60_000,
      streamMaxConcurrentConnectionsOverride: 4,
      streamMaxConcurrentConnectionsPerClientOverride: 2,
    });
    const open: Response[] = [];
    const stream = (client: string) => fetch(`${baseUrl}/api/stream`, {
      headers: { 'X-Forwarded-For': client },
    });
    try {
      for (let i = 0; i < 2; i++) {
        const res = await stream('198.51.100.1');
        assert.equal(res.status, 200, `first client's stream ${i + 1} should open`);
        open.push(res);
      }

      const firstClientRefused = await stream('198.51.100.1');
      assert.equal(firstClientRefused.status, 503, 'the first client must hit its own cap');
      assert.equal(firstClientRefused.headers.get('retry-after'), '5');
      assert.equal(firstClientRefused.headers.get('cache-control'), 'no-store');
      await firstClientRefused.arrayBuffer();

      const secondClient = await stream('198.51.100.2');
      assert.equal(secondClient.status, 200, 'a different client must still get a stream');
      open.push(secondClient);

      await open[0].body?.cancel();
      await delay(150);
      const reopened = await stream('198.51.100.1');
      assert.equal(reopened.status, 200, 'closing a stream must release that client slot');
      open.push(reopened);
    } finally {
      for (const res of open) await res.body?.cancel().catch(() => {});
      await close();
    }
  });

  it('logs the per-client rejection reason and reports it in system-health', async () => {
    const rejections: StreamRejectionEvent[] = [];
    const { baseUrl, close } = await startApp({
      trustProxyOverride: 1,
      streamPulseIntervalMs: 60_000,
      streamMaxConcurrentConnectionsOverride: 4,
      streamMaxConcurrentConnectionsPerClientOverride: 1,
      streamLogOverride: (event) => rejections.push(event),
    });
    const stream = (client: string) => fetch(`${baseUrl}/api/stream`, {
      headers: { 'X-Forwarded-For': client },
    });
    const open: Response[] = [];
    try {
      const first = await stream('198.51.100.1');
      assert.equal(first.status, 200);
      open.push(first);

      const refused = await stream('198.51.100.1');
      assert.equal(refused.status, 503);
      await refused.arrayBuffer();

      assert.equal(rejections.length, 1, 'the capacity rejection must be logged');
      assert.deepEqual(
        { event: rejections[0].event, reason: rejections[0].reason, key: rejections[0].key },
        { event: 'stream_rejected', reason: 'client_cap', key: '198.51.100.1' }
      );
      assert.equal(rejections[0].maxConcurrentConnectionsPerClient, 1);

      const health = (await (await fetch(`${baseUrl}/api/system-health`)).json()) as any;
      assert.equal(health.streams.openConnections, 1);
      assert.equal(health.streams.clients, 1);
      assert.equal(health.streams.rejectedForClientCap, 1);
      assert.equal(health.streams.rejectedForProcessCap, 0);
    } finally {
      for (const res of open) await res.body?.cancel().catch(() => {});
      await close();
    }
  });

  it('reports process-capacity rejections separately from per-client ones', async () => {
    const rejections: StreamRejectionEvent[] = [];
    const { baseUrl, close } = await startApp({
      trustProxyOverride: 1,
      streamPulseIntervalMs: 60_000,
      streamMaxConcurrentConnectionsOverride: 1,
      streamMaxConcurrentConnectionsPerClientOverride: 5,
      streamLogOverride: (event) => rejections.push(event),
    });
    const open: Response[] = [];
    try {
      const first = await fetch(`${baseUrl}/api/stream`, { headers: { 'X-Forwarded-For': '198.51.100.1' } });
      assert.equal(first.status, 200);
      open.push(first);

      const refused = await fetch(`${baseUrl}/api/stream`, { headers: { 'X-Forwarded-For': '198.51.100.2' } });
      assert.equal(refused.status, 503, 'a second client still hits the process cap');
      await refused.arrayBuffer();

      assert.equal(rejections.length, 1);
      assert.equal(rejections[0].reason, 'process_cap');
      assert.equal(rejections[0].key, '198.51.100.2', 'the log names the client that was refused');
      assert.equal(rejections[0].openConnections, 1);

      const health = (await (await fetch(`${baseUrl}/api/system-health`)).json()) as any;
      assert.equal(health.streams.rejectedForProcessCap, 1);
      assert.equal(health.streams.rejectedForClientCap, 0);
    } finally {
      for (const res of open) await res.body?.cancel().catch(() => {});
      await close();
    }
  });

  it('limits stream connection attempts to 10 per minute per client', async () => {
    const { baseUrl, close } = await startApp({ streamPulseIntervalMs: 60_000 });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/api/stream`);
        assert.equal(res.status, 200, `stream attempt ${i + 1}`);
        await res.body?.cancel();
      }

      const blocked = await fetch(`${baseUrl}/api/stream`);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get('retry-after'), '60');
      assert.equal(blocked.headers.get('cache-control'), 'no-store');
      await blocked.arrayBuffer();
    } finally {
      await close();
    }
  });
});

function fakeSink() {
  const chunks: string[] = [];
  let drain: (() => void) | null = null;
  let accepting = true;
  const sink = {
    writableEnded: false,
    destroyed: false,
    chunks,
    /** Makes the next `write` report backpressure, like a socket that stopped draining. */
    block() {
      accepting = false;
    },
    write(chunk: string) {
      chunks.push(chunk);
      return accepting;
    },
    on(event: 'drain', listener: () => void) {
      if (event === 'drain') drain = listener;
      return sink;
    },
    drain() {
      drain?.();
    },
  };
  return sink;
}

describe('stream writer backpressure', () => {
  it('drops pulses while the socket is backed up and resumes after drain', () => {
    const res = fakeSink();
    const write = createStreamWriter(res);

    write('market-pulse', { n: 1 });
    assert.equal(res.chunks.length, 1);
    assert.equal(res.chunks[0], 'event: market-pulse\ndata: {"n":1}\n\n');

    res.block();
    write('market-pulse', { n: 2 });
    assert.equal(res.chunks.length, 2, 'the write that reported backpressure is kept');

    write('market-pulse', { n: 3 });
    assert.equal(res.chunks.length, 2, 'a pulse is dropped while the buffer is full');

    res.drain();
    write('market-pulse', { n: 4 });
    assert.equal(res.chunks.length, 3);
    assert.equal(res.chunks[2], 'event: market-pulse\ndata: {"n":4}\n\n');
  });

  it('writes nothing to a finished or destroyed response', () => {
    const res = fakeSink();
    const write = createStreamWriter(res);

    res.writableEnded = true;
    write('market-pulse', { n: 1 });
    assert.equal(res.chunks.length, 0);

    res.writableEnded = false;
    res.destroyed = true;
    write('market-pulse', { n: 2 });
    assert.equal(res.chunks.length, 0);
  });
});
