import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveOptionsTargetDeltaPolicy } from './optionsDeltaPolicy.ts';

test('learned OPTION delta cap limits a higher configured target', () => {
  assert.deepEqual(resolveOptionsTargetDeltaPolicy(0.14, 0.10), {
    configuredTargetDelta: 0.14,
    calibratedMaxDelta: 0.10,
    effectiveTargetDelta: 0.10,
  });
});

test('learned OPTION delta cap never increases a more conservative configured target', () => {
  assert.deepEqual(resolveOptionsTargetDeltaPolicy(0.09, 0.12), {
    configuredTargetDelta: 0.09,
    calibratedMaxDelta: 0.12,
    effectiveTargetDelta: 0.09,
  });
});

test('missing learned memory preserves the configured target', () => {
  assert.deepEqual(resolveOptionsTargetDeltaPolicy(0.13), {
    configuredTargetDelta: 0.13,
    calibratedMaxDelta: null,
    effectiveTargetDelta: 0.13,
  });
});

test('configured target and learned cap are bounded to the supported short-put delta range', () => {
  assert.equal(resolveOptionsTargetDeltaPolicy(0.30, 0.50).effectiveTargetDelta, 0.16);
  assert.equal(resolveOptionsTargetDeltaPolicy(0.04, 0.05).effectiveTargetDelta, 0.08);
});

test('corrupt-but-present learned cap fails conservatively', () => {
  const result = resolveOptionsTargetDeltaPolicy(0.14, Number.NaN);
  assert.equal(result.calibratedMaxDelta, 0.08);
  assert.equal(result.effectiveTargetDelta, 0.08);
});
