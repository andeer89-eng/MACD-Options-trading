import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { MarketDataService } from '../services/marketData.ts';
import {
  buildMultiAssetEvidencePack,
  type EvidenceSource,
  type StockEvidenceInput,
} from '../services/multiAssetEvidencePack.ts';
import { runMultiAgentCommittee, type CommitteeAgent } from '../services/multiAgentCommittee.ts';
import { runIndependentJudge, type IndependentJudge, type JudgeResult } from '../services/independentJudge.ts';
import {
  createGeminiCommitteeAdapters,
  GeminiCommitteeUnavailableError,
} from '../services/geminiCommitteeAdapter.ts';
import { selectClosedValidDailyCandles } from '../services/stockBotShadowStrategy.ts';
import { evaluateCandidate360Confluence } from '../../src/utils/confluenceScoringEngine.ts';
import { summarizeCboeOptionsChain } from '../../src/utils/cboeOptionsEngine.ts';
import { SP500_UNIVERSE } from '../../src/data/sp500Universe.ts';

const VALID_SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,14}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface CommitteeAdapters {
  model: string;
  runAgent: CommitteeAgent;
  judge: IndependentJudge;
  getLastUpstreamError: () => Error | null;
}

export interface CommitteeRouterOptions {
  marketData: MarketDataService;
  apiKeyOverride?: string;
  modelOverride?: string;
  adaptersFactoryOverride?: () => CommitteeAdapters;
  now?: () => number;
}

export function createCommitteeRouter(options: CommitteeRouterOptions): Router {
  const router = Router();
  const now = options.now ?? Date.now;

  router.post('/api/research/committee', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const allowedKeys = ['symbol', 'direction', 'assetClass'];
    if (!Object.keys(body).every((k) => allowedKeys.includes(k))) {
      res.status(400).json({ error: 'Unexpected fields in committee request body.' });
      return;
    }

    const rawSymbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    if (!VALID_SYMBOL_REGEX.test(rawSymbol)) {
      res.status(400).json({ error: 'Invalid ticker symbol format.' });
      return;
    }

    const directionRaw = body.direction === undefined ? 'BULLISH' : String(body.direction).trim().toUpperCase();
    if (directionRaw !== 'BULLISH' && directionRaw !== 'BEARISH') {
      res.status(400).json({ error: 'direction must be BULLISH or BEARISH.' });
      return;
    }
    const direction = directionRaw as 'BULLISH' | 'BEARISH';

    const assetClassRaw = body.assetClass === undefined ? 'STOCK' : String(body.assetClass).trim().toUpperCase();
    if (assetClassRaw !== 'STOCK') {
      res.status(400).json({ error: 'Only STOCK evidence packs are currently supported by this endpoint.' });
      return;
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
      const [rawCandles, marketHealth, secFilings, cboeChain] = await Promise.all([
        options.marketData.fetchYahooData(rawSymbol, '1d', '6mo', 30),
        options.marketData.fetchMarketHealthReport(false).catch(() => null),
        options.marketData.fetchSECFilings(rawSymbol).catch(() => null),
        options.marketData.fetchCboeRawChain(rawSymbol, false).catch(() => null),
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
          error: `Date OHLCV insuficiente pentru ${rawSymbol} (${validCandles.length} bare valide; minim 30 necesare).`,
          code: 'INSUFFICIENT_MARKET_DATA',
        });
        return;
      }

      const lastCandle = validCandles[validCandles.length - 1];
      const spotPrice = Number(lastCandle.close);
      const cboeSummary =
        cboeChain && Array.isArray(cboeChain.rawOptions) && cboeChain.rawOptions.length > 0
          ? summarizeCboeOptionsChain({
              symbol: rawSymbol,
              underlyingPrice: cboeChain.currentPrice ?? spotPrice,
              rawOptions: cboeChain.rawOptions,
              maxExpirations: 3,
              targetStrikeCount: 5,
            })
          : null;

      const confluence = evaluateCandidate360Confluence(rawSymbol, validCandles, direction, {
        cboeSummary,
      });

      if (!confluence) {
        res.status(422).json({
          error: `Evaluarea Confluence 360° nu a putut fi calculată pentru ${rawSymbol}.`,
          code: 'CONFLUENCE_EVALUATION_FAILED',
        });
        return;
      }

      const asOfMs = dataRetrievedMs;
      const asOfDate = new Date(asOfMs).toISOString().slice(0, 10);
      const generatedAtMs = Math.max(asOfMs, now());

      const sources: EvidenceSource[] = [
        {
          kind: 'MARKET_OHLCV',
          provider: 'Yahoo Finance v8 (1D)',
          retrievedAt: dataRetrievedMs,
          uri: `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(rawSymbol)}`,
          sha256: sha256Hex(validCandles),
        },
        {
          kind: 'QUANT_CONFLUENCE_360_ML4T',
          provider: 'Confluence 360° + ML4T 1D Causal Engine',
          retrievedAt: dataRetrievedMs,
          sha256: sha256Hex({
            overallScore: confluence.overallScore,
            overallGrade: confluence.overallGrade,
            ml4tProfile: confluence.ml4tProfile,
          }),
        },
      ];

      if (marketHealth?.current) {
        sources.push({
          kind: 'MACRO_REGIME',
          provider: 'Market Health Engine (SPY / VIX / Breadth)',
          retrievedAt: dataRetrievedMs,
          sha256: sha256Hex(marketHealth.current),
        });
      }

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
      if (secFilings?.available && Array.isArray(secFilings.filings)) {
        const validFacts = secFilings.filings
          .filter(
            (f: any) =>
              f &&
              typeof f.form === 'string' &&
              f.form.trim().length > 0 &&
              isValidIsoDate(f.filingDate) &&
              f.filingDate <= asOfDate &&
              isValidIsoDate(f.reportDate) &&
              typeof f.accessionNumber === 'string' &&
              f.accessionNumber.trim().length > 0 &&
              typeof f.url === 'string' &&
              /^https:\/\//.test(f.url),
          )
          .slice(0, 6)
          .map((f: any) => ({
            metric: `SEC Form ${String(f.form).trim()}`,
            value: null,
            unit: String(f.description || `Form ${f.form}`).slice(0, 80),
            periodEnd: String(f.reportDate),
            filingDate: String(f.filingDate),
            accession: String(f.accessionNumber).trim(),
            sourceUri: String(f.url).trim(),
          }));

        if (validFacts.length > 0) {
          fundamentals = {
            asOfDate,
            facts: validFacts,
          };
          sources.push({
            kind: 'SEC_EDGAR_FILINGS',
            provider: 'SEC EDGAR Submissions',
            retrievedAt: dataRetrievedMs,
            uri: validFacts[0].sourceUri,
            sha256: sha256Hex(validFacts),
          });
        }
      }

      const spMeta = SP500_UNIVERSE.find((item) => item.symbol === rawSymbol);
      const allowNewEntries = marketHealth?.current ? Boolean(marketHealth.current.allowNewEntries) : true;
      const riskStatus: 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID' = !marketHealth?.current
        ? 'CAUTION'
        : !allowNewEntries || marketHealth.current.safetyStatus === 'CRASH_DEFENSE'
          ? 'HALTED'
          : marketHealth.current.safetyStatus === 'CAUTIOUS'
            ? 'CAUTION'
            : 'OK';

      const riskReasons = marketHealth?.current?.reasons?.length
        ? [...marketHealth.current.reasons]
        : ['Public equity research snapshot (no broker execution authority).'];

      const stockEvidence: StockEvidenceInput = {
        symbol: rawSymbol,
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
          sector: spMeta?.sector ?? confluence.sector,
          direction,
          closedDailyBarsOnly: closedCandles.length >= 30,
          confluence360: {
            overallScore: confluence.overallScore,
            overallGrade: confluence.overallGrade,
            confidenceTier: confluence.confidenceTier,
            angles: confluence.angles,
            executionPlan: confluence.executionPlan,
          },
          ml4tProfile: confluence.ml4tProfile ?? null,
          marketHealth: marketHealth?.current ?? null,
        },
        ...(fundamentals ? { fundamentals } : {}),
      };

      const packResult = buildMultiAssetEvidencePack({
        assetClass: 'STOCK',
        symbol: rawSymbol,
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

      if (!packResult.ok) {
        res.status(422).json({
          error: `Evidence Pack validation failed: ${packResult.reason}`,
          code: 'EVIDENCE_PACK_INVALID',
        });
        return;
      }

      const committee = await runMultiAgentCommittee(packResult.pack, adapters.runAgent, {
        now: () => Math.max(generatedAtMs, now()),
      });

      const upstreamError = adapters.getLastUpstreamError();
      if (committee.assessments.length === 0 && upstreamError) {
        res.status(502).json({
          error: `Gemini AI Committee upstream failure: ${upstreamError.message}`,
          code: 'GEMINI_UPSTREAM_ERROR',
        });
        return;
      }

      let judge: JudgeResult | null = null;
      if (committee.decision === 'ADVANCE_TO_JUDGE') {
        judge = await runIndependentJudge(packResult.pack, committee, adapters.judge, {
          now: () => Math.max(committee.generatedAt, now()),
        });
      }

      res.status(200).json({
        symbol: rawSymbol,
        direction,
        model: adapters.model,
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
        confluenceSummary: {
          overallScore: confluence.overallScore,
          overallGrade: confluence.overallGrade,
          confidenceTier: confluence.confidenceTier,
          ml4tScore: confluence.ml4tProfile?.ml4tScore ?? null,
          ml4tAlignedCount: confluence.ml4tProfile?.alignedCount ?? null,
          ml4tTotalEvaluated: confluence.ml4tProfile?.totalEvaluated ?? null,
          ml4tEdgeDeltaPts: confluence.ml4tProfile?.edgeDeltaPts ?? null,
        },
        committee,
        judge,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Internal AI Investment Committee error.',
        code: 'COMMITTEE_INTERNAL_ERROR',
      });
    }
  });

  return router;
}
