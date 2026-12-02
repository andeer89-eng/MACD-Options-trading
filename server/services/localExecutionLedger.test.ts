import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalExecutionLedger } from './localExecutionLedger.ts';
import { ExecutionLedgerConflictError, verifyExecutionLedgerChain } from './executionLedger.ts';

test('localExecutionLedger appends hash-chained events and enforces intent transitions', async () => {
  let clock = Date.parse('2026-12-01T15:00:00.000Z');
  const ledger = createLocalExecutionLedger({ persistencePath: null, now: () => clock });

  const e1 = await ledger.append({
    eventType: 'ORDER_INTENT_CREATED',
    clientOrderId: 'manual_AAPL_1',
    symbol: 'AAPL',
    occurredAt: new Date(clock).toISOString(),
    payload: { intentState: 'CREATED', side: 'buy', qty: 2 },
  });
  clock += 1000;
  const e2 = await ledger.append({
    eventType: 'ORDER_RISK_APPROVED',
    clientOrderId: 'manual_AAPL_1',
    symbol: 'AAPL',
    occurredAt: new Date(clock).toISOString(),
    payload: { intentState: 'RISK_APPROVED', side: 'buy', qty: 2 },
  });
  clock += 1000;
  await ledger.append({
    eventType: 'ORDER_SUBMISSION_PENDING',
    clientOrderId: 'manual_AAPL_1',
    symbol: 'AAPL',
    occurredAt: new Date(clock).toISOString(),
    payload: { intentState: 'SUBMISSION_PENDING', side: 'buy', qty: 2 },
  });
  clock += 1000;
  const e4 = await ledger.append({
    eventType: 'ORDER_SUBMITTED',
    clientOrderId: 'manual_AAPL_1',
    brokerOrderId: 'broker-123',
    symbol: 'AAPL',
    occurredAt: new Date(clock).toISOString(),
    payload: { intentState: 'SUBMITTED', status: 'accepted' },
  });

  assert.equal(e1.sequence, 1);
  assert.equal(e2.prevHash, e1.entryHash);
  assert.equal(e4.sequence, 4);

  const events = await ledger.readEvents('manual_AAPL_1');
  const verification = verifyExecutionLedgerChain(events);
  assert.equal(verification.valid, true);
  assert.equal(verification.length, 4);

  await assert.rejects(
    () =>
      ledger.append({
        eventType: 'ORDER_INTENT_CREATED',
        clientOrderId: 'manual_AAPL_1',
        symbol: 'AAPL',
        occurredAt: new Date(clock + 1000).toISOString(),
        payload: { intentState: 'CREATED' },
      }),
    ExecutionLedgerConflictError,
  );
});

test('localExecutionLedger enforces CAS on trading control and kill switch disarm', async () => {
  const ledger = createLocalExecutionLedger({ persistencePath: null });
  const initial = await ledger.getTradingControl('owner-1');
  assert.equal(initial.version, 0);
  assert.equal(initial.stockBotEnabled, false);
  assert.equal(initial.optionBotEnabled, false);

  const armed = await ledger.setTradingControl('owner-1', {
    stockBotEnabled: true,
    optionBotEnabled: true,
    killSwitchEnabled: false,
    expectedVersion: 0,
  });
  assert.equal(armed.version, 1);
  assert.equal(armed.stockBotEnabled, true);
  assert.equal(armed.optionBotEnabled, true);

  await assert.rejects(
    () =>
      ledger.setTradingControl('owner-1', {
        stockBotEnabled: false,
        optionBotEnabled: false,
        killSwitchEnabled: false,
        expectedVersion: 0,
      }),
    ExecutionLedgerConflictError,
  );

  const killed = await ledger.setTradingControl('owner-1', {
    stockBotEnabled: true,
    optionBotEnabled: true,
    killSwitchEnabled: true,
    expectedVersion: 1,
  });
  assert.equal(killed.killSwitchEnabled, true);
  assert.equal(killed.stockBotEnabled, false);
  assert.equal(killed.optionBotEnabled, false);
});

test('localExecutionLedger persists trading control and risk leases across reloads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ledger-test-'));
  const dbFile = path.join(tmpDir, 'ledger.json');
  try {
    const ledgerA = createLocalExecutionLedger({ persistencePath: dbFile });
    await ledgerA.setTradingControl('uid123', {
      stockBotEnabled: true,
      optionBotEnabled: false,
      killSwitchEnabled: false,
      expectedVersion: 0,
    });
    const lease = await ledgerA.acquireAccountRiskLease({
      accountId: 'PA12345',
      clientOrderId: 'ord-1',
      leaseMs: 30_000,
    });
    assert.ok(lease && lease.fencingToken === 1);
    assert.equal(
      await ledgerA.reserveAccountRiskReservation({
        accountId: 'PA12345',
        clientOrderId: 'ord-1',
        fencingToken: 1,
        symbol: 'SPY',
        assetClass: 'us_equity',
        side: 'buy',
        qty: 2,
        exposureUsd: 1100,
        baselinePositionQty: 0,
        source: 'MANUAL',
      }),
      true,
    );

    const ledgerB = createLocalExecutionLedger({ persistencePath: dbFile });
    const reloaded = await ledgerB.getTradingControl('uid123');
    assert.equal(reloaded.version, 1);
    assert.equal(reloaded.stockBotEnabled, true);
    const reservations = await ledgerB.listAccountRiskReservations('PA12345');
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].symbol, 'SPY');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
