import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { MarketDataService } from '../services/marketData.ts';
import { AlpacaApiError, type createAlpacaService } from '../services/alpaca.ts';
import {
  buildMultiAssetEvidencePack,
  type EvidenceSource,
  type OptionEvidenceInput,
  type StockEvidenceInput,
} from '../services/multiAssetEvidencePack.ts';
import { runMultiAgentCommittee, type CommitteeAgent } from '../services/multiAgentCommittee.ts';
import { runIndependentJudge, type IndependentJudge, type JudgeResult } from '../services/independentJudge.ts';
import type { GeminiRequestUsageRecord } from '../services/geminiRequestGovernor.ts';
import {
  createGeminiCommitteeAdapters,
  GEMINI_COMMITTEE_PROMPT_VERSION,
  GeminiCommitteeUnavailableError,
} from '../services/geminiCommitteeAdapter.ts';
import { selectClosedValidDailyCandles } from '../services/stockBotShadowStrategy.ts';
import { evaluateCandidate360Confluence } from '../../src/utils/confluenceScoringEngine.ts';
import { summarizeCboeOptionsChain } from '../../src/utils/cboeOptionsEngine.ts';
import { SP500_UNIVERSE } from '../../src/data/sp500Universe.ts';
import { buildCommitteeJudgeDecisionSnapshot } from '../services/committeeJudgeDecisionCapture.ts';
import { counterfactualPriceBasis, labelCommitteeJudgeCounterfactual } from '../services/committeeJudgeOutcomeLabeller.ts';
import { buildCommitteeReviewInput } from '../services/committeeReviewSnapshot.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import {
  CommitteeReviewJournalError,
  type CommitteeReviewJournal,
  type CommitteeReviewAssetClass,
} from '../services/committeeReviewJournal.ts';
import {
  createFirebaseIdTokenVerifier,
  FirebaseAuthUnavailableError,
} from '../services/firebaseAuth.ts';
import {
  FirestorePredictionJournalError,
  createFirestorePredictionJournal,
} from '../services/predictionJournalFirestore.ts';
import {
  COMMITTEE_JUDGE_ATTEMPT_POLICY,
  type CommitteeJudgeOutcomeSkipReason,
} from '../services/predictionJournal.ts';

const VALID_SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,14}$/;
const OCC_OPTION_REGEX = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parseOccSymbol(occSymbol: string): {
  occSymbol: string;
  underlyingSymbol: string;
  expirationDate: string;
  optionType: 'CALL' | 'PUT';
  strike: number;
} | null {
  const match = occSymbol.match(OCC_OPTION_REGEX);
  if (!match) return null;
  const [, underlyingSymbol, yymmdd, cpFlag, strikeMill] = match;
  const expirationDate = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
  if (!isValidIsoDate(expirationDate)) return null;
  const strike = Number(strikeMill) / 1000;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  return {
    occSymbol,
    underlyingSymbol,
    expirationDate,
    optionType: cpFlag === 'C' ? 'CALL' : 'PUT',
    strike,
  };
}

export type CommitteeAlpacaDependency = Pick<
  ReturnType<typeof createAlpacaService>,
  'getConfig' | 'getOptionContracts' | 'getOptionSnapshots'
>;

export interface CommitteeAdapters {
  model: string;
  promptVersion?: string;
  runAgent: CommitteeAgent;
  judge: IndependentJudge;
  getLastUpstreamError: () => Error | null;
  getUsageSnapshot?: () => GeminiRequestUsageRecord[];
}

type VerifyCommitteeToken = (token: string) => Promise<{ uid: string }>;
type CommitteeJournalAdapter = Pick<
  ReturnType<typeof createFirestorePredictionJournal>,
  'recordCommitteeJudgeDecision'
> & Partial<Pick<
  ReturnType<typeof createFirestorePredictionJournal>,
  'getPendingCommitteeJudgeOutcomes' | 'labelCommitteeJudgeOutcome' | 'skipCommitteeJudgeDecisionOutcome' |
  'getCommitteeJudgeOutcomeSkips' | 'recordCommitteeJudgeLabelAttempt'
>>;

/** A symbol that just failed is not retried for this long, across passes. */
const SYMBOL_BACKOFF_MS = 15 * 60_000;
const SYMBOL_BACKOFF_MAX_ENTRIES = 500;

type TerminalSkipOutcome = 'WRITTEN' | 'UNSUPPORTED' | 'FAILED';

/**
 * Records the terminal skip of a decision that can never be labeled. A journal
 * without the capability and a failed write are reported separately, so an
 * integrity rejection cannot be mistaken for a decision that simply stays
 * pending by design.
 */
async function recordTerminalCommitteeJudgeSkip(
  journal: CommitteeJournalAdapter,
  uid: string,
  decisionId: string,
  reason: CommitteeJudgeOutcomeSkipReason = 'PRICE_BASIS_MISMATCH',
): Promise<TerminalSkipOutcome> {
  const skip = journal.skipCommitteeJudgeDecisionOutcome;
  if (typeof skip !== 'function') return 'UNSUPPORTED';
  try {
    await skip.call(journal, uid, decisionId, reason);
    return 'WRITTEN';
  } catch {
    return 'FAILED';
  }
}

export interface CommitteeRouterOptions {
  marketData: MarketDataService;
  alpaca?: CommitteeAlpacaDependency;
  apiKeyOverride?: string;
  modelOverride?: string;
  adaptersFactoryOverride?: () => CommitteeAdapters;
  projectId?: string;
  verifyToken?: VerifyCommitteeToken;
  journal?: CommitteeJournalAdapter;
  reviewJournal?: Pick<CommitteeReviewJournal, 'recordCommitteeReview' | 'getCommitteeReviews'>;
  now?: () => number;
}

function extractOpraEntitlementReason(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (
    /opra agreement is not signed|not entitled.*opra|opra.*subscription|subscription.*opra/i.test(
      message,
    )
  ) {
    return message;
  }
  return null;
}

/** Parses a bounded non-negative integer from a query-string value. */
function parseQueryInteger(raw: unknown, fallback: number, max: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

/**
 * Reads the paging window shared by every Committee listing route. Writes the
 * 400 itself and returns null, so callers only need a single guard.
 */
function parsePagingQuery(req: Request, res: Response): { limit: number; offset: number } | null {
  const limit = parseQueryInteger(req.query.limit, 50, 100);
  const offset = parseQueryInteger(req.query.offset, 0, 100_000);
  if (limit === null || limit < 1 || offset === null) {
    res.status(400).json({ error: 'limit must be 1-100 and offset must be 0-100000.' });
    return null;
  }
  return { limit, offset };
}

type CommitteeAuthFailure = { status: number; error: string };

/**
 * Resolves the Firebase UID for a route that requires authentication. Each
 * failure carries the exact status and message the routes already returned, so
 * extracting it keeps their response contracts unchanged.
 */
async function authenticateCommitteeRequest(
  req: Request,
  verifyToken: VerifyCommitteeToken | undefined,
  ineligibleMessage: string,
): Promise<{ ok: true; uid: string } | { ok: false; failure: CommitteeAuthFailure }> {
  if (!verifyToken) {
    return { ok: false, failure: { status: 503, error: 'Firebase authentication is not configured.' } };
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(req.header('authorization') || '');
  if (!match) {
    return { ok: false, failure: { status: 401, error: 'Firebase authentication required.' } };
  }
  let uid: string;
  try {
    uid = (await verifyToken(match[1])).uid;
  } catch (error) {
    return {
      ok: false,
      failure: error instanceof FirebaseAuthUnavailableError
        ? { status: 503, error: 'Authentication service temporarily unavailable.' }
        : { status: 401, error: 'Invalid or expired Firebase ID token.' },
    };
  }
  if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    return { ok: false, failure: { status: 403, error: ineligibleMessage } };
  }
  return { ok: true, uid };
}

export function createCommitteeRouter(options: CommitteeRouterOptions): Router {
  const router = Router();
  const now = options.now ?? Date.now;
  const symbolBackoff = new Map<string, number>();
  const rememberSymbolFailure = (symbol: string) => {
    symbolBackoff.set(symbol, now() + SYMBOL_BACKOFF_MS);
    if (symbolBackoff.size <= SYMBOL_BACKOFF_MAX_ENTRIES) return;
    for (const [key, retryAt] of symbolBackoff) {
      if (retryAt <= now()) symbolBackoff.delete(key);
    }
    while (symbolBackoff.size > SYMBOL_BACKOFF_MAX_ENTRIES) {
      const oldest = symbolBackoff.keys().next().value;
      if (oldest === undefined) break;
      symbolBackoff.delete(oldest);
    }
  };
  const verifyToken = options.verifyToken ?? (options.projectId
    ? createFirebaseIdTokenVerifier({ projectId: options.projectId })
    : undefined);

  router.get('/api/research/committee/reviews', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    if (!options.reviewJournal || !options.verifyToken) {
      res.status(503).json({ error: 'Authenticated Committee review journal is not configured.' });
      return;
    }
    const auth = await authenticateCommitteeRequest(
      req,
      options.verifyToken,
      'Authenticated account is not eligible for Committee review data.',
    );
    if (!auth.ok) {
      res.status(auth.failure.status).json({ error: auth.failure.error });
      return;
    }
    const uid = auth.uid;

    const rawAssetClass = req.query.assetClass;
    if (rawAssetClass !== undefined && rawAssetClass !== 'STOCK' && rawAssetClass !== 'OPTION') {
      res.status(400).json({ error: 'assetClass must be STOCK or OPTION.' });
      return;
    }
    const rawSymbol = req.query.symbol;
    const symbol = rawSymbol === undefined ? undefined
      : typeof rawSymbol === 'string' ? rawSymbol.trim().toUpperCase() : '';
    if (symbol !== undefined && !VALID_SYMBOL_REGEX.test(symbol)) {
      res.status(400).json({ error: 'symbol must be a valid ticker symbol.' });
      return;
    }
    const paging = parsePagingQuery(req, res);
    if (!paging) return;
    const { limit, offset } = paging;

    try {
      const result = await options.reviewJournal.getCommitteeReviews(uid, {
        ...(rawAssetClass ? { assetClass: rawAssetClass as CommitteeReviewAssetClass } : {}),
        ...(symbol ? { symbol } : {}),
        limit,
        offset,
      });
      res.json({ ...result, readOnly: true, executionEligible: false });
    } catch (error) {
      if (error instanceof CommitteeReviewJournalError) {
        res.status(error.status).json({ error: error.message });
      } else {
        res.status(503).json({ error: 'Committee review history is temporarily unavailable.' });
      }
    }
  });

  router.post('/api/research/committee', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');

    let ownerId: string | null = null;
    const authorization = req.header('authorization') || '';
    if (authorization) {
      const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
      if (!match) {
        res.status(401).json({ error: 'Invalid Firebase bearer token.' });
        return;
      }
      if (!verifyToken) {
        res.status(503).json({ error: 'Firebase authentication is not configured for Committee journaling.' });
        return;
      }
      try {
        ownerId = (await verifyToken(match[1])).uid;
      } catch (error) {
        if (error instanceof FirebaseAuthUnavailableError) {
          res.status(503).json({ error: 'Authentication service temporarily unavailable.' });
        } else {
          res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
        }
        return;
      }
      if (!ownerId || !/^[A-Za-z0-9_-]{1,128}$/.test(ownerId)) {
        res.status(403).json({ error: 'Authenticated account is not eligible for Committee journal data.' });
        return;
      }
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const allowedKeys = ['symbol', 'direction', 'assetClass', 'occSymbol', 'feed'];
    if (!Object.keys(body).every((k) => allowedKeys.includes(k))) {
      res.status(400).json({ error: 'Unexpected fields in committee request body.' });
      return;
    }

    const assetClassRaw = body.assetClass === undefined ? 'STOCK' : String(body.assetClass).trim().toUpperCase();
    if (assetClassRaw !== 'STOCK' && assetClassRaw !== 'OPTION') {
      res.status(400).json({ error: 'assetClass must be STOCK or OPTION.' });
      return;
    }
    const assetClass = assetClassRaw as 'STOCK' | 'OPTION';

    let explicitFeed: 'opra' | 'indicative' | null = null;
    if (body.feed !== undefined) {
      const feedRaw = typeof body.feed === 'string' ? body.feed.trim().toLowerCase() : '';
      if (feedRaw !== 'opra' && feedRaw !== 'indicative') {
        res.status(400).json({ error: 'feed must be opra or indicative.' });
        return;
      }
      if (assetClass !== 'OPTION') {
        res.status(400).json({ error: 'feed is only valid when assetClass is OPTION.' });
        return;
      }
      explicitFeed = feedRaw as 'opra' | 'indicative';
    }

    const rawSymbolInput = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    const rawOccInput = typeof body.occSymbol === 'string' ? body.occSymbol.trim().toUpperCase() : '';

    let targetSymbol = rawSymbolInput;
    let parsedOcc: ReturnType<typeof parseOccSymbol> = null;

    if (assetClass === 'OPTION') {
      const candidateOcc = rawOccInput || rawSymbolInput;
      parsedOcc = parseOccSymbol(candidateOcc);
      if (!parsedOcc) {
        res.status(400).json({
          error: 'occSymbol (valid OCC contract symbol) is required for OPTION assetClass.',
        });
        return;
      }
      if (rawSymbolInput && rawSymbolInput !== parsedOcc.underlyingSymbol && rawSymbolInput !== parsedOcc.occSymbol) {
        res.status(400).json({
          error: `symbol (${rawSymbolInput}) does not match occSymbol underlying (${parsedOcc.underlyingSymbol}).`,
        });
        return;
      }
      targetSymbol = parsedOcc.underlyingSymbol;
    } else {
      if (rawOccInput) {
        res.status(400).json({ error: 'occSymbol is only valid when assetClass is OPTION.' });
        return;
      }
      if (!VALID_SYMBOL_REGEX.test(targetSymbol)) {
        res.status(400).json({ error: 'Invalid ticker symbol format.' });
        return;
      }
    }

    const directionRaw = body.direction === undefined ? 'BULLISH' : String(body.direction).trim().toUpperCase();
    if (directionRaw !== 'BULLISH' && directionRaw !== 'BEARISH') {
      res.status(400).json({ error: 'direction must be BULLISH or BEARISH.' });
      return;
    }
    const direction = directionRaw as 'BULLISH' | 'BEARISH';

    if (assetClass === 'OPTION') {
      const alpacaCfg = options.alpaca?.getConfig();
      if (!options.alpaca || !alpacaCfg?.configured || alpacaCfg.paperViolation) {
        res.status(503).json({
          error: 'Alpaca Paper credentials are required to verify OPTION evidence packs.',
          code: 'ALPACA_UNCONFIGURED',
        });
        return;
      }
    }

    let adapters: CommitteeAdapters;
    try {
      adapters = options.adaptersFactoryOverride
        ? options.adaptersFactoryOverride()
        : createGeminiCommitteeAdapters({
            apiKey: options.apiKeyOverride,
            model: options.modelOverride,
          });
    } catch (err) {
      if (err instanceof GeminiCommitteeUnavailableError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(503).json({
        error: err instanceof Error ? err.message : 'AI Investment Committee unavailable.',
        code: 'COMMITTEE_INIT_FAILED',
      });
      return;
    }

    try {
      const requestStartedMs = now();
      let fallbackFromOpra = false;
      let opraUnavailableReason: string | null = null;

      const fetchOptionSnapshotsForResearch = async () => {
        if (!(assetClass === 'OPTION' && parsedOcc)) return null;
        const primaryFeed = explicitFeed ?? 'opra';
        try {
          return await options.alpaca!.getOptionSnapshots({
            symbols: [parsedOcc.occSymbol],
            feed: primaryFeed,
          });
        } catch (err) {
          const entitlementReason =
            explicitFeed === null ? extractOpraEntitlementReason(err) : null;
          if (!entitlementReason) {
            throw err;
          }
          fallbackFromOpra = true;
          opraUnavailableReason = entitlementReason;
          return await options.alpaca!.getOptionSnapshots({
            symbols: [parsedOcc.occSymbol],
            feed: 'indicative',
          });
        }
      };

      const [rawCandles, marketHealth, secFactsReport, cboeChain, optionSnapshotsResp, optionContracts] = await Promise.all([
        options.marketData.fetchYahooData(targetSymbol, '1d', '6mo', 30),
        options.marketData.fetchMarketHealthReport(false).catch(() => null),
        assetClass === 'STOCK' ? options.marketData.fetchSECCompanyFacts(targetSymbol, requestStartedMs).catch(() => null) : Promise.resolve(null),
        assetClass === 'STOCK' ? options.marketData.fetchCboeRawChain(targetSymbol, false).catch(() => null) : Promise.resolve(null),
        fetchOptionSnapshotsForResearch(),
        assetClass === 'OPTION' && parsedOcc
          ? options.alpaca!.getOptionContracts({
              underlying: parsedOcc.underlyingSymbol,
              type: parsedOcc.optionType === 'CALL' ? 'call' : 'put',
              minDte: 1,
              maxDte: 365,
              minStrike: Number((parsedOcc.strike - 0.01).toFixed(2)),
              maxStrike: Number((parsedOcc.strike + 0.01).toFixed(2)),
              limit: 100,
            }).catch(() => [])
          : Promise.resolve([]),
      ]);
      const dataRetrievedMs = Math.max(requestStartedMs, now());

      const closedCandles = selectClosedValidDailyCandles(rawCandles, dataRetrievedMs);
      const validCandles =
        closedCandles.length >= 30
          ? closedCandles
          : (Array.isArray(rawCandles) ? rawCandles : []).filter(
              (c) =>
                c &&
                Number.isFinite(Number(c.timestamp)) &&
                Number(c.timestamp) > 0 &&
                Number.isFinite(Number(c.close)) &&
                Number(c.close) > 0 &&
                Number.isFinite(Number(c.open)) &&
                Number.isFinite(Number(c.high)) &&
                Number.isFinite(Number(c.low)),
            );

      if (validCandles.length < 30) {
        res.status(422).json({
          error: `Date OHLCV insuficiente pentru ${targetSymbol} (${validCandles.length} bare valide; minim 30 necesare).`,
          code: 'INSUFFICIENT_MARKET_DATA',
        });
        return;
      }

      const lastCandle = validCandles[validCandles.length - 1];
      const spotPrice = Number(lastCandle.close);
      const cboeSummary =
        cboeChain && Array.isArray(cboeChain.rawOptions) && cboeChain.rawOptions.length > 0
          ? summarizeCboeOptionsChain({
              symbol: targetSymbol,
              underlyingPrice: cboeChain.currentPrice ?? spotPrice,
              rawOptions: cboeChain.rawOptions,
              maxExpirations: 3,
              targetStrikeCount: 5,
            })
          : null;

      const confluence = evaluateCandidate360Confluence(targetSymbol, validCandles, direction, {
        cboeSummary,
      });

      if (assetClass === 'STOCK' && !confluence) {
        res.status(422).json({
          error: `Evaluarea Confluence 360° nu a putut fi calculată pentru ${targetSymbol}.`,
          code: 'CONFLUENCE_EVALUATION_FAILED',
        });
        return;
      }

      const allowNewEntries = marketHealth?.current ? Boolean(marketHealth.current.allowNewEntries) : true;
      let riskStatus: 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID' = !marketHealth?.current
        ? 'CAUTION'
        : !allowNewEntries || marketHealth.current.safetyStatus === 'CRASH_DEFENSE'
          ? 'HALTED'
          : marketHealth.current.safetyStatus === 'CAUTIOUS'
            ? 'CAUTION'
            : 'OK';

      const riskReasons = marketHealth?.current?.reasons?.length
        ? [...marketHealth.current.reasons]
        : [`Public ${assetClass} research snapshot (no broker execution authority).`];

      let asOfMs = dataRetrievedMs;
      let generatedAtMs = Math.max(asOfMs, now());

      const sources: EvidenceSource[] = [
        {
          kind: 'MARKET_OHLCV',
          provider: 'Yahoo Finance v8 (1D)',
          retrievedAt: dataRetrievedMs,
          uri: `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(targetSymbol)}`,
          sha256: sha256Hex(validCandles),
        },
      ];

      if (confluence) {
        sources.push({
          kind: 'QUANT_CONFLUENCE_360_ML4T',
          provider: 'Confluence 360° + ML4T 1D Causal Engine',
          retrievedAt: dataRetrievedMs,
          sha256: sha256Hex({
            overallScore: confluence.overallScore,
            overallGrade: confluence.overallGrade,
            ml4tProfile: confluence.ml4tProfile,
          }),
        });
      }

      if (marketHealth?.current) {
        sources.push({
          kind: 'MACRO_REGIME',
          provider: 'Market Health Engine (SPY / VIX / Breadth)',
          retrievedAt: dataRetrievedMs,
          sha256: sha256Hex(marketHealth.current),
        });
      }

      let packResult: ReturnType<typeof buildMultiAssetEvidencePack>;
      let optionFeedUsed: 'opra' | 'indicative' | null = null;

      if (assetClass === 'OPTION' && parsedOcc) {
        const snap = optionSnapshotsResp?.snapshots.find((s) => s.symbol === parsedOcc!.occSymbol);
        if (!snap || snap.quoteStatus === 'MISSING') {
          res.status(422).json({
            error: `Snapshot-ul OPRA/Indicative nu este disponibil pentru contractul ${parsedOcc.occSymbol}.`,
            code: 'OPTION_SNAPSHOT_UNAVAILABLE',
          });
          return;
        }
        optionFeedUsed = snap.feed;
        if (snap.feed === 'indicative') {
          if (riskStatus === 'OK') {
            riskStatus = 'CAUTION';
          }
          if (!riskReasons.includes('OPTION_INDICATIVE_FEED_ONLY_NO_OPRA_ENTITLEMENT')) {
            riskReasons.push('OPTION_INDICATIVE_FEED_ONLY_NO_OPRA_ENTITLEMENT');
          }
        }
        const quoteAtMs = snap.quoteTimestamp ? Date.parse(snap.quoteTimestamp) : NaN;
        if (
          !Number.isFinite(quoteAtMs) ||
          quoteAtMs > dataRetrievedMs + 5_000 ||
          snap.bidPrice === null ||
          snap.askPrice === null ||
          snap.delta === null ||
          snap.gamma === null ||
          snap.theta === null ||
          snap.vega === null ||
          snap.impliedVolatility === null
        ) {
          res.status(422).json({
            error: `Datele de cotație sau Greeks Options sunt incomplete pentru ${parsedOcc.occSymbol}.`,
            code: 'OPTION_QUOTE_INCOMPLETE',
          });
          return;
        }
        asOfMs = Math.max(dataRetrievedMs, quoteAtMs);
        generatedAtMs = Math.max(asOfMs, now());

        const matchedContract = optionContracts.find((c) => c.symbol === parsedOcc!.occSymbol);
        const openInterest = matchedContract?.open_interest !== null && matchedContract?.open_interest !== undefined
          ? Math.max(0, matchedContract.open_interest)
          : 0;

        sources.push({
          kind: 'OPTIONS_OPRA_SNAPSHOT',
          provider: `Alpaca Options Data (${snap.feed})`,
          retrievedAt: dataRetrievedMs,
          sha256: sha256Hex(snap),
        });
        if (matchedContract) {
          sources.push({
            kind: 'OPTION_CONTRACT_METADATA',
            provider: 'Alpaca Options Contracts API',
            retrievedAt: dataRetrievedMs,
            sha256: sha256Hex(matchedContract),
          });
        }

        const optionEvidence: OptionEvidenceInput = {
          contract: {
            occSymbol: parsedOcc.occSymbol,
            underlyingSymbol: parsedOcc.underlyingSymbol,
            optionType: parsedOcc.optionType,
            expirationDate: parsedOcc.expirationDate,
            strike: parsedOcc.strike,
            multiplier: 100,
          },
          quote: {
            bid: snap.bidPrice,
            ask: snap.askPrice,
            bidSize: snap.bidSize,
            askSize: snap.askSize,
            ...(snap.tradePrice !== null ? { last: snap.tradePrice } : {}),
            volume: snap.tradeSize,
            openInterest,
            impliedVolatility: snap.impliedVolatility,
            greeks: {
              delta: snap.delta,
              gamma: snap.gamma,
              theta: snap.theta,
              vega: snap.vega,
            },
            quoteAt: quoteAtMs,
            underlyingPrice: spotPrice,
          },
          market: {
            provider: `Alpaca Options Data (${snap.feed})`,
            retrievedAt: dataRetrievedMs,
            payloadSha256: sha256Hex(snap),
          },
        };

        packResult = buildMultiAssetEvidencePack({
          assetClass: 'OPTION',
          symbol: parsedOcc.underlyingSymbol,
          generatedAt: generatedAtMs,
          asOf: asOfMs,
          sources,
          risk: {
            evaluatedAt: dataRetrievedMs,
            allowNewEntries,
            status: riskStatus,
            reasons: riskReasons,
            policyVersion: 'OPTION_OPRA_RESEARCH_V1',
          },
          option: optionEvidence,
        });
      } else {
        const asOfDate = new Date(asOfMs).toISOString().slice(0, 10);
        if (cboeSummary?.chainAvailable) {
          sources.push({
            kind: 'OPTIONS_FLOW',
            provider: cboeChain?.sourceProvider === 'yahoo_options' ? 'Yahoo Options Chain' : 'CBOE Delayed Quotes',
            retrievedAt: dataRetrievedMs,
            sha256: sha256Hex({
              putCallRatio: cboeSummary.putCallRatio,
              totalGexMillions: cboeSummary.totalGexMillions,
            }),
          });
        }

        let fundamentals: StockEvidenceInput['fundamentals'] | undefined;
        if (secFactsReport) {
          const asOfTimestamp = secFactsReport.asOfTimestamp;
          const sourceUri = secFactsReport.facts[0]?.sourceUri;
          fundamentals = {
            asOfDate: new Date(asOfTimestamp).toISOString().slice(0, 10),
            asOfTimestamp,
            retrievedAt: Date.parse(secFactsReport.retrievedAt),
            cik: secFactsReport.cik,
            entityName: secFactsReport.entityName,
            status: secFactsReport.status,
            missingMetrics: secFactsReport.missingMetrics,
            facts: secFactsReport.facts.map((fact) => ({
              metric: fact.metric,
              value: fact.value,
              unit: fact.unit,
              periodEnd: fact.periodEnd,
              ...(fact.periodStart ? { periodStart: fact.periodStart } : {}),
              periodType: fact.periodType,
              filingDate: fact.filingDate,
              ...(fact.acceptedAt ? { acceptedAt: fact.acceptedAt } : {}),
              form: fact.form,
              accession: fact.accession,
              taxonomy: fact.taxonomy,
              tag: fact.tag,
              ...(fact.frame ? { frame: fact.frame } : {}),
              sourceUri: fact.sourceUri,
            })),
          };
          const acceptedAtMs = secFactsReport.latestAcceptedAt
            ? Date.parse(secFactsReport.latestAcceptedAt)
            : undefined;
          sources.push({
            kind: 'SEC_XBRL_COMPANY_FACTS',
            provider: 'SEC EDGAR Company Facts (standard us-gaap)',
            retrievedAt: Date.parse(secFactsReport.retrievedAt),
            ...(acceptedAtMs !== undefined ? { publishedAt: acceptedAtMs } : {}),
            ...(sourceUri ? { uri: sourceUri } : {}),
            sha256: sha256Hex(secFactsReport),
          });
        }

        const spMeta = SP500_UNIVERSE.find((item) => item.symbol === targetSymbol);
        const stockEvidence: StockEvidenceInput = {
          symbol: targetSymbol,
          market: {
            provider: 'Yahoo Finance v8 (1D)',
            retrievedAt: dataRetrievedMs,
            timeframe: '1d',
            candles: validCandles.map((c) => ({
              timestamp: Number(c.timestamp),
              dateStr: c.dateStr ?? new Date(Number(c.timestamp)).toISOString().slice(0, 10),
              open: Number(c.open),
              high: Number(c.high),
              low: Number(c.low),
              close: Number(c.close),
              volume: Number(c.volume || 0),
            })),
            payloadSha256: sha256Hex(validCandles),
          },
          technical: {
            sector: spMeta?.sector ?? confluence!.sector,
            direction,
            closedDailyBarsOnly: closedCandles.length >= 30,
            confluence360: {
              overallScore: confluence!.overallScore,
              overallGrade: confluence!.overallGrade,
              confidenceTier: confluence!.confidenceTier,
              angles: confluence!.angles,
              executionPlan: confluence!.executionPlan,
            },
            ml4tProfile: confluence!.ml4tProfile ?? null,
            marketHealth: marketHealth?.current ?? null,
          },
          ...(fundamentals ? { fundamentals } : {}),
        };

        packResult = buildMultiAssetEvidencePack({
          assetClass: 'STOCK',
          symbol: targetSymbol,
          generatedAt: generatedAtMs,
          asOf: asOfMs,
          sources,
          risk: {
            evaluatedAt: dataRetrievedMs,
            allowNewEntries,
            status: riskStatus,
            reasons: riskReasons,
            policyVersion: 'CONFLUENCE_360_ML4T_RESEARCH_V1',
          },
          stock: stockEvidence,
        });
      }

      if (!packResult.ok) {
        res.status(422).json({
          error: `Evidence Pack validation failed: ${packResult.reason}`,
          code: 'EVIDENCE_PACK_INVALID',
        });
        return;
      }

      const committee = await runMultiAgentCommittee(packResult.pack, adapters.runAgent, {
        now: () => Math.max(generatedAtMs, now()),
        model: adapters.model,
        promptVersion: adapters.promptVersion ?? GEMINI_COMMITTEE_PROMPT_VERSION,
      });

      const persistReview = async (judgeResult: JudgeResult | null) => {
        const uid = ownerId;
        let status: 'JOURNALED' | 'NOT_JOURNALED' | 'FAILED' = 'NOT_JOURNALED';
        let reviewId: string | null = null;
        let reason: string | null = !uid
          ? 'FIREBASE_AUTH_REQUIRED'
          : !options.reviewJournal
            ? 'FIRESTORE_REVIEW_JOURNAL_NOT_CONFIGURED'
            : null;
        let replayed = false;
        if (uid && options.reviewJournal) {
          try {
            const reviewInput = buildCommitteeReviewInput({
              ownerId: uid,
              pack: packResult.pack,
              committee,
              judge: judgeResult,
              capturedAt: now(),
            });
            const saved = await options.reviewJournal.recordCommitteeReview(uid, reviewInput);
            status = 'JOURNALED';
            reviewId = saved.event.review.reviewId;
            replayed = saved.replayed;
            reason = null;
          } catch (error) {
            status = 'FAILED';
            reason = error instanceof CommitteeReviewJournalError
              ? `COMMITTEE_JOURNAL_${error.status}`
              : 'COMMITTEE_JOURNAL_UNAVAILABLE';
          }
        }
        return { status, reviewId, reason, replayed };
      };

      const upstreamError = adapters.getLastUpstreamError();
      if (committee.assessments.length === 0 && upstreamError) {
        const statusCode = upstreamError instanceof GeminiCommitteeUnavailableError
          ? upstreamError.statusCode
          : 502;
        res.status(statusCode).json({
          error: `Gemini AI Committee upstream failure: ${upstreamError.message}`,
          code: upstreamError instanceof GeminiCommitteeUnavailableError
            ? upstreamError.code
            : 'GEMINI_UPSTREAM_ERROR',
          aiRequestUsage: adapters.getUsageSnapshot?.() ?? [],
          executionEligible: false,
          journal: await persistReview(null),
        });
        return;
      }

      let judge: JudgeResult | null = null;
      if (committee.decision === 'ADVANCE_TO_JUDGE') {
        judge = await runIndependentJudge(packResult.pack, committee, adapters.judge, {
          now: () => Math.max(committee.generatedAt, now()),
        });
      }

      let journalCapture: {
        status: 'PERSISTED' | 'NOT_REQUESTED';
        decisionId?: string;
        candidateId?: string;
        outcomeContextAvailable: boolean;
        counterfactualOnly: true;
      } = {
        status: 'NOT_REQUESTED',
        outcomeContextAvailable: false,
        counterfactualOnly: true,
      };
      if (ownerId && options.journal) {
        try {
          const decisionInput = buildCommitteeJudgeDecisionSnapshot({
            pack: packResult.pack,
            committee,
            judge,
            direction,
            model: committee.model || adapters.model,
            promptVersion: committee.promptVersion || adapters.promptVersion || GEMINI_COMMITTEE_PROMPT_VERSION,
            now,
          });
          const persisted = await options.journal.recordCommitteeJudgeDecision(ownerId, decisionInput);
          if (persisted.event.eventType !== 'COMMITTEE_JUDGE_DECISION_RECORDED') {
            throw new Error('Invalid Committee/Judge journal event type.');
          }
          journalCapture = {
            status: 'PERSISTED',
            decisionId: persisted.event.decision.decisionId,
            candidateId: persisted.event.decision.candidateId,
            outcomeContextAvailable: Boolean(persisted.event.decision.outcomeContext),
            counterfactualOnly: true,
          };
        } catch (error) {
          const status = error instanceof FirestorePredictionJournalError && error.status === 409
            ? 409
            : 503;
          res.status(status).json({
            error: 'Committee/Judge result could not be safely persisted to the authenticated research journal.',
            code: 'COMMITTEE_JOURNAL_PERSISTENCE_FAILED',
            executionEligible: false,
          });
          return;
        }
      }

      const journal = await persistReview(judge);
      res.status(200).json({
        symbol: targetSymbol,
        assetClass,
        ...(parsedOcc ? { occSymbol: parsedOcc.occSymbol } : {}),
        ...(optionFeedUsed ? { feed: optionFeedUsed, fallbackFromOpra } : {}),
        ...(opraUnavailableReason ? { opraUnavailableReason } : {}),
        direction,
        model: committee.model,
        promptVersion: committee.promptVersion,
        limitations: committee.limitations,
        executionEligible: false,
        evidencePack: {
          packId: packResult.pack.packId,
          canonicalSha256: packResult.pack.canonicalSha256,
          asOf: packResult.pack.asOf,
          generatedAt: packResult.pack.generatedAt,
          sourcesCount: packResult.pack.sources.length,
          sources: packResult.pack.sources,
          risk: packResult.pack.risk,
        },
        fundamentalsSummary: assetClass === 'STOCK' && secFactsReport
          ? {
              status: secFactsReport.status,
              available: secFactsReport.available,
              factCount: secFactsReport.facts.length,
              missingMetrics: secFactsReport.missingMetrics,
              asOf: secFactsReport.asOf,
              errorCode: secFactsReport.errorCode ?? null,
            }
          : null,
        confluenceSummary: confluence
          ? {
              overallScore: confluence.overallScore,
              overallGrade: confluence.overallGrade,
              confidenceTier: confluence.confidenceTier,
              ml4tScore: confluence.ml4tProfile?.ml4tScore ?? null,
              ml4tAlignedCount: confluence.ml4tProfile?.alignedCount ?? null,
              ml4tTotalEvaluated: confluence.ml4tProfile?.totalEvaluated ?? null,
              ml4tEdgeDeltaPts: confluence.ml4tProfile?.edgeDeltaPts ?? null,
            }
          : null,
        committee,
        judge,
        journalCapture,
        journal,
        aiRequestUsage: adapters.getUsageSnapshot?.() ?? [],
      });
    } catch (err) {
      if (err instanceof AlpacaApiError) {
        res.status(err.status === 503 ? 503 : 502).json({
          error: `Alpaca OPRA / Options Data upstream error: ${err.message}`,
          code: 'ALPACA_UPSTREAM_ERROR',
        });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Internal AI Investment Committee error.',
        code: 'COMMITTEE_INTERNAL_ERROR',
      });
    }
  });

  router.get('/api/research/committee/decisions/outcome-skips', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    const journal = options.journal;
    if (!journal || typeof journal.getCommitteeJudgeOutcomeSkips !== 'function') {
      res.status(503).json({ error: 'Committee/Judge decision skip listing is not configured.' });
      return;
    }
    const auth = await authenticateCommitteeRequest(
      req,
      verifyToken,
      'Authenticated account is not eligible for Committee/Judge counterfactual outcomes.',
    );
    if (!auth.ok) {
      res.status(auth.failure.status).json({ error: auth.failure.error });
      return;
    }
    const uid = auth.uid;
    const paging = parsePagingQuery(req, res);
    if (!paging) return;
    const { limit, offset } = paging;
    try {
      const skips = await journal.getCommitteeJudgeOutcomeSkips(uid, { limit, offset });
      res.status(200).json({
        ...skips,
        readOnly: true,
        counterfactualOnly: true,
        brokerSideEffects: false,
        syntheticFillsCreated: false,
      });
    } catch (error) {
      if (error instanceof FirestorePredictionJournalError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      res.status(503).json({ error: 'Committee/Judge decision skips are temporarily unavailable.' });
    }
  });

  router.post('/api/research/committee/decisions/outcomes/label-matured', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    const journal = options.journal;
    if (!journal || typeof journal.getPendingCommitteeJudgeOutcomes !== 'function' ||
        typeof journal.labelCommitteeJudgeOutcome !== 'function') {
      res.status(503).json({ error: 'Committee/Judge counterfactual outcome journal is not configured.' });
      return;
    }
    const auth = await authenticateCommitteeRequest(
      req,
      verifyToken,
      'Authenticated account is not eligible for Committee/Judge counterfactual outcomes.',
    );
    if (!auth.ok) {
      res.status(auth.failure.status).json({ error: auth.failure.error });
      return;
    }
    const uid = auth.uid;

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    if (!Object.keys(body).every((key) => key === 'limit' || key === 'offset')) {
      res.status(400).json({ error: 'Only limit and offset fields are accepted.' });
      return;
    }
    const resultLimit = body.limit === undefined ? 25 : body.limit;
    const pageOffset = body.offset === undefined ? 0 : body.offset;
    if (typeof resultLimit !== 'number' || !Number.isSafeInteger(resultLimit) ||
        resultLimit < 1 || resultLimit > 25) {
      res.status(400).json({ error: 'limit must be an integer from 1 to 25.' });
      return;
    }
    if (typeof pageOffset !== 'number' || !Number.isSafeInteger(pageOffset) ||
        pageOffset < 0 || pageOffset > 100_000) {
      res.status(400).json({ error: 'offset must be an integer from 0 to 100000.' });
      return;
    }

    try {
      // Read a bounded oldest-first window once before writing: already labeled
      // decisions are excluded by the journal, so a single pass makes progress.
      // `offset` only exists so an operator can skip a window of permanently
      // unlabelable rows (for example a delisted symbol without Yahoo history).
      const pending = await journal.getPendingCommitteeJudgeOutcomes(uid, { limit: 100, offset: pageOffset });
      const candlesBySymbol = new Map<string, Candle[]>();
      const labeled: Array<{ decisionId: string; symbol: string; outcome: unknown; replayed: boolean }> = [];
      const errors: Array<{ decisionId: string; symbol: string; code: string; terminal?: boolean }> = [];
      let stillOpen = 0;
      let unavailable = 0;
      let skipped = 0;
      let skipFailures = 0;
      let attemptFailures = 0;
      let scanned = 0;
      const unavailableCandidates: Array<{
        decisionId: string;
        errorIndex: number;
        count: number;
        lastAttemptedAt: number;
      }> = [];
      let anySymbolSucceeded = false;

      for (const decision of pending.decisions) {
        if (labeled.length >= resultLimit) break;
        scanned++;
        if (decision.assetClass !== 'STOCK') {
          // The Firestore journal already excludes non-STOCK rows; this guard
          // keeps a non-conforming journal from turning an OPTION into permanent
          // stillOpen, which would also hold the pending window forever.
          errors.push({ decisionId: decision.decisionId, symbol: decision.symbol, code: 'UNSUPPORTED_ASSET_CLASS' });
          continue;
        }
        let fetchedThisPass = false;
        let candles = candlesBySymbol.get(decision.symbol);
        if (!candles) {
          if ((symbolBackoff.get(decision.symbol) ?? 0) > now()) {
            // This symbol failed recently: report it without another request and
            // without spending an attempt on a lookup known to be failing.
            candles = [];
            candlesBySymbol.set(decision.symbol, candles);
          } else {
            fetchedThisPass = true;
            try {
              candles = await options.marketData.fetchYahooData(decision.symbol, '1d', '1y', 60);
            } catch {
              candles = [];
            }
            candlesBySymbol.set(decision.symbol, candles);
            if (Array.isArray(candles) && candles.length > 0) anySymbolSucceeded = true;
            else rememberSymbolFailure(decision.symbol);
          }
        }
        if (!Array.isArray(candles) || candles.length === 0) {
          errors.push({ decisionId: decision.decisionId, symbol: decision.symbol, code: 'HISTORICAL_DATA_UNAVAILABLE' });
          const errorIndex = errors.length - 1;
          unavailable++;
          if (fetchedThisPass) {
            const previous = pending.attempts?.[decision.decisionId];
            unavailableCandidates.push({
              decisionId: decision.decisionId,
              errorIndex,
              count: previous?.count ?? 0,
              lastAttemptedAt: previous?.lastAttemptedAt ?? 0,
            });
          }
          continue;
        }
        if (counterfactualPriceBasis({ decision, candles }) === 'MISMATCH') {
          // The barriers come from the decision snapshot; if the daily series is
          // on another price basis (a split, a relisting, a different symbol) any
          // exit it produces would be fabricated, so refuse to label. The cause
          // is permanent, so the refusal is recorded as terminal: otherwise the
          // decision would hold the oldest-first pending window on every pass.
          const terminalSkip = await recordTerminalCommitteeJudgeSkip(journal, uid, decision.decisionId);
          if (terminalSkip === 'WRITTEN') skipped++;
          if (terminalSkip === 'FAILED') skipFailures++;
          errors.push({
            decisionId: decision.decisionId,
            symbol: decision.symbol,
            code: 'PRICE_BASIS_MISMATCH',
            terminal: terminalSkip === 'WRITTEN',
          });
          continue;
        }
        const outcome = labelCommitteeJudgeCounterfactual({ decision, candles, observedAt: now() });
        if (!outcome) {
          stillOpen++;
          continue;
        }
        try {
          const saved = await journal.labelCommitteeJudgeOutcome(uid, decision.decisionId, outcome);
          if (saved.event.eventType !== 'COMMITTEE_JUDGE_OUTCOME_RECORDED') {
            throw new Error('Invalid Committee/Judge counterfactual outcome event type.');
          }
          labeled.push({
            decisionId: decision.decisionId,
            symbol: decision.symbol,
            outcome: saved.event.outcome,
            replayed: saved.replayed,
          });
        } catch (error) {
          errors.push({
            decisionId: decision.decisionId,
            symbol: decision.symbol,
            code: error instanceof FirestorePredictionJournalError
              ? `JOURNAL_${error.status}`
              : 'OUTCOME_PERSISTENCE_FAILED',
          });
        }
      }

      // Attempts are counted only when the provider answered for at least one
      // symbol: an outage must not terminalize decisions that are still
      // labelable. Tries are spaced by the retry policy, and the last one becomes
      // a terminal skip so a symbol that never resolves cannot hold the window.
      if (anySymbolSucceeded) {
        for (const candidate of unavailableCandidates) {
          if (now() - candidate.lastAttemptedAt < COMMITTEE_JUDGE_ATTEMPT_POLICY.retryBackoffMs) continue;
          if (candidate.count + 1 >= COMMITTEE_JUDGE_ATTEMPT_POLICY.maxAttempts) {
            const terminalSkip = await recordTerminalCommitteeJudgeSkip(
              journal,
              uid,
              candidate.decisionId,
              'MARKET_DATA_UNAVAILABLE',
            );
            if (terminalSkip === 'WRITTEN') {
              skipped++;
              errors[candidate.errorIndex].terminal = true;
            }
            if (terminalSkip === 'FAILED') skipFailures++;
            continue;
          }
          const recordAttempt = journal.recordCommitteeJudgeLabelAttempt;
          if (typeof recordAttempt !== 'function') continue;
          try {
            await recordAttempt.call(journal, uid, candidate.decisionId, 'HISTORICAL_DATA_UNAVAILABLE');
          } catch {
            attemptFailures++;
          }
        }
      }

      res.status(200).json({
        readOnly: true,
        counterfactualOnly: true,
        brokerSideEffects: false,
        syntheticFillsCreated: false,
        journalIntegrity: pending.integrity,
        pendingTotal: pending.total,
        scanned,
        hasMore: pending.hasMore,
        pageOffset: pending.offset,
        // Labeled and terminal-skipped decisions both leave the pending list, so
        // advancing by a full window would skip the rows that shifted left. Keep
        // the caller offset while this pass resolved anything; only skip ahead
        // when it resolved nothing. With nothing left there is no next page, so
        // the client stops here instead of spending an empty call.
        nextOffset: !pending.hasMore
          ? null
          : labeled.length > 0 || skipped > 0 ? pending.offset : pending.offset + pending.limit,
        labeled: labeled.length,
        stillOpen,
        unavailable,
        skipped,
        // A non-zero value means the refusal could not be made terminal and the
        // decision will keep occupying the pending window.
        skipFailures,
        attemptFailures,
        labeledDecisions: labeled,
        errors,
        dataProvider: 'YAHOO_FINANCE_DAILY',
        outcomePolicy: 'X1_fixed_v1',
        optionOutcomes: {
          status: 'NOT_COMPUTED',
          reason: 'OCC lifecycle or reconciled broker-fill evidence is required; underlying-price substitution is prohibited.',
        },
      });
    } catch (error) {
      if (error instanceof FirestorePredictionJournalError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      res.status(503).json({ error: 'Committee/Judge counterfactual outcome labeling is temporarily unavailable.' });
    }
  });

  return router;
}
