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
  browserInvalidCandidateCount: number;
  serverInvalidCandidateCount: number;
  matchedCandidates: string[];
  browserOnlyCandidates: string[];
  serverOnlyCandidates: string[];
}

/**
 * Canonical SHA-256 for a JSON-compatible decision-input snapshot.
 * Object keys are sorted recursively; array order is retained. Unsupported
 * values and cycles are rejected rather than silently omitted by JSON.stringify.
 */
export async function createOptionDecisionInputDigest(input: unknown): Promise<string> {
  const canonical = canonicalJson(input, new Set<object>(), '$');
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle || typeof TextEncoder === 'undefined') {
    throw new Error('WEB_CRYPTO_UNAVAILABLE');
  }
  const digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonicalJson(value: unknown, ancestors: Set<object>, path: string): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`NON_FINITE_DECISION_INPUT:${path}`);
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new Error(`UNSUPPORTED_DECISION_INPUT:${path}`);
  }
  if (ancestors.has(value)) throw new Error(`CYCLIC_DECISION_INPUT:${path}`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return '[' + value.map((item, index) => canonicalJson(item, ancestors, `${path}[${index}]`)).join(',') + ']';
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`NON_PLAIN_DECISION_INPUT:${path}`);
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return '{' + keys.map((key) => {
      if (record[key] === undefined) throw new Error(`UNDEFINED_DECISION_INPUT:${path}.${key}`);
      return JSON.stringify(key) + ':' + canonicalJson(record[key], ancestors, `${path}.${key}`);
    }).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Compare the supported browser/server OPTION candidate subset.
 *
 * A parity claim is only meaningful when callers supply canonical digests of
 * the complete decision inputs. Missing or unequal digests are deliberately
 * INCOMPARABLE. Invalid OCC identities are never allowed to match, even when
 * the same malformed value appears on both sides.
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

  const browserNormalized = normalizeCandidates(browser.candidates);
  const serverNormalized = normalizeCandidates(server.candidates);
  const base = {
    schemaVersion: 1 as const,
    inputsEquivalent,
    browserCandidateCount: browserNormalized.count,
    serverCandidateCount: serverNormalized.count,
    browserInvalidCandidateCount: browserNormalized.invalidCount,
    serverInvalidCandidateCount: serverNormalized.invalidCount,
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
  if (!Array.isArray(browser.candidates) || !Array.isArray(server.candidates)) {
    return {
      ...base,
      status: 'INCOMPARABLE',
      reason: 'CANDIDATE_LIST_MISSING_OR_INVALID',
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

  const browserSet = new Set(browserNormalized.keys);
  const serverSet = new Set(serverNormalized.keys);
  const matchedCandidates = [...browserSet].filter((key) => serverSet.has(key)).sort();
  const browserOnlyCandidates = [...browserSet].filter((key) => !serverSet.has(key)).sort();
  const serverOnlyCandidates = [...serverSet].filter((key) => !browserSet.has(key)).sort();
  const duplicateCandidates = browserSet.size !== browserNormalized.keys.length ||
    serverSet.size !== serverNormalized.keys.length;
  const invalidCandidates = browserNormalized.invalidCount > 0 || serverNormalized.invalidCount > 0;
  const matched = !duplicateCandidates && !invalidCandidates &&
    browserOnlyCandidates.length === 0 && serverOnlyCandidates.length === 0;

  return {
    ...base,
    status: matched ? 'MATCH' : 'MISMATCH',
    reason: invalidCandidates
      ? 'INVALID_CANDIDATE_KEYS'
      : duplicateCandidates
        ? 'DUPLICATE_CANDIDATE_KEYS'
        : matched ? 'CANDIDATE_SETS_MATCH' : 'CANDIDATE_SETS_DIFFER',
    matchedCandidates,
    browserOnlyCandidates,
    serverOnlyCandidates,
  };
}

function normalizeCandidates(input: unknown): {
  keys: string[];
  count: number;
  invalidCount: number;
} {
  if (!Array.isArray(input)) return { keys: [], count: 0, invalidCount: 0 };
  const keys: string[] = [];
  let invalidCount = 0;
  for (const candidate of input) {
    const key = normalizeCandidate(candidate);
    if (key === null) invalidCount += 1;
    else keys.push(key);
  }
  return { keys, count: input.length, invalidCount };
}

function normalizeCandidate(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const candidate = input as OptionParityCandidate;
  const underlying = typeof candidate.underlying === 'string'
    ? candidate.underlying.trim().toUpperCase()
    : '';
  const symbol = typeof candidate.symbol === 'string'
    ? candidate.symbol.trim().toUpperCase()
    : '';
  const expiration = typeof candidate.expiration === 'string'
    ? candidate.expiration.trim()
    : '';
  const strike = typeof candidate.strike === 'number' ? candidate.strike : Number.NaN;
  const occ = /^([A-Z][A-Z0-9.]{0,5})(\d{6})([CP])(\d{8})$/.exec(symbol);
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(underlying) ||
      !occ ||
      occ[1] !== underlying ||
      !isValidIsoDate(expiration) ||
      !Number.isFinite(strike) || strike <= 0 ||
      !Number.isInteger(strike * 1000)) {
    return null;
  }
  const occExpiration = `20${occ[2].slice(0, 2)}-${occ[2].slice(2, 4)}-${occ[2].slice(4, 6)}`;
  if (occExpiration !== expiration || Number(occ[4]) !== Math.round(strike * 1000)) return null;
  return [underlying, symbol, strike.toFixed(4), expiration].join('|');
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
