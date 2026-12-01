import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeminiRequestGovernor,
  GeminiRequestGovernorError,
  type GeminiRequestContext,
} from './geminiRequestGovernor.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const context = (cycleId: string, deadlineAt = Date.now() + 2_000): GeminiRequestContext => ({
  cycleId,
  model: 'gemini-test',
  promptVersion: 'committee-test-v1',
  role: 'BULL',
  kind: 'AGENT',
  deadlineAt,
});

test('enforces a shared concurrency ceiling and records provider token usage', async () => {
  const governor = new GeminiRequestGovernor({
    maxConcurrent: 2,
    maxQueue: 8,
    requestTimeoutMs: 1_000,
  });
  let active = 0;
  let maximumActive = 0;

  const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    governor.run({ ...context('cycle-a'), role: 'ROLE_' + index }, async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await wait(12);
      active -= 1;
      return {
        text: '{"ok":true}',
        usageMetadata: {
          promptTokenCount: 100 + index,
          candidatesTokenCount: 20,
          totalTokenCount: 120 + index,
        },
      };
    }),
  ));

  assert.equal(results.length, 8);
  assert.equal(maximumActive, 2);
  assert.equal(governor.activeRequests, 0);
  assert.equal(governor.queuedRequests, 0);
  const records = governor.getUsageSnapshot('cycle-a');
  assert.equal(records.length, 8);
  assert.ok(records.every((record) => record.status === 'SUCCESS'));
  assert.equal(records[0].promptTokenCount, 100);
  assert.equal(records[0].totalTokenCount, 120);
});

test('rejects new work when the bounded process queue is full', async () => {
  const governor = new GeminiRequestGovernor({
    maxConcurrent: 1,
    maxQueue: 1,
    requestTimeoutMs: 1_000,
  });
  let releaseFirst!: (value: string) => void;

  const first = governor.run(context('first'), () =>
    new Promise<string>((resolve) => { releaseFirst = resolve; }),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(governor.activeRequests, 1);

  const second = governor.run(context('second'), async () => 'second-result');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(governor.queuedRequests, 1);

  await assert.rejects(
    governor.run(context('third'), async () => 'must-not-run'),
    (error: unknown) => error instanceof GeminiRequestGovernorError &&
      error.code === 'GEMINI_REQUEST_QUEUE_FULL',
  );

  releaseFirst('first-result');
  assert.equal(await first, 'first-result');
  assert.equal(await second, 'second-result');
  assert.equal(governor.activeRequests, 0);
  assert.equal(governor.queuedRequests, 0);
  assert.ok(governor.getUsageSnapshot('third').some((record) => record.status === 'QUEUE_REJECTED'));
});

test('caller timeout does not release concurrency until the upstream request settles', async () => {
  const governor = new GeminiRequestGovernor({
    maxConcurrent: 1,
    maxQueue: 1,
    requestTimeoutMs: 35,
  });
  let finishUpstream!: (value: string) => void;

  const first = governor.run(context('timeout-cycle'), () =>
    new Promise<string>((resolve) => { finishUpstream = resolve; }),
  );

  await assert.rejects(
    first,
    (error: unknown) => error instanceof GeminiRequestGovernorError &&
      error.code === 'GEMINI_REQUEST_TIMEOUT',
  );
  assert.equal(governor.activeRequests, 1);

  let secondStarted = false;
  const second = governor.run(context('after-timeout'), async () => {
    secondStarted = true;
    return 'second';
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(governor.queuedRequests, 1);
  assert.equal(secondStarted, false);

  finishUpstream('late-provider-response');
  assert.equal(await second, 'second');
  assert.equal(secondStarted, true);
  assert.equal(governor.activeRequests, 0);

  const firstRecords = governor.getUsageSnapshot('timeout-cycle');
  assert.equal(firstRecords.length, 1);
  assert.equal(firstRecords[0].status, 'TIMEOUT');
  assert.equal(firstRecords[0].errorCode, 'GEMINI_REQUEST_TIMEOUT');
});

test('cycle-wide deadline takes precedence over a longer per-request timeout', async () => {
  const governor = new GeminiRequestGovernor({
    maxConcurrent: 1,
    maxQueue: 1,
    requestTimeoutMs: 1_000,
  });
  const deadlineAt = Date.now() + 25;
  let finishUpstream!: (value: string) => void;

  const pending = governor.run(context('cycle-deadline', deadlineAt), () =>
    new Promise<string>((resolve) => { finishUpstream = resolve; }),
  );
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof GeminiRequestGovernorError &&
      error.code === 'GEMINI_CYCLE_DEADLINE_EXCEEDED',
  );
  assert.equal(governor.activeRequests, 1);
  finishUpstream('late');
  await wait(0);
  assert.equal(governor.activeRequests, 0);
  assert.equal(governor.getUsageSnapshot('cycle-deadline')[0].status, 'TIMEOUT');
});


test('enforces a sliding-window request rate in addition to concurrent request limits', async () => {
  const governor = new GeminiRequestGovernor({
    maxConcurrent: 2,
    maxQueue: 2,
    maxRequestsPerMinute: 1,
    rateLimitWindowMs: 100,
    requestTimeoutMs: 500,
  });
  const starts: number[] = [];

  const first = governor.run(context('rate-first'), async () => {
    starts.push(Date.now());
    await wait(10);
    return 'first';
  });
  const second = governor.run(context('rate-second'), async () => {
    starts.push(Date.now());
    return 'second';
  });

  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 75, 'second provider request must respect the configured sliding window');
  assert.equal(governor.activeRequests, 0);
  assert.equal(governor.queuedRequests, 0);
});

test('provider failures are recorded without retaining prompt or response bodies', async () => {
  const governor = new GeminiRequestGovernor({ maxConcurrent: 1, maxQueue: 0, requestTimeoutMs: 500 });
  await assert.rejects(
    governor.run(context('failure-cycle'), async () => {
      const error = new Error('simulated provider unavailable') as Error & { code: string };
      error.code = 'UPSTREAM_503';
      throw error;
    }),
    /simulated provider unavailable/,
  );

  const [record] = governor.getUsageSnapshot('failure-cycle');
  assert.equal(record.status, 'FAILED');
  assert.equal(record.errorCode, 'UPSTREAM_503');
  assert.equal('prompt' in record, false);
  assert.equal('response' in record, false);
});
