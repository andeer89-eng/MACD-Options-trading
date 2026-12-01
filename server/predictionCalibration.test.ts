import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createPredictionCalibrationRouter } from './routes/predictionCalibration.ts';
import { FirestorePredictionJournalError } from './services/predictionJournalFirestore.ts';

async function withRoute(router: express.Router, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind test server.');
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally {
    await new Promise<void>(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

const snapshot = {
  integrity: { valid: true, headMatches: true, length: 4, headHash: 'a'.repeat(64) },
  stock: { assetClass: 'STOCK', overall: { sampleSize: 2 } },
  option: { assetClass: 'OPTION', overall: { sampleSize: 1 } },
  minimumSampleSize: 55,
  methodology: 'chronological-five-bin-expanding-window-v1',
  walkForward: {
    stock: { assetClass: 'STOCK', available: false, distinctTimestamps: 2, folds: [], aggregate: null },
    option: { assetClass: 'OPTION', available: false, distinctTimestamps: 1, folds: [], aggregate: null },
  },
};


const predictionInput = {
  predictionId: 'manual-prediction-1',
  assetClass: 'STOCK' as const,
  symbol: 'AAPL',
  createdAt: 1_000,
  targetAt: 2_000,
  evidencePackId: 'evidence-pack-1',
  evidencePackSha256: 'a'.repeat(64),
  committeeGeneratedAt: 1_100,
  judgeGeneratedAt: 1_200,
  disposition: 'APPROVE' as const,
  riskMultiplier: 0.5,
  confidence: 0.8,
  probabilities: { positive: 0.7, neutral: 0.2, negative: 0.1 },
  sourceRefs: ['sec:filing:1'],
  origin: { kind: 'MANUAL' as const, sourceId: 'manual-review-1' },
};

describe('authenticated prediction calibration read API', () => {
  it('requires a Firebase bearer token and rejects invalid tokens', async () => {
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      journal: { getCalibrationSnapshot: async () => snapshot } as any,
      verifyToken: async () => { throw new Error('invalid token'); },
    });
    await withRoute(router, async baseUrl => {
      const missing = await fetch(`${baseUrl}/api/research/prediction-calibration`);
      assert.equal(missing.status, 401);
      const invalid = await fetch(`${baseUrl}/api/research/prediction-calibration`, { headers: { Authorization: 'Bearer invalid' } });
      assert.equal(invalid.status, 401);
      assert.equal(invalid.headers.get('cache-control'), 'no-store');
    });
  });

  it('derives owner scope from verified UID and returns both reports from one snapshot call', async () => {
    const calls: Array<{ ownerId: string; minimumSampleSize: number }> = [];
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async token => { assert.equal(token, 'valid-token'); return { uid: 'firebase_user_123' }; },
      journal: {
        getCalibrationSnapshot: async (ownerId: string, minimumSampleSize: number) => {
          calls.push({ ownerId, minimumSampleSize });
          return { ...snapshot, minimumSampleSize };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(
        `${baseUrl}/api/research/prediction-calibration?minimumSampleSize=55&ownerId=attacker`,
        { headers: { Authorization: 'Bearer valid-token' } },
      );
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.readOnly, true);
      assert.equal(body.stock.assetClass, 'STOCK');
      assert.equal(body.option.assetClass, 'OPTION');
      assert.equal(body.walkForward.stock.assetClass, 'STOCK');
      assert.equal(body.walkForward.option.assetClass, 'OPTION');
      assert.equal(body.minimumSampleSize, 55);
      assert.deepEqual(calls, [{ ownerId: 'firebase_user_123', minimumSampleSize: 55 }]);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('vary'), 'Authorization');
    });
  });

  it('rejects invalid minimum sample sizes before querying Firestore', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'firebase_user_123' }),
      journal: { getCalibrationSnapshot: async () => { calls++; return snapshot; } } as any,
    });
    await withRoute(router, async baseUrl => {
      for (const value of ['0', '-1', '10001', '1.5', 'abc', '']) {
        const response = await fetch(
          `${baseUrl}/api/research/prediction-calibration?minimumSampleSize=${encodeURIComponent(value)}`,
          { headers: { Authorization: 'Bearer valid-token' } },
        );
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('fails closed when storage is unconfigured or snapshot integrity rejects the report', async () => {
    const unconfigured = createPredictionCalibrationRouter({ projectId: 'test-project' });
    await withRoute(unconfigured, async baseUrl => {
      const response = await fetch(`${baseUrl}/api/research/prediction-calibration`, { headers: { Authorization: 'Bearer valid-token' } });
      assert.equal(response.status, 503);
    });

    const integrityFailure = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'firebase_user_123' }),
      journal: { getCalibrationSnapshot: async () => {
        throw new FirestorePredictionJournalError('Integrity verification failed.', 409);
      } } as any,
    });
    await withRoute(integrityFailure, async baseUrl => {
      const response = await fetch(`${baseUrl}/api/research/prediction-calibration`, { headers: { Authorization: 'Bearer valid-token' } });
      assert.equal(response.status, 409);
    });
  });

  it('rejects Firebase UIDs outside the Firestore owner-ID contract', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'uid:with:colon' }),
      journal: { getCalibrationSnapshot: async () => { calls++; return snapshot; } } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(`${baseUrl}/api/research/prediction-calibration`, { headers: { Authorization: 'Bearer valid-token' } });
      assert.equal(response.status, 403);
      assert.equal(calls, 0);
    });
  });
  it('records user-authored predictions under the verified UID and returns idempotent status', async () => {
    const calls: Array<{ ownerId: string; input: unknown }> = [];
    let replayed = false;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async token => { assert.equal(token, 'valid-token'); return { uid: 'verified_user_1' }; },
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async (ownerId: string, input: unknown) => {
          calls.push({ ownerId, input });
          return {
            replayed,
            event: { eventType: 'PREDICTION_RECORDED', prediction: {
              ...(input as object), schemaVersion: '1.0.0', recordedAt: 3_000,
              inputSha256: 'b'.repeat(64), snapshotSha256: 'c'.repeat(64),
            } },
          };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const first = await fetch(baseUrl + '/api/research/predictions', {
        method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(predictionInput),
      });
      assert.equal(first.status, 201);
      const firstBody = await first.json() as any;
      assert.equal(firstBody.prediction.origin.kind, 'MANUAL');
      assert.equal(firstBody.replayed, false);

      replayed = true;
      const replay = await fetch(baseUrl + '/api/research/predictions', {
        method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(predictionInput),
      });
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as any).replayed, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].ownerId, 'verified_user_1');
      assert.deepEqual(calls[0].input, predictionInput);
    });
  });

  it('rejects unauthenticated, bot-claimed, and owner-overridden prediction capture before storage', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'verified_user_1' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { calls++; throw new Error('must not be called'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const unauthenticated = await fetch(baseUrl + '/api/research/predictions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(predictionInput),
      });
      assert.equal(unauthenticated.status, 401);

      for (const body of [
        { ...predictionInput, origin: { kind: 'STOCK_BOT', sourceId: 'forged-bot-run' } },
        { ...predictionInput, ownerId: 'attacker_uid' },
        { ...predictionInput, unexpectedField: 'not-allowed' },
      ]) {
        const response = await fetch(baseUrl + '/api/research/predictions', {
          method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('maps semantic persistence conflicts to an HTTP conflict response', async () => {
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'verified_user_1' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { throw new FirestorePredictionJournalError('Prediction identity collision.', 409); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/predictions', {
        method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(predictionInput),
      });
      assert.equal(response.status, 409);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    });
  });

  it('labels outcomes through the authenticated semantic boundary and supports idempotent retries', async () => {
    const calls: Array<{ ownerId: string; predictionId: string; outcome: unknown }> = [];
    let replayed = false;
    const stockOutcome = { assetClass: 'STOCK', realizedAt: 3_000, observedAt: 3_100,
      outcome: 'POSITIVE', totalReturnPct: 8.5, benchmarkReturnPct: 2.5, labelSource: 'manual-review' };
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project', verifyToken: async () => ({ uid: 'verified_user_2' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async (ownerId: string, predictionId: string, outcome: unknown) => {
          calls.push({ ownerId, predictionId, outcome });
          return { replayed, event: { eventType: 'OUTCOME_LABELED', predictionId, outcome } };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const request = () => fetch(baseUrl + '/api/research/predictions/manual-prediction-1/outcome', {
        method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(stockOutcome),
      });
      const first = await request();
      assert.equal(first.status, 201);
      assert.equal((await first.json() as any).replayed, false);
      replayed = true;
      const retry = await request();
      assert.equal(retry.status, 200);
      assert.equal((await retry.json() as any).replayed, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].ownerId, 'verified_user_2');
      assert.equal(calls[0].predictionId, 'manual-prediction-1');
      assert.deepEqual(calls[0].outcome, stockOutcome);
    });
  });

  it('labels OPTION contract outcomes without substituting underlying returns', async () => {
    const calls: Array<{ ownerId: string; predictionId: string; outcome: any }> = [];
    const optionOutcome = {
      assetClass: 'OPTION', realizedAt: 4_000, observedAt: 4_100, outcome: 'POSITIVE',
      contractReturnPct: 35, underlyingReturnPct: 4.5, exitMethod: 'CLOSED',
      entryPremium: 2, exitValue: 2.7, labelSource: 'manual-contract-review',
    };
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'option_owner_1' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async (ownerId: string, predictionId: string, outcome: any) => {
          calls.push({ ownerId, predictionId, outcome });
          return { replayed: false, event: { eventType: 'OUTCOME_LABELED', predictionId, outcome } };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/predictions/option-prediction-1/outcome', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(optionOutcome),
      });
      assert.equal(response.status, 201);
      const body = await response.json() as any;
      assert.equal(body.outcome.contractReturnPct, 35);
      assert.equal(body.outcome.underlyingReturnPct, 4.5);
      assert.equal(body.outcome.exitMethod, 'CLOSED');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].ownerId, 'option_owner_1');
      assert.equal(calls[0].predictionId, 'option-prediction-1');
      assert.deepEqual(calls[0].outcome, optionOutcome);
    });
  });

  it('rejects unauthenticated, malformed, cross-shape, and owner-overridden outcome payloads before storage', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project', verifyToken: async () => ({ uid: 'verified_user_2' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async () => { calls++; throw new Error('must not be called'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const url = baseUrl + '/api/research/predictions/manual-prediction-1/outcome';
      const validOption = { assetClass: 'OPTION', realizedAt: 3_000, observedAt: 3_100, outcome: 'POSITIVE',
        contractReturnPct: 20, underlyingReturnPct: 4, exitMethod: 'CLOSED', entryPremium: 2, exitValue: 2.4, labelSource: 'manual-review' };
      const missingAuth = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validOption) });
      assert.equal(missingAuth.status, 401);
      for (const invalid of [
        { ...validOption, ownerId: 'attacker' }, { ...validOption, extra: true },
        { ...validOption, exitMethod: 'UNKNOWN' }, { ...validOption, realizedAt: '3000' },
        { ...validOption, assetClass: 'STOCK' },
      ]) {
        const response = await fetch(url, { method: 'POST',
          headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' }, body: JSON.stringify(invalid) });
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('maps semantic maturity and journal integrity conflicts to HTTP 409', async () => {
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project', verifyToken: async () => ({ uid: 'verified_user_2' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async () => { throw new FirestorePredictionJournalError('Outcome is premature or journal integrity failed.', 409); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/predictions/manual-prediction-1/outcome', {
        method: 'POST', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetClass: 'STOCK', realizedAt: 3_000, observedAt: 3_100,
          outcome: 'POSITIVE', totalReturnPct: 8, labelSource: 'manual-review' }),
      });
      assert.equal(response.status, 409);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    });
  });

  it('lists pending predictions with verified owner scope, asset isolation and bounded pagination', async () => {
    const calls: Array<{ ownerId: string; options: unknown }> = [];
    const pending = {
      integrity: { valid: true, headMatches: true, length: 8, headHash: 'd'.repeat(64) },
      assetClass: 'OPTION', total: 3, limit: 2, offset: 1, hasMore: false,
      predictions: [{ predictionId: 'option-2', assetClass: 'OPTION', symbol: 'AAPL',
        contractId: 'AAPL261218C00200000', createdAt: 10, targetAt: 20,
        disposition: 'APPROVE', confidence: 0.8, probabilities: { positive: 0.7, neutral: 0.2, negative: 0.1 } }],
    };
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async token => { assert.equal(token, 'valid-token'); return { uid: 'pending_owner_1' }; },
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        getPendingPredictions: async (ownerId: string, options: unknown) => {
          calls.push({ ownerId, options });
          return pending;
        },
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async () => { throw new Error('not used'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const missingAuth = await fetch(baseUrl + '/api/research/predictions/pending');
      assert.equal(missingAuth.status, 401);
      const response = await fetch(baseUrl +
        '/api/research/predictions/pending?assetClass=OPTION&limit=2&offset=1&ownerId=attacker',
        { headers: { Authorization: 'Bearer valid-token' } });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.readOnly, true);
      assert.equal(body.assetClass, 'OPTION');
      assert.equal(body.predictions[0].assetClass, 'OPTION');
      assert.equal(body.predictions[0].contractId, 'AAPL261218C00200000');
      assert.equal(body.predictions[0].underlyingReturnPct, undefined);
      assert.deepEqual(calls, [{ ownerId: 'pending_owner_1', options: { assetClass: 'OPTION', limit: 2, offset: 1 } }]);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('vary'), 'Authorization');
    });
  });

  it('rejects invalid pending filters and pagination before querying storage', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'pending_owner_2' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        getPendingPredictions: async () => { calls++; return {}; },
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async () => { throw new Error('not used'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      for (const query of ['assetClass=ALL', 'limit=0', 'limit=101', 'offset=-1', 'offset=100001', 'limit=1.5']) {
        const response = await fetch(baseUrl + '/api/research/predictions/pending?' + query,
          { headers: { Authorization: 'Bearer valid-token' } });
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('fails closed when pending prediction journal integrity verification fails', async () => {
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'pending_owner_3' }),
      journal: {
        getCalibrationSnapshot: async () => snapshot,
        getPendingPredictions: async () => {
          throw new FirestorePredictionJournalError('Integrity verification failed.', 409);
        },
        recordPrediction: async () => { throw new Error('not used'); },
        labelOutcome: async () => { throw new Error('not used'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/predictions/pending',
        { headers: { Authorization: 'Bearer valid-token' } });
      assert.equal(response.status, 409);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    });
  });

});

describe('authenticated bot decision journal read API', () => {
  it('returns owner-scoped read-only decisions with independent STOCK and OPTION filters', async () => {
    const calls: Array<{ ownerId: string; options: unknown }> = [];
    const decisions = [{ decisionId: 'decision-1', botId: 'STOCK_BOT', assetClass: 'STOCK', symbol: 'AAPL' }];
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async token => { assert.equal(token, 'valid-token'); return { uid: 'journal_owner_1' }; },
      journal: {
        getBotDecisions: async (ownerId: string, options: unknown) => {
          calls.push({ ownerId, options });
          return {
            integrity: { valid: true, headMatches: true, length: 1, headHash: 'a'.repeat(64) },
            assetClass: 'STOCK', botId: 'STOCK_BOT', total: 1, limit: 10, offset: 0,
            hasMore: false, decisions,
          };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(
        `${baseUrl}/api/research/bot-decisions?assetClass=STOCK&botId=STOCK_BOT&limit=10&ownerId=attacker`,
        { headers: { Authorization: 'Bearer valid-token' } },
      );
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.readOnly, true);
      assert.equal(body.calibrationIncluded, false);
      assert.equal(body.decisions[0].assetClass, 'STOCK');
      assert.deepEqual(calls, [{
        ownerId: 'journal_owner_1',
        options: { assetClass: 'STOCK', botId: 'STOCK_BOT', limit: 10, offset: 0 },
      }]);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('vary'), 'Authorization');
    });
  });

  it('rejects unauthenticated, invalid and cross-asset filters before journal access', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'journal_owner_2' }),
      journal: { getBotDecisions: async () => { calls++; return {}; } } as any,
    });
    await withRoute(router, async baseUrl => {
      const missing = await fetch(`${baseUrl}/api/research/bot-decisions`);
      assert.equal(missing.status, 401);
      for (const query of [
        '?assetClass=STOCK&botId=OPTION_BOT',
        '?assetClass=OTHER',
        '?botId=OTHER',
        '?limit=0',
        '?offset=-1',
      ]) {
        const response = await fetch(`${baseUrl}/api/research/bot-decisions${query}`, {
          headers: { Authorization: 'Bearer valid-token' },
        });
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('fails closed when decision history is unavailable or journal integrity cannot be verified', async () => {
    const unavailable = createPredictionCalibrationRouter({
      projectId: 'test-project', verifyToken: async () => ({ uid: 'journal_owner_3' }),
      journal: {} as any,
    });
    await withRoute(unavailable, async baseUrl => {
      const response = await fetch(`${baseUrl}/api/research/bot-decisions`, {
        headers: { Authorization: 'Bearer valid-token' },
      });
      assert.equal(response.status, 503);
    });

    const integrityFailure = createPredictionCalibrationRouter({
      projectId: 'test-project', verifyToken: async () => ({ uid: 'journal_owner_4' }),
      journal: {
        getBotDecisions: async () => { throw new FirestorePredictionJournalError('Prediction journal integrity verification failed.', 409); },
      } as any,
    });
    await withRoute(integrityFailure, async baseUrl => {
      const response = await fetch(`${baseUrl}/api/research/bot-decisions`, {
        headers: { Authorization: 'Bearer valid-token' },
      });
      assert.equal(response.status, 409);
    });
  });
});



describe('authenticated counterfactual Shadow decision outcomes', () => {
  const decisionAt = Date.parse('2026-01-05T21:00:00.000Z');
  const exitAt = Date.parse('2026-01-06T21:00:00.000Z');
  const observedAt = Date.parse('2026-02-01T21:00:00.000Z');
  const digest = 'a'.repeat(64);
  const decision = {
    schemaVersion: '1.0.0',
    decisionId: 'shadow-decision-1',
    botId: 'STOCK_BOT',
    assetClass: 'STOCK',
    runId: 'shadow-run-1',
    candidateId: 'shadow-candidate-1',
    strategyId: 'SERVER_STOCK_SHADOW_V3',
    symbol: 'AAPL',
    createdAt: decisionAt,
    recordedAt: decisionAt + 1,
    decisionType: 'ENTRY_BLOCKED',
    disposition: 'REJECT',
    candidateSha256: digest,
    outcomeContext: {
      schemaVersion: '1.0.0',
      assetClass: 'STOCK',
      signalTimestamp: decisionAt - 60_000,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      policyVersion: 'X1_fixed_v1',
    },
  };
  const candles = [
    {
      timestamp: decisionAt - 86_400_000,
      dateStr: '2026-01-04',
      open: 100, high: 120, low: 80, close: 115, volume: 1_000_000,
    },
    {
      timestamp: exitAt,
      dateStr: '2026-01-06',
      open: 100, high: 104.5, low: 99, close: 104, volume: 1_200_000,
    },
  ];

  it('labels only matured STOCK Shadow decisions through a Firebase-authenticated read-only route', async () => {
    const pendingCalls: Array<{ ownerId: string; options: unknown }> = [];
    const labelCalls: Array<{ ownerId: string; decisionId: string; outcome: any }> = [];
    const dataCalls: string[] = [];
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async token => {
        assert.equal(token, 'valid-token');
        return { uid: 'shadow_owner_1' };
      },
      now: () => observedAt,
      marketData: {
        fetchYahooData: async (symbol: string, timeframe?: string, range?: string, minCandles?: number) => {
          dataCalls.push(symbol);
          assert.equal(timeframe, '1d');
          assert.equal(range, '1y');
          assert.equal(minCandles, 30);
          return candles as any;
        },
      },
      journal: {
        getPendingBotDecisionOutcomes: async (ownerId: string, options: unknown) => {
          pendingCalls.push({ ownerId, options });
          return {
            integrity: { valid: true, headMatches: true, length: 1, headHash: digest },
            total: 1, limit: 1, offset: 0, hasMore: false,
            decisions: [decision],
          };
        },
        labelBotDecisionOutcome: async (ownerId: string, decisionId: string, outcome: any) => {
          labelCalls.push({ ownerId, decisionId, outcome });
          return {
            replayed: false,
            event: { eventType: 'BOT_DECISION_OUTCOME_RECORDED', outcome },
          };
        },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/bot-decisions/outcomes/label-matured', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 10, offset: 0 }),
      });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.readOnly, true);
      assert.equal(body.counterfactualOnly, true);
      assert.equal(body.brokerSideEffects, false);
      assert.equal(body.syntheticFillsCreated, false);
      assert.equal(body.scanned, 1);
      assert.equal(body.labeled, 1);
      assert.equal(body.labeledDecisions[0].outcome.counterfactual, true);
      assert.equal(body.labeledDecisions[0].outcome.disposition, 'REJECT');
      assert.equal(body.labeledDecisions[0].outcome.exitPrice, 104);
      assert.deepEqual(pendingCalls, [{ ownerId: 'shadow_owner_1', options: { limit: 10, offset: 0 } }]);
      assert.deepEqual(dataCalls, ['AAPL']);
      assert.equal(labelCalls.length, 1);
      assert.equal(labelCalls[0].ownerId, 'shadow_owner_1');
      assert.equal(labelCalls[0].decisionId, decision.decisionId);
      assert.equal(labelCalls[0].outcome.labelSource, 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('vary'), 'Authorization');
    });
  });

  it('rejects unauthenticated, malformed and oversized labeling requests before data or journal access', async () => {
    let calls = 0;
    const router = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'shadow_owner_2' }),
      marketData: { fetchYahooData: async () => { calls++; return candles as any; } },
      journal: {
        getPendingBotDecisionOutcomes: async () => { calls++; return { decisions: [], total: 0 }; },
        labelBotDecisionOutcome: async () => { calls++; throw new Error('not used'); },
      } as any,
    });
    await withRoute(router, async baseUrl => {
      const missing = await fetch(baseUrl + '/api/research/bot-decisions/outcomes/label-matured', { method: 'POST' });
      assert.equal(missing.status, 401);
      for (const body of [
        { limit: 0 },
        { limit: 101 },
        { offset: -1 },
        { ownerId: 'attacker' },
      ]) {
        const response = await fetch(baseUrl + '/api/research/bot-decisions/outcomes/label-matured', {
          method: 'POST',
          headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 400);
      }
      assert.equal(calls, 0);
    });
  });

  it('requires configured historical data and exposes owner-scoped immutable counterfactual reads', async () => {
    const unavailable = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'shadow_owner_3' }),
      journal: { getPendingBotDecisionOutcomes: async () => ({ decisions: [], total: 0 }) } as any,
    });
    await withRoute(unavailable, async baseUrl => {
      const response = await fetch(baseUrl + '/api/research/bot-decisions/outcomes/label-matured', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 1 }),
      });
      assert.equal(response.status, 503);
    });

    const getRouter = createPredictionCalibrationRouter({
      projectId: 'test-project',
      verifyToken: async () => ({ uid: 'shadow_owner_4' }),
      journal: {
        getBotDecisionOutcomes: async (ownerId: string) => ({
          integrity: { valid: true, headMatches: true, length: 2, headHash: digest },
          total: 1, limit: 50, offset: 0, hasMore: false,
          outcomes: [{ decisionId: 'shadow-decision-1', counterfactual: true }],
          ownerId,
        }),
      } as any,
    });
    await withRoute(getRouter, async baseUrl => {
      const missing = await fetch(baseUrl + '/api/research/bot-decision-outcomes');
      assert.equal(missing.status, 401);
      const response = await fetch(baseUrl + '/api/research/bot-decision-outcomes?ownerId=attacker', {
        headers: { Authorization: 'Bearer valid-token' },
      });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.readOnly, true);
      assert.equal(body.counterfactualOnly, true);
      assert.equal(body.brokerExecutionIncluded, false);
      assert.equal(body.outcomes[0].decisionId, 'shadow-decision-1');
    });
  });
});
