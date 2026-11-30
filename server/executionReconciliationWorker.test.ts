import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionReconciliationWorker } from './services/executionReconciliationWorker.ts';

describe('Automated execution reconciliation worker', () => {
  it('reconciles active orders and skips terminal orders', async () => {
    const appended: any[] = [];
    const resolvedAlerts: any[] = [];
    const ledger = {
      listTrackedOrders: async () => [
        { clientOrderId: 'active-1', brokerOrderId: 'broker-1', symbol: 'AAPL', status: 'partially_filled', lastEventType: 'ORDER_SUBMITTED', updatedAt: '2026-11-27T12:00:00Z' },
        { clientOrderId: 'done-1', brokerOrderId: 'broker-2', symbol: 'MSFT', status: 'filled', lastEventType: 'RECONCILIATION', updatedAt: '2026-11-27T12:00:00Z' },
      ],
      append: async (event: any) => {
        appended.push(event);
        return { ...event, sequence: appended.length };
      },
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async (...args: any[]) => { resolvedAlerts.push(args); },
    };
    const alpaca = {
      getExecutionSnapshot: async (clientOrderId: string) => ({
        order: {
          id: 'broker-1',
          client_order_id: clientOrderId,
          symbol: 'AAPL',
          side: 'buy',
          qty: '3',
          filled_qty: '2',
          filled_avg_price: '190.25',
          status: 'partially_filled',
          submitted_at: '2026-11-27T12:00:00.000Z',
          updated_at: '2026-11-27T12:02:00.000Z',
        },
        fills: [
          { id: 'activity-1', order_id: 'broker-1', side: 'buy', qty: '1', price: '190.00', transaction_time: '2026-11-27T12:01:00.000Z' },
          { id: 'activity-2', order_id: 'broker-1', side: 'buy', qty: '1', price: '190.50', transaction_time: '2026-11-27T12:02:00.000Z' },
        ],
        fillHistoryComplete: true,
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.scanned, 2);
    assert.equal(result.reconciled, 1);
    assert.equal(result.skippedTerminal, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(appended.map(event => event.eventType), ['FILL_RECORDED', 'FILL_RECORDED', 'RECONCILIATION']);
    assert.equal(worker.getStatus().lastRun?.reconciled, 1);
    assert.equal(resolvedAlerts.length, 2);
    assert.ok(resolvedAlerts.some(args => String(args[0]).startsWith('worker-order-')));
    assert.ok(resolvedAlerts.some(args => args[0] === 'worker-infrastructure'));
  });

  it('fails closed and raises a deduplicated order alert when fill history is incomplete', async () => {
    const appended: any[] = [];
    const raisedAlerts: any[] = [];
    const ledger = {
      listTrackedOrders: async () => [
        { clientOrderId: 'active-2', brokerOrderId: 'broker-2', symbol: 'NVDA', status: 'new', lastEventType: 'ORDER_SUBMITTED', updatedAt: '2026-11-27T12:00:00Z' },
      ],
      append: async (event: any) => { appended.push(event); return event; },
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async (alert: any) => { raisedAlerts.push(alert); },
      resolveOperationalAlert: async () => {},
    };
    const alpaca = {
      getExecutionSnapshot: async () => ({
        order: { id: 'broker-2', client_order_id: 'active-2', symbol: 'NVDA', qty: '1', filled_qty: '0', status: 'new' },
        fills: [],
        fillHistoryComplete: false,
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.failed, 1);
    assert.equal(appended.length, 0);
    assert.match(result.errors[0].error, /incomplete/);
    assert.equal(raisedAlerts.length, 1);
    assert.equal(raisedAlerts[0].type, 'ORDER_RECONCILIATION_FAILURE');
    assert.equal(raisedAlerts[0].severity, 'WARNING');
  });
  it('clears a persistent risk reservation only after terminal fills match the broker position delta', async () => {
    const appended: any[] = [];
    const resolvedReservations: any[] = [];
    const reservation = {
      clientOrderId: 'reserved-entry-1',
      symbol: 'AAPL',
      assetClass: 'us_equity',
      side: 'buy' as const,
      qty: 2,
      exposureUsd: 400,
      baselinePositionQty: 0,
      status: 'SUBMITTED' as const,
    };
    const ledger = {
      listTrackedOrders: async () => [
        { clientOrderId: reservation.clientOrderId, brokerOrderId: 'broker-reserved-1', symbol: 'AAPL', status: 'submitted', lastEventType: 'ORDER_SUBMITTED', updatedAt: '2026-11-30T12:00:00Z' },
      ],
      append: async (event: any) => { appended.push(event); return { ...event, sequence: appended.length }; },
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async () => {},
      listAccountRiskReservations: async () => [reservation],
      resolveAccountRiskReservation: async (input: any) => { resolvedReservations.push(input); return true; },
    };
    const alpaca = {
      getExecutionSnapshot: async () => ({
        order: {
          id: 'broker-reserved-1',
          client_order_id: reservation.clientOrderId,
          symbol: 'AAPL',
          side: 'buy',
          qty: '2',
          filled_qty: '2',
          status: 'filled',
          submitted_at: '2026-11-30T12:00:00.000Z',
          filled_at: '2026-11-30T12:01:00.000Z',
        },
        fills: [
          { id: 'fill-reserved-1', order_id: 'broker-reserved-1', symbol: 'AAPL', side: 'buy', qty: '2', price: '200', transaction_time: '2026-11-30T12:01:00.000Z' },
        ],
        fillHistoryComplete: true,
      }),
      getOverview: async () => ({
        account: { id: 'paper-account-reservation-1' },
        orderHistoryComplete: true,
        fillHistoryComplete: true,
        orders: [{
          id: 'broker-reserved-1',
          client_order_id: reservation.clientOrderId,
          symbol: 'AAPL',
          side: 'buy',
          qty: 2,
          status: 'filled',
          filled_qty: 2,
        }],
        positions: [{ symbol: 'AAPL', side: 'long', qty: 2 }],
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.reconciled, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(resolvedReservations, [{
      accountId: 'paper-account-reservation-1',
      clientOrderId: reservation.clientOrderId,
    }]);
  });

  it('releases a replaced order reservation only after zero-fill position parity is confirmed', async () => {
    const resolvedReservations: any[] = [];
    const reservation = {
      clientOrderId: 'replaced-order-reservation',
      symbol: 'AAPL',
      assetClass: 'us_equity',
      side: 'buy' as const,
      qty: 2,
      exposureUsd: 400,
      baselinePositionQty: 0,
      status: 'SUBMITTED' as const,
    };
    const ledger = {
      listTrackedOrders: async () => [],
      append: async (event: any) => event,
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async () => {},
      listAccountRiskReservations: async () => [reservation],
      resolveAccountRiskReservation: async (input: any) => { resolvedReservations.push(input); return true; },
    };
    const alpaca = {
      getExecutionSnapshot: async () => ({
        order: {
          id: 'broker-replaced-order',
          client_order_id: reservation.clientOrderId,
          symbol: 'AAPL',
          side: 'buy',
          qty: '2',
          filled_qty: '0',
          status: 'replaced',
          submitted_at: '2026-11-30T12:00:00.000Z',
        },
        fills: [],
        fillHistoryComplete: true,
      }),
      getOverview: async () => ({
        account: { id: 'paper-account-replaced' },
        orderHistoryComplete: true,
        fillHistoryComplete: true,
        orders: [{
          id: 'broker-replaced-order',
          client_order_id: reservation.clientOrderId,
          symbol: 'AAPL',
          side: 'buy',
          qty: 2,
          status: 'replaced',
          filled_qty: 0,
        }],
        positions: [],
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.failed, 0);
    assert.deepEqual(resolvedReservations, [{
      accountId: 'paper-account-replaced',
      clientOrderId: reservation.clientOrderId,
    }]);
  });

  it('retains a risk reservation when client_order_id resolves to a different broker order payload', async () => {
    const resolvedReservations: any[] = [];
    const reservation = {
      clientOrderId: 'original-intent-001',
      symbol: 'AAPL',
      assetClass: 'us_equity',
      side: 'buy' as const,
      qty: 2,
      exposureUsd: 400,
      baselinePositionQty: 0,
      status: 'UNKNOWN' as const,
    };
    const ledger = {
      listTrackedOrders: async () => [],
      append: async (event: any) => event,
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async () => {},
      listAccountRiskReservations: async () => [reservation],
      resolveAccountRiskReservation: async (input: any) => { resolvedReservations.push(input); return true; },
    };
    const alpaca = {
      getExecutionSnapshot: async () => ({
        order: {
          id: 'broker-other-order',
          client_order_id: reservation.clientOrderId,
          symbol: 'MSFT',
          side: 'buy',
          qty: '2',
          filled_qty: '0',
          status: 'canceled',
          submitted_at: '2026-11-30T12:00:00.000Z',
        },
        fills: [],
        fillHistoryComplete: true,
      }),
      getOverview: async () => ({
        account: { id: 'paper-account-other-payload' },
        orderHistoryComplete: true,
        fillHistoryComplete: true,
        orders: [{
          id: 'broker-other-order',
          client_order_id: reservation.clientOrderId,
          symbol: 'MSFT',
          side: 'buy',
          qty: 2,
          status: 'canceled',
          filled_qty: 0,
        }],
        positions: [],
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.failed, 0);
    assert.deepEqual(resolvedReservations, []);
  });

  it('retains a risk reservation when the terminal broker order is not yet reflected in positions', async () => {
    const resolvedReservations: any[] = [];
    const reservation = {
      clientOrderId: 'reserved-entry-stale-position',
      symbol: 'MSFT',
      assetClass: 'us_equity',
      side: 'buy' as const,
      qty: 2,
      exposureUsd: 800,
      baselinePositionQty: 0,
      status: 'UNKNOWN' as const,
    };
    const ledger = {
      listTrackedOrders: async () => [
        { clientOrderId: reservation.clientOrderId, brokerOrderId: 'broker-reserved-stale', symbol: 'MSFT', status: 'submitted', lastEventType: 'ORDER_SUBMITTED', updatedAt: '2026-11-30T12:00:00Z' },
      ],
      append: async (event: any) => event,
      readEvents: async () => [],
      acquireReconciliationLease: async () => true,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async () => {},
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async () => {},
      listAccountRiskReservations: async () => [reservation],
      resolveAccountRiskReservation: async (input: any) => { resolvedReservations.push(input); return true; },
    };
    const alpaca = {
      getExecutionSnapshot: async () => ({
        order: {
          id: 'broker-reserved-stale',
          client_order_id: reservation.clientOrderId,
          symbol: 'MSFT',
          side: 'buy',
          qty: '2',
          filled_qty: '2',
          status: 'filled',
          submitted_at: '2026-11-30T12:00:00.000Z',
          filled_at: '2026-11-30T12:01:00.000Z',
        },
        fills: [
          { id: 'fill-reserved-stale', order_id: 'broker-reserved-stale', symbol: 'MSFT', side: 'buy', qty: '2', price: '400', transaction_time: '2026-11-30T12:01:00.000Z' },
        ],
        fillHistoryComplete: true,
      }),
      getOverview: async () => ({
        account: { id: 'paper-account-reservation-2' },
        orderHistoryComplete: true,
        fillHistoryComplete: true,
        orders: [{
          id: 'broker-reserved-stale',
          client_order_id: reservation.clientOrderId,
          symbol: 'MSFT',
          side: 'buy',
          qty: 2,
          status: 'filled',
          filled_qty: 2,
        }],
        positions: [],
      }),
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.reconciled, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(resolvedReservations, []);
  });

  it('does not poll Alpaca when another instance owns the distributed lease', async () => {
    let brokerCalls = 0;
    const runs: any[] = [];
    const ledger = {
      listTrackedOrders: async () => [],
      append: async (event: any) => event,
      readEvents: async () => [],
      acquireReconciliationLease: async () => false,
      renewReconciliationLease: async () => true,
      releaseReconciliationLease: async () => {},
      recordReconciliationRun: async (run: any) => { runs.push(run); },
      upsertOperationalAlert: async () => {},
      resolveOperationalAlert: async () => {},
    };
    const alpaca = {
      getExecutionSnapshot: async () => { brokerCalls++; return null; },
    };
    const worker = createExecutionReconciliationWorker({ alpaca: alpaca as any, ledger: ledger as any });
    const result = await worker.runOnce();
    assert.equal(result.leaseAcquired, false);
    assert.equal(result.scanned, 0);
    assert.equal(brokerCalls, 0);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'skipped');
  });

});
