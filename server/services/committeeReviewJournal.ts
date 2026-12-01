import { createHash, createSign } from 'node:crypto';

export type CommitteeReviewAssetClass = 'STOCK' | 'OPTION';
export type CommitteeReviewDisposition = 'APPROVE' | 'REDUCE' | 'REJECT' | 'INCOMPLETE';
export type CommitteeDecision = 'ADVANCE_TO_JUDGE' | 'VETO';
export type CommitteeJudgeDisposition = 'APPROVE' | 'REDUCE' | 'REJECT';

export interface CommitteeStockCandidate {
  direction: 'long' | 'short';
  signalTimestamp: number;
  signalDate: string;
  entryReferencePrice: number;
  stopPrice: number;
  atr: number;
  tp1Price?: number;
  tp2Price?: number;
  confluenceScore?: number;
  ml4tScore?: number | null;
  macroSafety?: string | null;
}

export interface CommitteeOptionCandidate {
  contractId: string;
  signalTimestamp: number;
  signalDate: string;
  entryPremium: number;
  underlyingPrice: number;
  bid: number;
  ask: number;
  feed: 'opra' | 'indicative';
  quoteAt: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  impliedVolatility: number;
}

export type CommitteeReviewCandidate =
  | { assetClass: 'STOCK'; data: CommitteeStockCandidate }
  | { assetClass: 'OPTION'; data: CommitteeOptionCandidate }
  | null;

export interface CommitteeReviewInput {
  reviewId: string;
  assetClass: CommitteeReviewAssetClass;
  symbol: string;
  contractId?: string;
  createdAt: number;
  evidencePackId: string;
  evidencePackSha256: string;
  signalTimestamp: number;
  signalDate: string;
  committeeDecision: CommitteeDecision;
  committeeAssessmentsReceived: number;
  committeeReasons: string[];
  governanceDisposition: CommitteeReviewDisposition;
  judgeDisposition: CommitteeJudgeDisposition | null;
  judgeSummary: string | null;
  judgeConfidence: number | null;
  riskMultiplier: number;
  model: string;
  promptVersion: string;
  sourceRefs: string[];
  candidate: CommitteeReviewCandidate;
}

export type CommitteeReviewSnapshot = CommitteeReviewInput & {
  schemaVersion: '1.0.0';
  recordedAt: number;
  inputSha256: string;
  snapshotSha256: string;
};

export interface CommitteeReviewCounterfactualOutcomeInput {
  reviewId: string;
  assetClass: 'STOCK';
  symbol: string;
  candidateId: string;
  counterfactual: true;
  disposition: 'APPROVE' | 'REDUCE' | 'REJECT';
  status: 'CLOSED';
  outcomeClass: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
  signalTimestamp: number;
  decisionTimestamp: number;
  realizedAt: number;
  observedAt: number;
  entryFillPrice: number;
  exitPrice: number;
  exitReason: string;
  barsHeld: number;
  rGross: number;
  costR: number;
  rNet: number;
  mfeR: number;
  maeR: number;
  policyVersion: 'X1_fixed_v1';
  dataSource: 'YAHOO_FINANCE_DAILY';
  dataSha256: string;
  barsObserved: number;
  labelSource: 'COMMITTEE_STOCK_TRIPLE_BARRIER_COUNTERFACTUAL_V1';
}

export type CommitteeReviewCounterfactualOutcomeSnapshot =
  CommitteeReviewCounterfactualOutcomeInput & {
    schemaVersion: '1.0.0';
    recordedAt: number;
    inputSha256: string;
    snapshotSha256: string;
  };

export type CommitteeReviewEvent =
  | {
      sequence: number;
      eventType: 'COMMITTEE_REVIEW_RECORDED';
      review: CommitteeReviewSnapshot;
      prevHash: string;
      eventHash: string;
    }
  | {
      sequence: number;
      eventType: 'COMMITTEE_REVIEW_OUTCOME_RECORDED';
      outcome: CommitteeReviewCounterfactualOutcomeSnapshot;
      prevHash: string;
      eventHash: string;
    };

export type CommitteeReviewRecordedEvent =
  Extract<CommitteeReviewEvent, { eventType: 'COMMITTEE_REVIEW_RECORDED' }>;
export type CommitteeReviewOutcomeRecordedEvent =
  Extract<CommitteeReviewEvent, { eventType: 'COMMITTEE_REVIEW_OUTCOME_RECORDED' }>;

export interface CommitteeReviewIntegrity {
  valid: boolean;
  headMatches: boolean;
  length: number;
  headHash: string;
  brokenAtSequence: number | null;
}

export class CommitteeReviewJournalError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'CommitteeReviewJournalError';
  }
}

const GENESIS = '0'.repeat(64);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OCC = /^([A-Z0-9]{1,6})\d{6}[CP]\d{8}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().filter(key => record[key] !== undefined)
    .map(key => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}';
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function validateStockCandidate(data: CommitteeStockCandidate, review: CommitteeReviewInput): boolean {
  return !!data &&
    ['long', 'short'].includes(data.direction) &&
    finite(data.signalTimestamp) && data.signalTimestamp > 0 && data.signalTimestamp <= review.createdAt &&
    data.signalTimestamp === review.signalTimestamp && data.signalDate === review.signalDate &&
    finite(data.entryReferencePrice) && data.entryReferencePrice > 0 &&
    finite(data.stopPrice) && data.stopPrice > 0 && data.stopPrice !== data.entryReferencePrice &&
    finite(data.atr) && data.atr > 0 &&
    (data.tp1Price === undefined || (finite(data.tp1Price) && data.tp1Price > 0)) &&
    (data.tp2Price === undefined || (finite(data.tp2Price) && data.tp2Price > 0)) &&
    (data.confluenceScore === undefined || (finite(data.confluenceScore) && data.confluenceScore >= 0 && data.confluenceScore <= 100)) &&
    (data.ml4tScore === undefined || data.ml4tScore === null || finite(data.ml4tScore)) &&
    (data.macroSafety === undefined || data.macroSafety === null || (text(data.macroSafety) && data.macroSafety.length <= 64));
}

function validateOptionCandidate(data: CommitteeOptionCandidate, review: CommitteeReviewInput): boolean {
  const match = typeof data?.contractId === 'string' ? data.contractId.match(OCC) : null;
  return !!data && !!match && match[1] === review.symbol &&
    review.contractId === data.contractId &&
    finite(data.signalTimestamp) && data.signalTimestamp > 0 && data.signalTimestamp <= review.createdAt &&
    data.signalTimestamp === review.signalTimestamp && data.signalDate === review.signalDate &&
    finite(data.entryPremium) && data.entryPremium > 0 &&
    finite(data.underlyingPrice) && data.underlyingPrice > 0 &&
    finite(data.bid) && data.bid > 0 &&
    finite(data.ask) && data.ask >= data.bid &&
    ['opra', 'indicative'].includes(data.feed) &&
    finite(data.quoteAt) && data.quoteAt > 0 && data.quoteAt <= review.createdAt &&
    [data.delta, data.gamma, data.theta, data.vega, data.impliedVolatility].every(finite) &&
    data.impliedVolatility >= 0;
}

export function validateCommitteeReviewInput(input: CommitteeReviewInput, now = Date.now()): void {
  if (!input ||
      !digest(input.reviewId) ||
      !['STOCK', 'OPTION'].includes(input.assetClass) ||
      !/^[A-Z][A-Z0-9._-]{0,23}$/.test(input.symbol) ||
      !finite(input.createdAt) || input.createdAt <= 0 || input.createdAt > now ||
      !text(input.evidencePackId) || input.evidencePackId.length > 128 ||
      !digest(input.evidencePackSha256) ||
      !finite(input.signalTimestamp) || input.signalTimestamp <= 0 || input.signalTimestamp > input.createdAt ||
      !validDate(input.signalDate) ||
      !['ADVANCE_TO_JUDGE', 'VETO'].includes(input.committeeDecision) ||
      !Number.isSafeInteger(input.committeeAssessmentsReceived) ||
      input.committeeAssessmentsReceived < 0 || input.committeeAssessmentsReceived > 4 ||
      (input.committeeDecision === 'ADVANCE_TO_JUDGE' && input.committeeAssessmentsReceived !== 4) ||
      !Array.isArray(input.committeeReasons) || input.committeeReasons.length > 30 ||
      !input.committeeReasons.every(reason => text(reason) && reason.length <= 500) ||
      !['APPROVE', 'REDUCE', 'REJECT', 'INCOMPLETE'].includes(input.governanceDisposition) ||
      !(input.judgeDisposition === null || ['APPROVE', 'REDUCE', 'REJECT'].includes(input.judgeDisposition)) ||
      !(input.judgeSummary === null || (typeof input.judgeSummary === 'string' && input.judgeSummary.length <= 2000)) ||
      !(input.judgeConfidence === null || (finite(input.judgeConfidence) && input.judgeConfidence >= 0 && input.judgeConfidence <= 1)) ||
      !finite(input.riskMultiplier) || input.riskMultiplier < 0 || input.riskMultiplier > 1 ||
      !text(input.model) || input.model.length > 128 ||
      !text(input.promptVersion) || input.promptVersion.length > 128 ||
      !Array.isArray(input.sourceRefs) || input.sourceRefs.length > 0 && input.sourceRefs.length > 50 ||
      !input.sourceRefs.every(ref => text(ref) && ref.length <= 512) ||
      (input.assetClass === 'STOCK' && (input.contractId !== undefined ||
        (input.candidate !== null && (input.candidate.assetClass !== 'STOCK' || !validateStockCandidate(input.candidate.data, input))))) ||
      (input.assetClass === 'OPTION' && (!text(input.contractId) || !OCC.test(input.contractId) ||
        !input.contractId.startsWith(input.symbol) ||
        (input.candidate !== null && (input.candidate.assetClass !== 'OPTION' || !validateOptionCandidate(input.candidate.data, input))))) ||
      (input.judgeDisposition !== null && input.governanceDisposition !== input.judgeDisposition) ||
      (input.judgeDisposition === null && (input.judgeSummary !== null || input.judgeConfidence !== null)) ||
      (input.judgeDisposition !== null && !text(input.judgeSummary)) ||
      (input.committeeDecision === 'VETO' && input.judgeDisposition !== null) ||
      (input.committeeDecision === 'VETO' && input.committeeAssessmentsReceived === 4 &&
        (input.governanceDisposition !== 'REJECT' || input.riskMultiplier !== 0)) ||
      (input.committeeDecision === 'VETO' && input.committeeAssessmentsReceived < 4 &&
        (input.governanceDisposition !== 'INCOMPLETE' || input.riskMultiplier !== 0)) ||
      (input.committeeDecision === 'ADVANCE_TO_JUDGE' && input.judgeDisposition === null &&
        (input.governanceDisposition !== 'INCOMPLETE' || input.riskMultiplier !== 0))) {
    throw new CommitteeReviewJournalError('Invalid Committee review payload.', 400);
  }
}

export function validateCommitteeReviewCounterfactualOutcome(
  outcome: CommitteeReviewCounterfactualOutcomeInput,
  review: CommitteeReviewSnapshot,
  now = Date.now(),
): void {
  const candidate = review.candidate;
  if (!outcome ||
      review.assetClass !== 'STOCK' ||
      review.governanceDisposition === 'INCOMPLETE' ||
      !candidate || candidate.assetClass !== 'STOCK' ||
      outcome.reviewId !== review.reviewId ||
      outcome.candidateId !== review.reviewId ||
      outcome.assetClass !== 'STOCK' ||
      outcome.symbol !== review.symbol ||
      outcome.counterfactual !== true ||
      outcome.disposition !== review.governanceDisposition ||
      outcome.status !== 'CLOSED' ||
      !['POSITIVE', 'NEUTRAL', 'NEGATIVE'].includes(outcome.outcomeClass) ||
      !finite(outcome.signalTimestamp) ||
      outcome.signalTimestamp !== candidate.data.signalTimestamp ||
      !finite(outcome.decisionTimestamp) ||
      outcome.decisionTimestamp !== review.createdAt ||
      !finite(outcome.realizedAt) ||
      outcome.realizedAt <= review.createdAt ||
      !finite(outcome.observedAt) ||
      outcome.observedAt < outcome.realizedAt ||
      outcome.observedAt > now ||
      !finite(outcome.entryFillPrice) || outcome.entryFillPrice <= 0 ||
      !finite(outcome.exitPrice) || outcome.exitPrice <= 0 ||
      !text(outcome.exitReason) || outcome.exitReason.length > 64 ||
      !Number.isSafeInteger(outcome.barsHeld) || outcome.barsHeld < 1 || outcome.barsHeld > 15 ||
      ![outcome.rGross, outcome.costR, outcome.rNet, outcome.mfeR, outcome.maeR].every(finite) ||
      Math.abs(outcome.rNet - (outcome.rGross - outcome.costR)) > 0.0002 ||
      outcome.policyVersion !== 'X1_fixed_v1' ||
      outcome.dataSource !== 'YAHOO_FINANCE_DAILY' ||
      !digest(outcome.dataSha256) ||
      !Number.isSafeInteger(outcome.barsObserved) ||
      outcome.barsObserved < outcome.barsHeld || outcome.barsObserved > 1000 ||
      outcome.labelSource !== 'COMMITTEE_STOCK_TRIPLE_BARRIER_COUNTERFACTUAL_V1') {
    throw new CommitteeReviewJournalError('Invalid Committee counterfactual outcome.', 400);
  }
}

export function verifyCommitteeReviewJournal(events: CommitteeReviewEvent[]): CommitteeReviewIntegrity {
  let previous = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const { eventHash, ...body } = event;
    let snapshotValid = true;
    if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
      const { snapshotSha256, ...snapshotBody } = event.review;
      snapshotValid = digest(snapshotSha256) && hash(canonical(snapshotBody)) === snapshotSha256;
    } else if (event.eventType === 'COMMITTEE_REVIEW_OUTCOME_RECORDED') {
      const { snapshotSha256, ...snapshotBody } = event.outcome;
      snapshotValid = digest(snapshotSha256) && hash(canonical(snapshotBody)) === snapshotSha256;
    } else {
      snapshotValid = false;
    }
    if (event.sequence !== i + 1 || event.prevHash !== previous ||
        hash(canonical(body)) !== eventHash || !snapshotValid) {
      return {
        valid: false,
        headMatches: false,
        length: events.length,
        headHash: events.at(-1)?.eventHash ?? GENESIS,
        brokenAtSequence: event.sequence,
      };
    }
    previous = eventHash;
  }
  return {
    valid: true,
    headMatches: true,
    length: events.length,
    headHash: previous,
    brokenAtSequence: null,
  };
}

export class InMemoryCommitteeReviewJournal {
  private events: CommitteeReviewEvent[] = [];
  private reviews = new Map<string, CommitteeReviewSnapshot>();
  private outcomes = new Map<string, CommitteeReviewCounterfactualOutcomeSnapshot>();

  constructor(private readonly now: () => number = Date.now) {}

  listEvents(): CommitteeReviewEvent[] {
    return structuredClone(this.events);
  }

  getReview(reviewId: string): CommitteeReviewSnapshot | null {
    const review = this.reviews.get(reviewId);
    return review ? structuredClone(review) : null;
  }

  getOutcome(reviewId: string): CommitteeReviewCounterfactualOutcomeSnapshot | null {
    const outcome = this.outcomes.get(reviewId);
    return outcome ? structuredClone(outcome) : null;
  }

  listOutcomes(): CommitteeReviewCounterfactualOutcomeSnapshot[] {
    return structuredClone([...this.outcomes.values()]);
  }

  record(input: CommitteeReviewInput): { event: CommitteeReviewEvent; replayed: boolean } {
    validateCommitteeReviewInput(input, this.now());
    const inputSha256 = hash(canonical(input));
    const existing = this.reviews.get(input.reviewId);
    if (existing) {
      if (existing.inputSha256 !== inputSha256) {
        throw new CommitteeReviewJournalError('Committee review identity collision.', 409);
      }
      const event = this.events.find(item =>
        item.eventType === 'COMMITTEE_REVIEW_RECORDED' && item.review.reviewId === input.reviewId);
      if (!event) throw new CommitteeReviewJournalError('Committee review index is inconsistent.', 500);
      return { event: structuredClone(event), replayed: true };
    }
    const body = {
      ...structuredClone(input),
      schemaVersion: '1.0.0' as const,
      recordedAt: this.now(),
      inputSha256,
    };
    const snapshot: CommitteeReviewSnapshot = {
      ...body,
      snapshotSha256: hash(canonical(body)),
    };
    const eventBody = {
      eventType: 'COMMITTEE_REVIEW_RECORDED' as const,
      review: snapshot,
      sequence: this.events.length + 1,
      prevHash: this.events.at(-1)?.eventHash ?? GENESIS,
    };
    const event: CommitteeReviewEvent = {
      ...eventBody,
      eventHash: hash(canonical(eventBody)),
    };
    this.events.push(event);
    this.reviews.set(input.reviewId, snapshot);
    if (!verifyCommitteeReviewJournal(this.events).valid) {
      throw new CommitteeReviewJournalError('Committee review journal chain is invalid.', 500);
    }
    return { event: structuredClone(event), replayed: false };
  }

  recordOutcome(
    reviewId: string,
    input: CommitteeReviewCounterfactualOutcomeInput,
  ): { event: CommitteeReviewEvent; replayed: boolean } {
    if (!/^[a-f0-9]{64}$/.test(reviewId) || input.reviewId !== reviewId) {
      throw new CommitteeReviewJournalError('Invalid Committee outcome identity.', 400);
    }
    const review = this.reviews.get(reviewId);
    if (!review) throw new CommitteeReviewJournalError('Committee review does not exist.', 404);
    validateCommitteeReviewCounterfactualOutcome(input, review, this.now());
    const inputSha256 = hash(canonical(input));
    const existing = this.outcomes.get(reviewId);
    if (existing) {
      if (existing.inputSha256 !== inputSha256) {
        throw new CommitteeReviewJournalError('Committee review outcome is already labeled differently.', 409);
      }
      const event = this.events.find(item =>
        item.eventType === 'COMMITTEE_REVIEW_OUTCOME_RECORDED' && item.outcome.reviewId === reviewId);
      if (!event) throw new CommitteeReviewJournalError('Committee review outcome index is inconsistent.', 500);
      return { event: structuredClone(event), replayed: true };
    }

    const snapshotBody = {
      ...structuredClone(input),
      schemaVersion: '1.0.0' as const,
      recordedAt: this.now(),
      inputSha256,
    };
    const outcome: CommitteeReviewCounterfactualOutcomeSnapshot = {
      ...snapshotBody,
      snapshotSha256: hash(canonical(snapshotBody)),
    };
    const eventBody = {
      eventType: 'COMMITTEE_REVIEW_OUTCOME_RECORDED' as const,
      outcome,
      sequence: this.events.length + 1,
      prevHash: this.events.at(-1)?.eventHash ?? GENESIS,
    };
    const event: CommitteeReviewEvent = {
      ...eventBody,
      eventHash: hash(canonical(eventBody)),
    };
    this.events.push(event);
    this.outcomes.set(reviewId, outcome);
    if (!verifyCommitteeReviewJournal(this.events).valid) {
      throw new CommitteeReviewJournalError('Committee review journal chain is invalid.', 500);
    }
    return { event: structuredClone(event), replayed: false };
  }

  list(options: {
    assetClass?: CommitteeReviewAssetClass;
    symbol?: string;
    limit?: number;
    offset?: number;
  } = {}) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if ((options.assetClass !== undefined && !['STOCK', 'OPTION'].includes(options.assetClass)) ||
        (options.symbol !== undefined && !/^[A-Z][A-Z0-9._-]{0,23}$/.test(options.symbol)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new CommitteeReviewJournalError('Invalid Committee review query.', 400);
    }
    const integrity = verifyCommitteeReviewJournal(this.events);
    const reviews = this.events
      .filter((event): event is Extract<CommitteeReviewEvent, { eventType: 'COMMITTEE_REVIEW_RECORDED' }> =>
        event.eventType === 'COMMITTEE_REVIEW_RECORDED')
      .map(event => event.review)
      .filter(review =>
        (!options.assetClass || review.assetClass === options.assetClass) &&
        (!options.symbol || review.symbol === options.symbol))
      .sort((a, b) => b.createdAt - a.createdAt || b.reviewId.localeCompare(a.reviewId));
    return {
      integrity,
      total: reviews.length,
      limit,
      offset,
      hasMore: offset + limit < reviews.length,
      reviews: reviews.slice(offset, offset + limit).map(review => structuredClone(review)),
    };
  }
}

type FetchLike = typeof fetch;
type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };
const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');
const stringValue = (value: string) => ({ stringValue: value });
const integerValue = (value: number) => ({ integerValue: String(value) });

export function createFirestoreCommitteeReviewJournal(options: {
  projectId: string;
  databaseId?: string;
  serviceAccountJson: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  maxRetries?: number;
}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const maxRetries = Math.max(1, Math.min(8, options.maxRetries ?? 5));
  let account: ServiceAccount;
  try {
    account = JSON.parse(options.serviceAccountJson);
    if (!account.client_email || !account.private_key) throw new Error('Missing service account fields.');
  } catch {
    throw new CommitteeReviewJournalError('Firebase service account is invalid.', 500);
  }
  const databaseId = options.databaseId || '(default)';
  const resourceRoot = 'projects/' + options.projectId + '/databases/' + databaseId + '/documents';
  const root = 'https://firestore.googleapis.com/v1/' + resourceRoot;
  const eventsPath = (ownerId: string) => 'users/' + encodeURIComponent(ownerId) + '/committeeResearchReviewEvents';
  const headPath = (ownerId: string) => 'users/' + encodeURIComponent(ownerId) + '/committeeResearchReviewMeta/head';
  const indexPath = (ownerId: string, reviewId: string) =>
    'users/' + encodeURIComponent(ownerId) + '/committeeResearchReviewIndex/' + hash('review:' + reviewId);
  let cachedToken = '';
  let tokenExpiresAt = 0;

  async function accessToken(): Promise<string> {
    if (cachedToken && now() < tokenExpiresAt - 60_000) return cachedToken;
    const issuedAt = Math.floor(now() / 1000);
    const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
    const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
      b64url(JSON.stringify({
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: tokenUri,
        iat: issuedAt,
        exp: issuedAt + 3600,
      }));
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const assertion = unsigned + '.' + signer.sign(account.private_key, 'base64url');
    let response: Response;
    try {
      response = await fetchImpl(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new CommitteeReviewJournalError('Google OAuth is unavailable.', 503);
    }
    if (!response.ok) throw new CommitteeReviewJournalError('Google OAuth rejected the service account.', 503);
    const token = await response.json() as { access_token?: string; expires_in?: number };
    if (!token.access_token) throw new CommitteeReviewJournalError('Google OAuth returned no access token.', 503);
    cachedToken = token.access_token;
    tokenExpiresAt = now() + Math.max(60, token.expires_in || 3600) * 1000;
    return cachedToken;
  }

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await accessToken();
    try {
      return await fetchImpl(root + path, {
        ...init,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(init.headers || {}) },
        signal: init.signal || AbortSignal.timeout(8000),
      });
    } catch {
      throw new CommitteeReviewJournalError('Firestore request failed.', 503);
    }
  }

  async function readEvents(ownerId: string): Promise<CommitteeReviewEvent[]> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) throw new CommitteeReviewJournalError('Invalid Committee review owner.', 400);
    const items: CommitteeReviewEvent[] = [];
    let pageToken = '';
    const seen = new Set<string>();
    for (let page = 0; page < 10_000; page++) {
      const query = new URLSearchParams({ pageSize: '1000', orderBy: 'sequence' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request('/' + eventsPath(ownerId) + '?' + query.toString());
      if (response.status === 404 && page === 0) return [];
      if (!response.ok) throw new CommitteeReviewJournalError('Committee review history is unavailable.', 503);
      const body = await response.json() as {
        documents?: Array<{ fields?: Record<string, { stringValue?: string }> }>;
        nextPageToken?: string;
      };
      for (const document of body.documents ?? []) {
        const eventJson = document.fields?.eventJson?.stringValue;
        if (!eventJson) throw new CommitteeReviewJournalError('Committee review event is malformed.', 500);
        try {
          items.push(JSON.parse(eventJson) as CommitteeReviewEvent);
        } catch {
          throw new CommitteeReviewJournalError('Committee review event JSON is invalid.', 500);
        }
      }
      const next = body.nextPageToken ?? '';
      if (!next) return items.sort((a, b) => a.sequence - b.sequence);
      if (seen.has(next)) throw new CommitteeReviewJournalError('Firestore repeated a Committee review page token.', 500);
      seen.add(next);
      pageToken = next;
    }
    throw new CommitteeReviewJournalError('Committee review pagination limit exceeded.', 500);
  }

  async function verify(ownerId: string, events: CommitteeReviewEvent[]): Promise<CommitteeReviewIntegrity> {
    const chain = verifyCommitteeReviewJournal(events);
    const response = await request('/' + headPath(ownerId));
    if (events.length === 0 && response.status === 404) return { ...chain, headMatches: true };
    if (response.status === 404) return { ...chain, valid: false, headMatches: false, brokenAtSequence: Math.max(1, events.length) };
    if (!response.ok) throw new CommitteeReviewJournalError('Committee review head is unavailable.', 503);
    const head = await response.json() as { fields?: Record<string, { integerValue?: string; stringValue?: string }> };
    const sequence = Number(head.fields?.sequence?.integerValue ?? -1);
    const headHash = head.fields?.headHash?.stringValue;
    const headMatches = sequence === events.length && headHash === chain.headHash;
    return {
      ...chain,
      valid: chain.valid && headMatches,
      headMatches,
      brokenAtSequence: chain.valid && !headMatches ? Math.max(1, events.length) : chain.brokenAtSequence,
    };
  }

  async function append(ownerId: string, input: CommitteeReviewInput): Promise<{ event: CommitteeReviewRecordedEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) throw new CommitteeReviewJournalError('Invalid Committee review owner.', 400);
    validateCommitteeReviewInput(input, now());
    const inputSha256 = hash(canonical(input));
    const eventId = hash('COMMITTEE_REVIEW_RECORDED|' + input.reviewId + '|' + inputSha256);
    const indexId = hash('review:' + input.reviewId);
    const eventDocPath = '/' + eventsPath(ownerId) + '/' + eventId;
    const indexDocPath = '/' + indexPath(ownerId, input.reviewId);

    const [existingEventResponse, indexResponse] = await Promise.all([
      request(eventDocPath),
      request(indexDocPath),
    ]);
    if (existingEventResponse.ok) {
      const saved = await existingEventResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      const stored = saved.fields?.eventJson?.stringValue;
      if (!stored) throw new CommitteeReviewJournalError('Existing Committee review event is malformed.', 500);
      return { event: JSON.parse(stored) as CommitteeReviewRecordedEvent, replayed: true };
    }
    if (existingEventResponse.status !== 404) throw new CommitteeReviewJournalError('Committee review idempotency lookup failed.', 503);
    if (indexResponse.ok) {
      const saved = await indexResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      if (saved.fields?.inputSha256?.stringValue !== inputSha256) {
        throw new CommitteeReviewJournalError('Committee review identity collision.', 409);
      }
      throw new CommitteeReviewJournalError('Committee review identity exists without its event; integrity review required.', 500);
    }
    if (indexResponse.status !== 404) throw new CommitteeReviewJournalError('Committee review identity lookup failed.', 503);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const headResponse = await request('/' + headPath(ownerId));
      let sequence = 0;
      let previousHash = GENESIS;
      let updateTime: string | undefined;
      if (headResponse.ok) {
        const saved = await headResponse.json() as {
          updateTime?: string;
          fields?: Record<string, { integerValue?: string; stringValue?: string }>;
        };
        sequence = Number(saved.fields?.sequence?.integerValue ?? 0);
        previousHash = saved.fields?.headHash?.stringValue ?? GENESIS;
        updateTime = saved.updateTime;
        if (!Number.isSafeInteger(sequence) || sequence < 0 || !digest(previousHash) || !updateTime) {
          throw new CommitteeReviewJournalError('Committee review head is malformed.', 500);
        }
      } else if (headResponse.status !== 404) {
        throw new CommitteeReviewJournalError('Committee review head is unavailable.', 503);
      }

      const recordedAt = now();
      const snapshotBody = {
        ...structuredClone(input),
        schemaVersion: '1.0.0' as const,
        recordedAt,
        inputSha256,
      };
      const body = {
        eventType: 'COMMITTEE_REVIEW_RECORDED' as const,
        review: {
          ...snapshotBody,
          snapshotSha256: hash(canonical(snapshotBody)),
        },
      };
      const eventBody = { ...body, sequence: sequence + 1, prevHash: previousHash };
      const event: CommitteeReviewRecordedEvent = { ...eventBody, eventHash: hash(canonical(eventBody)) };
      const eventName = resourceRoot + '/' + eventsPath(ownerId) + '/' + eventId;
      const indexName = resourceRoot + '/' + indexPath(ownerId, input.reviewId);
      const headName = resourceRoot + '/' + headPath(ownerId);
      const writes = [
        {
          update: {
            name: eventName,
            fields: {
              ownerId: stringValue(ownerId),
              sequence: integerValue(sequence + 1),
              eventType: stringValue('COMMITTEE_REVIEW_RECORDED'),
              eventJson: stringValue(canonical(event)),
              eventHash: stringValue(event.eventHash),
            },
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: indexName,
            fields: {
              ownerId: stringValue(ownerId),
              reviewId: stringValue(input.reviewId),
              inputSha256: stringValue(inputSha256),
              eventId: stringValue(eventId),
            },
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: headName,
            fields: {
              ownerId: stringValue(ownerId),
              sequence: integerValue(sequence + 1),
              headHash: stringValue(event.eventHash),
            },
          },
          currentDocument: updateTime ? { updateTime } : { exists: false },
        },
      ];
      const commit = await request(':commit', { method: 'POST', body: JSON.stringify({ writes }) });
      if (commit.ok) return { event, replayed: false };
      const detail = await commit.text();
      if (commit.status === 409 || (commit.status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED/i.test(detail))) {
        const replay = await request(eventDocPath);
        if (replay.ok) {
          const saved = await replay.json() as { fields?: Record<string, { stringValue?: string }> };
          const stored = saved.fields?.eventJson?.stringValue;
          if (stored) return { event: JSON.parse(stored) as CommitteeReviewRecordedEvent, replayed: true };
        }
        continue;
      }
      throw new CommitteeReviewJournalError('Atomic Committee review append failed.', 503);
    }
    throw new CommitteeReviewJournalError('Committee review journal remained contended after retry limit.', 409);
  }

  async function appendOutcome(
    ownerId: string,
    input: CommitteeReviewCounterfactualOutcomeInput,
  ): Promise<{ event: CommitteeReviewOutcomeRecordedEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
      throw new CommitteeReviewJournalError('Invalid Committee review owner.', 400);
    }
    const inputSha256 = hash(canonical(input));
    const eventId = hash('COMMITTEE_REVIEW_OUTCOME_RECORDED|' + input.reviewId + '|' + inputSha256);
    const indexId = hash('outcome:' + input.reviewId);
    const eventDocPath = '/' + eventsPath(ownerId) + '/' + eventId;
    const indexDocPath = '/' + eventsPath(ownerId) + 'Index/' + indexId;

    const [existingEventResponse, indexResponse] = await Promise.all([
      request(eventDocPath),
      request(indexDocPath),
    ]);
    if (existingEventResponse.ok) {
      const saved = await existingEventResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      const stored = saved.fields?.eventJson?.stringValue;
      if (!stored) throw new CommitteeReviewJournalError('Existing Committee review outcome event is malformed.', 500);
      return { event: JSON.parse(stored) as CommitteeReviewOutcomeRecordedEvent, replayed: true };
    }
    if (existingEventResponse.status !== 404) {
      throw new CommitteeReviewJournalError('Committee review outcome idempotency lookup failed.', 503);
    }
    if (indexResponse.ok) {
      const saved = await indexResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      if (saved.fields?.inputSha256?.stringValue !== inputSha256) {
        throw new CommitteeReviewJournalError('Committee review outcome identity collision.', 409);
      }
      throw new CommitteeReviewJournalError('Committee review outcome identity exists without its event; integrity review required.', 500);
    }
    if (indexResponse.status !== 404) {
      throw new CommitteeReviewJournalError('Committee review outcome identity lookup failed.', 503);
    }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const headResponse = await request('/' + headPath(ownerId));
      let sequence = 0;
      let previousHash = GENESIS;
      let updateTime: string | undefined;
      if (headResponse.ok) {
        const saved = await headResponse.json() as {
          updateTime?: string;
          fields?: Record<string, { integerValue?: string; stringValue?: string }>;
        };
        sequence = Number(saved.fields?.sequence?.integerValue ?? 0);
        previousHash = saved.fields?.headHash?.stringValue ?? GENESIS;
        updateTime = saved.updateTime;
        if (!Number.isSafeInteger(sequence) || sequence < 0 || !digest(previousHash) || !updateTime) {
          throw new CommitteeReviewJournalError('Committee review head is malformed.', 500);
        }
      } else if (headResponse.status !== 404) {
        throw new CommitteeReviewJournalError('Committee review head is unavailable.', 503);
      }

      const recordedAt = now();
      const snapshotBody = {
        ...structuredClone(input),
        schemaVersion: '1.0.0' as const,
        recordedAt,
        inputSha256,
      };
      const snapshot: CommitteeReviewCounterfactualOutcomeSnapshot = {
        ...snapshotBody,
        snapshotSha256: hash(canonical(snapshotBody)),
      };
      const body = {
        eventType: 'COMMITTEE_REVIEW_OUTCOME_RECORDED' as const,
        outcome: snapshot,
      };
      const eventBody = { ...body, sequence: sequence + 1, prevHash: previousHash };
      const event: CommitteeReviewOutcomeRecordedEvent = {
        ...eventBody,
        eventHash: hash(canonical(eventBody)),
      };
      const eventName = resourceRoot + '/' + eventsPath(ownerId) + '/' + eventId;
      const indexName = resourceRoot + '/' + eventsPath(ownerId) + 'Index/' + indexId;
      const headName = resourceRoot + '/' + headPath(ownerId);
      const writes = [
        {
          update: {
            name: eventName,
            fields: {
              ownerId: stringValue(ownerId),
              sequence: integerValue(sequence + 1),
              eventType: stringValue('COMMITTEE_REVIEW_OUTCOME_RECORDED'),
              eventJson: stringValue(canonical(event)),
              eventHash: stringValue(event.eventHash),
            },
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: indexName,
            fields: {
              ownerId: stringValue(ownerId),
              reviewId: stringValue(input.reviewId),
              inputSha256: stringValue(inputSha256),
              eventId: stringValue(eventId),
            },
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: headName,
            fields: {
              ownerId: stringValue(ownerId),
              sequence: integerValue(sequence + 1),
              headHash: stringValue(event.eventHash),
            },
          },
          currentDocument: updateTime ? { updateTime } : { exists: false },
        },
      ];
      const commit = await request(':commit', { method: 'POST', body: JSON.stringify({ writes }) });
      if (commit.ok) return { event, replayed: false };
      const detail = await commit.text();
      if (commit.status === 409 || (commit.status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED/i.test(detail))) {
        const replay = await request(eventDocPath);
        if (replay.ok) {
          const saved = await replay.json() as { fields?: Record<string, { stringValue?: string }> };
          const stored = saved.fields?.eventJson?.stringValue;
          if (stored) return { event: JSON.parse(stored) as CommitteeReviewOutcomeRecordedEvent, replayed: true };
        }
        continue;
      }
      throw new CommitteeReviewJournalError('Atomic Committee review outcome append failed.', 503);
    }
    throw new CommitteeReviewJournalError('Committee review journal remained contended after retry limit.', 409);
  }

  async function recordCommitteeReview(
    ownerId: string,
    input: CommitteeReviewInput,
  ): Promise<{ event: CommitteeReviewRecordedEvent; replayed: boolean }> {
    validateCommitteeReviewInput(input, now());
    const events = await readEvents(ownerId);
    const integrity = await verify(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new CommitteeReviewJournalError('Committee review journal integrity verification failed; append is blocked.', 409);
    }
    const existing = events.find((event): event is CommitteeReviewRecordedEvent =>
      event.eventType === 'COMMITTEE_REVIEW_RECORDED' && event.review.reviewId === input.reviewId);
    const inputSha256 = hash(canonical(input));
    if (existing) {
      if (existing.review.inputSha256 !== inputSha256) throw new CommitteeReviewJournalError('Committee review identity collision.', 409);
      return { event: existing, replayed: true };
    }
    const domain = new InMemoryCommitteeReviewJournal(now);
    try {
      for (const event of events) {
        if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.review;
          domain.record(savedInput);
        } else {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedOutcome } = event.outcome;
          domain.recordOutcome(savedOutcome.reviewId, savedOutcome);
        }
      }
      domain.record(input);
    } catch {
      throw new CommitteeReviewJournalError('Committee review semantic validation failed; append is blocked.', 409);
    }
    return append(ownerId, input);
  }

  async function getCommitteeReviews(ownerId: string, options: {
    assetClass?: CommitteeReviewAssetClass;
    symbol?: string;
    limit?: number;
    offset?: number;
  } = {}) {
    const events = await readEvents(ownerId);
    const integrity = await verify(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new CommitteeReviewJournalError('Committee review journal integrity verification failed; listing is blocked.', 409);
    }
    const domain = new InMemoryCommitteeReviewJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.review;
          domain.record(input);
        } else {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...outcome } = event.outcome;
          domain.recordOutcome(outcome.reviewId, outcome);
        }
      }
    } catch {
      throw new CommitteeReviewJournalError('Committee review semantic validation failed; listing is blocked.', 409);
    }
    // Use the domain journal to validate filters/pagination, but return the
    // exact persisted snapshots so recordedAt and snapshotSha256 stay immutable.
    const page = domain.list(options);
    const persistedReviews = events
      .filter((event): event is Extract<CommitteeReviewEvent, { eventType: 'COMMITTEE_REVIEW_RECORDED' }> =>
        event.eventType === 'COMMITTEE_REVIEW_RECORDED')
      .map((event) => event.review)
      .filter((review) =>
        (!options.assetClass || review.assetClass === options.assetClass) &&
        (!options.symbol || review.symbol === options.symbol))
      .sort((a, b) => b.createdAt - a.createdAt || b.reviewId.localeCompare(a.reviewId));
    return {
      ...page,
      reviews: persistedReviews.slice(page.offset, page.offset + page.limit).map((review) => structuredClone(review)),
      integrity,
      readOnly: true,
    };
  }

  async function recordCommitteeReviewOutcome(
    ownerId: string,
    reviewId: string,
    input: CommitteeReviewCounterfactualOutcomeInput,
  ): Promise<{ event: CommitteeReviewOutcomeRecordedEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !/^[a-f0-9]{64}$/.test(reviewId) || input.reviewId !== reviewId) {
      throw new CommitteeReviewJournalError('Invalid Committee outcome identity.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verify(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new CommitteeReviewJournalError('Committee review journal integrity verification failed; outcome append is blocked.', 409);
    }
    const existing = events.find((event): event is CommitteeReviewOutcomeRecordedEvent =>
      event.eventType === 'COMMITTEE_REVIEW_OUTCOME_RECORDED' && event.outcome.reviewId === reviewId);
    const inputSha256 = hash(canonical(input));
    if (existing) {
      if (existing.outcome.inputSha256 !== inputSha256) {
        throw new CommitteeReviewJournalError('Committee review outcome is already labeled differently.', 409);
      }
      return { event: existing, replayed: true };
    }
    const domain = new InMemoryCommitteeReviewJournal(now);
    try {
      for (const event of events) {
        if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.review;
          domain.record(savedInput);
        } else {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedOutcome } = event.outcome;
          domain.recordOutcome(savedOutcome.reviewId, savedOutcome);
        }
      }
      domain.recordOutcome(reviewId, input);
    } catch (error) {
      if (error instanceof CommitteeReviewJournalError) {
        throw new CommitteeReviewJournalError('Committee counterfactual outcome validation failed.', error.status);
      }
      throw new CommitteeReviewJournalError('Committee counterfactual outcome semantic validation failed.', 409);
    }
    return appendOutcome(ownerId, input);
  }

  async function getPendingCommitteeReviewOutcomes(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 25;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new CommitteeReviewJournalError('Invalid pending Committee outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verify(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new CommitteeReviewJournalError('Committee review journal integrity verification failed; pending outcomes are blocked.', 409);
    }
    const domain = new InMemoryCommitteeReviewJournal(() => Number.MAX_SAFE_INTEGER);
    const reviews = new Map<string, CommitteeReviewSnapshot>();
    const outcomes = new Set<string>();
    try {
      for (const event of events) {
        if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.review;
          domain.record(input);
          reviews.set(event.review.reviewId, event.review);
        } else {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...outcome } = event.outcome;
          domain.recordOutcome(outcome.reviewId, outcome);
          outcomes.add(event.outcome.reviewId);
        }
      }
    } catch {
      throw new CommitteeReviewJournalError('Committee review journal semantic validation failed; pending outcomes are blocked.', 409);
    }
    const pending = [...reviews.values()]
      .filter((review) => review.assetClass === 'STOCK' &&
        review.governanceDisposition !== 'INCOMPLETE' &&
        review.candidate?.assetClass === 'STOCK' &&
        !outcomes.has(review.reviewId))
      .sort((a, b) => a.createdAt - b.createdAt || a.reviewId.localeCompare(b.reviewId));
    return {
      integrity,
      total: pending.length,
      limit,
      offset,
      hasMore: offset + limit < pending.length,
      reviews: pending.slice(offset, offset + limit).map((review) => structuredClone(review)),
    };
  }

  async function getCommitteeReviewOutcomes(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new CommitteeReviewJournalError('Invalid Committee outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verify(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new CommitteeReviewJournalError('Committee review journal integrity verification failed; outcomes are blocked.', 409);
    }
    const domain = new InMemoryCommitteeReviewJournal(() => Number.MAX_SAFE_INTEGER);
    const outcomes: CommitteeReviewCounterfactualOutcomeSnapshot[] = [];
    try {
      for (const event of events) {
        if (event.eventType === 'COMMITTEE_REVIEW_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.review;
          domain.record(input);
        } else {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...outcome } = event.outcome;
          domain.recordOutcome(outcome.reviewId, outcome);
          outcomes.push(event.outcome);
        }
      }
    } catch {
      throw new CommitteeReviewJournalError('Committee review journal semantic validation failed; outcome listing is blocked.', 409);
    }
    const ordered = outcomes.sort((a, b) => b.realizedAt - a.realizedAt || a.reviewId.localeCompare(b.reviewId));
    return {
      integrity,
      total: ordered.length,
      limit,
      offset,
      hasMore: offset + limit < ordered.length,
      outcomes: ordered.slice(offset, offset + limit).map((outcome) => structuredClone(outcome)),
    };
  }

  return {
    recordCommitteeReview,
    getCommitteeReviews,
    recordCommitteeReviewOutcome,
    getPendingCommitteeReviewOutcomes,
    getCommitteeReviewOutcomes,
    readCommitteeEvents: readEvents,
    verifyCommitteeReviews: async (ownerId: string) => {
      const events = await readEvents(ownerId);
      return verify(ownerId, events);
    },
  };
}

export type CommitteeReviewJournal = ReturnType<typeof createFirestoreCommitteeReviewJournal>;
