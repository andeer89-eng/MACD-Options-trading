// Firestore Emulator integration test for the Committee/Judge counterfactual
// outcome chain: record -> pending -> label -> verify, owner isolation, and the
// ALREADY_LABELED replay guard.
//
// Run it with:
//   npx firebase emulators:exec --only firestore --project demo-macd-options-rules \
//     "bunx tsx --test tests/committeeJudgeOutcome.emulator.mjs"
//
// Production persistence talks to Firestore over the REST API with a
// service-account token. Here the injected fetch points those calls at the local
// emulator and answers the OAuth exchange locally, so the test needs no Google
// credentials. A key pair is generated per run only to satisfy the JWT signing
// path; the emulator never verifies it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  createFirestorePredictionJournal,
  FirestorePredictionJournalError,
} from '../server/services/predictionJournalFirestore.ts';

const PROJECT_ID = 'demo-macd-options-rules';
const DECISION_AT = Date.parse('2026-01-05T21:00:00.000Z');
const OBSERVED_AT = Date.parse('2026-02-01T21:00:00.000Z');

function createEmulatorFetch() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const [hostname, port = '8080'] = host.split(':');
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'oauth2.googleapis.com') {
      return new Response(
        JSON.stringify({ access_token: 'emulator-admin', token_type: 'Bearer', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.hostname !== 'firestore.googleapis.com') {
      throw new Error(`Unexpected network request in the emulator test: ${url.origin}`);
    }
    url.protocol = 'http:';
    url.hostname = hostname;
    url.port = port;
    // The emulator parses bearer tokens as JWTs and rejects the adapter's
    // signed token, which no emulator can verify. Its documented admin
    // bypass marker keeps the server-only writes enabled without credentials.
    return fetch(url, { ...init, headers: { ...init.headers, Authorization: 'Bearer owner' } });
  };
}

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const serviceAccountJson = JSON.stringify({
  client_email: 'emulator@demo-macd-options.iam.gserviceaccount.com',
  private_key: privateKey,
  token_uri: 'https://oauth2.googleapis.com/token',
});

const emulatorFetch = createEmulatorFetch();

function createJournal() {
  return createFirestorePredictionJournal({
    projectId: PROJECT_ID,
    serviceAccountJson,
    fetchImpl: emulatorFetch,
    now: () => OBSERVED_AT,
  });
}

// One suffix per run keeps repeated runs against a long-lived emulator apart.
const runId = randomUUID();
const ownerA = `emulator-a-${runId}`;
const ownerB = `emulator-b-${runId}`;
const decisionIdFor = (key) => createHash('sha256').update(`${runId}:${key}`).digest('hex');

function buildAssessment(role) {
  return {
    role,
    summary: `${role} fixture summary.`,
    stance: 'BULLISH',
    confidence: 0.6,
    sourceRefs: ['source:0'],
    risks: ['Fixture risk.'],
    ...(role === 'RISK'
      ? { riskControls: { vetoNewRisk: false, maxRiskMultiplier: 0.5, reasons: ['Fixture control.'] } }
      : {}),
  };
}

function buildDecision(decisionId, symbol) {
  return {
    decisionId,
    candidateId: 'c'.repeat(64),
    assetClass: 'STOCK',
    symbol,
    direction: 'BULLISH',
    createdAt: DECISION_AT,
    packId: 'pack-emulator',
    packSha256: 'd'.repeat(64),
    asOf: DECISION_AT - 60_000,
    sourceCount: 1,
    committeeGeneratedAt: DECISION_AT - 30_000,
    committeeDecision: 'ADVANCE_TO_JUDGE',
    committeeRiskMultiplierCeiling: 0.5,
    committeeReasons: ['Fixture committee reason.'],
    committeeAssessments: ['STRATEGIST', 'BULL', 'BEAR', 'RISK'].map(buildAssessment),
    judge: {
      generatedAt: DECISION_AT - 10_000,
      disposition: 'APPROVE',
      riskMultiplier: 0.5,
      confidence: 0.7,
      summary: 'Fixture judge summary.',
      evidenceCompleteness: 'COMPLETE',
      sourceRefs: ['source:0'],
      reasons: [],
    },
    model: 'emulator-model',
    promptVersion: 'emulator-prompt-v1',
    outcomeContext: {
      schemaVersion: '1.0.0',
      assetClass: 'STOCK',
      signalTimestamp: DECISION_AT - 60_000,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      policyVersion: 'X1_fixed_v1',
    },
  };
}

function buildOutcome(decision) {
  return {
    schemaVersion: '1.0.0',
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: decision.symbol,
    counterfactual: true,
    committeeDecision: decision.committeeDecision,
    judgeDisposition: decision.judge.disposition,
    effectiveDisposition: 'APPROVE',
    direction: 'long',
    status: 'CLOSED',
    outcome: 'POSITIVE',
    signalTimestamp: decision.outcomeContext.signalTimestamp,
    realizedAt: DECISION_AT + 3 * 86_400_000,
    observedAt: OBSERVED_AT,
    entryFillPrice: 100,
    exitPrice: 104,
    exitReason: 'TARGET_HIT',
    barsHeld: 3,
    rGross: 0.04,
    costR: 0.01,
    rNet: 0.03,
    mfeR: 0.05,
    maeR: -0.02,
    policyVersion: 'X1_fixed_v1',
    dataSource: 'YAHOO_FINANCE_DAILY',
    dataSha256: 'e'.repeat(64),
    barsObserved: 4,
    labelSource: 'COMMITTEE_JUDGE_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
}

describe('Committee/Judge counterfactual journal in the Firestore emulator', () => {
  it('records, pages, labels and verifies one owner without leaking into another', async () => {
    const journal = createJournal();
    const decisionA = buildDecision(decisionIdFor('a'), 'AAPL');
    const decisionB = buildDecision(decisionIdFor('b'), 'MSFT');

    const recorded = await journal.recordCommitteeJudgeDecision(ownerA, decisionA);
    assert.equal(recorded.replayed, false);
    assert.equal(recorded.event.eventType, 'COMMITTEE_JUDGE_DECISION_RECORDED');

    const pendingA = await journal.getPendingCommitteeJudgeOutcomes(ownerA, { limit: 25 });
    assert.equal(pendingA.total, 1);
    assert.equal(pendingA.hasMore, false);
    assert.equal(pendingA.decisions[0].decisionId, decisionA.decisionId);

    const emptyPendingB = await journal.getPendingCommitteeJudgeOutcomes(ownerB, { limit: 25 });
    assert.equal(emptyPendingB.total, 0);
    assert.deepEqual(emptyPendingB.decisions, []);

    await journal.recordCommitteeJudgeDecision(ownerB, decisionB);
    const pendingB = await journal.getPendingCommitteeJudgeOutcomes(ownerB, { limit: 25 });
    assert.equal(pendingB.total, 1);
    assert.equal(pendingB.decisions[0].decisionId, decisionB.decisionId);
    const pendingAAfterB = await journal.getPendingCommitteeJudgeOutcomes(ownerA, { limit: 25 });
    assert.deepEqual(pendingAAfterB.decisions.map((decision) => decision.decisionId), [decisionA.decisionId]);

    const labeled = await journal.labelCommitteeJudgeOutcome(ownerA, decisionA.decisionId, buildOutcome(decisionA));
    assert.equal(labeled.replayed, false);
    assert.equal(labeled.event.eventType, 'COMMITTEE_JUDGE_OUTCOME_RECORDED');

    const maturedA = await journal.getPendingCommitteeJudgeOutcomes(ownerA, { limit: 25 });
    assert.equal(maturedA.total, 0);

    const outcomesA = await journal.getCommitteeJudgeOutcomes(ownerA, { limit: 25 });
    assert.equal(outcomesA.total, 1);
    assert.equal(outcomesA.outcomes[0].decisionId, decisionA.decisionId);

    const outcomesB = await journal.getCommitteeJudgeOutcomes(ownerB, { limit: 25 });
    assert.equal(outcomesB.total, 0);

    const verifiedA = await journal.verify(ownerA);
    assert.equal(verifiedA.valid, true);
    assert.equal(verifiedA.headMatches, true);
    assert.equal(verifiedA.length, 2);

    const verifiedB = await journal.verify(ownerB);
    assert.equal(verifiedB.valid, true);
    assert.equal(verifiedB.length, 1);
  });

  it('replays an identical label idempotently and rejects a different one as ALREADY_LABELED', async () => {
    const journal = createJournal();
    const owner = `emulator-replay-${runId}`;
    const decision = buildDecision(decisionIdFor('replay'), 'NVDA');
    await journal.recordCommitteeJudgeDecision(owner, decision);
    const outcome = buildOutcome(decision);
    const labeled = await journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, outcome);
    assert.equal(labeled.replayed, false);

    const replay = await journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, outcome);
    assert.equal(replay.replayed, true);
    assert.equal(replay.event.eventType, 'COMMITTEE_JUDGE_OUTCOME_RECORDED');

    const afterReplay = await journal.verify(owner);
    assert.equal(afterReplay.valid, true);
    assert.equal(afterReplay.length, 2);

    await assert.rejects(
      journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, { ...outcome, exitPrice: 105 }),
      (error) => {
        assert.ok(error instanceof FirestorePredictionJournalError);
        assert.equal(error.status, 409);
        assert.match(error.message, /COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED/);
        return true;
      },
    );

    const afterConflict = await journal.verify(owner);
    assert.equal(afterConflict.valid, true);
    assert.equal(afterConflict.length, 2);
  });
});
