import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createExecutionLedger, verifyExecutionLedgerChain } from './services/executionLedger.ts';
import { createShadowInputManifest } from './services/shadowInputManifest.ts';

function decode(value: any): any {
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('mapValue' in value) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([k, v]) => [k, decode(v)]));
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  return null;
}

function createFirestoreMock() {
  const documents = new Map<string, { name: string; fields: Record<string, unknown>; updateTime: string }>();
  let version = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }), { status: 200 });
    }
    const marker = '/databases/(default)/documents';
    const path = url.slice(url.indexOf(marker) + marker.length);
    if (init?.method === 'POST' && path === ':runQuery') {
      const body = JSON.parse(String(init.body));
      const query = body.structuredQuery;
      const cursor = query.startAt?.values?.[0]?.referenceValue || '';
      const limit = Number(query.limit || 1000);
      const found = [...documents.values()]
        .filter(doc => doc.name.includes('/alpacaExecutionLedger/') && doc.name.includes('/events/'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .filter(doc => !cursor || doc.name > cursor)
        .slice(0, limit);
      return new Response(JSON.stringify(found.map(document => ({ document }))), { status: 200 });
    }
    if (init?.method === 'POST' && path === ':commit') {
      const body = JSON.parse(String(init.body));
      for (const write of body.writes) {
        const current = documents.get(write.update.name);
        if (write.currentDocument?.exists === false && current) return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 400 });
        if (write.currentDocument?.exists === false && !current) continue;
        if (write.currentDocument?.updateTime && current?.updateTime !== write.currentDocument.updateTime) {
          return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 400 });
        }
      }
      for (const write of body.writes) {
        version += 1;
        documents.set(write.update.name, { name: write.update.name, fields: write.update.fields, updateTime: String(version) });
      }
      return new Response(JSON.stringify({ writeResults: body.writes.map(() => ({})) }), { status: 200 });
    }
    if ((!init?.method || init.method === 'GET') && path.includes('?pageSize=')) {
      const collectionPath = path.split('?')[0];
      const prefix = 'https://firestore.googleapis.com/v1/projects/test-project' + marker + collectionPath + '/';
      const found = [...documents.values()]
        .filter(doc => doc.name.startsWith(prefix))
        .sort((a, b) => collectionPath.includes('alpacaOptionLifecycleEvents_')
          ? String((b.fields.date as any)?.stringValue || '').localeCompare(String((a.fields.date as any)?.stringValue || ''))
          : collectionPath.includes('alpacaOptionLifecycleSyncRuns_')
            ? String((b.fields.fetchedAt as any)?.stringValue || '').localeCompare(String((a.fields.fetchedAt as any)?.stringValue || ''))
            : Number((a.fields.sequence as any)?.integerValue || 0) - Number((b.fields.sequence as any)?.integerValue || 0));
      const parsedUrl = new URL(url);
      const pageSize = Number(parsedUrl.searchParams.get('pageSize') || 1000);
      const offset = Number(parsedUrl.searchParams.get('pageToken') || 0);
      const page = found.slice(offset, offset + pageSize);
      const nextPageToken = offset + pageSize < found.length ? String(offset + pageSize) : undefined;
      return new Response(JSON.stringify({ documents: page, nextPageToken }), { status: 200 });
    }
    if (!init?.method || init.method === 'GET') {
      const name = 'https://firestore.googleapis.com/v1/projects/test-project' + marker + path;
      const doc = documents.get(name);
      return doc
        ? new Response(JSON.stringify(doc), { status: 200 })
        : new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
    }
    return new Response('unexpected request', { status: 500 });
  };
  return { fetchImpl, documents };
}

describe('Persistent Firestore execution ledger', () => {
  it('appends a hash chain, deduplicates repeated events, and reads verifiable history', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => Date.UTC(2026, 10, 27, 12, 0, 0),
    });
    const firstInput = {
      eventType: 'ORDER_SUBMITTED' as const,
      clientOrderId: 'test-order-001',
      brokerOrderId: 'broker-001',
      symbol: 'AAPL',
      occurredAt: '2026-11-27T12:00:00.000Z',
      payload: { status: 'accepted', qty: 2, side: 'buy' },
    };
    const first = await ledger.append(firstInput);
    const replay = await ledger.append(firstInput);
    assert.equal(first.eventId, replay.eventId);
    assert.equal(replay.sequence, 1);

    await ledger.append({
      eventType: 'FILL_RECORDED',
      clientOrderId: 'test-order-001',
      brokerOrderId: 'broker-001',
      symbol: 'AAPL',
      occurredAt: '2026-11-27T12:01:00.000Z',
      payload: { activityId: 'fill-001', qty: 1, price: 245.5 },
    });
    const tracked = await ledger.listTrackedOrders();
    assert.equal(tracked.length, 1);
    assert.equal(tracked[0].clientOrderId, 'test-order-001');
    assert.equal(tracked[0].brokerOrderId, 'broker-001');
    assert.equal(tracked[0].symbol, 'AAPL');
    const events = await ledger.readEvents('test-order-001');
    assert.equal(events.length, 2);
    assert.deepEqual(verifyExecutionLedgerChain(events), {
      valid: true,
      length: 2,
      headHash: events[1].entryHash,
      brokenAtSequence: null,
    });

    const tampered = events.map(event => ({ ...event }));
    tampered[0].payload.qty = 999;
    assert.equal(verifyExecutionLedgerChain(tampered).valid, false);
  });

  it('reads every Firestore page instead of reporting a truncated chain as complete', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clientOrderId = 'large-history-order';
    const orderKey = createHash('sha256').update(clientOrderId).digest('hex');
    const root = 'https://firestore.googleapis.com/v1/projects/test-project/databases/(default)/documents';
    for (let sequence = 1; sequence <= 1001; sequence++) {
      const eventId = String(sequence).padStart(4, '0');
      const name = `${root}/alpacaExecutionLedger/${orderKey}/events/${eventId}`;
      mock.documents.set(name, {
        name,
        updateTime: String(sequence),
        fields: {
          eventId: { stringValue: eventId },
          sequence: { integerValue: String(sequence) },
          eventType: { stringValue: 'ORDER_SUBMITTED' },
          clientOrderId: { stringValue: clientOrderId },
          symbol: { stringValue: 'AAPL' },
          occurredAt: { stringValue: '2026-11-27T12:00:00.000Z' },
          payload: { mapValue: { fields: {} } },
          prevHash: { stringValue: '0'.repeat(64) },
          entryHash: { stringValue: '0'.repeat(64) },
        },
      });
    }
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
    });
    const events = await ledger.readEvents(clientOrderId);
    assert.equal(events.length, 1001);
    assert.equal(events[0].sequence, 1);
    assert.equal(events[1000].sequence, 1001);
  });
  it('uses Firestore preconditions for a single distributed reconciliation lease', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clock = Date.UTC(2026, 10, 27, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    assert.equal(await ledger.acquireReconciliationLease('worker-a', 120_000), true);
    assert.equal(await ledger.acquireReconciliationLease('worker-b', 120_000), false);
    assert.equal(await ledger.renewReconciliationLease('worker-b', 120_000), false);
    assert.equal(await ledger.renewReconciliationLease('worker-a', 120_000), true);
    await ledger.releaseReconciliationLease('worker-a');
    assert.equal(await ledger.acquireReconciliationLease('worker-b', 120_000), true);
    await ledger.recordReconciliationRun({
      runId: 'run-test-1',
      startedAt: new Date(clock).toISOString(),
      completedAt: new Date(clock + 1000).toISOString(),
      status: 'completed',
      scanned: 1, reconciled: 1, skippedTerminal: 0, failed: 0,
      errorCount: 0, errors: [],
    });
    assert.equal([...mock.documents.keys()].some(name => name.endsWith('/alpacaExecutionRuns/run-test-1')), true);
    const runs = await ledger.listReconciliationRuns({ limit: 10 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, 'run-test-1');
    assert.equal(runs[0].status, 'completed');
  });

  it('serializes every Alpaca order through one account-scoped lease with fencing tokens', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });

    const first = await ledger.acquireAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'manual-order-001',
      leaseMs: 12_000,
    });
    assert.ok(first);
    assert.equal(first.fencingToken, 1);
    assert.equal(await ledger.isAccountRiskLeaseValid({
      accountId: 'paper-account-001',
      clientOrderId: 'manual-order-001',
      fencingToken: 1,
    }), true);

    assert.equal(await ledger.acquireAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'option-bot-order-002',
      leaseMs: 12_000,
    }), null, 'manual and automated orders must contend on the same Alpaca account lease');

    const independentAccount = await ledger.acquireAccountRiskLease({
      accountId: 'paper-account-002',
      clientOrderId: 'manual-order-003',
      leaseMs: 12_000,
    });
    assert.ok(independentAccount, 'separate broker accounts do not share a risk lock');

    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'manual-order-001',
      fencingToken: 1,
    }), true);
    clock += 2_001;

    const successor = await ledger.acquireAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'option-bot-order-002',
      leaseMs: 12_000,
    });
    assert.ok(successor);
    assert.equal(successor.fencingToken, 2);
    assert.equal(await ledger.isAccountRiskLeaseValid({
      accountId: 'paper-account-001',
      clientOrderId: 'manual-order-001',
      fencingToken: 1,
    }), false);
    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'manual-order-001',
      fencingToken: 1,
    }), false, 'a stale request must not release a successor order lease');

    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: 'paper-account-001',
      clientOrderId: 'option-bot-order-002',
      fencingToken: 2,
    }), true);
    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: 'paper-account-002',
      clientOrderId: 'manual-order-003',
      fencingToken: 1,
    }), true);
  });

  it('allows only one simultaneous account lease across two independent ledger instances', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const now = () => Date.UTC(2026, 10, 30, 12, 0, 0);
    const credentials = JSON.stringify({
      client_email: 'ledger@test-project.iam.gserviceaccount.com',
      private_key: privateKey,
    });
    const firstLedger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: credentials,
      fetchImpl: mock.fetchImpl,
      now,
    });
    const secondLedger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: credentials,
      fetchImpl: mock.fetchImpl,
      now,
    });

    const [first, second] = await Promise.all([
      firstLedger.acquireAccountRiskLease({
        accountId: 'paper-account-concurrent-1',
        clientOrderId: 'concurrent-manual-001',
        leaseMs: 30_000,
      }),
      secondLedger.acquireAccountRiskLease({
        accountId: 'paper-account-concurrent-1',
        clientOrderId: 'concurrent-option-bot-002',
        leaseMs: 30_000,
      }),
    ]);

    assert.equal(Number(Boolean(first)) + Number(Boolean(second)), 1,
      'Firestore compare-and-swap must permit exactly one concurrent risk evaluator');
    const winner = first || second;
    const winnerLedger = first ? firstLedger : secondLedger;
    const loserClientOrderId = first ? 'concurrent-option-bot-002' : 'concurrent-manual-001';
    assert.ok(winner);
    assert.equal(await winnerLedger.isAccountRiskLeaseValid({
      accountId: 'paper-account-concurrent-1',
      clientOrderId: winner.clientOrderId,
      fencingToken: winner.fencingToken,
    }), true);
    assert.equal(await winnerLedger.acquireAccountRiskLease({
      accountId: 'paper-account-concurrent-1',
      clientOrderId: loserClientOrderId,
      leaseMs: 30_000,
    }), null);
    assert.equal(await winnerLedger.releaseAccountRiskLease({
      accountId: 'paper-account-concurrent-1',
      clientOrderId: winner.clientOrderId,
      fencingToken: winner.fencingToken,
    }), true);
  });

  it('keeps UNKNOWN risk reservations after releasing the submit lease until broker reconciliation resolves them', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });

    const lease = await ledger.acquireAccountRiskLease({
      accountId: 'paper-account-reservation-1',
      clientOrderId: 'uncertain-order-001',
      leaseMs: 30_000,
    });
    assert.ok(lease);
    const reservationInput = {
      accountId: 'paper-account-reservation-1',
      clientOrderId: 'uncertain-order-001',
      fencingToken: lease.fencingToken,
      symbol: 'AAPL261218C00180000',
      assetClass: 'us_option' as const,
      side: 'buy' as const,
      qty: 2,
      exposureUsd: 1_000,
      baselinePositionQty: 0,
      source: 'MANUAL' as const,
    };
    assert.equal(await ledger.reserveAccountRiskReservation(reservationInput), true);
    assert.equal(await ledger.setAccountRiskReservationStatus({
      accountId: reservationInput.accountId,
      clientOrderId: reservationInput.clientOrderId,
      fencingToken: lease.fencingToken,
      status: 'UNKNOWN',
    }), true);

    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: reservationInput.accountId,
      clientOrderId: reservationInput.clientOrderId,
      fencingToken: lease.fencingToken,
    }), true);

    let reservations = await ledger.listAccountRiskReservations(reservationInput.accountId);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].status, 'UNKNOWN');
    assert.equal(reservations[0].exposureUsd, 1_000);
    assert.equal(reservations[0].baselinePositionQty, 0);

    const nextLease = await ledger.acquireAccountRiskLease({
      accountId: reservationInput.accountId,
      clientOrderId: 'next-order-002',
      leaseMs: 30_000,
    });
    assert.ok(nextLease);
    assert.equal((await ledger.listAccountRiskReservations(reservationInput.accountId)).length, 1,
      'a new submit must see the previous unresolved reservation after the lock is acquired');
    assert.equal(await ledger.resolveAccountRiskReservation({
      accountId: reservationInput.accountId,
      clientOrderId: reservationInput.clientOrderId,
    }), false, 'reconciliation cannot delete a reservation while a new order owns the account lock');
    assert.equal(await ledger.releaseAccountRiskLease({
      accountId: reservationInput.accountId,
      clientOrderId: 'next-order-002',
      fencingToken: nextLease.fencingToken,
    }), true);

    assert.equal(await ledger.resolveAccountRiskReservation({
      accountId: reservationInput.accountId,
      clientOrderId: reservationInput.clientOrderId,
    }), true);
    reservations = await ledger.listAccountRiskReservations(reservationInput.accountId);
    assert.equal(reservations.length, 0);
  });

  it('uses owner-scoped STOCK and OPTION leases with monotonic fencing tokens', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    let clock = Date.UTC(2026, 10, 27, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    const stockLease = await ledger.acquireTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', leaseMs: 30_000,
    });
    assert.ok(stockLease);
    assert.equal(stockLease.fencingToken, 1);
    assert.equal(await ledger.isTradingCycleLeaseValid({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', fencingToken: 1,
    }), true);
    assert.equal(await ledger.isTradingCycleLeaseValid({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', fencingToken: 1,
    }), false);
    assert.equal(await ledger.acquireTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', leaseMs: 30_000,
    }), null);

    const optionsLease = await ledger.acquireTradingCycleLease({
      ownerId: 'owner-a', botId: 'OPTION', workerId: 'worker-a', leaseMs: 30_000,
    });
    assert.ok(optionsLease, 'independent asset-class bot may acquire its own lease');

    assert.equal(await ledger.renewTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', fencingToken: 1, leaseMs: 30_000,
    }), false);
    assert.equal(await ledger.renewTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', fencingToken: 1, leaseMs: 30_000,
    }), true);

    clock += 31_000;
    const takeover = await ledger.acquireTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', leaseMs: 30_000,
    });
    assert.ok(takeover);
    assert.equal(takeover.fencingToken, 2);
    assert.equal(await ledger.isTradingCycleLeaseValid({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', fencingToken: 1,
    }), false);
    assert.equal(await ledger.isTradingCycleLeaseValid({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', fencingToken: 2,
    }), true);
    assert.equal(await ledger.releaseTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', fencingToken: 1,
    }), false, 'stale worker cannot release a successor lease');
    assert.equal(await ledger.renewTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-a', fencingToken: 1, leaseMs: 30_000,
    }), false, 'stale worker cannot renew after fencing token advances');
    assert.equal(await ledger.releaseTradingCycleLease({
      ownerId: 'owner-a', botId: 'STOCK', workerId: 'worker-b', fencingToken: 2,
    }), true);
    assert.equal(await ledger.acquireTradingCycleLease({
      ownerId: 'owner-b', botId: 'STOCK', workerId: 'worker-a', leaseMs: 30_000,
    })?.then(Boolean), true, 'leases are isolated by verified owner UID');
  });

  it('persists versioned owner-scoped bot portfolios and never trusts browser autopilot state', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    let clock = Date.UTC(2026, 10, 27, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    const empty = await ledger.getBotPortfolioState('owner-a', 'STOCK');
    assert.equal(empty.version, 0);
    assert.equal(empty.portfolio, null);

    const saved = await ledger.setBotPortfolioState({
      ownerId: 'owner-a',
      botId: 'STOCK',
      expectedVersion: 0,
      portfolio: { startingCapital: 25_000, maxOpenPositions: 4, isAutoPilotActive: true },
    });
    assert.equal(saved.version, 1);
    assert.equal(saved.portfolio.isAutoPilotActive, false);
    assert.equal(saved.portfolio.maxOpenPositions, 4);
    await assert.rejects(() => ledger.setBotPortfolioState({
      ownerId: 'owner-a', botId: 'STOCK', expectedVersion: 0,
      portfolio: { startingCapital: 1 },
    }), /changed concurrently/);

    const otherBot = await ledger.getBotPortfolioState('owner-a', 'OPTION');
    const otherOwner = await ledger.getBotPortfolioState('owner-b', 'STOCK');
    assert.equal(otherBot.version, 0);
    assert.equal(otherOwner.version, 0);

    clock += 1000;
    const updated = await ledger.setBotPortfolioState({
      ownerId: 'owner-a',
      botId: 'STOCK',
      expectedVersion: 1,
      portfolio: { startingCapital: 30_000, isAutoPilotActive: false },
    });
    assert.equal(updated.version, 2);
    assert.equal((await ledger.getBotPortfolioState('owner-a', 'STOCK')).portfolio?.startingCapital, 30_000);
  });

  it('backfills missing order-index documents from the complete historical event collection', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clientOrderId = 'legacy-order-001';
    const orderKey = createHash('sha256').update(clientOrderId).digest('hex');
    const resourceRoot = 'projects/test-project/databases/(default)/documents';
    const apiRoot = 'https://firestore.googleapis.com/v1/' + resourceRoot;
    const addEvent = (id: string, sequence: number, eventType: string, payload: Record<string, unknown>) => {
      const name = `${resourceRoot}/alpacaExecutionLedger/${orderKey}/events/${id}`;
      const encode = (value: any): any => {
        if (value === null) return { nullValue: null };
        if (typeof value === 'string') return { stringValue: value };
        if (typeof value === 'number') return { integerValue: String(value) };
        if (typeof value === 'boolean') return { booleanValue: value };
        if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
        return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)])) } };
      };
      mock.documents.set(apiRoot + `/alpacaExecutionLedger/${orderKey}/events/${id}`, {
        name,
        updateTime: String(sequence),
        fields: {
          eventId: { stringValue: id },
          sequence: { integerValue: String(sequence) },
          eventType: { stringValue: eventType },
          clientOrderId: { stringValue: clientOrderId },
          brokerOrderId: { stringValue: 'legacy-broker-1' },
          symbol: { stringValue: 'AAPL' },
          occurredAt: { stringValue: `2026-11-27T12:0${sequence}:00.000Z` },
          payload: encode(payload),
        },
      });
    };
    addEvent('event-001', 1, 'ORDER_SUBMITTED', { status: 'accepted', qty: 2 });
    addEvent('event-002', 2, 'FILL_RECORDED', { activityId: 'fill-1', qty: 1, price: 200 });
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
    });
    const result = await ledger.backfillTrackedOrderIndex();
    assert.equal(result.scannedEvents, 2);
    assert.equal(result.indexedOrders, 1);
    assert.equal(result.alreadyIndexed, 0);
    const tracked = await ledger.listTrackedOrders();
    assert.equal(tracked.length, 1);
    assert.equal(tracked[0].clientOrderId, clientOrderId);
    assert.equal(tracked[0].brokerOrderId, 'legacy-broker-1');
    assert.equal(tracked[0].status, 'accepted');
    assert.equal(tracked[0].lastEventType, 'FILL_RECORDED');
    const replay = await ledger.backfillTrackedOrderIndex();
    assert.equal(replay.indexedOrders, 0);
    assert.equal(replay.alreadyIndexed, 1);
  });

  it('lists a bounded order-index page and persists immutable integrity audit reports', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
    });
    await ledger.append({
      eventType: 'ORDER_SUBMITTED',
      clientOrderId: 'integrity-order-1',
      brokerOrderId: 'broker-integrity-1',
      symbol: 'AAPL',
      occurredAt: '2026-11-27T12:00:00.000Z',
      payload: { status: 'accepted', qty: 1, side: 'buy' },
    });
    const page = await ledger.listTrackedOrdersPage({ limit: 1 });
    assert.equal(page.orders.length, 1);
    assert.equal(page.orders[0].clientOrderId, 'integrity-order-1');
    assert.equal(page.orders[0].indexKey, createHash('sha256').update('integrity-order-1').digest('hex'));
    assert.equal(page.nextPageToken, '');
    const report = {
      auditId: 'integrity-test-1',
      startedAt: '2026-11-27T12:00:00.000Z',
      completedAt: '2026-11-27T12:00:01.000Z',
      status: 'completed',
      coverageComplete: true,
      scanned: 1,
      counts: { VALID: 1, INVALID: 0, UNVERIFIABLE: 0, MISSING_LEDGER: 0, INDEX_MISMATCH: 0 },
    };
    await ledger.recordIntegrityAudit(report);
    const audits = await ledger.listIntegrityAudits({ limit: 10 });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].auditId, report.auditId);
    await assert.rejects(() => ledger.recordIntegrityAudit(report), /could not be persisted/);
  });
 
  it('journals immutable owner-scoped STOCK and OPTION shadow runs with deterministic result digests', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    const result = { status: 'EVALUATED', configDigest: 'a'.repeat(64), decisions: { candidates: ['AAPL'] }, execution: { ordersSubmitted: 0 } };
    const stock = await ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'STOCK', runId: 'stock-run-001',
      startedAt: new Date(clock).toISOString(), completedAt: new Date(clock + 500).toISOString(),
      fencingToken: 2, portfolioVersion: 4, result,
    });
    assert.equal(stock.resultDigest, createHash('sha256').update('{"configDigest":"' + 'a'.repeat(64) + '","decisions":{"candidates":["AAPL"]},"execution":{"ordersSubmitted":0},"status":"EVALUATED"}').digest('hex'));
    assert.equal(stock.inputDigest, 'a'.repeat(64));
    const option = await ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'OPTION', runId: 'option-run-001',
      startedAt: new Date(clock).toISOString(), completedAt: new Date(clock + 700).toISOString(),
      fencingToken: 3, portfolioVersion: 2, result: { status: 'BLOCKED', reason: 'OPRA_FEED_REQUIRED' },
    });
    assert.equal(option.botId, 'OPTION');
    const stockHistory = await ledger.listBotShadowRuns('owner-a', 'STOCK', 10);
    assert.equal(stockHistory.length, 1);
    assert.equal(stockHistory[0].runId, 'stock-run-001');
    assert.equal(stockHistory[0].resultDigest, stock.resultDigest);
    assert.equal((await ledger.listBotShadowRuns('owner-a', 'OPTION', 10)).length, 1);
    assert.equal((await ledger.listBotShadowRuns('owner-b', 'STOCK', 10)).length, 0);
    await assert.rejects(() => ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'STOCK', runId: 'stock-run-001',
      startedAt: new Date(clock).toISOString(), completedAt: new Date(clock + 900).toISOString(),
      fencingToken: 9, portfolioVersion: 9, result: { status: 'OVERWRITE' },
    }), /already exists/);
    await assert.rejects(() => ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'STOCK', runId: 'too-large',
      startedAt: new Date(clock).toISOString(), completedAt: new Date(clock + 900).toISOString(),
      fencingToken: 1, portfolioVersion: 0, result: { payload: 'x'.repeat(512 * 1024) },
    }), /512 KiB/);
  });


  it('stores chunked owner-scoped replay snapshots atomically and verifies their digest and manifest', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    const inputSnapshot = {
      schemaVersion: 1,
      assetClass: 'STOCK',
      strategyVersion: 'SERVER_STOCK_SHADOW_V1',
      capturedAt: new Date(clock).toISOString(),
      config: { symbols: ['AAPL'] },
      brokerSnapshot: { account: { equity: 100_000 } },
      marketData: { provider: 'YAHOO_FINANCE', payload: 'x'.repeat(160_000) },
      marketHealth: null,
    };
    const inputManifest = createShadowInputManifest({
      assetClass: 'STOCK',
      strategyVersion: 'SERVER_STOCK_SHADOW_V1',
      capturedAt: inputSnapshot.capturedAt,
      config: inputSnapshot.config,
      brokerSnapshot: inputSnapshot.brokerSnapshot,
      marketData: inputSnapshot.marketData,
      marketHealth: inputSnapshot.marketHealth,
    });
    const record = await ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'STOCK', runId: 'stock-replay-001',
      startedAt: new Date(clock).toISOString(), completedAt: new Date(clock + 500).toISOString(),
      fencingToken: 2, portfolioVersion: 4,
      result: { status: 'EVALUATED', source: 'SERVER_STOCK_SHADOW_V1', configDigest: inputManifest.configDigest, inputManifest },
      inputSnapshot,
    });
    assert.equal((record.replaySnapshot as any).chunkCount, 2);
    const replay = await ledger.getBotShadowReplayInputs('owner-a', 'STOCK', 'stock-replay-001');
    assert.ok(replay);
    assert.deepEqual(replay.inputSnapshot, inputSnapshot);
    assert.equal((replay.record.replaySnapshot as any).digest, (record.replaySnapshot as any).digest);
    assert.equal(replay.record.source, 'SERVER_STOCK_SHADOW_V1');
    assert.equal(await ledger.getBotShadowReplayInputs('owner-b', 'STOCK', 'stock-replay-001'), null);
    assert.equal(await ledger.getBotShadowReplayInputs('owner-a', 'OPTION', 'stock-replay-001'), null);

    const ownerKey = createHash('sha256').update('owner-a').digest('hex');
    const root = 'https://firestore.googleapis.com/v1/projects/test-project/databases/(default)/documents';
    const runName = root + '/alpacaExecutionShadowRuns_' + ownerKey + '_STOCK/stock-replay-001';
    const runDocument = mock.documents.get(runName)!;
    mock.documents.set(runName, {
      ...runDocument,
      fields: { ...runDocument.fields, resultDigest: { stringValue: '0'.repeat(64) } },
    });
    await assert.rejects(
      () => ledger.getBotShadowReplayInputs('owner-a', 'STOCK', 'stock-replay-001'),
      /result integrity verification failed/,
    );
    mock.documents.set(runName, runDocument);
    mock.documents.set(runName, {
      ...runDocument,
      fields: { ...runDocument.fields, source: { stringValue: 'SERVER_STOCK_SHADOW_V2' } },
    });
    await assert.rejects(
      () => ledger.getBotShadowReplayInputs('owner-a', 'STOCK', 'stock-replay-001'),
      /does not match its signed input manifest/,
    );
    mock.documents.set(runName, runDocument);
    const chunkName = root + '/alpacaExecutionShadowRuns_' + ownerKey + '_STOCK/stock-replay-001/inputSnapshots/0000';
    const chunk = mock.documents.get(chunkName)!;
    const originalPayload = (chunk.fields.payloadBase64 as any).stringValue as string;
    const alteredPayload = (originalPayload[0] === 'A' ? 'B' : 'A') + originalPayload.slice(1);
    const alteredFields = { ...chunk.fields, payloadBase64: { stringValue: alteredPayload } };
    mock.documents.set(chunkName, { ...chunk, fields: alteredFields });
    await assert.rejects(
      () => ledger.getBotShadowReplayInputs('owner-a', 'STOCK', 'stock-replay-001'),
      /integrity verification failed/,
    );
  });

  it('persists owner-scoped option lifecycle events immutably and idempotently', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const clock = Date.UTC(2026, 10, 29, 8, 0, 0);
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
      now: () => clock,
    });
    const activities = [
      {
        id: 'activity-assignment-1', activity_type: 'OPASN', date: '2026-11-20',
        symbol: 'SPY261120P00560000', qty: 1, net_amount: 0, price: null,
        status: 'executed', description: 'Option Assignment',
      },
      {
        id: 'activity-assignment-1', activity_type: 'OPTRD', date: '2026-11-20',
        symbol: 'SPY', qty: 100, net_amount: -56_000, price: 560,
        status: 'executed', description: 'Underlying shares delivered after assignment',
      },
      {
        id: 'activity-corporate-action-1', activity_type: 'OPCA', activity_sub_type: 'SPLIT.FSPLIT', date: '2026-11-22',
        symbol: 'AAPL261218C00200000', qty: -1, net_amount: 0, price: null,
        status: 'executed', description: 'Option Corporate Action - remove old contract',
      },
      {
        id: 'activity-corporate-action-1', activity_type: 'OPCA', activity_sub_type: 'SPLIT.FSPLIT', date: '2026-11-22',
        symbol: 'AAPL261218C00199000', qty: 1, net_amount: 0, price: null,
        status: 'executed', description: 'Option Corporate Action - add adjusted contract',
      },
      {
        id: 'activity-cash-settlement-1', activity_type: 'OPCSH', date: '2026-11-22',
        symbol: '', qty: 0, net_amount: -115.88, price: null,
        status: 'executed', description: 'Options Cash',
      },
    ];
    const input = {
      ownerId: 'owner-a',
      activities,
      fetchedAt: '2026-11-21T00:00:00.000Z',
      historyComplete: false,
      historyError: 'Paper lifecycle activity history may be delayed or capped.',
    };
    const first = await ledger.recordOptionLifecycleActivities(input);
    assert.equal(first.insertedCount, 5);
    assert.equal(first.duplicateCount, 0);
    assert.equal(first.historyComplete, false);
    assert.equal(first.historyError, input.historyError);

    const allEvents = await ledger.listAllOptionLifecycleActivities('owner-a');
    assert.equal(allEvents.complete, true);
    assert.equal(allEvents.events.length, 5);
    const syncRuns = await ledger.listOptionLifecycleSyncRuns('owner-a', { limit: 5 });
    assert.equal(syncRuns.syncRuns.length, 1);
    assert.equal(syncRuns.syncRuns[0].historyComplete, false);
    assert.equal(syncRuns.syncRuns[0].historyError, input.historyError);

    const retry = await ledger.recordOptionLifecycleActivities(input);
    assert.equal(retry.insertedCount, 0);
    assert.equal(retry.duplicateCount, 5);
    assert.equal(retry.syncId, first.syncId);

    const listed = await ledger.listOptionLifecycleActivities('owner-a', { limit: 10 });
    assert.equal(listed.events.length, 5);
    assert.equal(listed.nextPageToken, null);
    assert.deepEqual(new Set(listed.events.map(event => event.activityType)), new Set(['OPASN', 'OPTRD', 'OPCA', 'OPCSH']));
    assert.equal(listed.events.filter(event => event.activityType === 'OPCA').length, 2);
    assert.ok(listed.events.filter(event => event.activityType === 'OPCA').every(event => event.activitySubType === 'SPLIT.FSPLIT'));
    assert.equal(listed.events[0].ownerId, 'owner-a');
    assert.equal(listed.events[0].source, 'ALPACA_PAPER_ACCOUNT_ACTIVITY');
    assert.equal((await ledger.listOptionLifecycleActivities('owner-b')).events.length, 0);

    await assert.rejects(() => ledger.recordOptionLifecycleActivities({
      ...input,
      fetchedAt: '2026-11-22T00:00:00.000Z',
      activities: [{ ...activities[0], qty: 2 }],
    }), /immutable Alpaca option lifecycle activity changed/);

    const ownerKey = createHash('sha256').update('owner-a').digest('hex');
    const root = 'https://firestore.googleapis.com/v1/projects/test-project/databases/(default)/documents';
    const eventId = createHash('sha256').update('activity-assignment-1').digest('hex');
    const eventPath = root + '/alpacaOptionLifecycleEvents_' + ownerKey + '/' + eventId;
    const eventDoc = mock.documents.get(eventPath)!;
    mock.documents.set(eventPath, {
      ...eventDoc,
      fields: { ...eventDoc.fields, qty: { integerValue: '9' } },
    });
    await assert.rejects(
      () => ledger.listOptionLifecycleActivities('owner-a'),
      /immutable integrity verification/,
    );
  });

  it('rejects oversized shadow replay snapshots before any Firestore write', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mock = createFirestoreMock();
    const ledger = createExecutionLedger({
      projectId: 'test-project',
      serviceAccountJson: JSON.stringify({ client_email: 'ledger@test-project.iam.gserviceaccount.com', private_key: privateKey }),
      fetchImpl: mock.fetchImpl,
    });
    const snapshot = { payload: 'x'.repeat(4 * 1024 * 1024 + 1) };
    await assert.rejects(() => ledger.recordBotShadowRun({
      ownerId: 'owner-a', botId: 'STOCK', runId: 'oversized-replay',
      startedAt: '2026-11-28T12:00:00.000Z', completedAt: '2026-11-28T12:00:01.000Z',
      fencingToken: 1, portfolioVersion: 0, result: { status: 'EVALUATED' }, inputSnapshot: snapshot,
    }), /4 MiB safety limit/);
    assert.equal(mock.documents.size, 0);
  });

});
