import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlpacaService, AlpacaApiError, validateOrderRequest, type OrderSubmissionLifecycleHooks } from './alpaca.ts';

const env = {
  APCA_API_KEY_ID: 'paper-key',
  APCA_API_SECRET_KEY: 'paper-secret',
  APCA_DATA_BASE_URL: 'https://data.alpaca.markets',
};

test('Alpaca order validation preserves client_order_id verbatim and rejects values beyond 48 characters', () => {
  const validId = 'x'.repeat(48);
  const accepted = validateOrderRequest({
    symbol: 'AAPL',
    side: 'buy',
    qty: 1,
    type: 'market',
    client_order_id: validId,
  });
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.payload.client_order_id, validId);

  for (const invalidId of ['x'.repeat(49), 'has space', 'bad/id', '']) {
    const rejected = validateOrderRequest({
      symbol: 'AAPL',
      side: 'buy',
      qty: 1,
      type: 'market',
      client_order_id: invalidId,
    });
    assert.equal(rejected.ok, false);
  }
});

function createSubmitOrderFixture(input: {
  optionAsk?: number;
  quoteTimestamp?: string;
  postFailure?: boolean;
  workingOrders?: any[];
  positions?: any[];
} = {}) {
  const now = Date.now();
  const portfolioHistory = Array.from({ length: 40 }, (_, index) => ({
    timestamp: Math.floor((now - (39 - index) * 86_400_000) / 1000),
    equity: 100_000,
  }));
  const counts = {
    brokerPosts: 0,
    optionSnapshotRequests: 0,
    optionSnapshotSymbols: [] as string[][],
    events: [] as string[],
  };
  const rawService = createAlpacaService({
    env: { ...env, APCA_API_BASE_URL: 'https://paper-api.alpaca.markets' },
    now: () => now,
    fetchImpl: async (request, init) => {
      const url = String(request);
      const method = init?.method || 'GET';
      if (url.includes('/v2/orders:by_client_order_id?')) {
        return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      }
      if (url.endsWith('/v2/account')) counts.events.push('broker-account');
      if (url.endsWith('/v2/positions')) counts.events.push('broker-positions');
      if (url.includes('/v2/orders?status=open')) counts.events.push('broker-open-orders');
      if (url.includes('/v2/account/portfolio/history')) {
        counts.events.push('broker-portfolio-history');
        return new Response(JSON.stringify({
          timestamp: portfolioHistory.map(point => point.timestamp),
          equity: portfolioHistory.map(point => point.equity),
        }), { status: 200 });
      }
      if (url.endsWith('/v2/account')) {
        return new Response(JSON.stringify({
          id: 'paper-account-test',
          equity: '100000',
          last_equity: '100000',
          status: 'ACTIVE',
          day_pnl_pct: '0',
          trading_blocked: false,
          account_blocked: false,
          trade_suspended_by_user: false,
        }), { status: 200 });
      }
      if (url.endsWith('/v2/positions')) {
        return new Response(JSON.stringify(input.positions || []), { status: 200 });
      }
      if (url.includes('/v2/orders?status=open')) return new Response(JSON.stringify(input.workingOrders || []), { status: 200 });
      if (url.startsWith('https://data.alpaca.markets/v1beta1/options/snapshots?')) {
        counts.optionSnapshotRequests++;
        const parsed = new URL(url);
        const requestedSymbols = String(parsed.searchParams.get('symbols') || '')
          .split(',')
          .map((symbol) => symbol.trim().toUpperCase())
          .filter(Boolean);
        counts.optionSnapshotSymbols.push(requestedSymbols);
        const ask = input.optionAsk ?? 5;
        const quoteTimestamp = input.quoteTimestamp || new Date(now - 1_000).toISOString();
        const snapshots = Object.fromEntries(requestedSymbols.map((symbol) => {
          const isPut = /P\d{8}$/.test(symbol);
          return [symbol, {
            latestQuote: {
              bp: Math.max(0.01, ask - 0.1),
              ap: ask,
              bs: 10,
              as: 10,
              t: quoteTimestamp,
            },
            latestTrade: { p: ask, s: 1, t: quoteTimestamp },
            greeks: {
              delta: isPut ? -0.1 : 0.5,
              gamma: 0.01,
              theta: isPut ? -0.04 : -0.05,
              vega: isPut ? 0.08 : 0.1,
            },
            impliedVolatility: 0.25,
          }];
        }));
        return new Response(JSON.stringify({ snapshots }), { status: 200 });
      }
      if (url.endsWith('/v2/orders') && method === 'POST') {
        counts.events.push('broker-order-post');
        if (input.postFailure) throw new Error('simulated broker transport timeout');
        counts.brokerPosts++;
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({
          id: 'paper-order-1',
          client_order_id: body.client_order_id,
          symbol: body.symbol,
          side: body.side,
          qty: String(body.qty),
          status: 'accepted',
        }), { status: 201 });
      }
      throw new Error(`Unexpected fixture request: ${method} ${url}`);
    },
  });
  let fencingToken = 0;
  let activeLease: { clientOrderId: string; fencingToken: number } | null = null;
  const reservations = new Map<string, any>();
  const defaultLifecycle: OrderSubmissionLifecycleHooks = {
    tradingHalt: { source: 'MANUAL', globalKillSwitch: false, ownerKillSwitch: false },
    onAcquireAccountRiskLease: async () => {
      if (activeLease) return null;
      fencingToken += 1;
      activeLease = { clientOrderId: 'fixture-submit', fencingToken };
      return { fencingToken };
    },
    onVerifyAccountRiskLease: async (_accountId, token) =>
      Boolean(activeLease && activeLease.fencingToken === token),
    onReleaseAccountRiskLease: async (_accountId, token) => {
      if (!activeLease || activeLease.fencingToken !== token) return false;
      activeLease = null;
      return true;
    },
    onListAccountRiskReservations: async () => [...reservations.values()],
    onReserveAccountRiskReservation: async (reservation) => {
      if (!activeLease || activeLease.fencingToken !== reservation.fencingToken) return false;
      reservations.set(reservation.clientOrderId, { ...reservation, status: 'RESERVED' });
      return true;
    },
    onSetAccountRiskReservationStatus: async (input) => {
      if (!activeLease || activeLease.fencingToken !== input.fencingToken) return false;
      const current = reservations.get(input.clientOrderId);
      if (!current) return false;
      reservations.set(input.clientOrderId, {
        ...current,
        status: input.status,
        ...(input.brokerOrderId ? { brokerOrderId: input.brokerOrderId } : {}),
      });
      return true;
    },
    onRemoveAccountRiskReservation: async (input) => {
      if (!activeLease || activeLease.fencingToken !== input.fencingToken) return false;
      reservations.delete(input.clientOrderId);
      return true;
    },
  };
  const service = {
    ...rawService,
    submitOrder: (request: Parameters<typeof rawService.submitOrder>[0], lifecycle?: OrderSubmissionLifecycleHooks) =>
      rawService.submitOrder(request, { ...defaultLifecycle, ...lifecycle }),
  };
  return { service, rawService, counts, reservations };
}

test('Alpaca service refuses a direct submission that omits the trading halt state', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  await assert.rejects(
    () => fixture.rawService.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'missing-halt-state-001',
    }),
    (error: unknown) => error instanceof AlpacaApiError &&
      error.status === 503 &&
      /halt state is required/i.test(error.message),
  );
  assert.equal(fixture.counts.brokerPosts, 0);
});

test('Alpaca service refuses direct order submission when durable account-risk hooks are omitted', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  await assert.rejects(
    () => fixture.rawService.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'missing-risk-hooks-001',
    }, {
      tradingHalt: { source: 'MANUAL', globalKillSwitch: false, ownerKillSwitch: false },
    }),
    (error: unknown) => error instanceof AlpacaApiError &&
      error.status === 503 &&
      /durable reservation/i.test(error.message),
  );
  assert.equal(fixture.counts.brokerPosts, 0);
  assert.equal(fixture.reservations.size, 0);
});

test('account risk lease encloses the fresh risk snapshot and broker POST', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  const lifecycleEvents: string[] = [];
  const result = await fixture.service.submitOrder({
    symbol: 'AAPL261218C00180000',
    side: 'buy',
    qty: 1,
    type: 'market',
    time_in_force: 'day',
    client_order_id: 'leased-option-entry-001',
  }, {
    onAcquireAccountRiskLease: async (accountId) => {
      assert.equal(accountId, 'paper-account-test');
      lifecycleEvents.push('lease-acquired');
      return { fencingToken: 7 };
    },
    onVerifyAccountRiskLease: async (accountId, fencingToken) => {
      assert.equal(accountId, 'paper-account-test');
      assert.equal(fencingToken, 7);
      lifecycleEvents.push('lease-verified');
      return true;
    },
    onReleaseAccountRiskLease: async (accountId, fencingToken) => {
      assert.equal(accountId, 'paper-account-test');
      assert.equal(fencingToken, 7);
      lifecycleEvents.push('lease-released');
      return true;
    },
    onListAccountRiskReservations: async () => [],
    onReserveAccountRiskReservation: async (reservation) => {
      assert.equal(reservation.clientOrderId, 'leased-option-entry-001');
      assert.equal(reservation.exposureUsd, 500);
      lifecycleEvents.push('reservation-created');
      return true;
    },
    onSetAccountRiskReservationStatus: async (input) => {
      lifecycleEvents.push(`reservation-${input.status.toLowerCase()}`);
      return true;
    },
    onRemoveAccountRiskReservation: async () => {
      lifecycleEvents.push('reservation-removed');
      return true;
    },
    onRiskApproved: () => { lifecycleEvents.push('risk-approved'); },
    onSubmissionPending: () => { lifecycleEvents.push('submission-pending'); },
  });

  assert.equal(result.order.id, 'paper-order-1');
  const acquired = lifecycleEvents.indexOf('lease-acquired');
  const verified = lifecycleEvents.indexOf('lease-verified');
  const released = lifecycleEvents.indexOf('lease-released');
  assert.ok(acquired >= 0 && verified > acquired && released > verified);
  const postIndex = fixture.counts.events.indexOf('broker-order-post');
  assert.ok(postIndex >= 0);
  assert.ok(fixture.counts.events.some((event, index) =>
    event === 'broker-positions' && index > fixture.counts.events.indexOf('broker-account')));
  assert.ok(lifecycleEvents.indexOf('risk-approved') < lifecycleEvents.indexOf('reservation-created'));
  assert.ok(lifecycleEvents.indexOf('reservation-created') < lifecycleEvents.indexOf('submission-pending'));
  assert.ok(lifecycleEvents.indexOf('submission-pending') < lifecycleEvents.indexOf('lease-verified'));
  assert.ok(lifecycleEvents.indexOf('lease-verified') < lifecycleEvents.indexOf('reservation-submitted'));
  assert.ok(lifecycleEvents.indexOf('reservation-submitted') < released);
  assert.equal(fixture.counts.brokerPosts, 1);
});

test('broker submission is blocked when the account risk lease fencing token is lost', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  let released = false;
  await assert.rejects(
    () => fixture.service.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'lost-risk-lease-order-001',
    }, {
      onAcquireAccountRiskLease: async () => ({ fencingToken: 2 }),
      onVerifyAccountRiskLease: async () => false,
      onReleaseAccountRiskLease: async () => { released = true; return true; },
      onListAccountRiskReservations: async () => [],
      onReserveAccountRiskReservation: async () => true,
      onSetAccountRiskReservationStatus: async () => true,
      onRemoveAccountRiskReservation: async () => true,
    }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 409,
  );
  assert.equal(released, true);
  assert.equal(fixture.counts.brokerPosts, 0);
});

test('ambiguous broker POST failure retains the persistent risk reservation as UNKNOWN', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5, postFailure: true });
  const statuses: string[] = [];
  let released = false;
  await assert.rejects(
    () => fixture.service.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'uncertain-option-entry-001',
    }, {
      onAcquireAccountRiskLease: async () => ({ fencingToken: 11 }),
      onVerifyAccountRiskLease: async () => true,
      onReleaseAccountRiskLease: async () => { released = true; return true; },
      onListAccountRiskReservations: async () => [],
      onReserveAccountRiskReservation: async (reservation) => {
        assert.equal(reservation.exposureUsd, 500);
        return true;
      },
      onSetAccountRiskReservationStatus: async (input) => {
        statuses.push(input.status);
        return true;
      },
      onRemoveAccountRiskReservation: async () => {
        throw new Error('UNKNOWN reservations must not be deleted on ambiguous POST outcomes');
      },
    }),
    /simulated broker transport timeout/,
  );
  assert.deepEqual(statuses, ['UNKNOWN']);
  assert.equal(released, true, 'the temporary lock is released while the durable UNKNOWN reservation remains');
  assert.equal(fixture.counts.brokerPosts, 0);
});

test('unresolved account risk reservations are included before approving another order', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  let proposedReservationCreated = false;
  await assert.rejects(
    () => fixture.service.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'new-order-under-existing-reservation-001',
    }, {
      onAcquireAccountRiskLease: async () => ({ fencingToken: 21 }),
      onVerifyAccountRiskLease: async () => true,
      onReleaseAccountRiskLease: async () => true,
      onListAccountRiskReservations: async () => [{
        clientOrderId: 'old-unknown-order-0001',
        symbol: 'MSFT',
        assetClass: 'us_equity',
        side: 'buy',
        qty: 1_500,
        exposureUsd: 150_000,
        baselinePositionQty: 0,
        status: 'UNKNOWN',
      }],
      onReserveAccountRiskReservation: async () => {
        proposedReservationCreated = true;
        return true;
      },
      onSetAccountRiskReservationStatus: async () => true,
      onRemoveAccountRiskReservation: async () => true,
    }),
    (error: unknown) => error instanceof AlpacaApiError &&
      error.status === 409 &&
      /gross exposure/i.test(error.message),
  );
  assert.equal(proposedReservationCreated, false, 'risk must be evaluated before reserving this new order');
  assert.equal(fixture.counts.brokerPosts, 0);
});

test('broker order payload mismatch does not net away the original risk reservation', async () => {
  const fixture = createSubmitOrderFixture({
    optionAsk: 5,
    workingOrders: [{
      id: 'broker-other-payload',
      client_order_id: 'old-unknown-order-0001',
      symbol: 'MSFT',
      asset_class: 'us_equity',
      side: 'buy',
      qty: '1000',
      filled_qty: '0',
      status: 'new',
      limit_price: '100',
    }],
  });
  await assert.rejects(
    () => fixture.service.submitOrder({
      symbol: 'AAPL261218C00180000',
      side: 'buy',
      qty: 1,
      type: 'market',
      time_in_force: 'day',
      client_order_id: 'new-order-under-payload-mismatch-001',
    }, {
      onAcquireAccountRiskLease: async () => ({ fencingToken: 31 }),
      onVerifyAccountRiskLease: async () => true,
      onReleaseAccountRiskLease: async () => true,
      onListAccountRiskReservations: async () => [{
        clientOrderId: 'old-unknown-order-0001',
        symbol: 'AAPL',
        assetClass: 'us_equity',
        side: 'buy',
        qty: 1_000,
        exposureUsd: 100_000,
        baselinePositionQty: 0,
        status: 'UNKNOWN',
      }],
      onReserveAccountRiskReservation: async () => {
        throw new Error('new order must not reserve after the risk gate rejects');
      },
      onSetAccountRiskReservationStatus: async () => true,
      onRemoveAccountRiskReservation: async () => true,
    }),
    (error: unknown) => error instanceof AlpacaApiError &&
      error.status === 409 &&
      /gross exposure/i.test(error.message),
  );
  assert.equal(fixture.counts.brokerPosts, 0);
});

test('opening long option market orders are sized from fresh OPRA ask and limited by full premium loss', async () => {
  const fixture = createSubmitOrderFixture({ optionAsk: 5 });
  const result = await fixture.service.submitOrder({
    symbol: 'AAPL261218C00180000',
    side: 'buy',
    qty: 1,
    type: 'market',
    time_in_force: 'day',
    client_order_id: 'long-option-entry-001',
  });
  assert.equal(result.order.id, 'paper-order-1');
  assert.equal(fixture.counts.optionSnapshotRequests, 1);
  assert.equal(fixture.counts.brokerPosts, 1);
});

test('opening long option orders fail closed when OPRA is stale or premium loss exceeds 1%', async () => {
  const stale = createSubmitOrderFixture({
    optionAsk: 5,
    quoteTimestamp: new Date(Date.now() - 180_000).toISOString(),
  });
  await assert.rejects(
    () => stale.service.submitOrder({
      symbol: 'AAPL261218C00180000', side: 'buy', qty: 1, type: 'market',
      time_in_force: 'day', client_order_id: 'long-option-stale-001',
    }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 503,
  );
  assert.equal(stale.counts.brokerPosts, 0);

  const oversized = createSubmitOrderFixture({ optionAsk: 15 });
  await assert.rejects(
    () => oversized.service.submitOrder({
      symbol: 'AAPL261218C00180000', side: 'buy', qty: 1, type: 'market',
      time_in_force: 'day', client_order_id: 'long-option-large-001',
    }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 409,
  );
  assert.equal(oversized.counts.brokerPosts, 0);
});

test('pre-order risk gate receives OPRA Vega/Theta for held options and the proposed order without duplicate snapshot requests', async () => {
  const heldPut = 'AAPL261218P00170000';
  const heldCall = 'AAPL261218C00180000';
  const fixture = createSubmitOrderFixture({
    positions: [
      {
        symbol: heldPut,
        asset_class: 'us_option',
        qty: '-1',
        side: 'short',
        market_value: '-200',
        cost_basis: '-250',
        current_price: 2,
      },
      {
        symbol: heldCall,
        asset_class: 'us_option',
        qty: '1',
        side: 'long',
        market_value: '500',
        cost_basis: '450',
        current_price: 5,
      },
    ],
  });
  let gateInput: any = null;

  const result = await fixture.service.submitOrder({
    symbol: heldCall,
    side: 'buy',
    qty: 1,
    type: 'market',
    time_in_force: 'day',
    client_order_id: 'greeks-gate-option-entry-001',
  }, {
    onRiskGateInput: (input) => {
      gateInput = structuredClone(input);
    },
  });

  assert.equal(result.order.id, 'paper-order-1');
  assert.ok(gateInput, 'the risk gate must receive its enriched input');
  // One OPRA request prices the proposed long call; the held call reuses that
  // quote and only the held put needs the second, batched request.
  assert.equal(fixture.counts.optionSnapshotRequests, 2);
  assert.deepEqual(fixture.counts.optionSnapshotSymbols, [[heldCall], [heldPut]]);

  const heldCallPosition = gateInput.positions.find((position: any) => position.symbol === heldCall);
  const heldPutPosition = gateInput.positions.find((position: any) => position.symbol === heldPut);
  assert.equal(heldCallPosition?.vega, 0.1);
  assert.equal(heldCallPosition?.theta, -0.05);
  assert.equal(heldPutPosition?.vega, 0.08);
  assert.equal(heldPutPosition?.theta, -0.04);
  assert.ok(Number.isFinite(heldCallPosition?.deltaTimestampMs));
  assert.ok(Number.isFinite(heldPutPosition?.deltaTimestampMs));

  const proposedOrder = gateInput.openOrders.find((order: any) => order.symbol === heldCall && order.status === 'new');
  assert.equal(proposedOrder?.vega, 0.1);
  assert.equal(proposedOrder?.theta, -0.05);
  assert.ok(Number.isFinite(proposedOrder?.deltaTimestampMs));
  assert.equal(fixture.counts.brokerPosts, 1);
});

test('short-put pre-order gate reuses the same OPRA batch for Vega/Theta and quote validation', async () => {
  const heldPut = 'AAPL261218P00170000';
  const proposedPut = 'AAPL261218P00010000';
  const fixture = createSubmitOrderFixture({
    positions: [{
      symbol: heldPut,
      asset_class: 'us_option',
      qty: '-1',
      side: 'short',
      market_value: '-200',
      cost_basis: '-250',
      current_price: 2,
    }],
  });
  let gateInput: any = null;

  const result = await fixture.service.submitOrder({
    symbol: proposedPut,
    side: 'sell',
    qty: 1,
    type: 'limit',
    limit_price: 4.95,
    time_in_force: 'day',
    client_order_id: 'greeks-gate-short-put-001',
  }, {
    onRiskGateInput: (input) => {
      gateInput = structuredClone(input);
    },
  });

  assert.equal(result.order.id, 'paper-order-1');
  assert.ok(gateInput, 'the risk gate must receive its enriched input');
  // A single OPRA batch covers the held put and the proposed short put; the
  // quote policy must then reuse that snapshot instead of re-fetching it.
  assert.equal(fixture.counts.optionSnapshotRequests, 1);
  assert.deepEqual(fixture.counts.optionSnapshotSymbols, [[heldPut, proposedPut]]);

  const heldPutPosition = gateInput.positions.find((position: any) => position.symbol === heldPut);
  assert.equal(heldPutPosition?.vega, 0.08);
  assert.equal(heldPutPosition?.theta, -0.04);
  assert.ok(Number.isFinite(heldPutPosition?.deltaTimestampMs));

  const proposedOrder = gateInput.openOrders.find((order: any) =>
    order.symbol === proposedPut && order.side === 'sell' && order.status === 'new'
  );
  assert.equal(proposedOrder?.vega, 0.08);
  assert.equal(proposedOrder?.theta, -0.04);
  assert.ok(Number.isFinite(proposedOrder?.deltaTimestampMs));
  assert.equal(fixture.counts.brokerPosts, 1);
});

test('opening short calls are rejected until covered-call risk is modeled', async () => {
  const fixture = createSubmitOrderFixture();
  await assert.rejects(
    () => fixture.service.submitOrder({
      symbol: 'AAPL261218C00180000', side: 'sell', qty: 1, type: 'limit',
      limit_price: 5, time_in_force: 'day', client_order_id: 'short-call-blocked-001',
    }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 409,
  );
  assert.equal(fixture.counts.brokerPosts, 0);
  assert.equal(fixture.counts.optionSnapshotRequests, 0);
});

test('option snapshots normalize fresh OPRA quotes, sizes, Greeks and provenance', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const service = createAlpacaService({
    env,
    now: () => now,
    fetchImpl: async (input) => {
      const url = String(input);
      assert.ok(url.startsWith('https://data.alpaca.markets/v1beta1/options/snapshots?'));
      assert.ok(url.includes('feed=opra'));
      return new Response(JSON.stringify({
        snapshots: {
          AAPL261218P00150000: {
            latestQuote: { bp: 2.1, ap: 2.2, bs: 10, as: 12, t: '2026-11-28T11:59:45.000Z' },
            latestTrade: { p: 2.15, s: 4, t: '2026-11-28T11:59:40.000Z' },
            greeks: { delta: -0.12, gamma: 0.01, theta: -0.04, vega: 0.08 },
            impliedVolatility: 0.31,
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const result = await service.getOptionSnapshots({ symbols: ['aapl261218p00150000'], feed: 'opra' });
  assert.equal(result.snapshots.length, 1);
  const quote = result.snapshots[0];
  assert.equal(quote.symbol, 'AAPL261218P00150000');
  assert.equal(quote.quoteStatus, 'FRESH');
  assert.equal(quote.isUsable, true);
  assert.equal(quote.bidPrice, 2.1);
  assert.equal(quote.askPrice, 2.2);
  assert.equal(quote.bidSize, 10);
  assert.equal(quote.askSize, 12);
  assert.equal(quote.delta, -0.12);
  assert.equal(quote.impliedVolatility, 0.31);
  assert.equal(quote.quoteAgeMs, 15_000);
  assert.ok(quote.spreadPercent && quote.spreadPercent > 0);
});

test('option snapshots fail closed for stale, invalid and missing quotes', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const service = createAlpacaService({
    env,
    now: () => now,
    fetchImpl: async () => new Response(JSON.stringify({
      snapshots: {
        AAPL261218P00150000: {
          latestQuote: { bp: 2, ap: 2.1, bs: 1, as: 1, t: '2026-11-28T11:58:00.000Z' },
        },
        MSFT261218P00300000: {
          latestQuote: { bp: 2.2, ap: 2.1, bs: 1, as: 1, t: '2026-11-28T11:59:59.000Z' },
        },
      },
    }), { status: 200 }),
  });

  const result = await service.getOptionSnapshots({
    symbols: ['AAPL261218P00150000', 'MSFT261218P00300000', 'SPY261218P00500000'],
  });
  assert.equal(result.snapshots[0].quoteStatus, 'STALE');
  assert.equal(result.snapshots[0].isUsable, false);
  assert.equal(result.snapshots[1].quoteStatus, 'INVALID');
  assert.equal(result.snapshots[1].isUsable, false);
  assert.equal(result.snapshots[2].quoteStatus, 'MISSING');
  assert.equal(result.snapshots[2].isUsable, false);
});

test('option snapshots reject invalid symbols and batches larger than 100 before network access', async () => {
  let requests = 0;
  const service = createAlpacaService({
    env,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 200 }); },
  });
  await assert.rejects(
    () => service.getOptionSnapshots({ symbols: ['AAPL'] }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 400,
  );
  await assert.rejects(
    () => service.getOptionSnapshots({ symbols: Array.from({ length: 101 }, (_, i) => `AAPL261218P${String(i).padStart(8, '0')}`) }),
    (error: unknown) => error instanceof AlpacaApiError && error.status === 400,
  );
  assert.equal(requests, 0);
});

test('option snapshots auto-fallback from OPRA 403 to indicative and estimate Black-Scholes Greeks when missing', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const seenUrls: string[] = [];
  const service = createAlpacaService({
    env,
    now: () => now,
    fetchImpl: async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/v1beta1/options/snapshots') && url.includes('feed=opra')) {
        return new Response(JSON.stringify({ message: 'OPRA subscription required' }), { status: 403 });
      }
      if (url.includes('/v1beta1/options/snapshots') && url.includes('feed=indicative')) {
        return new Response(JSON.stringify({
          snapshots: {
            AAPL261218P00150000: {
              latestQuote: { bp: 3.1, ap: 3.3, bs: 5, as: 6, t: '2026-11-28T11:59:50.000Z' },
              latestTrade: { p: 3.2, s: 2, t: '2026-11-28T11:59:45.000Z' },
              greeks: null,
              impliedVolatility: null,
            },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/v2/stocks/AAPL/trades/latest')) {
        return new Response(JSON.stringify({ trade: { p: 162, t: '2026-11-28T11:59:50.000Z' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'unexpected URL ' + url }), { status: 404 });
    },
  });

  const result = await service.getOptionSnapshots({ symbols: ['AAPL261218P00150000'], feed: 'opra' });
  assert.equal(result.feed, 'indicative');
  assert.equal(result.snapshots.length, 1);
  const snap = result.snapshots[0];
  assert.equal(snap.feed, 'indicative');
  assert.equal(snap.quoteStatus, 'FRESH');
  assert.equal(snap.isUsable, true);
  assert.ok(snap.delta !== null && snap.delta < 0 && snap.delta > -1, `Expected negative put delta, got ${snap.delta}`);
  assert.ok(snap.gamma !== null && snap.gamma > 0);
  assert.ok(snap.theta !== null && Number.isFinite(snap.theta));
  assert.ok(snap.vega !== null && snap.vega > 0);
  assert.ok(snap.impliedVolatility !== null && snap.impliedVolatility > 0);
  assert.ok(seenUrls.some((u) => u.includes('feed=opra')));
  assert.ok(seenUrls.some((u) => u.includes('feed=indicative')));
  assert.ok(seenUrls.some((u) => u.includes('/v2/stocks/AAPL/trades/latest')));
});

