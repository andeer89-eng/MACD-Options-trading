import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  createFirestoreCommitteeReviewJournal,
  CommitteeReviewJournalError,
  type CommitteeReviewInput,
  type CommitteeReviewRecordedEvent,
} from './committeeReviewJournal.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const serviceAccountJson = JSON.stringify({
  client_email: 'committee-review-test@example.iam.gserviceaccount.com',
  private_key: privateKey,
  token_uri: 'https://oauth.test/token',
});
const nowMs = Date.parse('2026-12-01T12:00:00.000Z');
const review: CommitteeReviewInput = {
  reviewId: 'a'.repeat(64),
  assetClass: 'STOCK',
  symbol: 'AAPL',
  createdAt: nowMs - 1000,
  evidencePackId: 'pack-aapl-1',
  evidencePackSha256: 'b'.repeat(64),
  signalTimestamp: nowMs - 86_400_000,
  signalDate: '2026-11-30',
  committeeDecision: 'ADVANCE_TO_JUDGE',
  committeeAssessmentsReceived: 4,
  committeeReasons: [],
  governanceDisposition: 'REDUCE',
  judgeDisposition: 'REDUCE',
  judgeSummary: 'Reduce exposure because liquidity and event uncertainty remain.',
  judgeConfidence: 0.72,
  riskMultiplier: 0.4,
  model: 'gemini-test',
  promptVersion: 'committee-v3',
  sourceRefs: ['source:0', 'source:1'],
  candidate: {
    assetClass: 'STOCK',
    data: {
      direction: 'long',
      signalTimestamp: nowMs - 86_400_000,
      signalDate: '2026-11-30',
      entryReferencePrice: 250,
      stopPrice: 243,
      atr: 3.2,
      tp1Price: 264,
      tp2Price: 278,
      confluenceScore: 82,
      ml4tScore: 71,
      macroSafety: 'CAUTION',
    },
  },
};

function fakeFirestore() {
  const docs = new Map<string, { fields: Record<string, any>; updateTime: string }>();
  let revision = 0;
  let commitCalls = 0;
  let historyReads = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth.test/token') {
      return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }), { status: 200 });
    }
    const parsed = new URL(url);
    const path = parsed.pathname.split('/documents')[1];
    if (init?.method === 'POST' && path === ':commit') {
      commitCalls++;
      const payload = JSON.parse(String(init.body));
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
        docs.set(write.update.name, { fields: write.update.fields, updateTime: 't' + revision });
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    if (init?.method !== 'POST') {
      if (parsed.searchParams.has('pageSize')) {
        historyReads++;
        const prefix = 'projects/demo-project/databases/(default)/documents' + path + '/';
        const documents = [...docs.entries()]
          .filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
          .map(([name, item]) => ({ name, fields: item.fields, updateTime: item.updateTime }));
        return new Response(JSON.stringify({ documents }), { status: 200 });
      }
      const item = docs.get('projects/demo-project/databases/(default)/documents' + path);
      if (!item) return new Response('NOT_FOUND', { status: 404 });
      return new Response(JSON.stringify({ fields: item.fields, updateTime: item.updateTime }), { status: 200 });
    }
    return new Response('Unexpected request', { status: 500 });
  };
  return {
    fetchImpl,
    counts: () => ({ commitCalls, documents: docs.size, historyReads }),
    tamperFirstEvent: () => {
      const entry = [...docs.entries()].find(([name]) => name.includes('/committeeResearchReviewEvents/'));
      if (!entry) throw new Error('No review event exists.');
      const event = JSON.parse(entry[1].fields.eventJson.stringValue);
      event.eventHash = 'f'.repeat(64);
      entry[1].fields.eventJson = { stringValue: JSON.stringify(event) };
    },
    deleteHead: (ownerId: string) => {
      docs.delete(
        'projects/demo-project/databases/(default)/documents/users/' +
        ownerId + '/committeeResearchReviewMeta/head',
      );
    },
  };
}

function createJournal(fake = fakeFirestore()) {
  const journal = createFirestoreCommitteeReviewJournal({
    projectId: 'demo-project',
    serviceAccountJson,
    fetchImpl: fake.fetchImpl,
    now: () => nowMs,
  });
  return { journal, fake };
}

test('persists Committee/Judge governance separately from probabilistic predictions', async () => {
  const { journal, fake } = createJournal();
  const first = await journal.recordCommitteeReview('owner_1', review);
  assert.equal(first.event.eventType, 'COMMITTEE_REVIEW_RECORDED');
  assert.equal(first.event.sequence, 1);
  assert.equal(first.event.prevHash, '0'.repeat(64));
  assert.equal(first.event.review.governanceDisposition, 'REDUCE');
  assert.equal(first.event.review.judgeDisposition, 'REDUCE');
  assert.equal(first.event.review.candidate?.assetClass, 'STOCK');
  assert.equal(first.event.review.snapshotSha256.length, 64);
  assert.equal(fake.counts().commitCalls, 1);
  const integrity = await journal.verifyCommitteeReviews('owner_1');
  assert.equal(integrity.valid, true);
  assert.equal(integrity.headMatches, true);
});

test('is idempotent for exact review retries and rejects conflicting review identity', async () => {
  const { journal, fake } = createJournal();
  const first = await journal.recordCommitteeReview('owner_1', review);
  const replay = await journal.recordCommitteeReview('owner_1', review);
  assert.equal(first.event.eventHash, replay.event.eventHash);
  assert.equal(replay.replayed, true);
  await assert.rejects(
    () => journal.recordCommitteeReview('owner_1', { ...review, governanceDisposition: 'APPROVE', judgeDisposition: 'APPROVE' }),
    (error: unknown) => error instanceof CommitteeReviewJournalError && error.status === 409,
  );
  assert.equal(fake.counts().commitCalls, 1);
});

test('lists only owner-scoped reviews after verifying the complete hash chain', async () => {
  const { journal } = createJournal();
  await journal.recordCommitteeReview('owner_1', review);
  await journal.recordCommitteeReview('owner_1', {
    ...review,
    reviewId: 'c'.repeat(64),
    assetClass: 'OPTION',
    symbol: 'AAPL',
    contractId: 'AAPL261218P00200000',
    governanceDisposition: 'REJECT',
    judgeDisposition: 'REJECT',
    candidate: {
      assetClass: 'OPTION',
      data: {
        contractId: 'AAPL261218P00200000',
        // Candidate signal identity must match the immutable review envelope.
        signalTimestamp: review.signalTimestamp,
        signalDate: review.signalDate,
        entryPremium: 1.25,
        underlyingPrice: 250,
        bid: 1.2,
        ask: 1.3,
        feed: 'opra',
        quoteAt: nowMs - 30_000,
        delta: -0.15,
        gamma: 0.02,
        theta: -0.03,
        vega: 0.08,
        impliedVolatility: 0.31,
      },
    },
  });
  const all = await journal.getCommitteeReviews('owner_1');
  assert.equal(all.integrity.valid, true);
  assert.equal(all.total, 2);
  assert.equal(all.reviews.length, 2);
  const persistedEvents = await journal.readCommitteeEvents('owner_1');
  const persistedStock = persistedEvents.find((event): event is CommitteeReviewRecordedEvent =>
    event.eventType === 'COMMITTEE_REVIEW_RECORDED' && event.review.reviewId === review.reviewId)!.review;
  const listedStock = all.reviews.find((item) => item.reviewId === review.reviewId)!;
  assert.equal(listedStock.recordedAt, persistedStock.recordedAt);
  assert.equal(listedStock.snapshotSha256, persistedStock.snapshotSha256);

  const stockOnly = await journal.getCommitteeReviews('owner_1', { assetClass: 'STOCK', limit: 10 });
  assert.equal(stockOnly.total, 1);
  assert.equal(stockOnly.reviews[0].reviewId, review.reviewId);

  const otherOwner = await journal.getCommitteeReviews('owner_2');
  assert.equal(otherOwner.total, 0);
});

test('records Committee veto as REJECT while preserving that Judge was not run', async () => {
  const { journal } = createJournal();
  const veto = {
    ...review,
    reviewId: 'd'.repeat(64),
    committeeDecision: 'VETO' as const,
    committeeReasons: ['DETERMINISTIC_RISK_SNAPSHOT_BLOCKS_NEW_RISK'],
    governanceDisposition: 'REJECT' as const,
    judgeDisposition: null,
    judgeSummary: null,
    judgeConfidence: null,
    riskMultiplier: 0,
  };
  const saved = await journal.recordCommitteeReview('owner_1', veto);
  assert.equal(saved.event.review.governanceDisposition, 'REJECT');
  assert.equal(saved.event.review.judgeDisposition, null);
  assert.equal(saved.event.review.committeeDecision, 'VETO');
});

test('marks missing Judge after Committee advance as INCOMPLETE, not REJECT', async () => {
  const { journal } = createJournal();
  const incomplete = {
    ...review,
    reviewId: 'e'.repeat(64),
    committeeDecision: 'ADVANCE_TO_JUDGE' as const,
    governanceDisposition: 'INCOMPLETE' as const,
    judgeDisposition: null,
    judgeSummary: null,
    judgeConfidence: null,
    riskMultiplier: 0,
  };
  const saved = await journal.recordCommitteeReview('owner_1', incomplete);
  assert.equal(saved.event.review.governanceDisposition, 'INCOMPLETE');
  assert.equal(saved.event.review.riskMultiplier, 0);
});

test('rejects invalid OPTION identity, mismatched candidate and invalid verdict mapping', async () => {
  const { journal, fake } = createJournal();
  await assert.rejects(
    () => journal.recordCommitteeReview('owner_1', {
      ...review,
      reviewId: 'f'.repeat(64),
      assetClass: 'OPTION',
      symbol: 'AAPL',
      contractId: 'AAPL261218C00200000',
      candidate: { assetClass: 'STOCK', data: review.candidate!.data as any },
    }),
    (error: unknown) => error instanceof CommitteeReviewJournalError && error.status === 400,
  );
  await assert.rejects(
    () => journal.recordCommitteeReview('../other', review),
    (error: unknown) => error instanceof CommitteeReviewJournalError && error.status === 400,
  );
  assert.equal(fake.counts().commitCalls, 0);
});

test('blocks listing after a tampered review event or missing persisted head', async () => {
  const tampered = createJournal();
  await tampered.journal.recordCommitteeReview('owner_1', review);
  tampered.fake.tamperFirstEvent();
  await assert.rejects(
    () => tampered.journal.getCommitteeReviews('owner_1'),
    (error: unknown) => error instanceof CommitteeReviewJournalError && error.status === 409,
  );

  const missingHead = createJournal();
  await missingHead.journal.recordCommitteeReview('owner_1', review);
  missingHead.fake.deleteHead('owner_1');
  await assert.rejects(
    () => missingHead.journal.recordCommitteeReview('owner_1', { ...review, reviewId: 'b'.repeat(64) }),
    (error: unknown) => error instanceof CommitteeReviewJournalError && error.status === 409,
  );
});


test('classifies a Committee veto with missing agent assessments as INCOMPLETE, not a rejected thesis', async () => {
  const { journal } = createJournal();
  const incomplete = {
    ...review,
    reviewId: '9'.repeat(64),
    committeeDecision: 'VETO' as const,
    committeeAssessmentsReceived: 3,
    committeeReasons: ['INVALID_OR_MISSING_BEAR_ASSESSMENT'],
    governanceDisposition: 'INCOMPLETE' as const,
    judgeDisposition: null,
    judgeSummary: null,
    judgeConfidence: null,
    riskMultiplier: 0,
  };
  const saved = await journal.recordCommitteeReview('owner_1', incomplete);
  assert.equal(saved.event.review.committeeDecision, 'VETO');
  assert.equal(saved.event.review.committeeAssessmentsReceived, 3);
  assert.equal(saved.event.review.governanceDisposition, 'INCOMPLETE');
});
