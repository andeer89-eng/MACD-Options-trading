import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareOptionDecisionParity,
  createOptionDecisionInputDigest,
} from './optionsDecisionParity.ts';

const digest = 'a'.repeat(64);
const candidate = {
  underlying: 'AAPL',
  symbol: 'AAPL261218P00150000',
  strike: 150,
  expiration: '2026-12-18',
};

test('OPTION parity matches valid OCC candidate sets independent of ordering and case', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [{ ...candidate, underlying: 'aapl' }] },
  );
  assert.equal(report.status, 'MATCH');
  assert.equal(report.reason, 'CANDIDATE_SETS_MATCH');
  assert.deepEqual(report.matchedCandidates, ['AAPL|AAPL261218P00150000|150.0000|2026-12-18']);
});

test('OPTION parity refuses to compare runs without proven equivalent inputs', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate] },
    { status: 'EVALUATED', inputDigest: 'b'.repeat(64), candidates: [candidate] },
  );
  assert.equal(report.status, 'INCOMPARABLE');
  assert.equal(report.reason, 'DECISION_INPUTS_NOT_PROVEN_EQUIVALENT');
  assert.deepEqual(report.matchedCandidates, []);
});

test('OPTION parity reports browser-only and server-only candidates', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [] },
  );
  assert.equal(report.status, 'MISMATCH');
  assert.deepEqual(report.browserOnlyCandidates, [
    'AAPL|AAPL261218P00150000|150.0000|2026-12-18',
  ]);
  assert.deepEqual(report.serverOnlyCandidates, []);
});

test('OPTION parity never matches identical malformed OCC data', () => {
  const malformed = { ...candidate, strike: 151 };
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [malformed] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [malformed] },
  );
  assert.equal(report.status, 'MISMATCH');
  assert.equal(report.reason, 'INVALID_CANDIDATE_KEYS');
  assert.equal(report.browserInvalidCandidateCount, 1);
  assert.equal(report.serverInvalidCandidateCount, 1);
});

test('OPTION parity rejects invalid calendar dates and OCC identity mismatches', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [{ ...candidate, expiration: '2026-02-30' }] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [{ ...candidate, underlying: 'MSFT' }] },
  );
  assert.equal(report.status, 'MISMATCH');
  assert.equal(report.reason, 'INVALID_CANDIDATE_KEYS');
});

test('OPTION parity treats missing candidate arrays as incomparable', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest },
    { status: 'EVALUATED', inputDigest: digest, candidates: [] },
  );
  assert.equal(report.status, 'INCOMPARABLE');
  assert.equal(report.reason, 'CANDIDATE_LIST_MISSING_OR_INVALID');
});

test('OPTION parity treats duplicate valid candidates as a mismatch', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate, candidate] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate] },
  );
  assert.equal(report.status, 'MISMATCH');
  assert.equal(report.reason, 'DUPLICATE_CANDIDATE_KEYS');
});

test('OPTION parity treats blocked or incomplete runs as incomparable', () => {
  const report = compareOptionDecisionParity(
    { status: 'BLOCKED', inputDigest: digest, candidates: [] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [] },
  );
  assert.equal(report.status, 'INCOMPARABLE');
  assert.equal(report.reason, 'BOTH_RUNS_MUST_BE_EVALUATED');
});

test('OPTION decision input digest is stable across object key order', async () => {
  const left = await createOptionDecisionInputDigest({ config: { delta: 0.12, symbols: ['AAPL'] }, broker: { cash: 1000 } });
  const right = await createOptionDecisionInputDigest({ broker: { cash: 1000 }, config: { symbols: ['AAPL'], delta: 0.12 } });
  assert.equal(left, right);
  assert.match(left, /^[a-f0-9]{64}$/);
});

test('OPTION decision input digest changes when any decision input changes', async () => {
  const baseline = await createOptionDecisionInputDigest({ config: { delta: 0.12 }, quotes: [{ bid: 1.2 }] });
  const changed = await createOptionDecisionInputDigest({ config: { delta: 0.12 }, quotes: [{ bid: 1.3 }] });
  assert.notEqual(baseline, changed);
});

test('OPTION decision input digest rejects non-canonical values instead of omitting them', async () => {
  await assert.rejects(() => createOptionDecisionInputDigest({ config: { delta: Number.NaN } }), /NON_FINITE_DECISION_INPUT/);
  await assert.rejects(() => createOptionDecisionInputDigest({ config: { absent: undefined } }), /UNDEFINED_DECISION_INPUT/);
});
