import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGeminiCommitteeResponseCacheKey,
  digestGeminiRequest,
  GeminiCommitteeResponseCache,
} from './geminiCommitteeResponseCache.ts';

const digest = 'a'.repeat(64);

function key(overrides: Record<string, unknown> = {}) {
  return buildGeminiCommitteeResponseCacheKey({
    packSha256: digest,
    model: 'gemini-4-hydrogen',
    promptVersion: 'committee-v1',
    role: 'BULL',
    schemaVersion: 'agent-json-v1',
    requestDigest: 'b'.repeat(64),
    ...overrides,
  } as Parameters<typeof buildGeminiCommitteeResponseCacheKey>[0]);
}

test('cache identity changes for every required dimension and the full request digest', () => {
  const base = key();
  assert.notEqual(key({ packSha256: 'c'.repeat(64) }), base);
  assert.notEqual(key({ model: 'gemini-new' }), base);
  assert.notEqual(key({ promptVersion: 'committee-v2' }), base);
  assert.notEqual(key({ role: 'BEAR' }), base);
  assert.notEqual(key({ schemaVersion: 'agent-json-v2' }), base);
  assert.notEqual(key({ requestDigest: 'd'.repeat(64) }), base);
});

test('request digest canonicalizes schema key order but changes when prompt inputs change', () => {
  const first = digestGeminiRequest({
    systemInstruction: 'system',
    prompt: 'same prompt',
    responseSchema: { type: 'OBJECT', properties: { b: { type: 'STRING' }, a: { type: 'NUMBER' } } },
  });
  const reordered = digestGeminiRequest({
    systemInstruction: 'system',
    prompt: 'same prompt',
    responseSchema: { properties: { a: { type: 'NUMBER' }, b: { type: 'STRING' } }, type: 'OBJECT' },
  });
  assert.equal(first, reordered);
  assert.notEqual(first, digestGeminiRequest({
    systemInstruction: 'system changed',
    prompt: 'same prompt',
    responseSchema: { type: 'OBJECT', properties: { a: { type: 'NUMBER' }, b: { type: 'STRING' } } },
  }));
});

test('cache expires entries and never returns a stale value', () => {
  let now = 1_000;
  const cache = new GeminiCommitteeResponseCache({ maxEntries: 2, maxTtlMs: 100, now: () => now });
  const cacheKey = key();
  assert.equal(cache.set(cacheKey, { summary: 'fresh' }, 50), true);
  assert.deepEqual(cache.get(cacheKey), { summary: 'fresh' });
  now += 51;
  assert.equal(cache.get(cacheKey), null);
  assert.equal(cache.getStats().expired, 1);
  assert.equal(cache.getStats().entries, 0);
});

test('cache enforces bounded LRU eviction and returns defensive clones', () => {
  let now = 1_000;
  const cache = new GeminiCommitteeResponseCache({ maxEntries: 2, maxTtlMs: 10_000, now: () => now });
  const a = key({ requestDigest: 'a'.repeat(64) });
  const b = key({ requestDigest: 'b'.repeat(64) });
  const c = key({ requestDigest: 'c'.repeat(64) });
  cache.set(a, { nested: { value: 1 } }, 1_000);
  cache.set(b, { summary: 'B' }, 1_000);
  const aValue = cache.get<{ nested: { value: number } }>(a)!;
  aValue.nested.value = 99;
  assert.equal(cache.get<{ nested: { value: number } }>(a)!.nested.value, 1);
  cache.set(c, { summary: 'C' }, 1_000);
  assert.equal(cache.get(b), null);
  assert.ok(cache.get(a));
  assert.ok(cache.get(c));
  assert.equal(cache.getStats().evictions, 1);
});

test('same-key concurrent cache misses coalesce to one validated computation', async () => {
  const cache = new GeminiCommitteeResponseCache({ maxEntries: 5 });
  const cacheKey = key();
  let calls = 0;
  let release!: (value: { summary: string }) => void;
  const compute = () => {
    calls++;
    return new Promise<{ summary: string }>((resolve) => { release = resolve; });
  };
  const first = cache.getOrCompute(cacheKey, 1_000, compute, value => value.summary === 'valid');
  const second = cache.getOrCompute(cacheKey, 1_000, compute, value => value.summary === 'valid');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  release({ summary: 'valid' });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.value.summary, 'valid');
  assert.equal(b.value.summary, 'valid');
  assert.equal(a.coalesced, false);
  assert.equal(b.coalesced, true);
  assert.equal(cache.getStats().writes, 1);
  assert.equal(cache.getStats().coalesced, 1);
});

test('malformed provider output can be returned to caller but is never cached', async () => {
  const cache = new GeminiCommitteeResponseCache();
  const cacheKey = key();
  const first = await cache.getOrCompute(cacheKey, 1_000, async () => ({ summary: '' }), () => false);
  assert.equal(first.value.summary, '');
  assert.equal(cache.get(cacheKey), null);
  assert.equal(cache.getStats().skippedWrites, 1);
});
