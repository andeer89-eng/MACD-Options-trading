import test from 'node:test';
import assert from 'node:assert/strict';
import { compareOptionDecisionParity } from './optionsDecisionParity.ts';

const digest = 'a'.repeat(64);
const candidate = {
  underlying: 'AAPL',
  symbol: 'AAPL261218P00150000',
  strike: 150,
  expiration: '2026-12-18',
};

test('OPTION parity matches candidate sets independent of ordering and case', () => {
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

test('OPTION parity rejects duplicate and malformed candidate keys', () => {
  const report = compareOptionDecisionParity(
    { status: 'EVALUATED', inputDigest: digest, candidates: [candidate, candidate] },
    { status: 'EVALUATED', inputDigest: digest, candidates: [{ ...candidate, strike: -1 }] },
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
