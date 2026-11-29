export interface OptionParityCandidate {
  underlying?: unknown;
  symbol?: unknown;
  strike?: unknown;
  expiration?: unknown;
}

export interface OptionParityRun {
  status?: unknown;
  inputDigest?: unknown;
  candidates?: unknown;
}

export interface OptionDecisionParityReport {
  schemaVersion: 1;
  status: 'MATCH' | 'MISMATCH' | 'INCOMPARABLE';
  reason: string;
  inputsEquivalent: boolean;
  browserCandidateCount: number;
  serverCandidateCount: number;
  matchedCandidates: string[];
  browserOnlyCandidates: string[];
  serverOnlyCandidates: string[];
}

/**
 * Compare the supported browser/server OPTION candidate subset.
 *
 * A parity claim is only meaningful when callers supply canonical digests of
 * the complete decision inputs. Missing or unequal digests are deliberately
 * INCOMPARABLE, not a false strategy mismatch. This helper is observational:
 * it never creates, modifies, or submits broker orders.
 */
export function compareOptionDecisionParity(
  browser: OptionParityRun,
  server: OptionParityRun,
): OptionDecisionParityReport {
  const browserDigest = typeof browser.inputDigest === 'string' ? browser.inputDigest : '';
  const serverDigest = typeof server.inputDigest === 'string' ? server.inputDigest : '';
  const inputsEquivalent = /^[a-f0-9]{64}$/.test(browserDigest) &&
    /^[a-f0-9]{64}$/.test(serverDigest) &&
    browserDigest === serverDigest;

  const browserCandidates = normalizeCandidates(browser.candidates);
  const serverCandidates = normalizeCandidates(server.candidates);
  const base = {
    schemaVersion: 1 as const,
    inputsEquivalent,
    browserCandidateCount: browserCandidates.length,
    serverCandidateCount: serverCandidates.length,
  };

  if (browser.status !== 'EVALUATED' || server.status !== 'EVALUATED') {
    return {
      ...base,
      status: 'INCOMPARABLE',
      reason: 'BOTH_RUNS_MUST_BE_EVALUATED',
      matchedCandidates: [],
      browserOnlyCandidates: [],
      serverOnlyCandidates: [],
    };
  }
  if (!inputsEquivalent) {
    return {
      ...base,
      status: 'INCOMPARABLE',
      reason: 'DECISION_INPUTS_NOT_PROVEN_EQUIVALENT',
      matchedCandidates: [],
      browserOnlyCandidates: [],
      serverOnlyCandidates: [],
    };
  }

  const browserSet = new Set(browserCandidates);
  const serverSet = new Set(serverCandidates);
  const matchedCandidates = [...browserSet].filter((key) => serverSet.has(key)).sort();
  const browserOnlyCandidates = [...browserSet].filter((key) => !serverSet.has(key)).sort();
  const serverOnlyCandidates = [...serverSet].filter((key) => !browserSet.has(key)).sort();
  const duplicateCandidates = browserSet.size !== browserCandidates.length ||
    serverSet.size !== serverCandidates.length;
  const matched = !duplicateCandidates &&
    browserOnlyCandidates.length === 0 &&
    serverOnlyCandidates.length === 0;

  return {
    ...base,
    status: matched ? 'MATCH' : 'MISMATCH',
    reason: duplicateCandidates
      ? 'DUPLICATE_CANDIDATE_KEYS'
      : matched ? 'CANDIDATE_SETS_MATCH' : 'CANDIDATE_SETS_DIFFER',
    matchedCandidates,
    browserOnlyCandidates,
    serverOnlyCandidates,
  };
}

function normalizeCandidates(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input.map((candidate: OptionParityCandidate) => {
    const underlying = String(candidate?.underlying || '').trim().toUpperCase();
    const symbol = String(candidate?.symbol || '').trim().toUpperCase();
    const expiration = String(candidate?.expiration || '').trim();
    const strike = Number(candidate?.strike);
    if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(underlying) ||
        !/^[A-Z0-9.]{1,32}$/.test(symbol) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(expiration) ||
        !Number.isFinite(strike) || strike <= 0) {
      return 'INVALID:' + JSON.stringify(candidate);
    }
    return [underlying, symbol, strike.toFixed(4), expiration].join('|');
  });
}
