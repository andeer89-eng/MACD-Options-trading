import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Database,
  FlaskConical,
  GitCompare,
  Layers,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { fetchJsonSafe } from '../utils/safeFetchJson';

type ValidationSection = 'opra' | 'parity' | 'stress' | 'ablation' | 'shortfall';

interface OpraAuditReport {
  auditedAt: string;
  auditStatus: 'PASS' | 'INDICATIVE_ONLY_DEV' | 'DEGRADED' | 'FAIL';
  calibrationReadyForOptionBacktest: boolean;
  totalSessions: number;
  opraSessions: number;
  indicativeSessions: number;
  mixedSessions: number;
  emptyOrErroredSessions: number;
  integrityVerifiedCount: number;
  tamperedRecordIds: string[];
  totalContracts: number;
  opraContracts: number;
  indicativeContracts: number;
  calibrationEligibleContracts: number;
  freshQuoteCount: number;
  freshQuotePct: number;
  bidAskCompletenessPct: number;
  sizesCompletenessPct: number;
  ivCompletenessPct: number;
  greeksCompletenessPct: number;
  openInterestCompletenessPct: number;
  medianQuoteAgeMs: number | null;
  p95QuoteAgeMs: number | null;
  opraMedianSpreadPct: number | null;
  indicativeMedianSpreadPct: number | null;
  universeCoverage: {
    targetCount: number;
    coveredCount: number;
    coveragePct: number;
    coveredSymbols: string[];
    missingSymbols: string[];
    perSymbol: Array<{
      symbol: string;
      sessionHits: number;
      totalContracts: number;
      opraContracts: number;
      indicativeContracts: number;
      calibrationEligibleContracts: number;
      freshContracts: number;
      medianSpreadPct: number | null;
    }>;
  };
  blockers: string[];
  notes: string[];
  sessions: Array<{
    recordId: string;
    nyDate: string;
    sessionSlot: string;
    capturedAt: string;
    feed: string;
    dataQualityStatus: string;
    calibrationEligible: boolean;
    integrityVerified: boolean;
    snapshotCount: number;
    eligibleContractCount: number;
    indicativeContractCount: number;
    freshQuotePct: number;
    bidAskCompletenessPct: number;
    greeksCompletenessPct: number;
    openInterestCompletenessPct: number;
    medianQuoteAgeMs: number | null;
    p95QuoteAgeMs: number | null;
    medianSpreadPct: number | null;
    errorCount: number;
    canonicalSha256: string;
    blockers: string[];
  }>;
}

interface ParityAuditReport {
  auditedAt: string;
  symbols: string[];
  parityStatus: 'PASS' | 'DRIFT_DETECTED' | 'INSUFFICIENT_SAMPLE';
  sampleCount: number;
  exactMatchCount: number;
  parityAgreementPct: number;
  wilson95Ci: { lowerPct: number; upperPct: number } | null;
  signalMatchRatePct: number;
  directionMatchRatePct: number;
  eligibilityMatchRatePct: number;
  ml4tMatchRatePct: number;
  macroMatchRatePct: number;
  lookAheadInvariantRatePct: number;
  meanAbsScoreDrift: number;
  maxAbsScoreDrift: number;
  observations: Array<{
    symbol: string;
    barDate: string;
    backtestScore: number;
    shadowScore: number;
    scoreDelta: number;
    backtestGrade: string | null;
    ml4tScore: number | null;
    macroSafety: string | null;
    backtestEligible: boolean;
    shadowEligible: boolean;
    lookAheadInvariant: boolean;
    fullMatch: boolean;
    mismatchReasons: string[];
  }>;
  notes: string[];
}

interface StressSuiteReport {
  evaluatedAt: string;
  overallStatus: 'PASS' | 'FAIL';
  scenariosPassed: number;
  totalScenarios: number;
  collateralAndMaxLossSeparateVerified: boolean;
  scenarios: Array<{
    scenarioId: string;
    title: string;
    description: string;
    stressShockPct: number;
    status: string;
    allowNewEntries: boolean;
    netDeltaUsd: number;
    grossDeltaUsd: number;
    adverseStressLossUsd: number;
    adverseStressLossPct: number;
    shortPutCollateralUsd: number;
    shortPutCollateralPct: number;
    fallbackPositionCount: number;
    staleOrMissingDeltaSymbols: string[];
    underlyingOverlapCount: number;
    expectedInvariantDescription: string;
    invariantPassed: boolean;
    failureDetail?: string;
    reasons: string[];
  }>;
}

interface BucketExpectancy {
  label: string;
  totalCandidates: number;
  closedCount: number;
  openCount: number;
  voidCount: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  winRate95Ci: { lowerPct: number; upperPct: number } | null;
  meanRNet: number | null;
  medianRNet: number | null;
  totalRNet: number | null;
  profitFactor: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  tpHitCount: number;
  slHitCount: number;
  timeStopCount: number;
}

interface AblationReport {
  evaluatedAt: string;
  evaluationMode: string;
  policy: {
    name: string;
    stopR: number;
    targetR: number | null;
    maxHorizonBars: number;
    roundTripBps: number;
  };
  baselineAll: BucketExpectancy;
  committeeAccepted: BucketExpectancy;
  committeeApproveOnly: BucketExpectancy;
  committeeReduceOnly: BucketExpectancy;
  committeeRejectedCounterfactual: BucketExpectancy;
  incrementalExpectancyDeltaR: number | null;
  rejectionFilterEdgeR: number | null;
  rejectedFalseNegativeCount: number;
  rejectedPreventedLossCount: number;
  falseRejectionRatePct: number | null;
  significanceStatus: 'INSUFFICIENT_SAMPLE' | 'VALUE_ADDED' | 'VALUE_NEUTRAL_OR_NEGATIVE';
  notes: string[];
  outcomes: Array<{
    candidateId: string;
    symbol: string;
    signalDate: string;
    direction?: string;
    disposition: 'APPROVE' | 'REDUCE' | 'REJECT';
    counterfactual: boolean;
    status: string;
    outcomeClass: string;
    exitReason: string;
    barsHeld: number;
    rNet: number | null;
    mfeR: number | null;
    maeR: number | null;
    confluenceScore?: number;
  }>;
}

interface ShortfallResponse {
  alpacaPaperConfigured: boolean;
  alpacaError?: string;
  paperOrderCount: number;
  paperFilledOrderCount: number;
  recentPaperOrders: Array<{
    id: string;
    client_order_id: string | null;
    symbol: string;
    asset_class: string;
    side: string;
    qty: number;
    filled_qty: number;
    filled_avg_price: number | null;
    status: string;
    submitted_at: string;
  }>;
  report: {
    evaluatedAt: string;
    status: 'OK' | 'NO_PAPER_FILL_EVIDENCE' | 'NO_SHADOW_PROPOSALS';
    stockSummary: {
      proposalCount: number;
      matchedFilledCount: number;
      unfilledCount: number;
      fillRatePct: number | null;
      meanShortfallBps: number | null;
      totalShortfallUsd: number;
    };
    optionSummary: {
      proposalCount: number;
      matchedFilledCount: number;
      unfilledCount: number;
      fillRatePct: number | null;
      meanShortfallBps: number | null;
      totalShortfallUsd: number;
    };
    rows: Array<{
      decisionId: string;
      assetClass: 'STOCK' | 'OPTION';
      symbol: string;
      contractId?: string;
      action: string;
      intendedQty: number;
      filledQty: number;
      arrivalPrice: number;
      fillPrice: number | null;
      implementationShortfallBps: number | null;
      shortfallUsd: number | null;
      executionLatencyMs: number | null;
      matchMethod: string;
      paperOrderStatus: string;
    }>;
    notes: string[];
  };
}

interface SummaryResponse {
  generatedAt: string;
  alpacaPaperConfigured: boolean;
  opraAudit: OpraAuditReport;
  stressSuite: StressSuiteReport;
  latestParityReport: ParityAuditReport | null;
  latestAblationReport: AblationReport | null;
  latestShortfallReport: ShortfallResponse['report'] | null;
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)}%` : '—';
}

function fmtNum(v: number | null | undefined, digits = 2, prefix = ''): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const sign = prefix === '+' && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}`;
}

function fmtUsd(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(v);
}

function fmtDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function statusTagClass(tone: 'ok' | 'warn' | 'fail' | 'neutral'): string {
  if (tone === 'ok') return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300';
  if (tone === 'warn') return 'border-amber-500/40 bg-amber-500/10 text-amber-300';
  if (tone === 'fail') return 'border-rose-500/40 bg-rose-500/10 text-rose-300';
  return 'border-zinc-700 bg-zinc-800/70 text-zinc-300';
}

function opraStatusTone(status?: string): 'ok' | 'warn' | 'fail' | 'neutral' {
  if (status === 'PASS') return 'ok';
  if (status === 'INDICATIVE_ONLY_DEV' || status === 'DEGRADED') return 'warn';
  if (status === 'FAIL') return 'fail';
  return 'neutral';
}

export const QuantValidationView: React.FC = () => {
  const [section, setSection] = useState<ValidationSection>('opra');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);

  // Pillar 1: OPRA capture
  const [capturingOpra, setCapturingOpra] = useState(false);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const [opraSymbolFilter, setOpraSymbolFilter] = useState('');

  // Pillar 2: Parity audit
  const [paritySymbolsInput, setParitySymbolsInput] = useState('AAPL, MSFT, NVDA');
  const [parityStep, setParityStep] = useState(5);
  const [parityReport, setParityReport] = useState<ParityAuditReport | null>(null);
  const [runningParity, setRunningParity] = useState(false);
  const [parityError, setParityError] = useState<string | null>(null);

  // Pillar 3: Cross-Bot stress suite
  const [stressShockPct, setStressShockPct] = useState(-0.1);
  const [stressReport, setStressReport] = useState<StressSuiteReport | null>(null);
  const [runningStress, setRunningStress] = useState(false);

  // Pillar 4: Triple-Barrier & Committee Ablation
  const [ablationSymbolsInput, setAblationSymbolsInput] = useState('AAPL, MSFT, SPY');
  const [ablationReport, setAblationReport] = useState<AblationReport | null>(null);
  const [ablationFilter, setAblationFilter] = useState<'ALL' | 'APPROVE' | 'REDUCE' | 'REJECT'>('ALL');
  const [runningAblation, setRunningAblation] = useState(false);
  const [ablationError, setAblationError] = useState<string | null>(null);

  // Pillar 5: Shortfall monitor
  const [shortfallData, setShortfallData] = useState<ShortfallResponse | null>(null);
  const [runningShortfall, setRunningShortfall] = useState(false);
  const [shortfallError, setShortfallError] = useState<string | null>(null);
  const [refSymbol, setRefSymbol] = useState('ADBE');
  const [refSide, setRefSide] = useState<'BUY' | 'SELL'>('BUY');
  const [refQty, setRefQty] = useState('7');
  const [refArrivalPrice, setRefArrivalPrice] = useState('224.20');

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError(null);
    const resp = await fetchJsonSafe<SummaryResponse>(
      '/api/research/quant-validation/summary',
      { cache: 'no-store' },
    );
    if (!resp.ok || !resp.data) {
      setError(resp.error || 'Unable to load Sprint 2 validation telemetry.');
      setLoading(false);
      return;
    }
    setSummary(resp.data);
    setStressReport(resp.data.stressSuite);
    if (resp.data.latestParityReport) setParityReport(resp.data.latestParityReport);
    if (resp.data.latestAblationReport) setAblationReport(resp.data.latestAblationReport);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const parseTickers = (raw: string, fallback: string[]) => {
    const parsed = raw
      .split(/[\s,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s));
    return parsed.length > 0 ? [...new Set(parsed)].slice(0, 6) : fallback;
  };

  const handleCaptureOpra = async (symbols?: string[]) => {
    setCapturingOpra(true);
    setCaptureNotice(null);
    const resp = await fetchJsonSafe<any>('/api/research/opra-snapshots/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(symbols ? { symbols } : {}),
        sessionSlot: 'MANUAL',
      }),
    });
    if (!resp.ok || !resp.data) {
      setCaptureNotice(resp.error || 'Snapshot capture failed.');
    } else {
      const rec = resp.data.record;
      setCaptureNotice(
        `Captured ${rec?.snapshotCount ?? 0} contracts (${String(rec?.feed || '').toUpperCase()}) · SHA-256 ${String(rec?.canonicalSha256 || '').slice(0, 12)}…`,
      );
      await loadSummary();
    }
    setCapturingOpra(false);
  };

  const handleRunParity = async () => {
    setRunningParity(true);
    setParityError(null);
    const symbols = parseTickers(paritySymbolsInput, ['AAPL', 'MSFT', 'NVDA']);
    const resp = await fetchJsonSafe<{ report: ParityAuditReport }>(
      '/api/research/quant-validation/parity-audit',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbols, sampleStep: parityStep }),
      },
    );
    if (!resp.ok || !resp.data?.report) {
      setParityError(resp.error || 'Parity audit request failed.');
    } else {
      setParityReport(resp.data.report);
    }
    setRunningParity(false);
  };

  const handleRunStress = async (shockPct: number) => {
    setStressShockPct(shockPct);
    setRunningStress(true);
    const resp = await fetchJsonSafe<{ report: StressSuiteReport }>(
      '/api/research/quant-validation/stress-test',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stressShockPct: shockPct }),
      },
    );
    if (resp.ok && resp.data?.report) {
      setStressReport(resp.data.report);
    }
    setRunningStress(false);
  };

  const handleRunAblation = async () => {
    setRunningAblation(true);
    setAblationError(null);
    const symbols = parseTickers(ablationSymbolsInput, ['AAPL', 'MSFT', 'SPY']);
    const resp = await fetchJsonSafe<{ report: AblationReport }>(
      '/api/research/quant-validation/triple-barrier/evaluate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbols, sampleStep: 6 }),
      },
    );
    if (!resp.ok || !resp.data?.report) {
      setAblationError(resp.error || 'Triple-Barrier evaluation failed.');
    } else {
      setAblationReport(resp.data.report);
    }
    setRunningAblation(false);
  };

  const handleEvaluateShortfall = async (includeManualReference = false) => {
    setRunningShortfall(true);
    setShortfallError(null);
    const parsedQty = Number(refQty);
    const parsedPrice = Number(refArrivalPrice);
    const normalizedSym = refSymbol.trim().toUpperCase();
    const matchingOrder = shortfallData?.recentPaperOrders.find(
      (o) => o.symbol.toUpperCase() === normalizedSym && o.side.toUpperCase() === refSide,
    );
    const matchingSubmittedMs = matchingOrder ? Date.parse(matchingOrder.submitted_at) : NaN;
    const referenceCreatedAtMs = Number.isFinite(matchingSubmittedMs)
      ? matchingSubmittedMs - 60_000
      : Date.now() - 60_000;
    const proposals =
      includeManualReference &&
      normalizedSym &&
      Number.isFinite(parsedQty) &&
      parsedQty > 0 &&
      Number.isFinite(parsedPrice) &&
      parsedPrice > 0
        ? [
            {
              decisionId: `manual-ref-${normalizedSym}`,
              botId: 'STOCK_BOT',
              assetClass: 'STOCK',
              symbol: normalizedSym,
              action: refSide,
              intendedQty: parsedQty,
              arrivalPrice: parsedPrice,
              expectedHalfSpreadBps: 2,
              createdAtMs: referenceCreatedAtMs,
            },
          ]
        : [];
    const resp = await fetchJsonSafe<ShortfallResponse>(
      '/api/research/quant-validation/shortfall/evaluate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchWindowHours: 48, proposals }),
      },
    );
    if (!resp.ok || !resp.data) {
      setShortfallError(resp.error || 'Unable to inspect Shadow-to-Paper shortfall.');
    } else {
      setShortfallData(resp.data);
    }
    setRunningShortfall(false);
  };

  useEffect(() => {
    if (section === 'shortfall' && !shortfallData && !runningShortfall) {
      void handleEvaluateShortfall();
    }
  }, [section, shortfallData, runningShortfall]);

  const opraAudit = summary?.opraAudit ?? null;
  const activeStress = stressReport ?? summary?.stressSuite ?? null;

  const filteredOpraSymbols = useMemo(() => {
    if (!opraAudit) return [];
    const q = opraSymbolFilter.trim().toUpperCase();
    return q
      ? opraAudit.universeCoverage.perSymbol.filter((row) => row.symbol.includes(q))
      : opraAudit.universeCoverage.perSymbol;
  }, [opraAudit, opraSymbolFilter]);

  const filteredAblationOutcomes = useMemo(() => {
    if (!ablationReport) return [];
    const rows =
      ablationFilter === 'ALL'
        ? ablationReport.outcomes
        : ablationReport.outcomes.filter((o) => o.disposition === ablationFilter);
    return rows.slice(0, 60);
  }, [ablationReport, ablationFilter]);

  if (loading && !summary) {
    return (
      <div className="space-y-4">
        <div className="h-16 rounded-lg border border-zinc-800 bg-zinc-900/60 animate-pulse" />
        <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-24 rounded-lg border border-zinc-800 bg-zinc-900/50 animate-pulse" />
          ))}
        </div>
        <div className="h-72 rounded-lg border border-zinc-800 bg-zinc-900/40 animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Contextual Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border border-zinc-800 bg-zinc-900/60 rounded-lg px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-400">
            <span>Quant Lab / Sprint 2 Operational Readiness</span>
            <span className={`px-1.5 py-0.5 border rounded text-[10px] font-semibold ${statusTagClass('neutral')}`}>
              READ-ONLY RESEARCH · executionEligible = false
            </span>
          </div>
          <h2 className="mt-1 text-lg font-bold tracking-tight text-white">
            Quant Validation &amp; Operational Readiness
          </h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            OPRA snapshot audit, point-in-time Backtest–Shadow parity, cross-bot Gamma stress invariants, counterfactual Triple-Barrier ablation, and Paper implementation shortfall.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadSummary()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 text-xs font-semibold text-zinc-200 transition whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Audit</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCaptureOpra(['AAPL', 'SPY', 'QQQ'])}
            disabled={capturingOpra}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-zinc-950 transition whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Database className="w-3.5 h-3.5" />
            <span>{capturingOpra ? 'Capturing…' : 'Capture AAPL/SPY/QQQ Snapshot'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="border border-rose-500/40 bg-rose-500/10 text-rose-200 rounded-lg px-4 py-3 text-xs flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadSummary()}
            className="px-2.5 py-1 border border-rose-400/40 rounded text-[11px] font-semibold hover:bg-rose-500/20 whitespace-nowrap"
          >
            Retry
          </button>
        </div>
      )}

      {/* 5-Pillar Readiness Matrix */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() => setSection('opra')}
          className={`text-left border rounded-lg p-3.5 transition ${
            section === 'opra'
              ? 'border-emerald-500/60 bg-zinc-900'
              : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-400">1. OPRA Data Audit</span>
            <span className={`px-1.5 py-0.5 border rounded text-[10px] font-mono font-semibold ${statusTagClass(opraStatusTone(opraAudit?.auditStatus))}`}>
              {opraAudit?.auditStatus ?? 'PENDING'}
            </span>
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-white">
            {opraAudit ? `${opraAudit.totalSessions} sess · ${opraAudit.totalContracts}` : '—'}
          </div>
          <div className="mt-1 text-[11px] font-mono tabular-nums text-zinc-400">
            Universe {opraAudit ? `${opraAudit.universeCoverage.coveredCount}/${opraAudit.universeCoverage.targetCount}` : '0/15'} · OPRA cal {opraAudit?.calibrationEligibleContracts ?? 0}
          </div>
        </button>

        <button
          type="button"
          onClick={() => setSection('parity')}
          className={`text-left border rounded-lg p-3.5 transition ${
            section === 'parity'
              ? 'border-emerald-500/60 bg-zinc-900'
              : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-400">2. Strategy Parity</span>
            <span
              className={`px-1.5 py-0.5 border rounded text-[10px] font-mono font-semibold ${statusTagClass(
                parityReport?.parityStatus === 'PASS'
                  ? 'ok'
                  : parityReport?.parityStatus === 'DRIFT_DETECTED'
                    ? 'fail'
                    : 'neutral',
              )}`}
            >
              {parityReport?.parityStatus ?? 'NOT RUN'}
            </span>
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-white">
            {parityReport ? fmtPct(parityReport.parityAgreementPct, 1) : 'Run Audit'}
          </div>
          <div className="mt-1 text-[11px] font-mono tabular-nums text-zinc-400">
            {parityReport ? `N=${parityReport.sampleCount} · max Δ ${parityReport.maxAbsScoreDrift}` : 'OHLCV vs Market Health'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => setSection('stress')}
          className={`text-left border rounded-lg p-3.5 transition ${
            section === 'stress'
              ? 'border-emerald-500/60 bg-zinc-900'
              : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-400">3. Cross-Bot Stress</span>
            <span
              className={`px-1.5 py-0.5 border rounded text-[10px] font-mono font-semibold ${statusTagClass(
                activeStress?.overallStatus === 'PASS' ? 'ok' : 'fail',
              )}`}
            >
              {activeStress?.overallStatus ?? '—'}
            </span>
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-white">
            {activeStress ? `${activeStress.scenariosPassed}/${activeStress.totalScenarios} Pass` : '—'}
          </div>
          <div className="mt-1 text-[11px] font-mono tabular-nums text-zinc-400">
            ±1.0 fallback &amp; Gamma -10%
          </div>
        </button>

        <button
          type="button"
          onClick={() => setSection('ablation')}
          className={`text-left border rounded-lg p-3.5 transition ${
            section === 'ablation'
              ? 'border-emerald-500/60 bg-zinc-900'
              : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-400">4. Triple-Barrier</span>
            <span
              className={`px-1.5 py-0.5 border rounded text-[10px] font-mono font-semibold ${statusTagClass(
                ablationReport?.significanceStatus === 'VALUE_ADDED'
                  ? 'ok'
                  : ablationReport
                    ? 'warn'
                    : 'neutral',
              )}`}
            >
              {ablationReport?.significanceStatus ?? 'NOT RUN'}
            </span>
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-white">
            {ablationReport ? `${fmtNum(ablationReport.incrementalExpectancyDeltaR, 3, '+')}R` : 'Run Labeller'}
          </div>
          <div className="mt-1 text-[11px] font-mono tabular-nums text-zinc-400">
            {ablationReport ? `Accepted N=${ablationReport.committeeAccepted.closedCount} vs Rej N=${ablationReport.committeeRejectedCounterfactual.closedCount}` : '-1R / +2R / 15D / 10bps'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => setSection('shortfall')}
          className={`text-left border rounded-lg p-3.5 transition ${
            section === 'shortfall'
              ? 'border-emerald-500/60 bg-zinc-900'
              : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-400">5. Paper Shortfall</span>
            <span
              className={`px-1.5 py-0.5 border rounded text-[10px] font-mono font-semibold ${statusTagClass(
                shortfallData?.report.status === 'OK'
                  ? 'ok'
                  : shortfallData
                    ? 'warn'
                    : 'neutral',
              )}`}
            >
              {shortfallData?.report.status === 'OK'
                ? 'MATCHED'
                : summary?.alpacaPaperConfigured
                  ? 'PAPER READY'
                  : 'NO KEYS'}
            </span>
          </div>
          <div className="mt-2 text-xl font-bold font-mono tabular-nums text-white">
            {shortfallData ? `${shortfallData.paperFilledOrderCount} Paper Fills` : 'Inspect Paper'}
          </div>
          <div className="mt-1 text-[11px] font-mono tabular-nums text-zinc-400">
            STOCK vs OPTION segregated
          </div>
        </button>
      </div>

      {/* SECTION 1: OPRA DATA QUALITY AUDIT */}
      {section === 'opra' && opraAudit && (
        <div className="space-y-4">
          <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <Database className="w-4 h-4 text-emerald-400" />
                  <span>OPRA Forward Snapshot Quality Audit</span>
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Strict separation between <span className="font-mono text-zinc-200">opra</span> and <span className="font-mono text-amber-300">indicative</span> quotes with immutable SHA-256 chain checks.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCaptureOpra()}
                  disabled={capturingOpra}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white transition whitespace-nowrap disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Capture Full 15-Ticker Universe</span>
                </button>
              </div>
            </div>

            {captureNotice && (
              <div className="border border-emerald-500/30 bg-emerald-500/10 text-emerald-200 rounded px-3 py-2 text-xs font-mono">
                {captureNotice}
              </div>
            )}

            {opraAudit.blockers.length > 0 && (
              <div className="border border-amber-500/30 bg-amber-500/10 rounded px-3.5 py-2.5 text-xs text-amber-200 space-y-1">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Calibration Eligibility Blockers</span>
                </div>
                <div className="font-mono text-[11px] text-amber-100/90">
                  {opraAudit.blockers.join(' · ')}
                </div>
                {opraAudit.notes.map((n, i) => (
                  <div key={i} className="text-[11px] text-amber-200/80">
                    {n}
                  </div>
                ))}
              </div>
            )}

            {/* Metrics Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-6 gap-3 border-t border-zinc-800 pt-4">
              <div>
                <div className="text-[11px] text-zinc-400">SHA-256 Verified</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                  {opraAudit.integrityVerifiedCount}/{opraAudit.totalSessions}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-400">OPRA Cal. Eligible</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-emerald-400">
                  {opraAudit.calibrationEligibleContracts}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-400">Indicative Excluded</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-amber-300">
                  {opraAudit.indicativeContracts}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-400">Quote Freshness</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                  {fmtPct(opraAudit.freshQuotePct)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-400">Bid/Ask · Greeks</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                  {fmtPct(opraAudit.bidAskCompletenessPct, 0)} · {fmtPct(opraAudit.greeksCompletenessPct, 0)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-400">Quote Age (Med / p95)</div>
                <div className="mt-1 text-base font-bold font-mono tabular-nums text-white whitespace-nowrap">
                  {opraAudit.medianQuoteAgeMs !== null
                    ? `${fmtDurationMs(opraAudit.medianQuoteAgeMs)} / ${fmtDurationMs(opraAudit.p95QuoteAgeMs)}`
                    : '—'}
                </div>
              </div>
            </div>
          </div>

          {opraAudit.totalSessions === 0 ? (
            <div className="border border-zinc-800 bg-zinc-900/40 rounded-lg p-8 text-center space-y-3">
              <p className="text-sm font-semibold text-zinc-200">
                No forward option snapshot sessions recorded in this server session yet.
              </p>
              <p className="text-xs text-zinc-400 max-w-xl mx-auto">
                Click below to collect live option contracts &amp; Greeks (auto-fallback to Alpaca Indicative feed when free plan lacks OPRA entitlement).
              </p>
              <button
                type="button"
                onClick={() => void handleCaptureOpra(['AAPL', 'SPY', 'QQQ'])}
                disabled={capturingOpra}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-zinc-950 transition"
              >
                <Database className="w-3.5 h-3.5" />
                <span>Record First Option Snapshot Batch</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              {/* Session History Table */}
              <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
                  <span className="text-xs font-bold text-white">Captured Sessions ({opraAudit.sessions.length})</span>
                  <span className="text-[11px] font-mono text-zinc-400">Immutable SHA-256 Digest</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">Session / Slot</th>
                        <th className="px-3 py-2 text-left font-medium">Feed</th>
                        <th className="px-3 py-2 text-right font-medium">Contracts</th>
                        <th className="px-3 py-2 text-right font-medium">Fresh %</th>
                        <th className="px-3 py-2 text-right font-medium">Greeks %</th>
                        <th className="px-3 py-2 text-left font-medium">SHA-256</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                      {opraAudit.sessions.map((s) => (
                        <tr key={s.recordId} className="hover:bg-zinc-800/30 text-zinc-200">
                          <td className="px-3 py-2.5 text-left font-sans">
                            <div className="font-semibold text-zinc-100">{s.nyDate} · {s.sessionSlot}</div>
                            <div className="text-[10px] font-mono text-zinc-500">{s.recordId}</div>
                          </td>
                          <td className="px-3 py-2.5">
                            <span className={`px-1.5 py-0.5 border rounded text-[10px] ${statusTagClass(s.feed === 'opra' ? 'ok' : 'warn')}`}>
                              {s.feed.toUpperCase()}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-right">{s.snapshotCount}</td>
                          <td className="px-3 py-2.5 text-right">{fmtPct(s.freshQuotePct, 0)}</td>
                          <td className="px-3 py-2.5 text-right">{fmtPct(s.greeksCompletenessPct, 0)}</td>
                          <td className="px-3 py-2.5">
                            <span className={s.integrityVerified ? 'text-emerald-400' : 'text-rose-400'}>
                              {s.integrityVerified ? 'VERIFIED' : 'INVALID'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* 15-Ticker Universe Coverage Matrix */}
              <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-white">
                    Universe Coverage ({opraAudit.universeCoverage.coveredCount}/{opraAudit.universeCoverage.targetCount})
                  </span>
                  <input
                    type="text"
                    value={opraSymbolFilter}
                    onChange={(e) => setOpraSymbolFilter(e.target.value)}
                    placeholder="Filter ticker…"
                    aria-label="Filter OPRA universe symbol"
                    className="px-2.5 py-1 rounded border border-zinc-700 bg-zinc-950 text-xs font-mono text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-emerald-500 w-36"
                  />
                </div>
                <div className="overflow-x-auto max-h-72 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-zinc-950/70 text-zinc-400 text-[11px] sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">Ticker</th>
                        <th className="px-3 py-2 text-right font-medium">Sessions</th>
                        <th className="px-3 py-2 text-right font-medium">Contracts</th>
                        <th className="px-3 py-2 text-right font-medium">OPRA Eligible</th>
                        <th className="px-3 py-2 text-right font-medium">Indicative</th>
                        <th className="px-3 py-2 text-right font-medium">Med Spread</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                      {filteredOpraSymbols.map((row) => (
                        <tr key={row.symbol} className="hover:bg-zinc-800/30 text-zinc-200">
                          <td className="px-3 py-2 font-semibold">{row.symbol}</td>
                          <td className="px-3 py-2 text-right">{row.sessionHits}</td>
                          <td className="px-3 py-2 text-right">{row.totalContracts}</td>
                          <td className="px-3 py-2 text-right text-emerald-400">{row.calibrationEligibleContracts}</td>
                          <td className="px-3 py-2 text-right text-amber-300">{row.indicativeContracts}</td>
                          <td className="px-3 py-2 text-right">{row.medianSpreadPct !== null ? `${row.medianSpreadPct.toFixed(2)}%` : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SECTION 2: BACKTEST - SHADOW PARITY */}
      {section === 'parity' && (
        <div className="space-y-4">
          <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg p-4 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
              <div className="max-w-2xl">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <GitCompare className="w-4 h-4 text-emerald-400" />
                  <span>Backtest–Shadow Statistical Parity Gate</span>
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Verifies 100% deterministic equivalence between <span className="font-mono text-zinc-200">evaluateBacktestCandidateAtBar</span> and <span className="font-mono text-zinc-200">evaluateStockCandidatePointInTime</span> with point-in-time SPY macro overlay &amp; look-ahead invariance.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  type="text"
                  value={paritySymbolsInput}
                  onChange={(e) => setParitySymbolsInput(e.target.value)}
                  aria-label="Parity audit symbols"
                  className="px-3 py-1.5 rounded border border-zinc-700 bg-zinc-950 text-xs font-mono text-zinc-100 w-44 focus:outline-none focus:border-emerald-500"
                />
                <select
                  value={parityStep}
                  onChange={(e) => setParityStep(Number(e.target.value))}
                  aria-label="Parity sampling step"
                  className="px-2.5 py-1.5 rounded border border-zinc-700 bg-zinc-950 text-xs font-mono text-zinc-200"
                >
                  <option value={3}>Step: 3 bars</option>
                  <option value={5}>Step: 5 bars</option>
                  <option value={10}>Step: 10 bars</option>
                </select>
                <button
                  type="button"
                  onClick={() => void handleRunParity()}
                  disabled={runningParity}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-zinc-950 transition whitespace-nowrap disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{runningParity ? 'Auditing…' : 'Run Live Parity Audit'}</span>
                </button>
              </div>
            </div>

            {parityError && (
              <div className="border border-rose-500/40 bg-rose-500/10 text-rose-200 rounded px-3 py-2 text-xs">
                {parityError}
              </div>
            )}

            {!parityReport ? (
              <div className="border border-zinc-800 bg-zinc-950/60 rounded p-6 text-center space-y-2">
                <p className="text-xs text-zinc-300 font-medium">
                  No statistical parity audit executed yet in this session.
                </p>
                <p className="text-[11px] text-zinc-500">
                  Run the live parity check over closed 1Y daily Yahoo bars to confirm zero Confluence 360°, ML4T 1D, and Macro Regime drift.
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-3 border-t border-zinc-800 pt-4">
                  <div>
                    <div className="text-[11px] text-zinc-400">Exact Parity</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-emerald-400">
                      {fmtPct(parityReport.parityAgreementPct)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">95% Wilson CI</div>
                    <div className="mt-1 text-sm font-bold font-mono tabular-nums text-zinc-200">
                      {parityReport.wilson95Ci
                        ? `${parityReport.wilson95Ci.lowerPct}–${parityReport.wilson95Ci.upperPct}%`
                        : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">Checkpoints (N)</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                      {parityReport.exactMatchCount}/{parityReport.sampleCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">Max Score Drift</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                      {parityReport.maxAbsScoreDrift} pts
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">ML4T Match</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                      {fmtPct(parityReport.ml4tMatchRatePct)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">Macro PIT Match</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                      {fmtPct(parityReport.macroMatchRatePct)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-zinc-400">Look-Ahead Guard</div>
                    <div className="mt-1 text-base font-bold font-mono tabular-nums text-emerald-400">
                      {fmtPct(parityReport.lookAheadInvariantRatePct)}
                    </div>
                  </div>
                </div>

                <div className="overflow-x-auto border border-zinc-800 rounded">
                  <table className="w-full text-xs">
                    <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">Symbol · Date</th>
                        <th className="px-3 py-2 text-right font-medium">Backtest Score</th>
                        <th className="px-3 py-2 text-right font-medium">Shadow Score</th>
                        <th className="px-3 py-2 text-right font-medium">ML4T 1D</th>
                        <th className="px-3 py-2 text-left font-medium">Macro PIT</th>
                        <th className="px-3 py-2 text-left font-medium">Eligible (BT/SH)</th>
                        <th className="px-3 py-2 text-left font-medium">Verdict</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                      {parityReport.observations.slice(0, 30).map((obs) => (
                        <tr key={`${obs.symbol}-${obs.barDate}`} className="hover:bg-zinc-800/30 text-zinc-200">
                          <td className="px-3 py-2">{obs.symbol} · {obs.barDate}</td>
                          <td className="px-3 py-2 text-right">{obs.backtestScore} ({obs.backtestGrade ?? '—'})</td>
                          <td className="px-3 py-2 text-right">{obs.shadowScore}</td>
                          <td className="px-3 py-2 text-right">{obs.ml4tScore ?? '—'}</td>
                          <td className="px-3 py-2 text-left text-[11px]">{obs.macroSafety ?? 'NONE'}</td>
                          <td className="px-3 py-2 text-left">
                            {obs.backtestEligible ? 'YES' : 'NO'} / {obs.shadowEligible ? 'YES' : 'NO'}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`px-1.5 py-0.5 border rounded text-[10px] ${statusTagClass(obs.fullMatch ? 'ok' : 'fail')}`}>
                              {obs.fullMatch ? 'EXACT PARITY' : obs.mismatchReasons.join(', ')}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* SECTION 3: CROSS-BOT PORTFOLIO RISK STRESS SUITE */}
      {section === 'stress' && activeStress && (
        <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg p-4 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-emerald-400" />
                <span>Cross-Bot Portfolio Risk Stress Suite</span>
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Verifies adverse spot shock with Gamma convexity, conservative <span className="font-mono text-zinc-200">±1.0</span> missing/stale option delta fallback, and independent collateral / max-loss controls.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { label: '-5%', val: -0.05 },
                { label: '-10% (Default)', val: -0.1 },
                { label: '-15%', val: -0.15 },
                { label: '-20%', val: -0.2 },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  disabled={runningStress}
                  onClick={() => void handleRunStress(opt.val)}
                  className={`px-2.5 py-1.5 rounded border text-xs font-mono font-semibold transition whitespace-nowrap ${
                    Math.abs(stressShockPct - opt.val) < 0.001
                      ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                      : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-zinc-800 pt-4 text-xs">
            <div>
              <div className="text-[11px] text-zinc-400">Suite Invariants Passed</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-emerald-400">
                {activeStress.scenariosPassed}/{activeStress.totalScenarios} ({activeStress.overallStatus})
              </div>
            </div>
            <div>
              <div className="text-[11px] text-zinc-400">Collateral &amp; 1% Max-Loss Controls</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-white">
                {activeStress.collateralAndMaxLossSeparateVerified ? 'INDEPENDENT · VERIFIED' : 'FAILED'}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-zinc-400">Missing/Stale Option Delta Policy</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-white">
                ±1.0 Signed Fallback (Never 0)
              </div>
            </div>
          </div>

          <div className="overflow-x-auto border border-zinc-800 rounded">
            <table className="w-full text-xs">
              <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Scenario</th>
                  <th className="px-3 py-2 text-left font-medium">Risk Gate</th>
                  <th className="px-3 py-2 text-right font-medium">Net Delta</th>
                  <th className="px-3 py-2 text-right font-medium">Stress Loss</th>
                  <th className="px-3 py-2 text-right font-medium">Put Collateral</th>
                  <th className="px-3 py-2 text-right font-medium">±1.0 Fallbacks</th>
                  <th className="px-3 py-2 text-left font-medium">Invariant</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                {activeStress.scenarios.map((sc) => (
                  <tr key={sc.scenarioId} className="hover:bg-zinc-800/30 text-zinc-200 align-top">
                    <td className="px-3 py-2.5 font-sans max-w-md">
                      <div className="font-semibold text-white">{sc.title}</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">{sc.description}</div>
                      <div className="text-[10px] text-zinc-500 mt-1">{sc.expectedInvariantDescription}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <span className={`px-1.5 py-0.5 border rounded text-[10px] ${statusTagClass(sc.allowNewEntries ? 'ok' : 'fail')}`}>
                        {sc.status}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right">{fmtUsd(sc.netDeltaUsd)}</td>
                    <td className="px-3 py-2.5 text-right text-rose-300">
                      {fmtUsd(sc.adverseStressLossUsd)} ({sc.adverseStressLossPct.toFixed(1)}%)
                    </td>
                    <td className="px-3 py-2.5 text-right">{fmtUsd(sc.shortPutCollateralUsd)}</td>
                    <td className="px-3 py-2.5 text-right">{sc.fallbackPositionCount}</td>
                    <td className="px-3 py-2.5">
                      <span className={`px-1.5 py-0.5 border rounded text-[10px] ${statusTagClass(sc.invariantPassed ? 'ok' : 'fail')}`}>
                        {sc.invariantPassed ? 'PASS' : 'FAIL'}
                      </span>
                      {sc.failureDetail && (
                        <div className="text-[10px] text-rose-300 mt-1">{sc.failureDetail}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SECTION 4: TRIPLE-BARRIER OUTCOME LABELLER & COMMITTEE ABLATION */}
      {section === 'ablation' && (
        <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg p-4 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
            <div className="max-w-2xl">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-emerald-400" />
                <span>Triple-Barrier Outcome Labeller &amp; AI Committee Ablation</span>
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Evaluates matured candidates using ATR <span className="font-mono text-zinc-200">-1R / +2R / 15D</span> barriers net of <span className="font-mono text-zinc-200">10 bps</span> round-trip friction — including counterfactual <span className="font-mono text-amber-300">REJECT</span> outcomes to prevent selection bias. STOCK &amp; OPTION P&amp;L are never pooled.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <input
                type="text"
                value={ablationSymbolsInput}
                onChange={(e) => setAblationSymbolsInput(e.target.value)}
                aria-label="Ablation benchmark symbols"
                className="px-3 py-1.5 rounded border border-zinc-700 bg-zinc-950 text-xs font-mono text-zinc-100 w-44 focus:outline-none focus:border-emerald-500"
              />
              <button
                type="button"
                onClick={() => void handleRunAblation()}
                disabled={runningAblation}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-zinc-950 transition whitespace-nowrap disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{runningAblation ? 'Labelling…' : 'Evaluate Triple-Barrier Ablation'}</span>
              </button>
            </div>
          </div>

          {ablationError && (
            <div className="border border-rose-500/40 bg-rose-500/10 text-rose-200 rounded px-3 py-2 text-xs">
              {ablationError}
            </div>
          )}

          {!ablationReport ? (
            <div className="border border-zinc-800 bg-zinc-950/60 rounded p-6 text-center space-y-2">
              <p className="text-xs text-zinc-300 font-medium">
                No Triple-Barrier counterfactual ablation report run yet.
              </p>
              <p className="text-[11px] text-zinc-500">
                Run over historical 1Y closed OHLCV bars to inspect deterministic Baseline vs Committee Accepted vs Counterfactual Rejected expectancy.
              </p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-t border-zinc-800 pt-4">
                <div>
                  <div className="text-[11px] text-zinc-400">Incremental Committee Δ</div>
                  <div className="mt-1 text-lg font-bold font-mono tabular-nums text-white">
                    {ablationReport.incrementalExpectancyDeltaR !== null
                      ? `${fmtNum(ablationReport.incrementalExpectancyDeltaR, 3, '+')}R`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5">Accepted mean R minus Baseline</div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">Rejection Filter Edge</div>
                  <div className="mt-1 text-lg font-bold font-mono tabular-nums text-white">
                    {ablationReport.rejectionFilterEdgeR !== null
                      ? `${fmtNum(ablationReport.rejectionFilterEdgeR, 3, '+')}R`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5">Accepted minus Counterfactual REJECT</div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">False Rejection Rate</div>
                  <div className="mt-1 text-lg font-bold font-mono tabular-nums text-amber-300">
                    {fmtPct(ablationReport.falseRejectionRatePct)}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5 font-mono tabular-nums">
                    {ablationReport.rejectedFalseNegativeCount} wins / {ablationReport.rejectedPreventedLossCount} avoided losses
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">Sample &amp; Cost Gate</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-white">
                    {ablationReport.significanceStatus}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                    {ablationReport.policy.name} · {ablationReport.policy.roundTripBps} bps RT
                  </div>
                </div>
              </div>

              {/* Bucket Comparison Table */}
              <div className="overflow-x-auto border border-zinc-800 rounded">
                <table className="w-full text-xs">
                  <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Ablation Cohort</th>
                      <th className="px-3 py-2 text-right font-medium">Closed N</th>
                      <th className="px-3 py-2 text-right font-medium">Win Rate</th>
                      <th className="px-3 py-2 text-right font-medium">95% Wilson CI</th>
                      <th className="px-3 py-2 text-right font-medium">Mean Net R</th>
                      <th className="px-3 py-2 text-right font-medium">Total R</th>
                      <th className="px-3 py-2 text-right font-medium">Avg MFE / MAE</th>
                      <th className="px-3 py-2 text-right font-medium">TP / SL / Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                    {[
                      ablationReport.baselineAll,
                      ablationReport.committeeAccepted,
                      ablationReport.committeeApproveOnly,
                      ablationReport.committeeReduceOnly,
                      ablationReport.committeeRejectedCounterfactual,
                    ].map((b) => (
                      <tr key={b.label} className="hover:bg-zinc-800/30 text-zinc-200">
                        <td className="px-3 py-2.5 font-sans font-semibold text-white">{b.label}</td>
                        <td className="px-3 py-2.5 text-right">{b.closedCount}</td>
                        <td className="px-3 py-2.5 text-right">{fmtPct(b.winRatePct)}</td>
                        <td className="px-3 py-2.5 text-right">
                          {b.winRate95Ci ? `${b.winRate95Ci.lowerPct}–${b.winRate95Ci.upperPct}%` : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right">{fmtNum(b.meanRNet, 3, '+')}R</td>
                        <td className="px-3 py-2.5 text-right">{fmtNum(b.totalRNet, 2, '+')}R</td>
                        <td className="px-3 py-2.5 text-right">
                          {fmtNum(b.avgMfeR, 2)} / {fmtNum(b.avgMaeR, 2)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {b.tpHitCount} / {b.slHitCount} / {b.timeStopCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Filter + Sample Outcomes */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {(['ALL', 'APPROVE', 'REDUCE', 'REJECT'] as const).map((tier) => (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => setAblationFilter(tier)}
                      className={`px-2.5 py-1 rounded border text-[11px] font-mono font-semibold transition ${
                        ablationFilter === tier
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {tier}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] font-mono text-zinc-400">
                  Mode: {ablationReport.evaluationMode} · Showing {filteredAblationOutcomes.length} outcomes
                </span>
              </div>

              <div className="overflow-x-auto max-h-64 overflow-y-auto border border-zinc-800 rounded">
                <table className="w-full text-xs">
                  <thead className="bg-zinc-950/70 text-zinc-400 text-[11px] sticky top-0">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Ticker · Date</th>
                      <th className="px-3 py-2 text-left font-medium">Disposition</th>
                      <th className="px-3 py-2 text-left font-medium">Dir</th>
                      <th className="px-3 py-2 text-left font-medium">Exit Barrier</th>
                      <th className="px-3 py-2 text-right font-medium">Bars</th>
                      <th className="px-3 py-2 text-right font-medium">Net R</th>
                      <th className="px-3 py-2 text-right font-medium">MFE / MAE</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                    {filteredAblationOutcomes.map((o) => (
                      <tr key={o.candidateId} className="hover:bg-zinc-800/30 text-zinc-200">
                        <td className="px-3 py-2">{o.symbol} · {o.signalDate}</td>
                        <td className="px-3 py-2">
                          <span
                            className={`px-1.5 py-0.5 border rounded text-[10px] ${statusTagClass(
                              o.disposition === 'APPROVE'
                                ? 'ok'
                                : o.disposition === 'REDUCE'
                                  ? 'warn'
                                  : 'neutral',
                            )}`}
                          >
                            {o.disposition}
                            {o.counterfactual ? ' (CF)' : ''}
                          </span>
                        </td>
                        <td className="px-3 py-2 uppercase">{o.direction || '—'}</td>
                        <td className="px-3 py-2">{o.exitReason.toUpperCase()}</td>
                        <td className="px-3 py-2 text-right">{o.barsHeld}</td>
                        <td className={`px-3 py-2 text-right font-semibold ${(o.rNet ?? 0) > 0 ? 'text-emerald-400' : (o.rNet ?? 0) < 0 ? 'text-rose-400' : 'text-zinc-300'}`}>
                          {fmtNum(o.rNet, 2, '+')}R
                        </td>
                        <td className="px-3 py-2 text-right">
                          {fmtNum(o.mfeR, 2)} / {fmtNum(o.maeR, 2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* SECTION 5: SHADOW-TO-PAPER IMPLEMENTATION SHORTFALL MONITOR */}
      {section === 'shortfall' && (
        <div className="border border-zinc-800 bg-zinc-900/50 rounded-lg p-4 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <ArrowRightLeft className="w-4 h-4 text-emerald-400" />
                <span>Shadow-to-Paper Implementation Shortfall Monitor</span>
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Measures arrival-to-fill slippage (<span className="font-mono text-zinc-200">bps</span> &amp; <span className="font-mono text-zinc-200">USD</span>) against real Alpaca Paper orders without fabricating fills. STOCK &amp; OPTION multipliers (<span className="font-mono">1x</span> vs <span className="font-mono">100x</span>) remain segregated.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleEvaluateShortfall()}
              disabled={runningShortfall}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-zinc-950 transition whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${runningShortfall ? 'animate-spin' : ''}`} />
              <span>Sync Alpaca Paper Orders</span>
            </button>
          </div>

          {shortfallError && (
            <div className="border border-rose-500/40 bg-rose-500/10 text-rose-200 rounded px-3 py-2 text-xs">
              {shortfallError}
            </div>
          )}

          {shortfallData && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-t border-zinc-800 pt-4">
                <div>
                  <div className="text-[11px] text-zinc-400">Alpaca Paper Account</div>
                  <div className="mt-1 text-base font-bold font-mono text-white">
                    {shortfallData.alpacaPaperConfigured ? 'CONNECTED' : 'UNCONFIGURED'}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5 font-mono tabular-nums">
                    {shortfallData.paperOrderCount} orders · {shortfallData.paperFilledOrderCount} filled
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">STOCK Mean Shortfall</div>
                  <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                    {shortfallData.report.stockSummary.meanShortfallBps !== null
                      ? `${shortfallData.report.stockSummary.meanShortfallBps.toFixed(1)} bps`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5 font-mono tabular-nums">
                    {shortfallData.report.stockSummary.matchedFilledCount} matched · {fmtUsd(shortfallData.report.stockSummary.totalShortfallUsd)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">OPTION Mean Shortfall</div>
                  <div className="mt-1 text-base font-bold font-mono tabular-nums text-white">
                    {shortfallData.report.optionSummary.meanShortfallBps !== null
                      ? `${shortfallData.report.optionSummary.meanShortfallBps.toFixed(1)} bps`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5 font-mono tabular-nums">
                    {shortfallData.report.optionSummary.matchedFilledCount} matched · {fmtUsd(shortfallData.report.optionSummary.totalShortfallUsd)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-zinc-400">Reconciliation Status</div>
                  <div className="mt-1 text-sm font-bold font-mono text-amber-300">
                    {shortfallData.report.status}
                  </div>
                  <div className="text-[10px] text-zinc-500 mt-0.5">Strict zero-mock-fill policy</div>
                </div>
              </div>

              {/* Manual Shadow Reference Arrival Benchmark Tester */}
              <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-4 text-xs">
                <span className="text-zinc-400 font-medium mr-1">Reconcile Shadow Arrival Ref:</span>
                <input
                  type="text"
                  value={refSymbol}
                  onChange={(e) => setRefSymbol(e.target.value.toUpperCase())}
                  aria-label="Shadow reference symbol"
                  className="px-2.5 py-1 rounded border border-zinc-700 bg-zinc-950 font-mono text-zinc-100 w-24"
                />
                <select
                  value={refSide}
                  onChange={(e) => setRefSide(e.target.value as 'BUY' | 'SELL')}
                  aria-label="Shadow reference side"
                  className="px-2 py-1 rounded border border-zinc-700 bg-zinc-950 font-mono text-zinc-200"
                >
                  <option value="BUY">BUY</option>
                  <option value="SELL">SELL</option>
                </select>
                <input
                  type="number"
                  value={refQty}
                  onChange={(e) => setRefQty(e.target.value)}
                  aria-label="Shadow reference quantity"
                  className="px-2.5 py-1 rounded border border-zinc-700 bg-zinc-950 font-mono text-zinc-100 w-20"
                />
                <input
                  type="number"
                  step="0.01"
                  value={refArrivalPrice}
                  onChange={(e) => setRefArrivalPrice(e.target.value)}
                  aria-label="Shadow arrival reference price"
                  className="px-2.5 py-1 rounded border border-zinc-700 bg-zinc-950 font-mono text-zinc-100 w-28"
                />
                <button
                  type="button"
                  onClick={() => void handleEvaluateShortfall(true)}
                  disabled={runningShortfall}
                  className="px-3 py-1 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 font-semibold text-white transition whitespace-nowrap"
                >
                  Compute Shortfall vs Paper Order
                </button>
              </div>

              {shortfallData.report.rows.length > 0 && (
                <div className="border border-zinc-800 rounded overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-zinc-800 text-xs font-bold text-white">
                    Matched Shadow vs Paper Fill Shortfall ({shortfallData.report.rows.length})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">Instrument</th>
                          <th className="px-3 py-2 text-left font-medium">Match</th>
                          <th className="px-3 py-2 text-right font-medium">Arrival</th>
                          <th className="px-3 py-2 text-right font-medium">Paper Fill</th>
                          <th className="px-3 py-2 text-right font-medium">Shortfall (bps)</th>
                          <th className="px-3 py-2 text-right font-medium">Shortfall ($)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                        {shortfallData.report.rows.map((r) => (
                          <tr key={r.decisionId} className="hover:bg-zinc-800/30 text-zinc-200">
                            <td className="px-3 py-2 font-semibold">{r.symbol} · {r.action}</td>
                            <td className="px-3 py-2 text-[11px]">{r.matchMethod}</td>
                            <td className="px-3 py-2 text-right">${r.arrivalPrice.toFixed(2)}</td>
                            <td className="px-3 py-2 text-right">{r.fillPrice !== null ? `$${r.fillPrice.toFixed(2)}` : '—'}</td>
                            <td className="px-3 py-2 text-right">{r.implementationShortfallBps !== null ? `${r.implementationShortfallBps.toFixed(1)} bps` : '—'}</td>
                            <td className="px-3 py-2 text-right">{r.shortfallUsd !== null ? `$${r.shortfallUsd.toFixed(2)}` : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {shortfallData.report.notes.length > 0 && (
                <div className="border border-zinc-800 bg-zinc-950/60 rounded px-3.5 py-2.5 text-xs text-zinc-300 space-y-1">
                  {shortfallData.report.notes.map((n, i) => (
                    <div key={i}>{n}</div>
                  ))}
                  {shortfallData.alpacaError && (
                    <div className="text-rose-300 font-mono text-[11px]">{shortfallData.alpacaError}</div>
                  )}
                </div>
              )}

              <div className="border border-zinc-800 rounded overflow-hidden">
                <div className="px-4 py-2.5 border-b border-zinc-800 text-xs font-bold text-white">
                  Recent Live Alpaca Paper Orders ({shortfallData.recentPaperOrders.length})
                </div>
                {shortfallData.recentPaperOrders.length === 0 ? (
                  <div className="p-6 text-center text-xs text-zinc-400">
                    No Paper orders returned by Alpaca Paper API yet. Submit Paper rehearsal orders from authorized Execution Ops once Gate #3 conditions are met to begin live shortfall measurement.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-zinc-950/70 text-zinc-400 text-[11px]">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">Instrument</th>
                          <th className="px-3 py-2 text-left font-medium">Class</th>
                          <th className="px-3 py-2 text-left font-medium">Side</th>
                          <th className="px-3 py-2 text-right font-medium">Qty / Filled</th>
                          <th className="px-3 py-2 text-right font-medium">Avg Fill</th>
                          <th className="px-3 py-2 text-left font-medium">Status</th>
                          <th className="px-3 py-2 text-left font-medium">Submitted</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
                        {shortfallData.recentPaperOrders.map((ord) => (
                          <tr key={ord.id} className="hover:bg-zinc-800/30 text-zinc-200">
                            <td className="px-3 py-2 font-semibold">{ord.symbol}</td>
                            <td className="px-3 py-2">{ord.asset_class}</td>
                            <td className="px-3 py-2 uppercase">{ord.side}</td>
                            <td className="px-3 py-2 text-right">{ord.filled_qty}/{ord.qty}</td>
                            <td className="px-3 py-2 text-right">
                              {ord.filled_avg_price !== null ? `$${ord.filled_avg_price.toFixed(2)}` : '—'}
                            </td>
                            <td className="px-3 py-2">{ord.status.toUpperCase()}</td>
                            <td className="px-3 py-2 text-zinc-400">{new Date(ord.submitted_at).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
