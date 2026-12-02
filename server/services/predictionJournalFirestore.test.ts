import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createFirestorePredictionJournal, FirestorePredictionJournalError } from './predictionJournalFirestore.ts';
import type { PredictionSnapshot, PredictionSnapshotInput, BotDecisionSnapshotInput, StockBotDecisionOutcome, CommitteeJudgeDecisionSnapshotInput } from './predictionJournal.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const serviceAccountJson = JSON.stringify({ client_email: 'journal-test@example.iam.gserviceaccount.com',
  private_key: privateKey, token_uri: 'https://oauth.test/token' });
const prediction: PredictionSnapshot = {
  predictionId: 'pred-stock-1', assetClass: 'STOCK', symbol: 'AAPL', createdAt: 1000, targetAt: 2000,
  evidencePackId: 'pack-1', evidencePackSha256: 'a'.repeat(64), committeeGeneratedAt: 1100, judgeGeneratedAt: 1200,
  disposition: 'APPROVE', riskMultiplier: 0.5, confidence: 0.8,
  probabilities: { positive: 0.7, neutral: 0.2, negative: 0.1 }, sourceRefs: ['sec:filing:1'],
  schemaVersion: '1.0.0', recordedAt: 1300, inputSha256: 'b'.repeat(64), snapshotSha256: 'c'.repeat(64),
};

function asPredictionInput(snapshot: PredictionSnapshot): PredictionSnapshotInput {
  const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
    snapshotSha256: _snapshotSha256, ...input } = snapshot;
  return input;
}

function fakeFirestore(options: { beforeCommit?: (eventType: string, commitIndex: number) => Promise<void> | void } = {}) {
  const docs = new Map<string, { fields: Record<string, any>; updateTime: string }>();
  let revision = 0;
  let commitCalls = 0;
  let historyReads = 0;
  let headReads = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth.test/token') return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }), { status: 200 });
    const parsed = new URL(url);
    const path = parsed.pathname.split('/documents')[1];
    if (init?.method === 'POST' && path === ':commit') {
      commitCalls++;
      const payload = JSON.parse(String(init.body));
      await options.beforeCommit?.(payload.writes[0]?.update?.fields?.eventType?.stringValue ?? '', commitCalls);
      for (const write of payload.writes) {
        const name = write.update.name;
        const current = docs.get(name);
        if (write.currentDocument?.exists === false && current) return new Response('ALREADY_EXISTS', { status: 409 });
        if (write.currentDocument?.updateTime && current?.updateTime !== write.currentDocument.updateTime) {
          return new Response('FAILED_PRECONDITION', { status: 400 });
        }
      }
      for (const write of payload.writes) {
        revision++;
        docs.set(write.update.name, { fields: write.update.fields, updateTime: `t${revision}` });
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    if (init?.method !== 'POST') {
      if (parsed.searchParams.has('pageSize')) {
        historyReads++;
        const collectionPath = path;
        const prefix = `projects/demo-project/databases/(default)/documents${collectionPath}/`;
        const documents = [...docs.entries()]
          .filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
          .map(([name, item]) => ({ name, fields: item.fields, updateTime: item.updateTime }));
        return new Response(JSON.stringify({ documents }), { status: 200 });
      }
      if (path.endsWith('/predictionJournalMeta/head')) headReads++;
      const item = docs.get(`projects/demo-project/databases/(default)/documents${path}`);
      if (!item) return new Response('NOT_FOUND', { status: 404 });
      return new Response(JSON.stringify({ fields: item.fields, updateTime: item.updateTime }), { status: 200 });
    }
    return new Response('Unexpected request', { status: 500 });
  };
  return {
    fetchImpl,
    counts: () => ({ commitCalls, documents: docs.size, historyReads, headReads }),
    tamperFirstEvent: () => {
      const entry = [...docs.entries()].find(([name]) => name.includes('/predictionJournalEvents/'));
      if (!entry) throw new Error('No event to tamper.');
      const eventJson = entry[1].fields.eventJson.stringValue;
      const event = JSON.parse(eventJson);
      event.eventHash = 'f'.repeat(64);
      entry[1].fields.eventJson = { stringValue: JSON.stringify(event) };
    },
    deleteHead: (ownerId: string) => {
      const name = `projects/demo-project/databases/(default)/documents/users/${ownerId}/predictionJournalMeta/head`;
      docs.delete(name);
    },
  };
}

test('persists STOCK and OPTION event types in an atomic append-only hash chain', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => 10_000 });
  const first = await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  const optionPrediction = { ...prediction, predictionId: 'pred-option-1', assetClass: 'OPTION' as const,
    contractId: 'AAPL261218C00200000' };
  const second = await journal.recordPrediction('owner_1', asPredictionInput(optionPrediction));
  assert.equal(first.event.sequence, 1);
  assert.equal(first.event.prevHash, '0'.repeat(64));
  assert.equal(second.event.sequence, 2);
  assert.equal(second.event.prevHash, first.event.eventHash);
  assert.equal(fake.counts().commitCalls, 2);
});

test('retries are idempotent when the exact same event is appended again', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  const first = await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  const replay = await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  assert.equal(first.event.eventHash, replay.event.eventHash);
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(fake.counts().commitCalls, 1);
});

test('enforces prediction identity uniqueness and verifies the complete persisted hash chain', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  const first = await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  await assert.rejects(
    () => journal.recordPrediction('owner_1', { ...asPredictionInput(prediction), confidence: 0.4 }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409,
  );
  const events = await journal.readEvents('owner_1');
  assert.equal(events.length, 1);
  assert.equal(events[0].eventHash, first.event.eventHash);
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, true);
  assert.equal(verification.headMatches, true);
});

test('reports a missing persisted head as an integrity failure, not a valid empty journal', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.deleteHead('owner_1');
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, false);
  assert.equal(verification.headMatches, false);
});

test('detects a tampered persisted event during full-history verification', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, false);
  assert.equal(verification.headMatches, false);
  assert.equal(verification.brokenAtSequence, 1);
});

test('persists and idempotently replays outcome labels with their own uniqueness key', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  const outcome = { assetClass: 'STOCK' as const, realizedAt: 3000, observedAt: 3100, outcome: 'POSITIVE' as const,
    totalReturnPct: 12, labelSource: 'test-fixture' };
  const first = await journal.labelOutcome('owner_1', prediction.predictionId, outcome);
  const replay = await journal.labelOutcome('owner_1', prediction.predictionId, outcome);
  assert.equal(first.event.eventHash, replay.event.eventHash);
  assert.equal(replay.replayed, true);
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, true);
  assert.equal(verification.length, 2);
});

test('rejects raw OUTCOME_LABELED appends so semantic validation cannot be bypassed', async () => {
  let requests = 0;
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 500 }); } });
  const outcome = { assetClass: 'STOCK' as const, realizedAt: 3000, observedAt: 3100, outcome: 'POSITIVE' as const,
    totalReturnPct: 12, labelSource: 'test-fixture' };
  await assert.rejects(
    () => journal.append('owner_1', { eventType: 'OUTCOME_LABELED', predictionId: prediction.predictionId, outcome }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400 &&
      error.message.includes('labelOutcome'),
  );
  assert.equal(requests, 0);
});

test('rejects invalid owner and malformed event before Firestore access', async () => {
  let requests = 0;
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 500 }); } });
  await assert.rejects(() => journal.recordPrediction('../other', asPredictionInput(prediction)),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400);
  assert.equal(requests, 0);
});


test('semantic outcome labeling requires an existing prediction and matching asset class', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  const stockOutcome = { assetClass: 'STOCK' as const, realizedAt: 3000, observedAt: 3100, outcome: 'POSITIVE' as const,
    totalReturnPct: 12, labelSource: 'test-fixture' };
  await assert.rejects(() => journal.labelOutcome('owner_1', 'missing-prediction', stockOutcome),
    (error: unknown) => error instanceof Error && error.message.includes('PREDICTION_NOT_FOUND'));
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  const optionOutcome = { assetClass: 'OPTION' as const, realizedAt: 3000, observedAt: 3100, outcome: 'POSITIVE' as const,
    contractReturnPct: 20, underlyingReturnPct: 5, exitMethod: 'CLOSED' as const, entryPremium: 2, exitValue: 2.4,
    labelSource: 'test-fixture' };
  await assert.rejects(() => journal.labelOutcome('owner_1', prediction.predictionId, optionOutcome),
    (error: unknown) => error instanceof Error && error.message.includes('OUTCOME_ASSET_CLASS_MISMATCH'));
  assert.equal((await journal.readEvents('owner_1')).length, 1);
});

test('semantic outcome labeling enforces target time and immutable relabeling', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => 10_000 });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  const early = { assetClass: 'STOCK' as const, realizedAt: 1500, observedAt: 1600, outcome: 'POSITIVE' as const,
    totalReturnPct: 12, labelSource: 'test-fixture' };
  await assert.rejects(() => journal.labelOutcome('owner_1', prediction.predictionId, early),
    (error: unknown) => error instanceof Error && error.message.includes('OUTCOME_BEFORE_TARGET'));
  const valid = { ...early, realizedAt: 3000, observedAt: 3100 };
  const first = await journal.labelOutcome('owner_1', prediction.predictionId, valid);
  const replay = await journal.labelOutcome('owner_1', prediction.predictionId, valid);
  assert.equal(first.event.eventHash, replay.event.eventHash);
  assert.equal(replay.replayed, true);
  await assert.rejects(() => journal.labelOutcome('owner_1', prediction.predictionId, { ...valid, outcome: 'NEGATIVE' }),
    (error: unknown) => error instanceof Error && error.message.includes('OUTCOME_ALREADY_LABELED'));
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, true);
  assert.equal(verification.length, 2);
});

test('blocks semantic outcome labeling when persisted journal integrity fails', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  const outcome = { assetClass: 'STOCK' as const, realizedAt: 3000, observedAt: 3100, outcome: 'POSITIVE' as const,
    totalReturnPct: 12, labelSource: 'test-fixture' };
  await assert.rejects(() => journal.labelOutcome('owner_1', prediction.predictionId, outcome),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409);
});


test('builds separate STOCK and OPTION calibration reports only from integrity-verified persisted outcomes', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  const optionPrediction: PredictionSnapshot = { ...prediction, predictionId: 'pred-option-calibration',
    assetClass: 'OPTION', contractId: 'AAPL261218C00200000' };
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  await journal.recordPrediction('owner_1', asPredictionInput(optionPrediction));
  await journal.labelOutcome('owner_1', prediction.predictionId, { assetClass: 'STOCK', realizedAt: 3000,
    observedAt: 3100, outcome: 'POSITIVE', totalReturnPct: 12, benchmarkReturnPct: 5, labelSource: 'test-fixture' });
  await journal.labelOutcome('owner_1', optionPrediction.predictionId, { assetClass: 'OPTION', realizedAt: 3000,
    observedAt: 3100, outcome: 'NEGATIVE', contractReturnPct: -20, underlyingReturnPct: -3,
    exitMethod: 'CLOSED', entryPremium: 2, exitValue: 1.6, labelSource: 'test-fixture' });
  const report = await journal.getCalibrationReport('owner_1', 2);
  assert.deepEqual(report.integrity, { valid: true, headMatches: true, length: 4,
    headHash: (await journal.verify('owner_1')).headHash });
  assert.equal(report.stock.assetClass, 'STOCK');
  assert.equal(report.stock.overall.sampleSize, 1);
  assert.equal(report.stock.benchmark.sampleSize, 1);
  assert.equal(report.stock.benchmark.meanExcessReturnPct, 7);
  assert.equal(report.option.assetClass, 'OPTION');
  assert.equal(report.option.overall.sampleSize, 1);
  assert.equal(report.option.exitMethodCohorts.find(cohort => cohort.key === 'CLOSED')?.report.sampleSize, 1);
  assert.equal(report.stock.horizonCohorts[0].belowMinimumSample, true);
});

test('builds calibration and walk-forward from one integrity-verified Firestore snapshot', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => 10_000 });
  const optionPrediction: PredictionSnapshot = { ...prediction, predictionId: 'pred-option-snapshot',
    assetClass: 'OPTION', contractId: 'AAPL261218C00200000' };
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  await journal.recordPrediction('owner_1', asPredictionInput(optionPrediction));
  await journal.labelOutcome('owner_1', prediction.predictionId, { assetClass: 'STOCK', realizedAt: 3000,
    observedAt: 3100, outcome: 'POSITIVE', totalReturnPct: 12, benchmarkReturnPct: 5, labelSource: 'test-fixture' });
  await journal.labelOutcome('owner_1', optionPrediction.predictionId, { assetClass: 'OPTION', realizedAt: 3000,
    observedAt: 3100, outcome: 'NEGATIVE', contractReturnPct: -20, underlyingReturnPct: -3,
    exitMethod: 'CLOSED', entryPremium: 2, exitValue: 1.6, labelSource: 'test-fixture' });
  const before = fake.counts();
  const snapshot = await journal.getCalibrationSnapshot('owner_1', 2);
  const after = fake.counts();
  assert.equal(after.historyReads - before.historyReads, 1);
  assert.equal(after.headReads - before.headReads, 1);
  assert.deepEqual(snapshot.integrity, { valid: true, headMatches: true, length: 4,
    headHash: (await journal.verify('owner_1')).headHash });
  assert.equal(snapshot.stock.overall.sampleSize, 1);
  assert.equal(snapshot.option.overall.sampleSize, 1);
  assert.equal(snapshot.walkForward.stock.assetClass, 'STOCK');
  assert.equal(snapshot.walkForward.option.assetClass, 'OPTION');
  assert.equal(snapshot.minimumSampleSize, 2);
  assert.equal(snapshot.methodology, 'chronological-five-bin-expanding-window-v1');
});

test('blocks the combined calibration snapshot when the persisted journal is tampered', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  await assert.rejects(() => journal.getCalibrationSnapshot('owner_1'),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409);
});

test('blocks persisted calibration reports when the event chain is tampered', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  await assert.rejects(() => journal.getCalibrationReport('owner_1'),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409);
});

test('returns valid empty per-asset reports for a new owner and rejects invalid cohort thresholds', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  const empty = await journal.getCalibrationReport('owner_1');
  assert.equal(empty.integrity.valid, true);
  assert.equal(empty.stock.overall.sampleSize, 0);
  assert.equal(empty.option.overall.sampleSize, 0);
  await assert.rejects(() => journal.getCalibrationReport('owner_1', 0),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400);
});

test('rejects raw prediction appends and validates predictions before Firestore writes', async () => {
  let requests = 0;
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 500 }); } });
  await assert.rejects(
    () => journal.append('owner_1', { eventType: 'PREDICTION_RECORDED', prediction }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400 &&
      error.message.includes('recordPrediction'),
  );
  await assert.rejects(
    () => journal.recordPrediction('owner_1', { ...asPredictionInput(prediction), probabilities: {
      positive: 0.8, neutral: 0.3, negative: 0.1,
    } }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400,
  );
  assert.equal(requests, 0);
});

test('recordPrediction rehydrates history for idempotent retries and rejects conflicting identities', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: fake.fetchImpl, now: () => 10_000 });
  const input = asPredictionInput(prediction);
  const first = await journal.recordPrediction('owner_1', input);
  const replay = await journal.recordPrediction('owner_1', input);
  assert.equal(first.event.eventHash, replay.event.eventHash);
  assert.equal(replay.replayed, true);
  await assert.rejects(
    () => journal.recordPrediction('owner_1', { ...input, confidence: 0.4 }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409,
  );
  assert.equal((await journal.readEvents('owner_1')).length, 1);
});

test('blocks prediction recording when existing persisted history fails integrity verification', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  await assert.rejects(
    () => journal.recordPrediction('owner_1', { ...asPredictionInput(prediction), predictionId: 'pred-stock-2' }),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409,
  );
  assert.equal(fake.counts().commitCalls, 1);
});

test('trusted bot capture requires matching asset class and complete decision provenance', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: fake.fetchImpl, now: () => 10_000 });
  const stockInput: PredictionSnapshotInput = {
    ...asPredictionInput(prediction),
    origin: { kind: 'STOCK_BOT', sourceId: 'stock-engine', strategyId: 'momentum-v2',
      decisionId: 'stock-decision-1', runId: 'stock-run-1' },
  };
  const stock = await journal.recordBotPrediction('owner_1', 'STOCK', stockInput);
  assert.equal(stock.event.eventType, 'PREDICTION_RECORDED');
  if (stock.event.eventType === 'PREDICTION_RECORDED') {
    assert.equal(stock.event.prediction.assetClass, 'STOCK');
    assert.equal(stock.event.prediction.origin?.kind, 'STOCK_BOT');
    assert.equal(stock.event.prediction.origin?.decisionId, 'stock-decision-1');
  }

  const optionInput: PredictionSnapshotInput = {
    ...asPredictionInput({ ...prediction, predictionId: 'bot-option-1', assetClass: 'OPTION',
      contractId: 'AAPL261218C00200000' }),
    origin: { kind: 'OPTION_BOT', sourceId: 'option-engine', strategyId: 'options-income-v1',
      decisionId: 'option-decision-1', runId: 'option-run-1' },
  };
  const option = await journal.recordBotPrediction('owner_1', 'OPTION', optionInput);
  assert.equal(option.event.eventType, 'PREDICTION_RECORDED');
  if (option.event.eventType === 'PREDICTION_RECORDED') {
    assert.equal(option.event.prediction.assetClass, 'OPTION');
    assert.equal(option.event.prediction.contractId, 'AAPL261218C00200000');
    assert.equal(option.event.prediction.origin?.kind, 'OPTION_BOT');
  }
  assert.equal(fake.counts().commitCalls, 2);
});

test('trusted bot capture rejects cross-asset, forged and incomplete provenance before Firestore access', async () => {
  let requests = 0;
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 500 }); } });
  const base = asPredictionInput(prediction);
  const invalid: Array<{ assetClass: 'STOCK' | 'OPTION'; input: PredictionSnapshotInput }> = [
    { assetClass: 'OPTION', input: { ...base, origin: { kind: 'STOCK_BOT', sourceId: 'bot',
      strategyId: 's', decisionId: 'd', runId: 'r' } } },
    { assetClass: 'STOCK', input: { ...base, origin: { kind: 'OPTION_BOT', sourceId: 'bot',
      strategyId: 's', decisionId: 'd', runId: 'r' } } },
    { assetClass: 'STOCK', input: { ...base, origin: { kind: 'STOCK_BOT', sourceId: 'bot',
      strategyId: 's', runId: 'r' } } },
    { assetClass: 'STOCK', input: { ...base, origin: { kind: 'MANUAL', sourceId: 'manual' } } },
  ];
  for (const item of invalid) {
    await assert.rejects(() => journal.recordBotPrediction('owner_1', item.assetClass, item.input),
      (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400);
  }
  assert.equal(requests, 0);
});

function stockBotDecision(id = 'bot-stock-decision-1'): BotDecisionSnapshotInput {
  return {
    decisionId: id, botId: 'STOCK_BOT', assetClass: 'STOCK', runId: 'stock-run-1',
    candidateId: 'stock-candidate-1', strategyId: 'SERVER_STOCK_SHADOW_V3',
    symbol: 'AAPL', createdAt: 9_500, decisionType: 'ENTRY_PROPOSAL',
    disposition: 'APPROVE', action: 'BUY', quantity: 2,
    candidateSha256: 'a'.repeat(64),
    outcomeContext: {
      schemaVersion: '1.0.0', assetClass: 'STOCK', signalTimestamp: 9_000,
      signalDate: '1970-01-01', direction: 'long', entryReferencePrice: 100,
      stopPrice: 98, atr: 2, policyVersion: 'X1_fixed_v1',
    },
    reasonCodes: ['STOCK_ENTRY_RULES_SATISFIED'],
    sourceRefs: ['shadow-manifest:' + 'b'.repeat(64)],
    risk: { status: 'OK', allowNewEntries: true, equity: 100_000, reasons: [] },
    evidence: {
      strategyVersion: 'SERVER_STOCK_SHADOW_V3', capturedAt: new Date(9_000).toISOString(),
      inputDigest: 'b'.repeat(64), configDigest: 'c'.repeat(64),
      brokerSnapshotDigest: 'd'.repeat(64), marketDataDigest: 'e'.repeat(64),
      marketHealthDigest: 'f'.repeat(64),
    },
  };
}
function optionBotDecision(id = 'bot-option-decision-1'): BotDecisionSnapshotInput {
  return {
    decisionId: id, botId: 'OPTION_BOT', assetClass: 'OPTION', runId: 'option-run-1',
    candidateId: 'option-candidate-1', strategyId: 'SERVER_OPTION_SHADOW_V3',
    symbol: 'AAPL', contractId: 'AAPL261218P00200000', createdAt: 9_500,
    decisionType: 'ENTRY_PROPOSAL', disposition: 'APPROVE', action: 'SELL', quantity: 1,
    candidateSha256: '1'.repeat(64), reasonCodes: ['OPTION_SHORT_PUT_ENTRY_CANDIDATE'],
    sourceRefs: ['shadow-manifest:' + '2'.repeat(64)],
    risk: { status: 'CAUTION', allowNewEntries: true, equity: 100_000, reasons: ['NEAR_LIMIT'] },
    evidence: {
      strategyVersion: 'SERVER_OPTION_SHADOW_V3', capturedAt: new Date(9_000).toISOString(),
      inputDigest: '2'.repeat(64), configDigest: '3'.repeat(64),
      brokerSnapshotDigest: '4'.repeat(64), marketDataDigest: '5'.repeat(64),
      marketHealthDigest: '6'.repeat(64),
    },
  };
}

test('persists STOCK and OPTION bot decisions in the owner-scoped append-only prediction chain', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => 10_000,
  });
  const stock = await journal.recordBotDecision('owner_1', stockBotDecision());
  assert.equal(stock.event.eventType, 'BOT_DECISION_RECORDED');
  const option = await journal.recordBotDecision('owner_1', optionBotDecision());
  assert.equal(option.event.eventType, 'BOT_DECISION_RECORDED');
  const replay = await journal.recordBotDecision('owner_1', stockBotDecision());
  assert.equal(replay.replayed, true);
  assert.equal(fake.counts().commitCalls, 2);
  const events = await journal.readEvents('owner_1');
  assert.deepEqual(events.map(event => event.eventType), ['BOT_DECISION_RECORDED', 'BOT_DECISION_RECORDED']);
  assert.deepEqual(await journal.verify('owner_1').then(value => ({ valid: value.valid, headMatches: value.headMatches })), {
    valid: true, headMatches: true,
  });
  const decisions = await journal.getBotDecisions('owner_1', { limit: 10 });
  assert.equal(decisions.total, 2);
  assert.equal(decisions.decisions.filter(item => item.assetClass === 'STOCK').length, 1);
  assert.equal(decisions.decisions.filter(item => item.assetClass === 'OPTION' && item.contractId).length, 1);
  const optionOnly = await journal.getBotDecisions('owner_1', { assetClass: 'OPTION', botId: 'OPTION_BOT' });
  assert.equal(optionOnly.total, 1);
  const calibration = await journal.getCalibrationSnapshot('owner_1');
  assert.equal(calibration.stock.overall.sampleSize, 0);
  assert.equal(calibration.option.overall.sampleSize, 0);
});

test('rejects forged, cross-asset and malformed bot decisions before Firestore access', async () => {
  let requests = 0;
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project', serviceAccountJson,
    fetchImpl: async () => { requests++; return new Response('{}', { status: 500 }); },
  });
  const invalid: BotDecisionSnapshotInput[] = [
    { ...stockBotDecision('cross-asset'), botId: 'OPTION_BOT' },
    { ...optionBotDecision('bad-occ'), contractId: 'AAPL261218P0020000' },
    { ...stockBotDecision('bad-digest'), candidateSha256: 'not-a-digest' },
    { ...stockBotDecision('bad-identity'), runId: '../foreign-owner' },
  ];
  for (const input of invalid) {
    await assert.rejects(
      () => journal.recordBotDecision('owner_1', input),
      (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400,
    );
  }
  assert.equal(requests, 0);
});

test('blocks bot decision capture when the shared prediction journal hash chain is tampered', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({ projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl });
  await journal.recordPrediction('owner_1', asPredictionInput(prediction));
  fake.tamperFirstEvent();
  await assert.rejects(
    () => journal.recordBotDecision('owner_1', stockBotDecision()),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409,
  );
});


test('persists immutable counterfactual outcomes separately and returns only unlabeled Stock decisions', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project',
    serviceAccountJson,
    fetchImpl: fake.fetchImpl,
    now: () => 10_000,
  });
  const decision = stockBotDecision('counterfactual-stock-decision');
  await journal.recordBotDecision('owner_1', decision);

  const pending = await journal.getPendingBotDecisionOutcomes('owner_1', { limit: 10 });
  assert.equal(pending.total, 1);
  assert.equal(pending.decisions[0].decisionId, decision.decisionId);
  assert.equal(pending.decisions[0].outcomeContext?.policyVersion, 'X1_fixed_v1');

  const outcome: StockBotDecisionOutcome = {
    schemaVersion: '1.0.0',
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: 'AAPL',
    counterfactual: true,
    disposition: 'APPROVE',
    status: 'CLOSED',
    outcome: 'POSITIVE',
    signalTimestamp: 9_000,
    realizedAt: 9_800,
    observedAt: 9_900,
    entryFillPrice: 100,
    exitPrice: 104,
    exitReason: 'tp1',
    barsHeld: 1,
    rGross: 2,
    costR: 0.05,
    rNet: 1.95,
    mfeR: 2,
    maeR: -0.5,
    policyVersion: 'X1_fixed_v1',
    dataSource: 'YAHOO_FINANCE_DAILY',
    dataSha256: 'f'.repeat(64),
    barsObserved: 1,
    labelSource: 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
  const labeled = await journal.labelBotDecisionOutcome('owner_1', decision.decisionId, outcome);
  assert.equal(labeled.event.eventType, 'BOT_DECISION_OUTCOME_RECORDED');
  assert.equal(labeled.replayed, false);

  const replay = await journal.labelBotDecisionOutcome('owner_1', decision.decisionId, outcome);
  assert.equal(replay.event.eventType, 'BOT_DECISION_OUTCOME_RECORDED');
  assert.equal(replay.replayed, true);
  assert.equal(fake.counts().commitCalls, 2);

  const noLongerPending = await journal.getPendingBotDecisionOutcomes('owner_1', { limit: 10 });
  assert.equal(noLongerPending.total, 0);
  const outcomes = await journal.getBotDecisionOutcomes('owner_1', { limit: 10 });
  assert.equal(outcomes.total, 1);
  assert.equal(outcomes.outcomes[0].counterfactual, true);
  const events = await journal.readEvents('owner_1');
  assert.deepEqual(events.map(event => event.eventType), [
    'BOT_DECISION_RECORDED',
    'BOT_DECISION_OUTCOME_RECORDED',
  ]);
  assert.deepEqual(await journal.verify('owner_1').then(value => ({ valid: value.valid, headMatches: value.headMatches })), {
    valid: true,
    headMatches: true,
  });
});

test('rejects counterfactual outcomes that do not match the persisted decision disposition or identity', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project',
    serviceAccountJson,
    fetchImpl: fake.fetchImpl,
    now: () => 10_000,
  });
  const decision = stockBotDecision('counterfactual-invalid-decision');
  await journal.recordBotDecision('owner_1', decision);
  const outcome: StockBotDecisionOutcome = {
    schemaVersion: '1.0.0',
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: 'AAPL',
    counterfactual: true,
    disposition: 'REJECT',
    status: 'CLOSED',
    outcome: 'POSITIVE',
    signalTimestamp: 9_000,
    realizedAt: 9_800,
    observedAt: 9_900,
    entryFillPrice: 100,
    exitPrice: 104,
    exitReason: 'tp1',
    barsHeld: 1,
    rGross: 2,
    costR: 0.05,
    rNet: 1.95,
    mfeR: 2,
    maeR: -0.5,
    policyVersion: 'X1_fixed_v1',
    dataSource: 'YAHOO_FINANCE_DAILY',
    dataSha256: 'f'.repeat(64),
    barsObserved: 1,
    labelSource: 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
  await assert.rejects(
    () => journal.labelBotDecisionOutcome('owner_1', decision.decisionId, outcome),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400,
  );
  assert.equal(fake.counts().commitCalls, 1);
});

function judgeDecisionInput(decisionId = 'a'.repeat(64)): CommitteeJudgeDecisionSnapshotInput {
  return {
    decisionId, candidateId: 'c'.repeat(64), assetClass: 'STOCK', symbol: 'AAPL',
    direction: 'BULLISH', createdAt: 9_000, packId: 'pack-test', packSha256: 'd'.repeat(64),
    asOf: 8_000, sourceCount: 1, committeeGeneratedAt: 8_500,
    committeeDecision: 'VETO', committeeRiskMultiplierCeiling: 0,
    committeeReasons: ['Fixture veto reason.'], committeeAssessments: [], judge: null,
    model: 'test-model', promptVersion: 'test-prompt-v1',
    outcomeContext: { schemaVersion: '1.0.0', assetClass: 'STOCK', signalTimestamp: 8_000,
      signalDate: '1970-01-01', direction: 'long', entryReferencePrice: 100, stopPrice: 98,
      atr: 2, policyVersion: 'X1_fixed_v1' },
  };
}

test('collapses concurrent label attempts into the single stored attempt', async () => {
  let markBlocked!: () => void;
  const blocked = new Promise<void>((resolve) => { markBlocked = resolve; });
  let releaseFirst!: () => void;
  const firstCommitGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const fake = fakeFirestore({
    beforeCommit: async (eventType, commitIndex) => {
      // Hold the first attempt's commit so the second request reads a journal
      // without it and computes the same attempt number against a later clock.
      if (eventType !== 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' || commitIndex !== 2) return;
      markBlocked();
      await firstCommitGate;
    },
  });
  let clock = 20_000;
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => clock,
  });
  const decision = judgeDecisionInput();
  await journal.recordCommitteeJudgeDecision('owner_1', decision);

  const first = journal.recordCommitteeJudgeLabelAttempt('owner_1', decision.decisionId, 'HISTORICAL_DATA_UNAVAILABLE');
  await blocked;
  clock += 5_000;
  const second = await journal.recordCommitteeJudgeLabelAttempt('owner_1', decision.decisionId, 'HISTORICAL_DATA_UNAVAILABLE');
  releaseFirst();
  const firstResult = await first;

  assert.equal(second.replayed, false);
  if (second.event.eventType !== 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
    throw new Error('expected a recorded attempt event');
  }
  assert.equal(second.event.attempt.attempt, 1);
  assert.equal(firstResult.replayed, true);
  assert.equal(firstResult.event.eventHash, second.event.eventHash);
  const events = await journal.readEvents('owner_1');
  assert.deepEqual(events.map(event => event.eventType), [
    'COMMITTEE_JUDGE_DECISION_RECORDED',
    'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED',
  ]);
  const verification = await journal.verify('owner_1');
  assert.equal(verification.valid, true);
  assert.equal(verification.headMatches, true);
});

test('refuses label attempts for unknown or closed decisions without writing', async () => {
  const fake = fakeFirestore();
  const journal = createFirestorePredictionJournal({
    projectId: 'demo-project', serviceAccountJson, fetchImpl: fake.fetchImpl, now: () => 20_000,
  });
  const decision = judgeDecisionInput();
  await assert.rejects(
    () => journal.recordCommitteeJudgeLabelAttempt('owner_1', decision.decisionId, 'HISTORICAL_DATA_UNAVAILABLE'),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409 &&
      error.message.includes('COMMITTEE_JUDGE_DECISION_NOT_FOUND'),
  );
  await journal.recordCommitteeJudgeDecision('owner_1', decision);
  await assert.rejects(
    () => journal.recordCommitteeJudgeLabelAttempt('owner_1', decision.decisionId, 'OTHER_REASON' as any),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 400,
  );
  await journal.skipCommitteeJudgeDecisionOutcome('owner_1', decision.decisionId, 'MARKET_DATA_UNAVAILABLE');
  await assert.rejects(
    () => journal.recordCommitteeJudgeLabelAttempt('owner_1', decision.decisionId, 'HISTORICAL_DATA_UNAVAILABLE'),
    (error: unknown) => error instanceof FirestorePredictionJournalError && error.status === 409 &&
      error.message.includes('COMMITTEE_JUDGE_DECISION_SKIPPED'),
  );
  const events = await journal.readEvents('owner_1');
  assert.deepEqual(events.map(event => event.eventType), [
    'COMMITTEE_JUDGE_DECISION_RECORDED',
    'COMMITTEE_JUDGE_OUTCOME_SKIPPED',
  ]);
  assert.equal(fake.counts().commitCalls, 2);
});
