// Firestore Emulator test for the Committee/Judge counterfactual journal:
// record -> pending -> label -> verify, owner isolation, and ALREADY_LABELED.
//
//   npx firebase emulators:exec --only firestore --project demo-macd-options-rules \
//     "bunx tsx --test tests/*.emulator.mjs"
//
// The production adapter talks REST to Firestore with a service-account token.
// The injected fetch points those calls at the local emulator and answers the
// OAuth exchange locally, so no Google credentials are needed. The key pair only
// feeds the JWT signing path; the emulator never verifies the token.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  createFirestorePredictionJournal,
  FirestorePredictionJournalError,
} from '../server/services/predictionJournalFirestore.ts';

const PROJECT_ID = 'demo-macd-options-rules';
const DAY_MS = 86_400_000;
const DECISION_AT = Date.parse('2026-01-05T21:00:00.000Z');
const OBSERVED_AT = Date.parse('2026-02-01T21:00:00.000Z');

const [emulatorHostname, emulatorPort = '8080'] =
  (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const serviceAccountJson = JSON.stringify({
  client_email: 'emulator@demo-macd-options.iam.gserviceaccount.com',
  private_key: privateKey,
});

async function emulatorFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname === 'oauth2.googleapis.com') {
    return new Response(JSON.stringify({ access_token: 'emulator-admin', expires_in: 3600 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.hostname !== 'firestore.googleapis.com') {
    throw new Error(`Unexpected network request in the emulator test: ${url.origin}`);
  }
  url.protocol = 'http:';
  url.hostname = emulatorHostname;
  url.port = emulatorPort;
  // The emulator parses bearer tokens as JWTs, which it cannot verify. Its
  // documented admin marker keeps the server-only writes enabled.
  return fetch(url, { ...init, headers: { ...init.headers, Authorization: 'Bearer owner' } });
}

// Fresh owners per run keep repeated runs against a long-lived emulator apart.
const runId = randomUUID();
const ownerA = `emulator-a-${runId}`;
const ownerB = `emulator-b-${runId}`;
const decisionIdFor = (key) => createHash('sha256').update(`${runId}:${key}`).digest('hex');

function createJournal() {
  return createFirestorePredictionJournal({
    projectId: PROJECT_ID,
    serviceAccountJson,
    fetchImpl: emulatorFetch,
    now: () => OBSERVED_AT,
  });
}

// A VETO decision is the smallest shape that satisfies the snapshot contract:
// no judge block and no four-role assessment list are required.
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
    committeeDecision: 'VETO',
    committeeRiskMultiplierCeiling: 0,
    committeeReasons: ['Fixture veto reason.'],
    committeeAssessments: [],
    judge: null,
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
    committeeDecision: 'VETO',
    judgeDisposition: null,
    effectiveDisposition: 'REJECT',
    direction: 'long',
    status: 'CLOSED',
    outcome: 'POSITIVE',
    signalTimestamp: decision.outcomeContext.signalTimestamp,
    realizedAt: DECISION_AT + 3 * DAY_MS,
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
    assert.equal((await journal.getPendingCommitteeJudgeOutcomes(ownerA)).decisions[0].decisionId, decisionA.decisionId);

    const pendingB = await journal.getPendingCommitteeJudgeOutcomes(ownerB);
    assert.equal(pendingB.total, 0);
    assert.deepEqual(pendingB.decisions, []);

    await journal.recordCommitteeJudgeDecision(ownerB, decisionB);
    const [pendingAAfterB, pendingBAfterB] = await Promise.all([
      journal.getPendingCommitteeJudgeOutcomes(ownerA),
      journal.getPendingCommitteeJudgeOutcomes(ownerB),
    ]);
    assert.deepEqual(pendingAAfterB.decisions.map((decision) => decision.decisionId), [decisionA.decisionId]);
    assert.deepEqual(pendingBAfterB.decisions.map((decision) => decision.decisionId), [decisionB.decisionId]);

    const labeled = await journal.labelCommitteeJudgeOutcome(ownerA, decisionA.decisionId, buildOutcome(decisionA));
    assert.equal(labeled.replayed, false);
    assert.equal(labeled.event.eventType, 'COMMITTEE_JUDGE_OUTCOME_RECORDED');

    assert.equal((await journal.getPendingCommitteeJudgeOutcomes(ownerA)).total, 0);
    const outcomesA = await journal.getCommitteeJudgeOutcomes(ownerA);
    assert.equal(outcomesA.total, 1);
    assert.equal(outcomesA.outcomes[0].decisionId, decisionA.decisionId);

    const verifiedA = await journal.verify(ownerA);
    assert.equal(verifiedA.valid, true);
    assert.equal(verifiedA.headMatches, true);
    assert.equal(verifiedA.length, 2);
    assert.equal((await journal.verify(ownerB)).length, 1);
  });

  it('replays an identical label idempotently and rejects a different one as ALREADY_LABELED', async () => {
    const journal = createJournal();
    const owner = `emulator-replay-${runId}`;
    const decision = buildDecision(decisionIdFor('replay'), 'NVDA');
    const outcome = buildOutcome(decision);
    await journal.recordCommitteeJudgeDecision(owner, decision);
    await journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, outcome);

    const replay = await journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, outcome);
    assert.equal(replay.replayed, true);
    assert.equal((await journal.verify(owner)).length, 2);

    await assert.rejects(
      journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, { ...outcome, exitPrice: 105 }),
      (error) => {
        assert.ok(error instanceof FirestorePredictionJournalError);
        assert.equal(error.status, 409);
        assert.match(error.message, /COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED/);
        return true;
      },
    );
    assert.equal((await journal.verify(owner)).length, 2);
  });

  it('records a terminal skip so a permanently unlabelable decision leaves the pending window', async () => {
    const journal = createJournal();
    const owner = `emulator-skip-${runId}`;
    const decision = buildDecision(decisionIdFor('skip'), 'INTC');
    await journal.recordCommitteeJudgeDecision(owner, decision);

    const skipped = await journal.skipCommitteeJudgeDecisionOutcome(owner, decision.decisionId, 'PRICE_BASIS_MISMATCH');
    assert.equal(skipped.replayed, false);
    assert.equal(skipped.event.eventType, 'COMMITTEE_JUDGE_OUTCOME_SKIPPED');
    assert.equal(skipped.event.skip.reason, 'PRICE_BASIS_MISMATCH');
    assert.equal((await journal.getPendingCommitteeJudgeOutcomes(owner)).total, 0);
    assert.equal((await journal.verify(owner)).length, 2);

    const replay = await journal.skipCommitteeJudgeDecisionOutcome(owner, decision.decisionId, 'PRICE_BASIS_MISMATCH');
    assert.equal(replay.replayed, true);
    assert.equal((await journal.verify(owner)).length, 2);

    await assert.rejects(
      journal.labelCommitteeJudgeOutcome(owner, decision.decisionId, buildOutcome(decision)),
      (error) => {
        assert.ok(error instanceof FirestorePredictionJournalError);
        assert.equal(error.status, 409);
        assert.match(error.message, /COMMITTEE_JUDGE_DECISION_SKIPPED/);
        return true;
      },
    );
    assert.equal((await journal.getCommitteeJudgeOutcomes(owner)).total, 0);

    const skips = await journal.getCommitteeJudgeOutcomeSkips(owner, { limit: 10 });
    assert.equal(skips.total, 1);
    assert.equal(skips.skips[0].decisionId, decision.decisionId);
    assert.equal(skips.skips[0].reason, 'PRICE_BASIS_MISMATCH');
    const isolated = await journal.getCommitteeJudgeOutcomeSkips(`emulator-skip-other-${runId}`, { limit: 10 });
    assert.equal(isolated.total, 0);
  });
});
