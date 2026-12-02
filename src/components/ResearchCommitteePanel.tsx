import React, { useState, useEffect } from 'react';
import {
  Scale,
  ShieldAlert,
  ShieldCheck,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  FileCode2,
} from 'lucide-react';
import { fetchJsonSafe } from '../utils/safeFetchJson';
import { auth } from '../lib/firebase';
import { buildFirebaseAuthHeaders } from '../utils/firebaseAuthHeaders';

export interface ResearchCommitteeResponse {
  symbol: string;
  assetClass?: 'STOCK' | 'OPTION';
  occSymbol?: string;
  direction: 'BULLISH' | 'BEARISH';
  model: string;
  promptVersion?: string;
  limitations?: string[];
  executionEligible: false;
  journal?: {
    status: 'JOURNALED' | 'NOT_JOURNALED' | 'FAILED';
    reviewId: string | null;
    reason: string | null;
    replayed: boolean;
  };
  evidencePack: {
    packId: string;
    canonicalSha256: string;
    asOf: number;
    generatedAt: number;
    sourcesCount: number;
    sources: Array<{ kind: string; provider: string; retrievedAt: number; uri?: string }>;
    risk: {
      status: string;
      allowNewEntries: boolean;
      reasons: string[];
      policyVersion: string;
    };
  };
  committee: {
    decision: 'ADVANCE_TO_JUDGE' | 'VETO';
    riskMultiplierCeiling: number;
    reasons: string[];
    model?: string;
    promptVersion?: string;
    limitations?: string[];
    executionEligible: false;
    assessments: Array<{
      role: 'STRATEGIST' | 'BULL' | 'BEAR' | 'RISK';
      finding: {
        summary: string;
        stance: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
        confidence: number;
        sourceRefs: string[];
        risks: string[];
      };
      riskControls?: {
        vetoNewRisk: boolean;
        maxRiskMultiplier: number;
        reasons: string[];
      };
    }>;
  };
  judge: {
    disposition: 'APPROVE' | 'REDUCE' | 'REJECT';
    riskMultiplierCeiling: number;
    reasons: string[];
    executionEligible: false;
    assessment: {
      summary: string;
      confidence: number;
      conflictDetected: boolean;
      evidenceCompleteness: 'COMPLETE' | 'PARTIAL' | 'INSUFFICIENT';
      sourceRefs: string[];
      stockReview?: {
        thesisInvalidationReviewed: boolean;
        fundamentalsReviewed: boolean;
      };
      optionReview?: {
        occSymbol: string;
        expirationDate: string;
        strike: number;
        bidAskSpreadPct: number;
        liquidityReviewed: boolean;
        ivAndGreeksReviewed: boolean;
        assignmentAndExerciseReviewed: boolean;
      };
    } | null;
  } | null;
}

interface ResearchCommitteePanelProps {
  symbol: string;
  direction: 'BULLISH' | 'BEARISH';
}

export const ResearchCommitteePanel: React.FC<ResearchCommitteePanelProps> = ({
  symbol,
  direction,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ResearchCommitteeResponse | null>(null);

  useEffect(() => {
    setResult(null);
    setError(null);
    setLoading(false);
  }, [symbol, direction]);

  const handleRunCommittee = async () => {
    setLoading(true);
    setError(null);
    try {
      let headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const currentUser = auth.currentUser;
      if (currentUser) {
        headers = buildFirebaseAuthHeaders(await currentUser.getIdToken(), headers);
      }
      const resp = await fetchJsonSafe<ResearchCommitteeResponse | { error?: string }>(
        '/api/research/committee',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            symbol,
            direction,
            assetClass: 'STOCK',
          }),
        },
      );
      if (!resp.ok || !resp.data || 'error' in resp.data) {
        const msg =
          (resp.data as { error?: string } | undefined)?.error ||
          `AI Investment Committee indisponibil (HTTP ${resp.status || 503}).`;
        setError(msg);
        setResult(null);
        return;
      }
      setResult(resp.data as ResearchCommitteeResponse);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Eroare la evaluarea AI Investment Committee.',
      );
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      data-testid="research-committee-panel"
      className="bg-zinc-950/85 p-4 rounded-xl border border-zinc-800 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center space-x-2">
            <Scale className="w-4 h-4 text-cyan-400" />
            <span className="font-bold text-white text-xs">
              AI Investment Committee &amp; Independent Judge
            </span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 border border-zinc-700">
              Research Only · Execuție: Dezactivată
            </span>
          </div>
          <p className="text-[11px] text-zinc-400 mt-0.5">
            Construiește Evidence Pack SHA-256 din bare 1D, Confluence 360°, ML4T și SEC EDGAR și rulează evaluarea în 4 roluri + Independent Judge.
          </p>
        </div>

        <button
          type="button"
          data-testid="run-research-committee-btn"
          onClick={handleRunCommittee}
          disabled={loading}
          className="flex items-center space-x-1.5 px-3 py-1.5 text-xs font-semibold bg-cyan-600/25 hover:bg-cyan-600/40 text-cyan-200 border border-cyan-500/40 rounded-lg transition disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{loading ? 'Analiză Committee + Judge...' : `Rulează Committee (${symbol})`}</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="research-committee-error"
          className="bg-rose-950/50 border border-rose-500/40 text-rose-200 px-3 py-2.5 rounded-lg flex items-start space-x-2 text-[11px]"
        >
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div data-testid="research-committee-result" className="space-y-3 pt-1">
          {result.journal && (
            <div
              data-testid="research-committee-journal-status"
              className={`rounded-lg border px-3 py-2 text-[10px] font-mono ${
                result.journal.status === 'JOURNALED'
                  ? 'border-emerald-500/30 bg-emerald-950/20 text-emerald-200'
                  : result.journal.status === 'FAILED'
                    ? 'border-rose-500/30 bg-rose-950/20 text-rose-200'
                    : 'border-amber-500/30 bg-amber-950/20 text-amber-200'
              }`}
            >
              <span className="font-semibold">Jurnal Committee: {result.journal.status}</span>
              {result.journal.reviewId && <span> · Review {result.journal.reviewId.slice(0, 12)}…</span>}
              {result.journal.reason && <span> · {result.journal.reason}</span>}
              {result.journal.replayed && <span> · retry idempotent</span>}
            </div>
          )}

          {/* Evidence Pack & Judge Summary Banner */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <div className="bg-zinc-900/80 border border-zinc-800 rounded-lg p-2.5 space-y-1">
              <span className="text-[10px] uppercase text-zinc-500 font-semibold flex items-center space-x-1">
                <FileCode2 className="w-3 h-3 text-indigo-400" />
                <span>Evidence Pack SHA-256</span>
              </span>
              <div className="font-mono text-[11px] text-zinc-200 truncate" title={result.evidencePack.canonicalSha256}>
                {result.evidencePack.canonicalSha256.slice(0, 18)}…
              </div>
              <div className="text-[10px] text-zinc-400">
                {result.evidencePack.sourcesCount} surse · Risc {result.evidencePack.risk.status}
              </div>
            </div>

            <div className="bg-zinc-900/80 border border-zinc-800 rounded-lg p-2.5 space-y-1">
              <span className="text-[10px] uppercase text-zinc-500 font-semibold block">
                Decizie Committee (4 Agenți)
              </span>
              <div className="flex items-center space-x-1.5">
                {result.committee.decision === 'ADVANCE_TO_JUDGE' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-rose-400" />
                )}
                <span className="font-mono font-bold text-xs text-white">
                  {result.committee.decision}
                </span>
              </div>
              <div className="text-[10px] text-zinc-400 font-mono">
                Plafon risc: {(result.committee.riskMultiplierCeiling * 100).toFixed(0)}% · {result.model}
                {result.promptVersion ? ` · v${result.promptVersion}` : ''}
              </div>
            </div>

            <div className="bg-zinc-900/80 border border-zinc-800 rounded-lg p-2.5 space-y-1">
              <span className="text-[10px] uppercase text-zinc-500 font-semibold block">
                Verdict Independent Judge
              </span>
              {result.judge ? (
                <>
                  <div className="flex items-center space-x-1.5">
                    {result.judge.disposition === 'APPROVE' ? (
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                    ) : result.judge.disposition === 'REDUCE' ? (
                      <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-rose-400" />
                    )}
                    <span
                      className={`font-mono font-bold text-xs ${
                        result.judge.disposition === 'APPROVE'
                          ? 'text-emerald-300'
                          : result.judge.disposition === 'REDUCE'
                            ? 'text-amber-300'
                            : 'text-rose-300'
                      }`}
                    >
                      {result.judge.disposition}
                    </span>
                    <span className="text-[10px] font-mono text-zinc-400">
                      ({(result.judge.riskMultiplierCeiling * 100).toFixed(0)}% risc)
                    </span>
                  </div>
                  <div className="text-[10px] text-zinc-400 truncate" title={result.judge.assessment?.summary}>
                    {result.judge.assessment?.summary || result.judge.reasons[0]}
                  </div>
                </>
              ) : (
                <div className="text-[11px] text-rose-300 font-mono">
                  Oprit la nivelul Committee (VETO)
                </div>
              )}
            </div>
          </div>

          {/* 4-Role Agent Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {result.committee.assessments.map((agent) => (
              <div
                key={agent.role}
                className="bg-zinc-900/60 border border-zinc-800/80 rounded-lg p-3 space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono font-bold text-[11px] text-white">
                    {agent.role}
                  </span>
                  <div className="flex items-center space-x-2 font-mono text-[10px]">
                    <span
                      className={
                        agent.finding.stance === 'BULLISH'
                          ? 'text-emerald-400'
                          : agent.finding.stance === 'BEARISH'
                            ? 'text-rose-400'
                            : 'text-zinc-400'
                      }
                    >
                      {agent.finding.stance}
                    </span>
                    <span className="text-zinc-400">
                      {Math.round(agent.finding.confidence * 100)}% conf.
                    </span>
                  </div>
                </div>
                <p className="text-[11px] text-zinc-300 leading-snug">
                  {agent.finding.summary}
                </p>
                {agent.riskControls && (
                  <div className="text-[10px] font-mono text-amber-300">
                    Veto: {agent.riskControls.vetoNewRisk ? 'DA' : 'NU'} · Plafon: {(agent.riskControls.maxRiskMultiplier * 100).toFixed(0)}%
                  </div>
                )}
                <div className="text-[10px] text-zinc-500 font-mono">
                  Surse: {agent.finding.sourceRefs.join(', ')}
                </div>
              </div>
            ))}
          </div>

          {result.limitations && result.limitations.length > 0 && (
            <div className="bg-zinc-900/50 border border-zinc-800/80 rounded-lg px-3 py-2 text-[10px] text-zinc-400 space-y-0.5">
              <div className="font-mono uppercase text-zinc-500 font-semibold">Limitări Audit &amp; Governance</div>
              {result.limitations.slice(0, 3).map((item, idx) => (
                <div key={idx}>· {item}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
