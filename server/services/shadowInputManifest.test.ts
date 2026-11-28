import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalShadowJson,
  createShadowInputManifest,
  digestShadowInput,
} from './shadowInputManifest.ts';

test('canonical shadow JSON and digests are independent of object insertion order', () => {
  assert.equal(canonicalShadowJson({ z: 1, a: { y: 2, b: true } }), '{"a":{"b":true,"y":2},"z":1}');
  assert.equal(digestShadowInput({ z: 1, a: 2 }), digestShadowInput({ a: 2, z: 1 }));
});

test('shadow input manifest versions and fingerprints each independent input domain', () => {
  const base = {
    assetClass: 'STOCK' as const,
    strategyVersion: 'SERVER_STOCK_SHADOW_V1',
    capturedAt: '2026-11-28T12:00:00.000Z',
    config: { symbols: ['AAPL'] },
    brokerSnapshot: { equity: 100_000 },
    marketData: { provider: 'YAHOO_FINANCE', bars: 80 },
    marketHealth: null,
  };
  const manifest = createShadowInputManifest(base);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.assetClass, 'STOCK');
  assert.equal(manifest.strategyVersion, 'SERVER_STOCK_SHADOW_V1');
  for (const digest of [
    manifest.configDigest,
    manifest.brokerSnapshotDigest,
    manifest.marketDataDigest,
    manifest.marketHealthDigest,
  ]) assert.match(digest, /^[a-f0-9]{64}$/);

  assert.notEqual(
    manifest.configDigest,
    createShadowInputManifest({ ...base, config: { symbols: ['NVDA'] } }).configDigest,
  );
  assert.notEqual(
    manifest.brokerSnapshotDigest,
    createShadowInputManifest({ ...base, brokerSnapshot: { equity: 99_000 } }).brokerSnapshotDigest,
  );
  assert.notEqual(
    manifest.marketDataDigest,
    createShadowInputManifest({ ...base, marketData: { provider: 'YAHOO_FINANCE', bars: 81 } }).marketDataDigest,
  );
  assert.notEqual(
    manifest.marketHealthDigest,
    createShadowInputManifest({ ...base, marketHealth: { allowNewEntries: false } }).marketHealthDigest,
  );
});

test('shadow input manifest rejects invalid metadata', () => {
  assert.throws(() => createShadowInputManifest({
    assetClass: 'OPTION',
    strategyVersion: ' ',
    capturedAt: 'not-a-date',
    config: {},
    brokerSnapshot: {},
    marketData: {},
    marketHealth: null,
  }), /Invalid shadow input manifest metadata/);
});
