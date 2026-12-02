import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePaperRuntimeStatus, type PaperRuntimeInput } from './paperRuntimeStatus.ts';

function input(overrides: Partial<PaperRuntimeInput> = {}): PaperRuntimeInput {
  return {
    brokerConfigured: true,
    brokerVerified: true,
    brokerMode: 'PAPER',
    paperEndpoint: 'https://paper-api.alpaca.markets',
    paperViolation: false,
    executionMasterEnabled: true,
    globalKillSwitchEnabled: false,
    ownerControl: {
      stockBotEnabled: true,
      optionBotEnabled: true,
      killSwitchEnabled: false,
      version: 1,
    },
    ...overrides,
  };
}

test('Paper runtime enables routing only for explicitly armed owner bots', () => {
  const status = evaluatePaperRuntimeStatus(input());
  assert.equal(status.paperOnly, true);
  assert.equal(status.status, 'PAPER_READY');
  assert.equal(status.stockOrderRoutingEnabled, true);
  assert.equal(status.optionOrderRoutingEnabled, true);
});

test('Paper runtime blocks both bot routes when the global kill switch is on', () => {
  const status = evaluatePaperRuntimeStatus(input({ globalKillSwitchEnabled: true }));
  assert.equal(status.status, 'PAPER_SAFETY_BLOCKED');
  assert.equal(status.stockOrderRoutingEnabled, false);
  assert.equal(status.optionOrderRoutingEnabled, false);
});

test('Paper runtime blocks an untrusted broker endpoint even when credentials are present', () => {
  const status = evaluatePaperRuntimeStatus(input({
    brokerMode: 'PAPER',
    paperEndpoint: 'https://api.alpaca.markets',
  }));
  assert.equal(status.paperOnly, false);
  assert.equal(status.status, 'PAPER_SAFETY_BLOCKED');
  assert.equal(status.stockOrderRoutingEnabled, false);
});

test('Paper runtime never enables order routing without an owner control record', () => {
  const status = evaluatePaperRuntimeStatus(input({ ownerControl: null }));
  assert.equal(status.ownerControlAvailable, false);
  assert.equal(status.stockOrderRoutingEnabled, false);
  assert.equal(status.optionOrderRoutingEnabled, false);
  assert.equal(status.status, 'PAPER_BOTS_DISARMED');
});

test('Paper runtime independently reports Stock and Option arming states', () => {
  const status = evaluatePaperRuntimeStatus(input({
    ownerControl: {
      stockBotEnabled: true,
      optionBotEnabled: false,
      killSwitchEnabled: false,
      version: 5,
    },
  }));
  assert.equal(status.stockOrderRoutingEnabled, true);
  assert.equal(status.optionOrderRoutingEnabled, false);
});

test('Paper runtime keeps order routing blocked until the Alpaca Paper account is verified', () => {
  const status = evaluatePaperRuntimeStatus(input({ brokerVerified: false }));
  assert.equal(status.status, 'PAPER_BROKER_UNVERIFIED');
  assert.equal(status.paperOnly, true);
  assert.equal(status.stockOrderRoutingEnabled, false);
  assert.equal(status.optionOrderRoutingEnabled, false);
});
