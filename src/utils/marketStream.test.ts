import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMarketStreamController,
  nextRetryDelay,
  retryAfterMs,
  type MarketStreamControllerOptions,
  type StreamRejection,
  type StreamResponseLike,
} from './marketStream';

/** Mid-point RNG, so a jittered delay equals the plain exponential one. */
const noJitter = () => 0.5;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function manualSchedule() {
  const pending: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];
  return {
    pending,
    delays: () => pending.map((entry) => entry.delayMs),
    schedule: (callback: () => void, delayMs: number) => {
      const entry = { callback, delayMs, cancelled: false };
      pending.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    runLast: () => {
      const entry = pending[pending.length - 1];
      assert.ok(entry, 'expected a scheduled retry');
      assert.equal(entry.cancelled, false, 'retry should not be cancelled');
      entry.callback();
    },
  };
}

/** A response the controller can stream into, so connection loss is driven by the test. */
function controllableStream() {
  const encoder = new TextEncoder();
  let writer: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
  });

  return {
    response: {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'text/event-stream; charset=utf-8' }),
      body,
    } as StreamResponseLike,
    push: (text: string) => writer?.enqueue(encoder.encode(text)),
    close: () => writer?.close(),
    fail: () => writer?.error(new Error('socket reset')),
  };
}

function fakeTransport() {
  const calls: { url: string; signal: AbortSignal }[] = [];
  const queue: (() => Promise<StreamResponseLike>)[] = [];

  return {
    calls,
    respond(handler: () => Promise<StreamResponseLike>) {
      queue.push(handler);
    },
    fetchImpl: async (url: string, init: { signal: AbortSignal }) => {
      calls.push({ url, signal: init.signal });
      const next = queue.shift();
      if (!next) throw new Error('unexpected fetch call');
      return next();
    },
  };
}

const refused = (status: number, headers: Record<string, string> = {}) =>
  async (): Promise<StreamResponseLike> => ({
    ok: false,
    status,
    headers: new Headers(headers),
    body: null,
  });

function createController(
  transport: ReturnType<typeof fakeTransport>,
  timer: ReturnType<typeof manualSchedule>,
  overrides: Partial<MarketStreamControllerOptions> = {}
) {
  return createMarketStreamController({
    url: '/api/stream',
    fetchImpl: transport.fetchImpl,
    onMessage: () => {},
    schedule: timer.schedule,
    random: noJitter,
    ...overrides,
  });
}

test('retryAfterMs reads delay-seconds, HTTP dates and rejects unusable values', () => {
  assert.equal(retryAfterMs('5', 0), 5_000);
  assert.equal(retryAfterMs(' 60 ', 0), 60_000);
  assert.equal(retryAfterMs('0', 0), 0);
  assert.equal(retryAfterMs(null, 0), null);
  assert.equal(retryAfterMs('   ', 0), null);
  assert.equal(retryAfterMs('not-a-date', 0), null);

  const now = Date.parse('2015-10-21T07:27:30Z');
  assert.equal(retryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', now), 30_000);
  assert.equal(retryAfterMs('Wed, 21 Oct 2015 07:27:00 GMT', now), 0, 'a past date never goes negative');

  assert.equal(retryAfterMs('999999', 0), 300_000, 'one header cannot stall every client for days');
});

test('nextRetryDelay doubles per attempt and stops at the ceiling', () => {
  assert.equal(nextRetryDelay(0, { random: noJitter }), 1_000);
  assert.equal(nextRetryDelay(1, { random: noJitter }), 2_000);
  assert.equal(nextRetryDelay(2, { random: noJitter }), 4_000);
  assert.equal(nextRetryDelay(3, { random: noJitter }), 8_000);
  assert.equal(nextRetryDelay(10, { random: noJitter }), 30_000);
  assert.equal(nextRetryDelay(0, { baseDelayMs: 500, maxDelayMs: 2_000, random: noJitter }), 500);
  assert.equal(nextRetryDelay(4, { baseDelayMs: 500, maxDelayMs: 2_000, random: noJitter }), 2_000);
});

test('nextRetryDelay spreads retries by ±20% and still honours the ceiling', () => {
  assert.equal(nextRetryDelay(0, { random: () => 0 }), 800, 'lower bound');
  assert.equal(nextRetryDelay(0, { random: () => 1 }), 1_200, 'upper bound');
  assert.equal(nextRetryDelay(3, { random: () => 0 }), 6_400);
  assert.equal(nextRetryDelay(10, { random: () => 1 }), 30_000, 'jitter cannot exceed the ceiling');
  assert.equal(nextRetryDelay(0, { jitterRatio: 0, random: () => 0 }), 1_000, 'jitter can be disabled');
});

test('waits for Retry-After on a 429 instead of retrying on the blind 1s backoff', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  const rejections: StreamRejection[] = [];
  const connection = controllableStream();
  transport.respond(refused(429, { 'Retry-After': '60' }));
  transport.respond(async () => connection.response);

  const controller = createController(transport, timer, {
    onRejected: (rejection) => rejections.push(rejection),
  });

  await tick();
  assert.deepEqual(timer.delays(), [60_000], 'the limiter asked for a whole minute');
  assert.deepEqual(rejections, [{ status: 429, retryAfterMs: 60_000, delayMs: 60_000 }]);
  assert.equal(transport.calls.length, 1, 'no retry before the header allows it');

  timer.runLast();
  await tick();
  assert.equal(transport.calls.length, 2);
  assert.equal(transport.calls[1].url, '/api/stream');

  controller.dispose();
});

test('treats Retry-After as a floor while the exponential backoff keeps growing', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  transport.respond(refused(429, { 'Retry-After': '1' }));
  transport.respond(refused(429, { 'Retry-After': '0' }));
  transport.respond(refused(503, { 'Retry-After': '5' }));

  const controller = createController(transport, timer);

  await tick();
  assert.deepEqual(timer.delays(), [1_000], 'the first delay follows the header');

  timer.runLast();
  await tick();
  assert.deepEqual(timer.delays(), [1_000, 2_000], 'Retry-After 0 cannot beat the backoff');

  timer.runLast();
  await tick();
  assert.deepEqual(timer.delays(), [1_000, 2_000, 5_000], 'the 503 capacity wait is honoured');

  controller.dispose();
});

test('jitters retries that have no Retry-After, but never below the header value', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  transport.respond(refused(429));
  transport.respond(refused(429, { 'Retry-After': '10' }));

  const controller = createController(transport, timer, { random: () => 0 });

  await tick();
  assert.deepEqual(timer.delays(), [800], '20% below the plain backoff');

  timer.runLast();
  await tick();
  assert.deepEqual(timer.delays(), [800, 10_000], 'jitter cannot pull a retry below the floor');

  controller.dispose();
});

test('parses SSE frames, ignores other events and resets the backoff once connected', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  const connection = controllableStream();
  const payloads: string[] = [];
  const states: boolean[] = [];
  transport.respond(refused(429));
  transport.respond(async () => connection.response);

  const controller = createController(transport, timer, {
    onMessage: (event) => payloads.push(event.data),
    onConnectedChange: (connected) => states.push(connected),
  });

  await tick();
  timer.runLast();
  await tick();
  assert.deepEqual(states, [], 'a 200 alone is not a live stream');

  connection.push('event: other\ndata: ignored\n\n');
  await tick();
  assert.deepEqual(payloads, [], 'a different event name is not the market pulse');
  assert.deepEqual(states, [], 'an unrelated event does not mark the stream connected');

  connection.push(': keepalive\r\nevent: market-pulse\r\ndata: {"a":1,\r\ndata: "b":2}\r\n\r\n');
  await tick();
  assert.deepEqual(payloads, ['{"a":1,\n"b":2}'], 'CRLF frames and multi-line data are assembled');
  assert.deepEqual(states, [true], 'the first real pulse marks the stream connected');

  connection.fail();
  await tick();
  assert.deepEqual(states, [true, false]);
  assert.deepEqual(timer.delays(), [1_000, 1_000], 'a delivered pulse resets the delay');

  controller.dispose();
});

test('keeps backing off when a proxy answers 200 with HTML instead of an event stream', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  const states: boolean[] = [];
  const htmlPage = async (): Promise<StreamResponseLike> => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'text/html' }),
    body: new Response('<html>sign in</html>').body,
  });
  transport.respond(htmlPage);
  transport.respond(htmlPage);
  transport.respond(htmlPage);

  const controller = createController(transport, timer, {
    onConnectedChange: (connected) => states.push(connected),
  });

  await tick();
  assert.deepEqual(timer.delays(), [1_000]);
  assert.deepEqual(states, [], 'an HTML page is not a connected stream');

  timer.runLast();
  await tick();
  assert.deepEqual(timer.delays(), [1_000, 2_000], 'the backoff grows instead of restarting at 1s');

  timer.runLast();
  await tick();
  assert.deepEqual(timer.delays(), [1_000, 2_000, 4_000]);

  controller.dispose();
});

test('reconnects when the server closes a healthy stream', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  const connection = controllableStream();
  const states: boolean[] = [];
  transport.respond(async () => connection.response);

  const controller = createController(transport, timer, {
    onConnectedChange: (connected) => states.push(connected),
  });

  await tick();
  connection.push('event: market-pulse\ndata: {"type":"connected"}\n\n');
  await tick();
  assert.deepEqual(states, [true]);

  connection.close();
  await tick();
  assert.deepEqual(states, [true, false], 'the closed stream is reported as disconnected');
  assert.deepEqual(timer.delays(), [1_000]);

  controller.dispose();
});

test('dispose aborts the in-flight request and never reconnects', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  const connection = controllableStream();
  transport.respond(async () => connection.response);

  const controller = createController(transport, timer);
  await tick();
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].signal.aborted, false);

  controller.dispose();
  assert.equal(transport.calls[0].signal.aborted, true, 'the socket must be released');

  connection.fail();
  await tick();
  assert.deepEqual(timer.delays(), []);
  assert.equal(transport.calls.length, 1);

  controller.dispose();
});

test('a retry scheduled before dispose is cancelled', async () => {
  const timer = manualSchedule();
  const transport = fakeTransport();
  transport.respond(refused(429));

  const controller = createController(transport, timer);
  await tick();
  assert.deepEqual(timer.delays(), [1_000]);

  controller.dispose();
  const pending = timer.pending[0];
  assert.equal(pending.cancelled, true);
  pending.callback();
  await tick();

  assert.equal(transport.calls.length, 1, 'a pending retry must not reconnect after dispose');
});
