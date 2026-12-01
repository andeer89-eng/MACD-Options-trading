import { randomUUID } from 'node:crypto';
import {
  buildGeminiCommitteeResponseCacheKey,
  digestGeminiRequest,
  GEMINI_COMMITTEE_RESPONSE_CACHE,
  GeminiCommitteeResponseCache,
  type GeminiCommitteeResponseCacheStats,
} from './geminiCommitteeResponseCache.ts';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  GEMINI_COMMITTEE_REQUEST_GOVERNOR,
  GeminiRequestGovernor,
  GeminiRequestGovernorError,
  type GeminiRequestUsageRecord,
} from './geminiRequestGovernor.ts';
import type { MultiAssetEvidencePack, OptionEvidenceInput, StockEvidenceInput } from './multiAssetEvidencePack.ts';
import { COMMITTEE_PROMPT_VERSION, type CommitteeAgent, type CommitteeRole } from './multiAgentCommittee.ts';
import type { IndependentJudge } from './independentJudge.ts';

export const DEFAULT_COMMITTEE_GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_COMMITTEE_PROMPT_VERSION = COMMITTEE_PROMPT_VERSION;

export class GeminiCommitteeUnavailableError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 503, code = 'GEMINI_UNAVAILABLE') {
    super(message);
    this.name = 'GeminiCommitteeUnavailableError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface GenAiGenerateContentClient {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: Record<string, unknown>;
    }): Promise<{
      text?: string;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    }>;
  };
}

export interface GeminiCommitteeAdapterOptions {
  apiKey?: string;
  model?: string;
  clientOverride?: GenAiGenerateContentClient;
  requestGovernor?: GeminiRequestGovernor;
  /** null disables caching; undefined uses the shared bounded process-local cache. */
  responseCache?: GeminiCommitteeResponseCache | null;
  stockResponseCacheTtlMs?: number;
  optionResponseCacheTtlMs?: number;
  totalTimeoutMs?: number;
  now?: () => number;
}

const ROLE_DIRECTIVES: Record<CommitteeRole, string> = {
  STRATEGIST:
    'You are the Lead Investment Strategist. Synthesize primary multi-angle directional thesis, horizon, key catalysts, and explicit thesis-invalidation triggers. Research only — never construct orders.',
  BULL:
    'You are the Bullish Advocate. Present the strongest evidence-backed case for upside continuation, referencing exact metrics, technical setups, ML4T 1D causal factors, and catalysts from the evidence pack.',
  BEAR:
    'You are the Bearish Challenger. Hunt for disconfirming evidence, macro headwinds, fragility, divergence/mean-reversion risks, stale or missing fundamentals, and downside invalidation.',
  RISK:
    'You are the Independent Risk Controller. Evaluate portfolio risk budget, volatility/ATR, drawdown constraints, liquidity, and data freshness. Output riskControls with vetoNewRisk, maxRiskMultiplier (0..1), and crisp reasons. Never weaken deterministic risk controls.',
};

function summarizeEvidencePackForPrompt(pack: MultiAssetEvidencePack): Record<string, unknown> {
  const indexedSources = pack.sources.map((s, idx) => ({
    ref: `source:${idx}`,
    kind: s.kind,
    provider: s.provider,
    retrievedAt: new Date(s.retrievedAt).toISOString(),
    uri: s.uri ?? null,
  }));

  if (pack.assetClass === 'OPTION') {
    const opt = pack.evidence as OptionEvidenceInput;
    const mid = (opt.quote.bid + opt.quote.ask) / 2;
    const bidAskSpreadPct = mid > 0 ? Number((((opt.quote.ask - opt.quote.bid) / mid) * 100).toFixed(4)) : null;
    return {
      packId: pack.packId,
      canonicalSha256: pack.canonicalSha256,
      assetClass: pack.assetClass,
      symbol: pack.symbol,
      asOf: new Date(pack.asOf).toISOString(),
      risk: pack.risk,
      indexedSources,
      contract: opt.contract,
      quote: {
        ...opt.quote,
        quoteAtIso: new Date(opt.quote.quoteAt).toISOString(),
        bidAskSpreadPct,
      },
      market: {
        provider: opt.market.provider,
        retrievedAt: new Date(opt.market.retrievedAt).toISOString(),
        payloadSha256: opt.market.payloadSha256,
      },
    };
  }

  const stock = pack.evidence as StockEvidenceInput;
  const candles = stock.market.candles || [];
  const recentCandles = candles.slice(-20);
  const firstBar = candles[0];
  const lastBar = candles[candles.length - 1];
  return {
    packId: pack.packId,
    canonicalSha256: pack.canonicalSha256,
    assetClass: pack.assetClass,
    symbol: pack.symbol,
    asOf: new Date(pack.asOf).toISOString(),
    risk: pack.risk,
    indexedSources,
    marketSummary: {
      provider: stock.market.provider,
      timeframe: stock.market.timeframe,
      totalBars: candles.length,
      firstDate: firstBar?.dateStr ?? null,
      lastDate: lastBar?.dateStr ?? null,
      lastClose: lastBar?.close ?? null,
      recent20Bars: recentCandles,
    },
    technicalAndMl4t: stock.technical ?? null,
    fundamentals: stock.fundamentals ?? null,
  };
}

function buildRoleSchema(role: CommitteeRole) {
  const baseProperties: Record<string, unknown> = {
    summary: { type: Type.STRING, description: 'Concise evidence-grounded thesis (max 4 sentences).' },
    stance: { type: Type.STRING, enum: ['BULLISH', 'BEARISH', 'NEUTRAL'] },
    confidence: { type: Type.NUMBER, description: 'Calibrated confidence in [0, 1].' },
    sourceRefs: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Non-empty array of valid source:N citations from indexedSources.',
    },
    risks: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Non-empty list of material risks or counter-evidence.',
    },
  };

  if (role === 'RISK') {
    baseProperties.vetoNewRisk = {
      type: Type.BOOLEAN,
      description: 'True only if evidence or deterministic risk warrants vetoing new entries.',
    };
    baseProperties.maxRiskMultiplier = {
      type: Type.NUMBER,
      description: 'Maximum suggested risk multiplier in [0, 1]. If vetoNewRisk is true, set 0.',
    };
    baseProperties.riskReasons = {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Non-empty list of risk control justifications.',
    };
  }

  return {
    type: Type.OBJECT,
    properties: baseProperties,
    required:
      role === 'RISK'
        ? ['summary', 'stance', 'confidence', 'sourceRefs', 'risks', 'vetoNewRisk', 'maxRiskMultiplier', 'riskReasons']
        : ['summary', 'stance', 'confidence', 'sourceRefs', 'risks'],
  };
}

function buildJudgeSchema(assetClass: 'STOCK' | 'OPTION') {
  const commonProperties: Record<string, unknown> = {
    disposition: { type: Type.STRING, enum: ['APPROVE', 'REDUCE', 'REJECT'] },
    summary: { type: Type.STRING },
    confidence: { type: Type.NUMBER },
    sourceRefs: { type: Type.ARRAY, items: { type: Type.STRING } },
    evidenceCompleteness: { type: Type.STRING, enum: ['COMPLETE', 'PARTIAL', 'INSUFFICIENT'] },
    riskMultiplier: { type: Type.NUMBER },
    reasons: { type: Type.ARRAY, items: { type: Type.STRING } },
  };
  const commonRequired = [
    'disposition',
    'summary',
    'confidence',
    'sourceRefs',
    'evidenceCompleteness',
    'riskMultiplier',
    'reasons',
  ];

  if (assetClass === 'OPTION') {
    return {
      type: Type.OBJECT,
      properties: {
        ...commonProperties,
        liquidityReviewed: { type: Type.BOOLEAN },
        ivAndGreeksReviewed: { type: Type.BOOLEAN },
        assignmentAndExerciseReviewed: { type: Type.BOOLEAN },
      },
      required: [
        ...commonRequired,
        'liquidityReviewed',
        'ivAndGreeksReviewed',
        'assignmentAndExerciseReviewed',
      ],
    };
  }

  return {
    type: Type.OBJECT,
    properties: {
      ...commonProperties,
      thesisInvalidationReviewed: { type: Type.BOOLEAN },
      fundamentalsReviewed: { type: Type.BOOLEAN },
    },
    required: [
      ...commonRequired,
      'thesisInvalidationReviewed',
      'fundamentalsReviewed',
    ],
  };
}

function parseJsonResponse(rawText: string | undefined): Record<string, unknown> {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Empty response text from Gemini.');
  }
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Gemini returned non-object JSON payload.');
  }
  return parsed as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTextList(value: unknown, allowedRefs?: Set<string>): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 30 &&
    value.every((item) => isText(item) && item.length <= 500 &&
      (!allowedRefs || allowedRefs.has(item)));
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: string[]): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function cacheOutputWithinSizeLimit(value: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(value).length <= 16_384;
  } catch {
    return false;
  }
}

/** Only schema-valid, source-bound agent outputs enter the response cache. */
function isCacheableAgentOutput(
  value: Record<string, unknown>,
  role: CommitteeRole,
  allowedSourceRefs: Set<string>,
): boolean {
  const allowedKeys = role === 'RISK'
    ? ['summary', 'stance', 'confidence', 'sourceRefs', 'risks', 'vetoNewRisk', 'maxRiskMultiplier', 'riskReasons']
    : ['summary', 'stance', 'confidence', 'sourceRefs', 'risks'];
  if (!hasOnlyKeys(value, allowedKeys) || !cacheOutputWithinSizeLimit(value) ||
      !isText(value.summary) || value.summary.length > 4000 ||
      !['BULLISH', 'BEARISH', 'NEUTRAL'].includes(String(value.stance)) ||
      typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) ||
      value.confidence < 0 || value.confidence > 1 ||
      !isTextList(value.sourceRefs, allowedSourceRefs) ||
      !isTextList(value.risks)) return false;
  if (role !== 'RISK') return true;
  return typeof value.vetoNewRisk === 'boolean' &&
    typeof value.maxRiskMultiplier === 'number' &&
    Number.isFinite(value.maxRiskMultiplier) &&
    value.maxRiskMultiplier >= 0 && value.maxRiskMultiplier <= 1 &&
    isTextList(value.riskReasons);
}

/** Judge cache entries must satisfy the same asset-specific gate as the live schema. */
function isCacheableJudgeOutput(
  value: Record<string, unknown>,
  assetClass: 'STOCK' | 'OPTION',
  allowedSourceRefs: Set<string>,
  riskMultiplierCeiling: number,
): boolean {
  const reviewKeys = assetClass === 'STOCK'
    ? ['thesisInvalidationReviewed', 'fundamentalsReviewed']
    : ['liquidityReviewed', 'ivAndGreeksReviewed', 'assignmentAndExerciseReviewed'];
  const allowedKeys = [
    'disposition', 'summary', 'confidence', 'sourceRefs', 'evidenceCompleteness',
    'riskMultiplier', 'reasons', ...reviewKeys,
  ];
  if (!hasOnlyKeys(value, allowedKeys) || !cacheOutputWithinSizeLimit(value) ||
      !['APPROVE', 'REDUCE', 'REJECT'].includes(String(value.disposition)) ||
      !isText(value.summary) || value.summary.length > 4000 ||
      typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) ||
      value.confidence < 0 || value.confidence > 1 ||
      !isTextList(value.sourceRefs, allowedSourceRefs) ||
      !['COMPLETE', 'PARTIAL', 'INSUFFICIENT'].includes(String(value.evidenceCompleteness)) ||
      typeof value.riskMultiplier !== 'number' || !Number.isFinite(value.riskMultiplier) ||
      value.riskMultiplier < 0 || value.riskMultiplier > riskMultiplierCeiling ||
      !isTextList(value.reasons)) return false;
  if (value.disposition === 'REJECT' && value.riskMultiplier !== 0) return false;
  if (value.disposition === 'REDUCE' && !(value.riskMultiplier < riskMultiplierCeiling)) return false;
  return assetClass === 'STOCK'
    ? typeof value.thesisInvalidationReviewed === 'boolean' &&
        typeof value.fundamentalsReviewed === 'boolean'
    : typeof value.liquidityReviewed === 'boolean' &&
        typeof value.ivAndGreeksReviewed === 'boolean' &&
        typeof value.assignmentAndExerciseReviewed === 'boolean';
}

function boundedTtl(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Math.min(Number(value), maximum)
    : fallback;
}


export function formatGeminiUpstreamError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { code?: number; status?: string; message?: string } };
      const inner = parsed?.error;
      if (inner && typeof inner.message === 'string') {
        const cleanMsg = inner.message.split('\n')[0].trim();
        const codeTag = inner.code ? `HTTP ${inner.code}` : '';
        const statusTag = inner.status ? ` (${inner.status})` : '';
        if (inner.code === 429 || inner.status === 'RESOURCE_EXHAUSTED') {
          return new Error(
            `${codeTag}${statusTag}: Quota Gemini API depășită pentru modelul curent. Verificați planul/limita cheii în Settings > Secrets sau încercați ulterior. (${cleanMsg})`,
          );
        }
        return new Error(`${codeTag}${statusTag}: ${cleanMsg}`.trim());
      }
    } catch {
      // Fallback to raw message if not JSON
    }
  }
  return err instanceof Error ? err : new Error(trimmed || 'Gemini upstream error');
}

export function createGeminiCommitteeAdapters(options: GeminiCommitteeAdapterOptions = {}) {
  const model = options.model?.trim() || DEFAULT_COMMITTEE_GEMINI_MODEL;
  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();

  let client: GenAiGenerateContentClient | null = options.clientOverride ?? null;
  if (!client) {
    if (!apiKey) {
      throw new GeminiCommitteeUnavailableError(
        'GEMINI_API_KEY nu este configurat pe server.',
        503,
        'GEMINI_API_KEY_MISSING',
      );
    }
    client = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    }) as unknown as GenAiGenerateContentClient;
  }

  let lastUpstreamError: Error | null = null;
  const requestGovernor = options.requestGovernor ?? GEMINI_COMMITTEE_REQUEST_GOVERNOR;
  const requestNow = options.now ?? Date.now;
  const responseCache = options.responseCache === null
    ? null
    : options.responseCache ?? GEMINI_COMMITTEE_RESPONSE_CACHE;
  const stockResponseCacheTtlMs = boundedTtl(options.stockResponseCacheTtlMs, 120_000, 5 * 60_000);
  const optionResponseCacheTtlMs = boundedTtl(options.optionResponseCacheTtlMs, 15_000, 30_000);

  function responseCacheTtlMs(pack: MultiAssetEvidencePack): number {
    if (pack.assetClass === 'STOCK') return stockResponseCacheTtlMs;
    const quote = (pack.evidence as OptionEvidenceInput).quote;
    const quoteAt = Number(quote.quoteAt);
    const ageMs = requestNow() - quoteAt;
    // Alpaca OPRA quotes are accepted as fresh for 30 seconds in the current
    // shadow quote policy. Never reuse an option assessment beyond that window.
    if (!Number.isFinite(quoteAt) || ageMs < -5_000 || ageMs >= 30_000) return 0;
    const remainingFreshnessMs = 30_000 - Math.max(0, ageMs);
    return Math.max(0, Math.min(optionResponseCacheTtlMs, remainingFreshnessMs));
  }

  function cacheKey(
    pack: MultiAssetEvidencePack,
    role: string,
    schemaVersion: string,
    systemInstruction: string,
    prompt: string,
    responseSchema: unknown,
  ): string {
    return buildGeminiCommitteeResponseCacheKey({
      packSha256: pack.canonicalSha256,
      model,
      promptVersion: GEMINI_COMMITTEE_PROMPT_VERSION,
      role,
      schemaVersion,
      requestDigest: digestGeminiRequest({ systemInstruction, prompt, responseSchema }),
    });
  }
  const cycleId = randomUUID();
  const configuredCycleTimeout = Number.isSafeInteger(options.totalTimeoutMs) &&
    Number(options.totalTimeoutMs) >= 10_000 && Number(options.totalTimeoutMs) <= 180_000
    ? Number(options.totalTimeoutMs)
    : (() => {
        const envValue = Number(process.env.GEMINI_COMMITTEE_TOTAL_TIMEOUT_MS);
        return Number.isSafeInteger(envValue) && envValue >= 10_000 && envValue <= 180_000
          ? envValue
          : 90_000;
      })();
  let cycleDeadlineAt: number | null = null;
  const getCycleDeadlineAt = () => {
    if (cycleDeadlineAt === null) cycleDeadlineAt = requestNow() + configuredCycleTimeout;
    return cycleDeadlineAt;
  };
  const governedGenerateContent = (
    role: string,
    kind: 'AGENT' | 'JUDGE',
    payload: Parameters<GenAiGenerateContentClient['models']['generateContent']>[0],
  ) => requestGovernor.run(
    {
      cycleId,
      model,
      promptVersion: GEMINI_COMMITTEE_PROMPT_VERSION,
      role,
      kind,
      deadlineAt: getCycleDeadlineAt(),
    },
    () => client!.models.generateContent(payload),
  );
  const normalizeAndRememberError = (error: unknown): Error => {
    const normalized = error instanceof GeminiRequestGovernorError
      ? new GeminiCommitteeUnavailableError(
          error.message,
          error.code === 'GEMINI_REQUEST_QUEUE_FULL' ? 429 : 504,
          error.code,
        )
      : formatGeminiUpstreamError(error);
    lastUpstreamError = normalized;
    return normalized;
  };

  const runAgent: CommitteeAgent = async (role, pack, context) => {
    const summaryPack = summarizeEvidencePackForPrompt(pack);
    const systemInstruction = [
      'You are one independent analyst inside an institutional AI Investment Committee (RESEARCH ONLY — never authorize or construct broker orders).',
      ROLE_DIRECTIVES[role],
      `Strict rules:`,
      `- Cite ONLY source references from: ${context.allowedSourceRefs.join(', ')}. Never invent source refs.`,
      `- Never fabricate prices, filings, options Greeks, or backtest numbers outside the evidence pack.`,
      `- If deterministic risk blocks new entries (allowNewEntries=false or status=HALTED/DATA_INVALID), respect it and set lower confidence or RISK veto.`,
    ].join('\n');

    const prompt = [
      `Evaluate ${pack.symbol} (${pack.assetClass}) for role=${role}.`,
      `Evidence Pack JSON:`,
      JSON.stringify(summaryPack),
    ].join('\n\n');

    try {
      const responseSchema = buildRoleSchema(role);
      const key = cacheKey(
        pack,
        `AGENT:${role}`,
        'committee-agent-json-v1',
        systemInstruction,
        prompt,
        responseSchema,
      );
      const compute = async () => {
        const response = await governedGenerateContent(role, 'AGENT', {
          model,
          contents: prompt,
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema,
          },
        });
        return parseJsonResponse(response.text);
      };
      const cached = responseCache
        ? await responseCache.getOrCompute(
            key,
            responseCacheTtlMs(pack),
            compute,
            (value) => isCacheableAgentOutput(value, role, new Set(context.allowedSourceRefs)),
          )
        : { value: await compute(), cacheHit: false, coalesced: false };
      const parsed = cached.value;
      return {
        role,
        assetClass: pack.assetClass,
        packSha256: pack.canonicalSha256,
        generatedAt: context.generatedAt,
        model,
        promptVersion: GEMINI_COMMITTEE_PROMPT_VERSION,
        finding: {
          summary: parsed.summary,
          stance: parsed.stance,
          confidence: parsed.confidence,
          sourceRefs: parsed.sourceRefs,
          risks: parsed.risks,
        },
        ...(role === 'RISK'
          ? {
              riskControls: {
                vetoNewRisk: parsed.vetoNewRisk,
                maxRiskMultiplier: parsed.maxRiskMultiplier,
                reasons: parsed.riskReasons,
              },
            }
          : {}),
      };
    } catch (err) {
      throw normalizeAndRememberError(err);
    }
  };

  const judge: IndependentJudge = async (pack, committee, context) => {
    const bull = committee.assessments.find((a) => a.role === 'BULL');
    const bear = committee.assessments.find((a) => a.role === 'BEAR');
    const bullBearConflict = Boolean(
      bull &&
        bear &&
        bull.finding.stance !== 'NEUTRAL' &&
        bear.finding.stance !== 'NEUTRAL' &&
        bull.finding.stance !== bear.finding.stance,
    );
    const summaryPack = summarizeEvidencePackForPrompt(pack);

    const assetRule =
      pack.assetClass === 'OPTION'
        ? '- Explicitly audit option liquidity (bid/ask spread, volume, open interest), IV & Greeks (delta/gamma/theta/vega), and assignment/early-exercise risk.'
        : '- Verify whether fundamentals are present and reviewed (fundamentalsReviewed=true if fundamentals supplied and checked, or false if unavailable/unchecked).';

    const systemInstruction = [
      'You are the Independent Judge auditing a 4-agent AI Investment Committee.',
      `Checklist: ${context.reviewChecklist.join('; ')}.`,
      `Rules:`,
      `- Cite ONLY source references from: ${context.allowedSourceRefs.join(', ')}.`,
      `- riskMultiplier must be >= 0 and <= ${context.riskMultiplierCeiling}.`,
      `- If disposition is REDUCE, riskMultiplier MUST be strictly less than ${context.riskMultiplierCeiling}.`,
      `- If disposition is REJECT, set riskMultiplier to 0.`,
      assetRule,
      `- Research only — executionEligible is strictly false.`,
    ].join('\n');

    // generatedAt is transport metadata, not Judge evidence. Excluding it keeps
    // the request digest stable when the same assessments are replayed for the
    // same immutable pack; all substantive assessment fields remain in the key.
    const stableCommitteeAssessments = committee.assessments.map((assessment) => {
      const { generatedAt: _generatedAt, ...stableAssessment } = assessment;
      return stableAssessment;
    });
    const prompt = [
      `Independently adjudicate ${pack.symbol} (${pack.assetClass}). Bull/Bear conflict detected: ${bullBearConflict}.`,
      `Committee Assessments:`,
      JSON.stringify(stableCommitteeAssessments),
      `Evidence Pack JSON:`,
      JSON.stringify(summaryPack),
    ].join('\n\n');

    try {
      const responseSchema = buildJudgeSchema(pack.assetClass);
      const key = cacheKey(
        pack,
        'INDEPENDENT_JUDGE',
        `committee-judge-json-v1:${pack.assetClass}`,
        systemInstruction,
        prompt,
        responseSchema,
      );
      const compute = async () => {
        const response = await governedGenerateContent('INDEPENDENT_JUDGE', 'JUDGE', {
          model,
          contents: prompt,
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema,
          },
        });
        return parseJsonResponse(response.text);
      };
      const cached = responseCache
        ? await responseCache.getOrCompute(
            key,
            responseCacheTtlMs(pack),
            compute,
            (value) => isCacheableJudgeOutput(
              value,
              pack.assetClass,
              new Set(context.allowedSourceRefs),
              context.riskMultiplierCeiling,
            ),
          )
        : { value: await compute(), cacheHit: false, coalesced: false };
      const parsed = cached.value;
      const baseAssessment = {
        packId: pack.packId,
        packSha256: pack.canonicalSha256,
        assetClass: pack.assetClass,
        committeeGeneratedAt: committee.generatedAt,
        generatedAt: context.generatedAt,
        disposition: parsed.disposition,
        summary: parsed.summary,
        confidence: parsed.confidence,
        sourceRefs: parsed.sourceRefs,
        conflictDetected: bullBearConflict,
        evidenceCompleteness: parsed.evidenceCompleteness,
        riskMultiplier: parsed.riskMultiplier,
        reasons: parsed.reasons,
      };

      if (pack.assetClass === 'OPTION') {
        const { contract, quote } = pack.evidence as OptionEvidenceInput;
        const mid = (quote.bid + quote.ask) / 2;
        const spreadPct = mid > 0 ? (quote.ask - quote.bid) / mid : 1;
        return {
          ...baseAssessment,
          optionReview: {
            occSymbol: contract.occSymbol,
            expirationDate: contract.expirationDate,
            strike: contract.strike,
            bidAskSpreadPct: spreadPct,
            liquidityReviewed: Boolean(parsed.liquidityReviewed),
            ivAndGreeksReviewed: Boolean(parsed.ivAndGreeksReviewed),
            assignmentAndExerciseReviewed: Boolean(parsed.assignmentAndExerciseReviewed),
          },
        };
      }

      return {
        ...baseAssessment,
        stockReview: {
          thesisInvalidationReviewed: Boolean(parsed.thesisInvalidationReviewed),
          fundamentalsReviewed: Boolean(parsed.fundamentalsReviewed),
        },
      };
    } catch (err) {
      throw normalizeAndRememberError(err);
    }
  };

  return {
    model,
    promptVersion: GEMINI_COMMITTEE_PROMPT_VERSION,
    runAgent,
    judge,
    getLastUpstreamError: () => lastUpstreamError,
    getUsageSnapshot: (): GeminiRequestUsageRecord[] => requestGovernor.getUsageSnapshot(cycleId),
    getResponseCacheStats: (): GeminiCommitteeResponseCacheStats | null => responseCache?.getStats() ?? null,
  };
}
