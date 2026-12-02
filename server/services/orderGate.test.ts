import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateOrderSubmissionGate } from './orderGate.ts';

const sources = ['MANUAL', 'STOCK_BOT', 'OPTION_BOT'] as const;

test('order submission gate is open when no kill switch is set', () => {
  for (const source of sources) {
    assert.deepEqual(
      evaluateOrderSubmissionGate({ source, globalKillSwitch: false, ownerKillSwitch: false }),
      { allowed: true },
      `${source} must be allowed while trading is not halted`
    );
  }
});

test('the server kill switch blocks manual orders exactly like bot orders', () => {
  for (const source of sources) {
    const decision = evaluateOrderSubmissionGate({
      source,
      globalKillSwitch: true,
      ownerKillSwitch: false,
    });
    assert.equal(decision.allowed, false, `${source} must be blocked by the server kill switch`);
    if (decision.allowed) continue;
    assert.equal(decision.code, 'KILL_SWITCH');
    assert.match(decision.reason, /server kill switch/);
    assert.match(decision.reason, /close and order cancel endpoints remain available/i);
  }
});

test('risk-reducing orders pass through either kill switch', () => {
  const scopes = [
    [true, false],
    [false, true],
    [true, true],
  ] as const;
  for (const source of sources) {
    for (const [globalKillSwitch, ownerKillSwitch] of scopes) {
      assert.deepEqual(
        evaluateOrderSubmissionGate({ source, globalKillSwitch, ownerKillSwitch, isRiskReducing: true }),
        { allowed: true },
        `${source} must be able to reduce exposure while trading is halted`
      );
    }
  }
});

test('the persisted account kill switch blocks manual orders too', () => {
  const decision = evaluateOrderSubmissionGate({
    source: 'MANUAL',
    globalKillSwitch: false,
    ownerKillSwitch: true,
  });
  assert.equal(decision.allowed, false);
  if (decision.allowed) return;
  assert.equal(decision.code, 'KILL_SWITCH');
  assert.match(decision.reason, /account kill switch/);
});
