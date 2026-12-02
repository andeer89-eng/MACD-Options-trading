import { createHash, createSign } from 'node:crypto';
import { calculateCohortCalibration, calculateWalkForwardCalibration, summarizeWalkForwardCalibration, InMemoryPredictionJournal, PredictionJournalError, verifyPredictionJournal, type WalkForwardFold, type PredictionEvent, type PredictionOutcome, type PredictionSnapshot, type PredictionSnapshotInput, type BotDecisionSnapshot, type BotDecisionSnapshotInput, type CommitteeJudgeDecisionSnapshot, type CommitteeJudgeDecisionSnapshotInput, type CommitteeJudgeDecisionOutcome, type CommitteeJudgeOutcomeSkip, type CommitteeJudgeOutcomeSkipReason, type CommitteeJudgeLabelAttempt, type CommitteeJudgeLabelAttemptReason } from './predictionJournal.ts';

type FetchLike = typeof fetch;
type StockBotDecisionOutcome = Extract<PredictionEvent, { eventType: 'BOT_DECISION_OUTCOME_RECORDED' }>['outcome'];
type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };
type EventBody =
  | { eventType: 'PREDICTION_RECORDED'; prediction: Extract<PredictionEvent, { eventType: 'PREDICTION_RECORDED' }>['prediction'] }
  | { eventType: 'OUTCOME_LABELED'; predictionId: string; outcome: Extract<PredictionEvent, { eventType: 'OUTCOME_LABELED' }>['outcome'] }
  | { eventType: 'BOT_DECISION_RECORDED'; decision: Extract<PredictionEvent, { eventType: 'BOT_DECISION_RECORDED' }>['decision'] }
  | { eventType: 'BOT_DECISION_OUTCOME_RECORDED'; outcome: StockBotDecisionOutcome }
  | { eventType: 'COMMITTEE_JUDGE_DECISION_RECORDED'; decision: CommitteeJudgeDecisionSnapshot }
  | { eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED'; outcome: CommitteeJudgeDecisionOutcome }
  | { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED'; skip: CommitteeJudgeOutcomeSkip }
  | { eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED'; attempt: CommitteeJudgeLabelAttempt };

export class FirestorePredictionJournalError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'FirestorePredictionJournalError';
  }
}

const GENESIS = '0'.repeat(64);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().filter(key => record[key] !== undefined)
    .map(key => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}';
}
const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');
const stringValue = (value: string) => ({ stringValue: value });
const integerValue = (value: number) => ({ integerValue: String(value) });

export function createFirestorePredictionJournal(options: {
  projectId: string;
  databaseId?: string;
  serviceAccountJson: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  maxRetries?: number;
}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const maxRetries = Math.min(8, Math.max(1, options.maxRetries ?? 5));
  let account: ServiceAccount;
  try {
    account = JSON.parse(options.serviceAccountJson);
    if (!account.client_email || !account.private_key) throw new Error('Missing service account fields.');
  } catch {
    throw new FirestorePredictionJournalError('FIREBASE_SERVICE_ACCOUNT_JSON is invalid.', 500);
  }

  const databaseId = options.databaseId || '(default)';
  const resourceRoot = `projects/${options.projectId}/databases/${databaseId}/documents`;
  const root = `https://firestore.googleapis.com/v1/${resourceRoot}`;
  const collection = (ownerId: string) => `users/${encodeURIComponent(ownerId)}/predictionJournalEvents`;
  const headPath = (ownerId: string) => `users/${encodeURIComponent(ownerId)}/predictionJournalMeta/head`;
  const indexCollection = (ownerId: string) => `users/${encodeURIComponent(ownerId)}/predictionJournalIndex`;
  let cachedToken = '';
  let tokenExpiresAt = 0;

  async function accessToken(): Promise<string> {
    if (cachedToken && now() < tokenExpiresAt - 60_000) return cachedToken;
    const issuedAt = Math.floor(now() / 1000);
    const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
    const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
      b64url(JSON.stringify({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/datastore',
        aud: tokenUri, iat: issuedAt, exp: issuedAt + 3600 }));
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const assertion = unsigned + '.' + signer.sign(account.private_key, 'base64url');
    let response: Response;
    try {
      response = await fetchImpl(tokenUri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        signal: AbortSignal.timeout(8000) });
    } catch {
      throw new FirestorePredictionJournalError('Google OAuth is unavailable.', 503);
    }
    if (!response.ok) throw new FirestorePredictionJournalError('Google OAuth rejected the service account.', 503);
    const token = await response.json() as { access_token?: string; expires_in?: number };
    if (!token.access_token) throw new FirestorePredictionJournalError('Google OAuth returned no access token.', 503);
    cachedToken = token.access_token;
    tokenExpiresAt = now() + Math.max(60, token.expires_in || 3600) * 1000;
    return cachedToken;
  }

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await accessToken();
    try {
      return await fetchImpl(root + path, { ...init, headers: { Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json', ...(init.headers || {}) }, signal: init.signal || AbortSignal.timeout(8000) });
    } catch {
      throw new FirestorePredictionJournalError('Firestore request failed.', 503);
    }
  }

  async function appendEvent(ownerId: string, body: EventBody): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) || !body ||
        (body.eventType === 'PREDICTION_RECORDED' && body.prediction.schemaVersion !== '1.0.0') ||
        (body.eventType === 'OUTCOME_LABELED' && !/^[A-Za-z0-9_-]{1,128}$/.test(body.predictionId)) ||
        (body.eventType === 'BOT_DECISION_RECORDED' && body.decision.schemaVersion !== '1.0.0') ||
        (body.eventType === 'BOT_DECISION_OUTCOME_RECORDED' && body.outcome.schemaVersion !== '1.0.0') ||
        (body.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED' && body.decision.schemaVersion !== '1.0.0') ||
        (body.eventType === 'COMMITTEE_JUDGE_OUTCOME_RECORDED' && body.outcome.schemaVersion !== '1.0.0') ||
        (body.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' && body.skip.schemaVersion !== '1.0.0') ||
        (body.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' && body.attempt.schemaVersion !== '1.0.0')) {
      throw new FirestorePredictionJournalError('Invalid prediction journal append input.', 400);
    }
    const bodyJson = canonical(body);
    const idempotencyId = hash(bodyJson);
    const eventsPath = collection(ownerId);
    const eventName = `${resourceRoot}/${eventsPath}/${idempotencyId}`;
    const metaName = `${resourceRoot}/${headPath(ownerId)}`;
    const identity = body.eventType === 'PREDICTION_RECORDED'
      ? { kind: 'prediction', id: body.prediction.predictionId, identitySha256: hash(canonical(body.prediction)) }
      : body.eventType === 'OUTCOME_LABELED'
        ? { kind: 'outcome', id: body.predictionId, identitySha256: hash(canonical(body.outcome)) }
        : body.eventType === 'BOT_DECISION_RECORDED'
          ? { kind: 'bot-decision', id: body.decision.decisionId, identitySha256: hash(canonical(body.decision)) }
          : body.eventType === 'BOT_DECISION_OUTCOME_RECORDED'
            ? { kind: 'bot-decision-outcome', id: body.outcome.decisionId, identitySha256: hash(canonical(body.outcome)) }
            : body.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED'
              ? { kind: 'committee-judge-decision', id: body.decision.decisionId, identitySha256: hash(canonical(body.decision)) }
              : body.eventType === 'COMMITTEE_JUDGE_OUTCOME_RECORDED'
                ? { kind: 'committee-judge-outcome', id: body.outcome.decisionId, identitySha256: hash(canonical(body.outcome)) }
                : body.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED'
                  ? { kind: 'committee-judge-skip', id: body.skip.decisionId, identitySha256: hash(canonical(body.skip)) }
                  : {
                    kind: 'committee-judge-attempt',
                    // One decision can record several attempts, so the identity
                    // is the attempt number rather than the decision alone.
                    id: `${body.attempt.decisionId}:${body.attempt.attempt}`,
                    identitySha256: hash(canonical(body.attempt)),
                  };
    const identityId = hash(`${identity.kind}:${identity.id}`);
    const identityPath = `${indexCollection(ownerId)}/${identityId}`;
    const identityName = `${resourceRoot}/${identityPath}`;

    // Deterministic event IDs make retries safe even if the commit succeeded but its response was lost.
    const existingResponse = await request(`/${eventsPath}/${idempotencyId}`);
    if (existingResponse.ok) {
      const existing = await existingResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      const stored = existing.fields?.eventJson?.stringValue;
      if (!stored) throw new FirestorePredictionJournalError('Existing journal event is malformed.', 500);
      const event = JSON.parse(stored) as PredictionEvent;
      return { event, replayed: true };
    }
    if (existingResponse.status !== 404) throw new FirestorePredictionJournalError('Journal idempotency lookup failed.', 503);

    const identityResponse = await request(`/${identityPath}`);
    if (identityResponse.ok) {
      const identityDoc = await identityResponse.json() as { fields?: Record<string, { stringValue?: string }> };
      const savedIdentity = identityDoc.fields?.identitySha256?.stringValue;
      if (savedIdentity !== identity.identitySha256) {
        throw new FirestorePredictionJournalError(`Prediction journal ${identity.kind} identity collision.`, 409);
      }
      throw new FirestorePredictionJournalError('Journal identity exists without its immutable event; integrity review required.', 500);
    }
    if (identityResponse.status !== 404) throw new FirestorePredictionJournalError('Journal identity lookup failed.', 503);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const metaResponse = await request(`/${headPath(ownerId)}`);
      let sequence = 0;
      let previousHash = GENESIS;
      let updateTime: string | undefined;
      if (metaResponse.ok) {
        const meta = await metaResponse.json() as { updateTime?: string; fields?: Record<string, { integerValue?: string; stringValue?: string }> };
        sequence = Number(meta.fields?.sequence?.integerValue ?? 0);
        previousHash = meta.fields?.headHash?.stringValue ?? GENESIS;
        updateTime = meta.updateTime;
        if (!Number.isSafeInteger(sequence) || sequence < 0 || !/^[a-f0-9]{64}$/.test(previousHash) || !updateTime) {
          throw new FirestorePredictionJournalError('Prediction journal head is malformed.', 500);
        }
      } else if (metaResponse.status !== 404) {
        throw new FirestorePredictionJournalError('Prediction journal head could not be read.', 503);
      }

      const eventBody = { ...body, sequence: sequence + 1, prevHash: previousHash };
      const eventHash = hash(canonical(eventBody));
      const event: PredictionEvent = { ...eventBody, eventHash } as PredictionEvent;
      const eventFields = {
        ownerId: stringValue(ownerId),
        sequence: integerValue(sequence + 1),
        eventType: stringValue(body.eventType),
        eventJson: stringValue(canonical(event)),
        eventHash: stringValue(eventHash),
      };
      const metaFields = { ownerId: stringValue(ownerId), sequence: integerValue(sequence + 1), headHash: stringValue(eventHash) };
      const identityFields = {
        ownerId: stringValue(ownerId),
        identityKind: stringValue(identity.kind),
        identityId: stringValue(identity.id),
        identitySha256: stringValue(identity.identitySha256),
        eventId: stringValue(idempotencyId),
      };
      const writes = [
        { update: { name: eventName, fields: eventFields }, currentDocument: { exists: false } },
        { update: { name: identityName, fields: identityFields }, currentDocument: { exists: false } },
        { update: { name: metaName, fields: metaFields }, currentDocument: updateTime ? { updateTime } : { exists: false } },
      ];
      const commit = await request(':commit', { method: 'POST', body: JSON.stringify({ writes }) });
      if (commit.ok) return { event, replayed: false };
      const detail = await commit.text();
      // A competing append may win the head precondition. Re-read and append at the next sequence.
      if (commit.status === 409 || (commit.status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED/i.test(detail))) {
        const replay = await request(`/${eventsPath}/${idempotencyId}`);
        if (replay.ok) {
          const saved = await replay.json() as { fields?: Record<string, { stringValue?: string }> };
          const stored = saved.fields?.eventJson?.stringValue;
          if (stored) return { event: JSON.parse(stored) as PredictionEvent, replayed: true };
        }
        const savedIdentityResponse = await request(`/${identityPath}`);
        if (savedIdentityResponse.ok) {
          const savedIdentity = await savedIdentityResponse.json() as { fields?: Record<string, { stringValue?: string }> };
          if (savedIdentity.fields?.identitySha256?.stringValue !== identity.identitySha256) {
            throw new FirestorePredictionJournalError(`Prediction journal ${identity.kind} identity collision.`, 409);
          }
        }
        continue;
      }
      throw new FirestorePredictionJournalError('Prediction journal atomic append failed.', 503);
    }
    throw new FirestorePredictionJournalError('Prediction journal remained contended after retry limit.', 409);
  }

  // Raw outcome events must never bypass domain validation. Only labelOutcome may persist them.
  async function append(_ownerId: string, _body: EventBody): Promise<{ event: PredictionEvent; replayed: boolean }> {
    throw new FirestorePredictionJournalError('Raw journal appends are disabled; use recordPrediction() or labelOutcome().', 400);
  }

  async function recordPrediction(ownerId: string, input: PredictionSnapshotInput): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
      throw new FirestorePredictionJournalError('Invalid prediction journal owner.', 400);
    }

    // Validate malformed new inputs before any network or Firestore request.
    try {
      new InMemoryPredictionJournal(now).record(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = error.code === 'PREDICTION_ID_COLLISION' ? 409 : 400;
        throw new FirestorePredictionJournalError(`Prediction validation failed: ${error.code}.`, status);
      }
      throw error;
    }

    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; prediction recording is blocked.', 409);
    }

    // A retry resolves to the original immutable event, independent of the current clock.
    const existing = events.find(event => event.eventType === 'PREDICTION_RECORDED' &&
      event.prediction.predictionId === input.predictionId);
    const inputSha256 = hash(canonical(input));
    if (existing && existing.eventType === 'PREDICTION_RECORDED') {
      if (existing.prediction.inputSha256 !== inputSha256) {
        throw new FirestorePredictionJournalError('Prediction journal prediction identity collision.', 409);
      }
      return { event: existing, replayed: true };
    }

    // Rehydrate all existing semantic records before allowing a new prediction write.
    const domain = new InMemoryPredictionJournal(now);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; prediction recording is blocked.', 409);
    }
    let snapshot: PredictionSnapshot;
    try {
      snapshot = domain.record(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = error.code === 'PREDICTION_ID_COLLISION' ? 409 : 400;
        throw new FirestorePredictionJournalError(`Prediction validation failed: ${error.code}.`, status);
      }
      throw error;
    }
    return appendEvent(ownerId, { eventType: 'PREDICTION_RECORDED', prediction: snapshot });
  }

  /**
   * Trusted server-side capture boundary for autonomous bot decisions.
   * This does not execute, modify, or reconcile orders. Browser routes must
   * continue to reject bot-origin claims and must never expose this method.
   */
  async function recordBotPrediction(
    ownerId: string,
    assetClass: 'STOCK' | 'OPTION',
    input: PredictionSnapshotInput,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    const expectedKind = assetClass === 'STOCK' ? 'STOCK_BOT' : 'OPTION_BOT';
    if (!input || input.assetClass !== assetClass || input.origin?.kind !== expectedKind ||
        !input.origin.strategyId || !input.origin.decisionId || !input.origin.runId) {
      throw new FirestorePredictionJournalError(
        'Bot prediction provenance must match the asset class and include strategyId, decisionId and runId.',
        400,
      );
    }
    return recordPrediction(ownerId, input);
  }

  async function recordBotDecision(
    ownerId: string,
    input: BotDecisionSnapshotInput,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
      throw new FirestorePredictionJournalError('Invalid prediction journal owner.', 400);
    }
    try {
      new InMemoryPredictionJournal(now).recordBotDecision(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = error.code === 'BOT_DECISION_ID_COLLISION' ? 409 : 400;
        throw new FirestorePredictionJournalError(`Bot decision validation failed: ${error.code}.`, status);
      }
      throw error;
    }

    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; bot decision recording is blocked.', 409);
    }

    const inputSha256 = hash(canonical(input));
    const existing = events.find(event => event.eventType === 'BOT_DECISION_RECORDED' &&
      event.decision.decisionId === input.decisionId);
    if (existing && existing.eventType === 'BOT_DECISION_RECORDED') {
      if (existing.decision.inputSha256 !== inputSha256) {
        throw new FirestorePredictionJournalError('Bot decision identity collision.', 409);
      }
      return { event: existing, replayed: true };
    }

    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      domain.recordBotDecision(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = error.code === 'BOT_DECISION_ID_COLLISION' ? 409 : 400;
        throw new FirestorePredictionJournalError(`Bot decision semantic validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; bot decision recording is blocked.', 409);
    }
    const decision = domain.getBotDecision(input.decisionId);
    if (!decision) throw new FirestorePredictionJournalError('Bot decision snapshot could not be materialized.', 500);
    return appendEvent(ownerId, { eventType: 'BOT_DECISION_RECORDED', decision });
  }

  async function labelOutcome(ownerId: string, predictionId: string, outcome: PredictionOutcome): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) || !/^[A-Za-z0-9_-]{1,128}$/.test(predictionId)) {
      throw new FirestorePredictionJournalError('Invalid prediction journal outcome identity.', 400);
    }
    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; outcome labeling is blocked.', 409);
    }

    // Rehydrate the domain journal so outcome validation uses the same rules as the in-memory reference.
    const domain = new InMemoryPredictionJournal(now);
    for (const event of events) {
      if (event.eventType === 'PREDICTION_RECORDED') {
        const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
          snapshotSha256: _snapshotSha256, ...input } = event.prediction;
        domain.record(input as PredictionSnapshotInput);
      } else if (event.eventType === 'OUTCOME_LABELED') {
        domain.label(event.predictionId, event.outcome);
      } else if (event.eventType === 'BOT_DECISION_RECORDED') {
        const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
          snapshotSha256: _snapshotSha256, ...input } = event.decision;
        domain.recordBotDecision(input as BotDecisionSnapshotInput);
      } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
        domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
      } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
        const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
          snapshotSha256: _snapshotSha256, ...input } = event.decision;
        domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
      } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
        domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
      } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
        domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
      } else {
        domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
      }
    }
    // label() enforces prediction existence, asset-class agreement, target horizon, outcome shape,
    // and immutable one-label-per-prediction semantics before the Firestore append is attempted.
    domain.label(predictionId, outcome);
    return appendEvent(ownerId, { eventType: 'OUTCOME_LABELED', predictionId, outcome });
  }

  async function recordCommitteeJudgeDecision(
    ownerId: string,
    input: CommitteeJudgeDecisionSnapshotInput,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
      throw new FirestorePredictionJournalError('Invalid prediction journal owner.', 400);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    let snapshot: CommitteeJudgeDecisionSnapshot;
    try {
      snapshot = domain.recordCommitteeJudgeDecision(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = error.code === 'COMMITTEE_JUDGE_DECISION_ID_COLLISION' ? 409 : 400;
        throw new FirestorePredictionJournalError(`Committee/Judge decision validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Committee/Judge decision validation failed.', 400);
    }

    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge decision capture is blocked.', 409);
    }
    const existing = events.find(event => event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED' &&
      event.decision.decisionId === input.decisionId);
    if (existing && existing.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
      if (existing.decision.inputSha256 !== snapshot.inputSha256) {
        throw new FirestorePredictionJournalError('Committee/Judge decision identity collision.', 409);
      }
      return { event: existing, replayed: true };
    }

    const fullDomain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          fullDomain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          fullDomain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          fullDomain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          fullDomain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          fullDomain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          fullDomain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          fullDomain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          fullDomain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      fullDomain.recordCommitteeJudgeDecision(input);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = ['COMMITTEE_JUDGE_DECISION_ID_COLLISION'].includes(error.code) ? 409 : 400;
        throw new FirestorePredictionJournalError(`Committee/Judge decision semantic validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; Committee/Judge decision capture is blocked.', 409);
    }
    const persisted = fullDomain.getCommitteeJudgeDecision(input.decisionId);
    if (!persisted) throw new FirestorePredictionJournalError('Committee/Judge decision snapshot could not be materialized.', 500);
    return appendEvent(ownerId, { eventType: 'COMMITTEE_JUDGE_DECISION_RECORDED', decision: persisted });
  }

  async function labelCommitteeJudgeOutcome(
    ownerId: string,
    decisionId: string,
    outcome: CommitteeJudgeDecisionOutcome,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !/^[a-f0-9]{64}$/.test(decisionId) ||
        !outcome || outcome.decisionId !== decisionId) {
      throw new FirestorePredictionJournalError('Invalid Committee/Judge outcome identity.', 400);
    }
    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge outcome labeling is blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      domain.labelCommitteeJudgeOutcome(decisionId, outcome);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = ['COMMITTEE_JUDGE_DECISION_NOT_FOUND', 'COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED',
          'COMMITTEE_JUDGE_DECISION_SKIPPED'].includes(error.code) ? 409 : 400;
        throw new FirestorePredictionJournalError(`Committee/Judge outcome validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Committee/Judge outcome semantic validation failed; labeling is blocked.', 409);
    }
    return appendEvent(ownerId, { eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED', outcome });
  }

  /**
   * Records the terminal skip of a decision that can never be labeled under the
   * current policy. It is append-only and immutable, so the decision leaves the
   * pending window without any outcome being fabricated, and a later label is
   * refused instead of contradicting the recorded reason.
   */
  async function skipCommitteeJudgeDecisionOutcome(
    ownerId: string,
    decisionId: string,
    reason: CommitteeJudgeOutcomeSkipReason,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !/^[a-f0-9]{64}$/.test(decisionId) ||
        !['PRICE_BASIS_MISMATCH', 'MARKET_DATA_UNAVAILABLE'].includes(reason)) {
      throw new FirestorePredictionJournalError('Invalid Committee/Judge skip identity.', 400);
    }
    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge decision skip is blocked.', 409);
    }
    const existing = events.find(event => event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED' &&
      event.skip.decisionId === decisionId);
    if (existing && existing.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
      if (existing.skip.reason !== reason) {
        throw new FirestorePredictionJournalError('Committee/Judge decision skip conflict.', 409);
      }
      return { event: existing, replayed: true };
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    let skip: CommitteeJudgeOutcomeSkip;
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      skip = domain.skipCommitteeJudgeOutcome(decisionId, reason, now());
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = ['COMMITTEE_JUDGE_DECISION_NOT_FOUND', 'COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED',
          'COMMITTEE_JUDGE_SKIP_CONFLICT'].includes(error.code) ? 409 : 400;
        throw new FirestorePredictionJournalError(`Committee/Judge decision skip validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; Committee/Judge decision skip is blocked.', 409);
    }
    return appendEvent(ownerId, { eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED', skip });
  }

  /**
   * Records a failed market-data attempt. The domain enforces the retry spacing
   * and the attempt cap, so a pass that retries the same decision cannot flood the
   * chain, and a provider outage cannot exhaust the budget in one run.
   */
  async function recordCommitteeJudgeLabelAttempt(
    ownerId: string,
    decisionId: string,
    reason: CommitteeJudgeLabelAttemptReason,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !/^[a-f0-9]{64}$/.test(decisionId) ||
        reason !== 'HISTORICAL_DATA_UNAVAILABLE') {
      throw new FirestorePredictionJournalError('Invalid Committee/Judge label attempt identity.', 400);
    }
    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge label attempt is blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    let attempt: CommitteeJudgeLabelAttempt;
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      attempt = domain.recordCommitteeJudgeLabelAttempt(decisionId, reason, now());
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = ['COMMITTEE_JUDGE_DECISION_NOT_FOUND', 'COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED',
          'COMMITTEE_JUDGE_DECISION_SKIPPED'].includes(error.code) ? 409 : 400;
        throw new FirestorePredictionJournalError(`Committee/Judge label attempt validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; Committee/Judge label attempt is blocked.', 409);
    }
    // The attempt number is the identity of the event, so a retry that read the
    // journal before its own attempt landed resolves to that attempt even when the
    // clock advanced in between.
    const existing = events.find(event => event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' &&
      event.attempt.decisionId === decisionId && event.attempt.attempt === attempt.attempt);
    if (existing && existing.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
      return { event: existing, replayed: true };
    }
    try {
      return await appendEvent(ownerId, { eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED', attempt });
    } catch (error) {
      if (!(error instanceof FirestorePredictionJournalError) || error.status !== 409) throw error;
      // A concurrent pass may have recorded this attempt number first. Both calls
      // describe the same failed lookup, so the loser reports the stored attempt
      // instead of a spurious conflict; any other difference stays a conflict.
      const latest = await readEvents(ownerId);
      const winner = latest.find(event => event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED' &&
        event.attempt.decisionId === decisionId && event.attempt.attempt === attempt.attempt &&
        event.attempt.candidateId === attempt.candidateId && event.attempt.symbol === attempt.symbol &&
        event.attempt.reason === attempt.reason);
      if (!winner || winner.eventType !== 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') throw error;
      return { event: winner, replayed: true };
    }
  }

  async function labelBotDecisionOutcome(
    ownerId: string,
    decisionId: string,
    outcome: StockBotDecisionOutcome,
  ): Promise<{ event: PredictionEvent; replayed: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(decisionId) ||
        !outcome || outcome.decisionId !== decisionId) {
      throw new FirestorePredictionJournalError('Invalid bot decision outcome identity.', 400);
    }
    const events = await readEvents(ownerId);
    const chain = await verifyEventsForOwner(ownerId, events);
    if (!chain.valid || !chain.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; bot decision outcome labeling is blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
      domain.labelBotDecisionOutcome(decisionId, outcome);
    } catch (error) {
      if (error instanceof PredictionJournalError) {
        const status = ['BOT_DECISION_NOT_FOUND', 'BOT_DECISION_OUTCOME_ALREADY_LABELED'].includes(error.code) ? 409 : 400;
        throw new FirestorePredictionJournalError(`Bot decision outcome validation failed: ${error.code}.`, status);
      }
      throw new FirestorePredictionJournalError('Bot decision outcome semantic validation failed; labeling is blocked.', 409);
    }
    return appendEvent(ownerId, { eventType: 'BOT_DECISION_OUTCOME_RECORDED', outcome });
  }

  async function readEvents(ownerId: string): Promise<PredictionEvent[]> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
      throw new FirestorePredictionJournalError('Invalid prediction journal owner.', 400);
    }
    const path = `/${collection(ownerId)}`;
    const events: PredictionEvent[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';
    for (let page = 0; page < 10_000; page++) {
      const query = new URLSearchParams({ pageSize: '1000', orderBy: 'sequence' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request(`${path}?${query.toString()}`);
      if (response.status === 404 && page === 0) return [];
      if (!response.ok) throw new FirestorePredictionJournalError('Prediction journal history could not be read.', 503);
      const body = await response.json() as { documents?: Array<{ fields?: Record<string, { stringValue?: string }> }>; nextPageToken?: string };
      for (const document of body.documents || []) {
        const stored = document.fields?.eventJson?.stringValue;
        if (!stored) throw new FirestorePredictionJournalError('Prediction journal contains a malformed event document.', 500);
        try {
          events.push(JSON.parse(stored) as PredictionEvent);
        } catch {
          throw new FirestorePredictionJournalError('Prediction journal contains invalid event JSON.', 500);
        }
      }
      const next = body.nextPageToken || '';
      if (!next) return events.sort((a, b) => a.sequence - b.sequence);
      if (seenTokens.has(next)) throw new FirestorePredictionJournalError('Firestore returned a repeated journal page token.', 500);
      seenTokens.add(next);
      pageToken = next;
    }
    throw new FirestorePredictionJournalError('Prediction journal exceeded the safe pagination limit.', 500);
  }

  async function verify(ownerId: string): Promise<ReturnType<typeof verifyPredictionJournal> & { headMatches: boolean }> {
    const events = await readEvents(ownerId);
    return verifyEventsForOwner(ownerId, events);
  }

  async function verifyEventsForOwner(ownerId: string, events: PredictionEvent[]): Promise<ReturnType<typeof verifyPredictionJournal> & { headMatches: boolean }> {
    const chain = verifyPredictionJournal(events);
    const headResponse = await request(`/${headPath(ownerId)}`);
    if (events.length === 0 && headResponse.status === 404) return { ...chain, headMatches: true };
    if (headResponse.status === 404) {
      return { ...chain, valid: false, brokenAtSequence: Math.max(1, events.length), headMatches: false };
    }
    if (!headResponse.ok) throw new FirestorePredictionJournalError('Prediction journal head could not be read.', 503);
    const head = await headResponse.json() as { fields?: Record<string, { integerValue?: string; stringValue?: string }> };
    const sequence = Number(head.fields?.sequence?.integerValue ?? -1);
    const headHash = head.fields?.headHash?.stringValue;
    const headMatches = sequence === events.length && headHash === chain.headHash;
    return {
      ...chain,
      valid: chain.valid && headMatches,
      brokenAtSequence: chain.valid && !headMatches ? Math.max(1, events.length) : chain.brokenAtSequence,
      headMatches,
    };
  }


  async function getPendingPredictions(ownerId: string, options: { assetClass?: 'STOCK' | 'OPTION'; limit?: number; offset?: number } = {}) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        (options.assetClass !== undefined && !['STOCK', 'OPTION'].includes(options.assetClass)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid pending prediction query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; pending predictions are blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const predictions = new Map<string, PredictionSnapshot>();
    const labeled = new Set<string>();
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
          predictions.set(event.prediction.predictionId, event.prediction);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
          labeled.add(event.predictionId);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; pending prediction listing is blocked.', 409);
    }
    const pending = [...predictions.values()]
      .filter(prediction => !labeled.has(prediction.predictionId) &&
        (!options.assetClass || prediction.assetClass === options.assetClass))
      .sort((a, b) => a.targetAt - b.targetAt || a.createdAt - b.createdAt || a.predictionId.localeCompare(b.predictionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      assetClass: options.assetClass ?? 'ALL',
      total: pending.length,
      limit,
      offset,
      hasMore: offset + limit < pending.length,
      predictions: pending.slice(offset, offset + limit).map(prediction => ({
        predictionId: prediction.predictionId,
        assetClass: prediction.assetClass,
        symbol: prediction.symbol,
        ...(prediction.assetClass === 'OPTION' ? { contractId: prediction.contractId } : {}),
        createdAt: prediction.createdAt,
        targetAt: prediction.targetAt,
        disposition: prediction.disposition,
        riskMultiplier: prediction.riskMultiplier,
        confidence: prediction.confidence,
        probabilities: { ...prediction.probabilities },
        origin: prediction.origin ? { kind: prediction.origin.kind } : null,
      })),
    };
  }

  async function getBotDecisions(ownerId: string, options: {
    assetClass?: 'STOCK' | 'OPTION';
    botId?: 'STOCK_BOT' | 'OPTION_BOT';
    limit?: number;
    offset?: number;
  } = {}) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        (options.assetClass !== undefined && !['STOCK', 'OPTION'].includes(options.assetClass)) ||
        (options.botId !== undefined && !['STOCK_BOT', 'OPTION_BOT'].includes(options.botId)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid bot decision query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; bot decision listing is blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const decisions: BotDecisionSnapshot[] = [];
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
          decisions.push(event.decision);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; bot decision listing is blocked.', 409);
    }
    const filtered = decisions
      .filter(decision => (!options.assetClass || decision.assetClass === options.assetClass) &&
        (!options.botId || decision.botId === options.botId))
      .sort((a, b) => b.createdAt - a.createdAt || b.recordedAt - a.recordedAt ||
        a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      assetClass: options.assetClass ?? 'ALL',
      botId: options.botId ?? 'ALL',
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + limit < filtered.length,
      decisions: filtered.slice(offset, offset + limit),
    };
  }

  async function getPendingBotDecisionOutcomes(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 25;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid pending bot decision outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; pending counterfactual outcomes are blocked.', 409);
    }

    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const decisions = new Map<string, BotDecisionSnapshot>();
    const labeled = new Set<string>();
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
          decisions.set(event.decision.decisionId, event.decision);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
          labeled.add(event.outcome.decisionId);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; pending counterfactual outcome query is blocked.', 409);
    }

    // Oldest eligible decisions are processed first so recent OPEN decisions do
    // not starve older candidates that have enough forward daily bars to mature.
    const pending = [...decisions.values()]
      .filter((decision) => decision.botId === 'STOCK_BOT' &&
        decision.assetClass === 'STOCK' &&
        decision.outcomeContext?.assetClass === 'STOCK' &&
        !labeled.has(decision.decisionId))
      .sort((a, b) => a.createdAt - b.createdAt || a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: {
        valid: true as const,
        headMatches: true as const,
        length: integrity.length,
        headHash: integrity.headHash,
      },
      total: pending.length,
      limit,
      offset,
      hasMore: offset + limit < pending.length,
      decisions: pending.slice(offset, offset + limit),
    };
  }

  async function getPendingCommitteeJudgeOutcomes(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 25;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid pending Committee/Judge outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge counterfactual outcomes are blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const decisions = new Map<string, CommitteeJudgeDecisionSnapshot>();
    const labeled = new Set<string>();
    const skipped = new Set<string>();
    const attempts = new Map<string, { count: number; lastAttemptedAt: number }>();
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
          decisions.set(event.decision.decisionId, event.decision);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
          attempts.set(event.attempt.decisionId, {
            count: event.attempt.attempt,
            lastAttemptedAt: event.attempt.attemptedAt,
          });
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
          skipped.add(event.skip.decisionId);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
          labeled.add(event.outcome.decisionId);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; pending Committee/Judge outcomes are blocked.', 409);
    }
    const pending = [...decisions.values()]
      .filter(decision => decision.assetClass === 'STOCK' &&
        decision.outcomeContext?.assetClass === 'STOCK' &&
        !labeled.has(decision.decisionId) &&
        !skipped.has(decision.decisionId))
      .sort((a, b) => a.createdAt - b.createdAt || a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      total: pending.length,
      limit,
      offset,
      hasMore: offset + limit < pending.length,
      decisions: pending.slice(offset, offset + limit),
      attempts: Object.fromEntries(attempts),
    };
  }

  async function getCommitteeJudgeOutcomes(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid Committee/Judge outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge outcomes are blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const outcomes: CommitteeJudgeDecisionOutcome[] = [];
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
          outcomes.push(event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; Committee/Judge outcome listing is blocked.', 409);
    }
    const ordered = outcomes.sort((a, b) => b.realizedAt - a.realizedAt || a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      total: ordered.length,
      limit,
      offset,
      hasMore: offset + limit < ordered.length,
      outcomes: ordered.slice(offset, offset + limit),
    };
  }

  /** Read-only listing of the terminal skips recorded for this owner. */
  async function getCommitteeJudgeOutcomeSkips(
    ownerId: string,
    options: { limit?: number; offset?: number } = {},
  ) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid Committee/Judge skip query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; Committee/Judge decision skips are blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.prediction;
          domain.record(savedInput as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordBotDecision(savedInput as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...savedInput } = event.decision;
          domain.recordCommitteeJudgeDecision(savedInput as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; Committee/Judge decision skips are blocked.', 409);
    }
    const skips = domain.listCommitteeJudgeSkips()
      .sort((a, b) => b.skippedAt - a.skippedAt || a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      total: skips.length,
      limit,
      offset,
      hasMore: offset + limit < skips.length,
      skips: skips.slice(offset, offset + limit),
    };
  }

  async function getBotDecisionOutcomes(ownerId: string, options: { limit?: number; offset?: number } = {}) {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
      throw new FirestorePredictionJournalError('Invalid bot decision outcome query.', 400);
    }
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; bot decision outcomes are blocked.', 409);
    }
    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const outcomes: StockBotDecisionOutcome[] = [];
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
          outcomes.push(event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; bot decision outcome listing is blocked.', 409);
    }
    const ordered = outcomes.sort((a, b) => b.realizedAt - a.realizedAt || a.decisionId.localeCompare(b.decisionId));
    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      total: ordered.length,
      limit,
      offset,
      hasMore: offset + limit < ordered.length,
      outcomes: ordered.slice(offset, offset + limit),
    };
  }

  async function getCalibrationSnapshot(ownerId: string, minimumSampleSize = 30) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) || !Number.isSafeInteger(minimumSampleSize) || minimumSampleSize < 1) {
      throw new FirestorePredictionJournalError('Invalid calibration snapshot input.', 400);
    }
    // All response sections derive from one immutable event-history read and one verified head.
    const events = await readEvents(ownerId);
    const integrity = await verifyEventsForOwner(ownerId, events);
    if (!integrity.valid || !integrity.headMatches) {
      throw new FirestorePredictionJournalError('Prediction journal integrity verification failed; calibration snapshot is blocked.', 409);
    }

    const domain = new InMemoryPredictionJournal(() => Number.MAX_SAFE_INTEGER);
    const predictions = new Map<string, PredictionSnapshot>();
    const records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }> = [];
    try {
      for (const event of events) {
        if (event.eventType === 'PREDICTION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.prediction;
          domain.record(input as PredictionSnapshotInput);
          predictions.set(event.prediction.predictionId, event.prediction);
        } else if (event.eventType === 'OUTCOME_LABELED') {
          domain.label(event.predictionId, event.outcome);
          const savedPrediction = predictions.get(event.predictionId);
          if (!savedPrediction) throw new Error('Outcome references a missing prediction.');
          records.push({ prediction: savedPrediction, outcome: event.outcome });
        } else if (event.eventType === 'BOT_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordBotDecision(input as BotDecisionSnapshotInput);
        } else if (event.eventType === 'BOT_DECISION_OUTCOME_RECORDED') {
          domain.labelBotDecisionOutcome(event.outcome.decisionId, event.outcome);
        } else if (event.eventType === 'COMMITTEE_JUDGE_DECISION_RECORDED') {
          const { schemaVersion: _schemaVersion, recordedAt: _recordedAt, inputSha256: _inputSha256,
            snapshotSha256: _snapshotSha256, ...input } = event.decision;
          domain.recordCommitteeJudgeDecision(input as CommitteeJudgeDecisionSnapshotInput);
        } else if (event.eventType === 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED') {
          domain.recordCommitteeJudgeLabelAttempt(event.attempt.decisionId, event.attempt.reason, event.attempt.attemptedAt);
        } else if (event.eventType === 'COMMITTEE_JUDGE_OUTCOME_SKIPPED') {
          domain.skipCommitteeJudgeOutcome(event.skip.decisionId, event.skip.reason, event.skip.skippedAt);
        } else {
          domain.labelCommitteeJudgeOutcome(event.outcome.decisionId, event.outcome);
        }
      }
    } catch {
      throw new FirestorePredictionJournalError('Prediction journal semantic validation failed; calibration snapshot is blocked.', 409);
    }

    // Capture one evaluation cutoff for STOCK and OPTION so both walk-forward reports
    // represent the same temporal boundary as well as the same journal revision.
    const evaluationAsOf = now();
    const buildWalkForwardAssetReport = (assetClass: 'STOCK' | 'OPTION') => {
      const rows = records.filter(row => row.prediction.assetClass === assetClass && row.outcome.assetClass === assetClass);
      const timestamps = [...new Set(rows.map(row => row.prediction.createdAt).filter(timestamp => timestamp < evaluationAsOf))].sort((a, b) => a - b);
      if (timestamps.length < 5) {
        return {
          assetClass, available: false, reason: 'At least five distinct prediction timestamps are required to form three chronological test folds.',
          distinctTimestamps: timestamps.length, folds: [], aggregate: null,
        };
      }
      const boundaries = Array.from({ length: 5 }, (_, index) => timestamps[Math.floor(index * timestamps.length / 5)]);
      const endAt = Math.min(timestamps[timestamps.length - 1] + 1, evaluationAsOf);
      const foldSpecs: WalkForwardFold[] = [
        { foldId: 'WF-1', train: { startAt: boundaries[0], endAt: boundaries[1] }, calibration: { startAt: boundaries[1], endAt: boundaries[2] }, test: { startAt: boundaries[2], endAt: boundaries[3] }, evaluationAsOf },
        { foldId: 'WF-2', train: { startAt: boundaries[0], endAt: boundaries[2] }, calibration: { startAt: boundaries[2], endAt: boundaries[3] }, test: { startAt: boundaries[3], endAt: boundaries[4] }, evaluationAsOf },
        { foldId: 'WF-3', train: { startAt: boundaries[0], endAt: boundaries[3] }, calibration: { startAt: boundaries[3], endAt: boundaries[4] }, test: { startAt: boundaries[4], endAt }, evaluationAsOf },
      ];
      const folds = calculateWalkForwardCalibration(rows, assetClass, foldSpecs);
      const aggregate = summarizeWalkForwardCalibration(folds, minimumSampleSize);
      return { assetClass, available: true, reason: null, distinctTimestamps: timestamps.length, folds, aggregate };
    };

    return {
      integrity: { valid: true as const, headMatches: true as const, length: integrity.length, headHash: integrity.headHash },
      stock: calculateCohortCalibration(records, 'STOCK', minimumSampleSize),
      option: calculateCohortCalibration(records, 'OPTION', minimumSampleSize),
      minimumSampleSize,
      methodology: 'chronological-five-bin-expanding-window-v1',
      walkForward: {
        stock: buildWalkForwardAssetReport('STOCK'),
        option: buildWalkForwardAssetReport('OPTION'),
      },
    };
  }

  async function getCalibrationReport(ownerId: string, minimumSampleSize = 30) {
    const snapshot = await getCalibrationSnapshot(ownerId, minimumSampleSize);
    return { integrity: snapshot.integrity, stock: snapshot.stock, option: snapshot.option };
  }

  async function getWalkForwardCalibrationReport(ownerId: string, minimumSampleSize = 30) {
    const snapshot = await getCalibrationSnapshot(ownerId, minimumSampleSize);
    return {
      integrity: snapshot.integrity,
      minimumSampleSize: snapshot.minimumSampleSize,
      methodology: snapshot.methodology,
      stock: snapshot.walkForward.stock,
      option: snapshot.walkForward.option,
    };
  }

  return { append, recordPrediction, recordBotPrediction, recordBotDecision, labelOutcome, labelBotDecisionOutcome, recordCommitteeJudgeDecision, labelCommitteeJudgeOutcome, skipCommitteeJudgeDecisionOutcome, recordCommitteeJudgeLabelAttempt, getCommitteeJudgeOutcomeSkips, readEvents, verify, getPendingPredictions, getBotDecisions, getBotDecisionOutcomes, getPendingBotDecisionOutcomes, getCommitteeJudgeOutcomes, getPendingCommitteeJudgeOutcomes, getCalibrationReport, getWalkForwardCalibrationReport, getCalibrationSnapshot };

}
