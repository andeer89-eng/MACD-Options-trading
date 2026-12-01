import {
  DEFAULT_OPRA_UNIVERSE_15,
  verifyOpraSnapshotRecord,
  type CanonicalOpraContractSnapshot,
  type OpraUniverseSessionRecord,
} from './opraSnapshotRecorder.ts';

export type OpraAuditStatus =
  | 'PASS'
  | 'INDICATIVE_ONLY_DEV'
  | 'DEGRADED'
  | 'FAIL';

export interface OpraSessionAuditRow {
  recordId: string;
  nyDate: string;
  sessionSlot: OpraUniverseSessionRecord['sessionSlot'];
  capturedAt: string;
  feed: OpraUniverseSessionRecord['feed'];
  dataQualityStatus: OpraUniverseSessionRecord['dataQualityStatus'];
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
}

export interface OpraUnderlyingCoverageRow {
  symbol: string;
  sessionHits: number;
  totalContracts: number;
  opraContracts: number;
  indicativeContracts: number;
  calibrationEligibleContracts: number;
  freshContracts: number;
  medianSpreadPct: number | null;
}

export interface OpraDataQualityAuditReport {
  schemaVersion: '1.0.0';
  auditedAt: string;
  auditStatus: OpraAuditStatus;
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
  maxQuoteAgeMs: number | null;
  opraMedianSpreadPct: number | null;
  indicativeMedianSpreadPct: number | null;
  universeCoverage: {
    targetCount: number;
    coveredCount: number;
    coveragePct: number;
    coveredSymbols: string[];
    missingSymbols: string[];
    perSymbol: OpraUnderlyingCoverageRow[];
  };
  blockers: string[];
  notes: string[];
  sessions: OpraSessionAuditRow[];
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Number(val.toFixed(4));
}

function pctOf(part: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((part / total) * 100).toFixed(2));
}

function hasValidBidAsk(c: CanonicalOpraContractSnapshot): boolean {
  return (
    typeof c.bidPrice === 'number' &&
    Number.isFinite(c.bidPrice) &&
    c.bidPrice > 0 &&
    typeof c.askPrice === 'number' &&
    Number.isFinite(c.askPrice) &&
    c.askPrice >= c.bidPrice
  );
}

function hasValidSizes(c: CanonicalOpraContractSnapshot): boolean {
  return (
    typeof c.bidSize === 'number' &&
    Number.isFinite(c.bidSize) &&
    c.bidSize > 0 &&
    typeof c.askSize === 'number' &&
    Number.isFinite(c.askSize) &&
    c.askSize > 0
  );
}

function hasCompleteGreeks(c: CanonicalOpraContractSnapshot): boolean {
  return [c.delta, c.gamma, c.theta, c.vega].every(
    (g) => typeof g === 'number' && Number.isFinite(g),
  );
}

export function auditOpraSnapshotHistory(
  records: OpraUniverseSessionRecord[],
  options: {
    targetUniverse?: readonly string[];
    nowMs?: number;
  } = {},
): OpraDataQualityAuditReport {
  const auditedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const targetUniverse = [
    ...new Set(
      (options.targetUniverse && options.targetUniverse.length > 0
        ? options.targetUniverse
        : DEFAULT_OPRA_UNIVERSE_15
      ).map((s) => String(s).trim().toUpperCase()),
    ),
  ];

  const sortedRecords = [...records].sort(
    (a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt),
  );

  const tamperedRecordIds: string[] = [];
  let integrityVerifiedCount = 0;
  let opraSessions = 0;
  let indicativeSessions = 0;
  let mixedSessions = 0;
  let emptyOrErroredSessions = 0;

  const allContracts: CanonicalOpraContractSnapshot[] = [];
  const allAges: number[] = [];
  const opraSpreads: number[] = [];
  const indicativeSpreads: number[] = [];
  const sessionRows: OpraSessionAuditRow[] = [];

  const symbolStats = new Map<
    string,
    {
      sessionsSeen: Set<string>;
      totalContracts: number;
      opraContracts: number;
      indicativeContracts: number;
      calibrationEligibleContracts: number;
      freshContracts: number;
      spreads: number[];
    }
  >();

  for (const sym of targetUniverse) {
    symbolStats.set(sym, {
      sessionsSeen: new Set(),
      totalContracts: 0,
      opraContracts: 0,
      indicativeContracts: 0,
      calibrationEligibleContracts: 0,
      freshContracts: 0,
      spreads: [],
    });
  }

  for (const record of sortedRecords) {
    const integrityVerified = verifyOpraSnapshotRecord(record);
    if (integrityVerified) {
      integrityVerifiedCount += 1;
    } else {
      tamperedRecordIds.push(record.recordId);
    }

    if (record.feed === 'opra') opraSessions += 1;
    else if (record.feed === 'indicative') indicativeSessions += 1;
    else mixedSessions += 1;

    const contracts = Array.isArray(record.contracts) ? record.contracts : [];
    const errors = Array.isArray(record.errors) ? record.errors : [];
    if (contracts.length === 0 || errors.length > 0) {
      emptyOrErroredSessions += 1;
    }

    const sessionAges: number[] = [];
    const sessionSpreads: number[] = [];
    let sessionFresh = 0;
    let sessionBidAsk = 0;
    let sessionGreeks = 0;
    let sessionOi = 0;
    let sessionEligible = 0;
    let sessionIndicative = 0;

    for (const c of contracts) {
      allContracts.push(c);
      if (c.quoteStatus === 'FRESH') sessionFresh += 1;
      if (hasValidBidAsk(c)) sessionBidAsk += 1;
      if (hasCompleteGreeks(c)) sessionGreeks += 1;
      if (typeof c.openInterest === 'number' && Number.isFinite(c.openInterest)) {
        sessionOi += 1;
      }
      if (c.calibrationEligible && c.feed === 'opra') {
        sessionEligible += 1;
      }
      if (c.feed === 'indicative') {
        sessionIndicative += 1;
      }
      if (typeof c.quoteAgeMs === 'number' && Number.isFinite(c.quoteAgeMs) && c.quoteAgeMs >= 0) {
        sessionAges.push(c.quoteAgeMs);
        allAges.push(c.quoteAgeMs);
      }
      if (typeof c.spreadPercent === 'number' && Number.isFinite(c.spreadPercent) && c.spreadPercent >= 0) {
        sessionSpreads.push(c.spreadPercent);
        if (c.feed === 'opra' && c.calibrationEligible) {
          opraSpreads.push(c.spreadPercent);
        } else if (c.feed === 'indicative') {
          indicativeSpreads.push(c.spreadPercent);
        }
      }

      const sym = String(c.underlyingSymbol || '').trim().toUpperCase();
      if (sym) {
        if (!symbolStats.has(sym)) {
          symbolStats.set(sym, {
            sessionsSeen: new Set(),
            totalContracts: 0,
            opraContracts: 0,
            indicativeContracts: 0,
            calibrationEligibleContracts: 0,
            freshContracts: 0,
            spreads: [],
          });
        }
        const entry = symbolStats.get(sym)!;
        entry.sessionsSeen.add(record.recordId);
        entry.totalContracts += 1;
        if (c.feed === 'opra') entry.opraContracts += 1;
        else entry.indicativeContracts += 1;
        if (c.calibrationEligible && c.feed === 'opra') entry.calibrationEligibleContracts += 1;
        if (c.quoteStatus === 'FRESH') entry.freshContracts += 1;
        if (typeof c.spreadPercent === 'number' && Number.isFinite(c.spreadPercent)) {
          entry.spreads.push(c.spreadPercent);
        }
      }
    }

    const sessionBlockers: string[] = [];
    if (!integrityVerified) sessionBlockers.push('SHA256_INTEGRITY_MISMATCH');
    if (record.feed !== 'opra') sessionBlockers.push(`FEED_${record.feed.toUpperCase()}_EXCLUDED_FROM_OPRA_CALIBRATION`);
    if (contracts.length === 0) sessionBlockers.push('ZERO_CONTRACTS_CAPTURED');
    if (errors.length > 0) sessionBlockers.push(`CAPTURE_ERRORS_${errors.length}`);

    sessionRows.push({
      recordId: record.recordId,
      nyDate: record.nyDate,
      sessionSlot: record.sessionSlot,
      capturedAt: record.capturedAt,
      feed: record.feed,
      dataQualityStatus: record.dataQualityStatus,
      calibrationEligible: record.calibrationEligible,
      integrityVerified,
      snapshotCount: contracts.length,
      eligibleContractCount: sessionEligible,
      indicativeContractCount: sessionIndicative,
      freshQuotePct: pctOf(sessionFresh, contracts.length),
      bidAskCompletenessPct: pctOf(sessionBidAsk, contracts.length),
      greeksCompletenessPct: pctOf(sessionGreeks, contracts.length),
      openInterestCompletenessPct: pctOf(sessionOi, contracts.length),
      medianQuoteAgeMs: median(sessionAges),
      p95QuoteAgeMs: percentile(sessionAges, 95),
      medianSpreadPct: median(sessionSpreads),
      errorCount: errors.length,
      canonicalSha256: record.canonicalSha256,
      blockers: sessionBlockers,
    });
  }

  const totalContracts = allContracts.length;
  const opraContracts = allContracts.filter((c) => c.feed === 'opra').length;
  const indicativeContracts = allContracts.filter((c) => c.feed === 'indicative').length;
  const calibrationEligibleContracts = allContracts.filter(
    (c) => c.feed === 'opra' && c.calibrationEligible,
  ).length;
  const freshQuoteCount = allContracts.filter((c) => c.quoteStatus === 'FRESH').length;
  const bidAskCount = allContracts.filter(hasValidBidAsk).length;
  const sizesCount = allContracts.filter(hasValidSizes).length;
  const ivCount = allContracts.filter(
    (c) => typeof c.impliedVolatility === 'number' && Number.isFinite(c.impliedVolatility),
  ).length;
  const greeksCount = allContracts.filter(hasCompleteGreeks).length;
  const oiCount = allContracts.filter(
    (c) => typeof c.openInterest === 'number' && Number.isFinite(c.openInterest),
  ).length;

  const freshQuotePct = pctOf(freshQuoteCount, totalContracts);
  const bidAskCompletenessPct = pctOf(bidAskCount, totalContracts);
  const sizesCompletenessPct = pctOf(sizesCount, totalContracts);
  const ivCompletenessPct = pctOf(ivCount, totalContracts);
  const greeksCompletenessPct = pctOf(greeksCount, totalContracts);
  const openInterestCompletenessPct = pctOf(oiCount, totalContracts);

  const perSymbol: OpraUnderlyingCoverageRow[] = [...symbolStats.entries()]
    .map(([symbol, st]) => ({
      symbol,
      sessionHits: st.sessionsSeen.size,
      totalContracts: st.totalContracts,
      opraContracts: st.opraContracts,
      indicativeContracts: st.indicativeContracts,
      calibrationEligibleContracts: st.calibrationEligibleContracts,
      freshContracts: st.freshContracts,
      medianSpreadPct: median(st.spreads),
    }))
    .sort((a, b) => b.totalContracts - a.totalContracts || a.symbol.localeCompare(b.symbol));

  const coveredSymbols = targetUniverse.filter(
    (sym) => (symbolStats.get(sym)?.totalContracts ?? 0) > 0,
  );
  const missingSymbols = targetUniverse.filter(
    (sym) => (symbolStats.get(sym)?.totalContracts ?? 0) === 0,
  );
  const coveragePct = pctOf(coveredSymbols.length, targetUniverse.length);

  const blockers: string[] = [];
  const notes: string[] = [];

  if (sortedRecords.length === 0) {
    blockers.push('NO_SNAPSHOT_SESSIONS_RECORDED');
  }
  if (tamperedRecordIds.length > 0) {
    blockers.push(`INTEGRITY_FAILURE_ON_${tamperedRecordIds.length}_SESSION(S)`);
  }
  if (opraContracts === 0 && indicativeContracts > 0) {
    blockers.push('OPRA_FEED_NOT_ENTITLED_INDICATIVE_ONLY');
    notes.push(
      'Captured contracts are 100% Alpaca indicative pricing; strictly excluded from OPRA spread & liquidity calibration.',
    );
  }
  if (totalContracts === 0 && sortedRecords.length > 0) {
    blockers.push('ZERO_OPTION_CONTRACTS_CAPTURED');
  }
  if (totalContracts > 0 && freshQuotePct < 80) {
    blockers.push(`LOW_QUOTE_FRESHNESS_${freshQuotePct}PCT`);
  }
  if (totalContracts > 0 && bidAskCompletenessPct < 80) {
    blockers.push(`LOW_BID_ASK_COMPLETENESS_${bidAskCompletenessPct}PCT`);
  }
  if (coveredSymbols.length > 0 && missingSymbols.length > 0) {
    notes.push(
      `Universe coverage: ${coveredSymbols.length}/${targetUniverse.length} symbols captured (${missingSymbols.length} pending).`,
    );
  }

  let auditStatus: OpraAuditStatus = 'PASS';
  if (sortedRecords.length === 0 || tamperedRecordIds.length > 0) {
    auditStatus = 'FAIL';
  } else if (opraContracts === 0 && indicativeContracts > 0) {
    auditStatus =
      freshQuotePct >= 80 && bidAskCompletenessPct >= 80 ? 'INDICATIVE_ONLY_DEV' : 'DEGRADED';
  } else if (
    calibrationEligibleContracts === 0 ||
    freshQuotePct < 80 ||
    bidAskCompletenessPct < 80 ||
    emptyOrErroredSessions > 0 ||
    coveragePct < 50
  ) {
    auditStatus = 'DEGRADED';
  }

  const calibrationReadyForOptionBacktest =
    tamperedRecordIds.length === 0 &&
    opraSessions > 0 &&
    calibrationEligibleContracts > 0 &&
    freshQuotePct >= 80 &&
    bidAskCompletenessPct >= 80;

  return {
    schemaVersion: '1.0.0',
    auditedAt,
    auditStatus,
    calibrationReadyForOptionBacktest,
    totalSessions: sortedRecords.length,
    opraSessions,
    indicativeSessions,
    mixedSessions,
    emptyOrErroredSessions,
    integrityVerifiedCount,
    tamperedRecordIds,
    totalContracts,
    opraContracts,
    indicativeContracts,
    calibrationEligibleContracts,
    freshQuoteCount,
    freshQuotePct,
    bidAskCompletenessPct,
    sizesCompletenessPct,
    ivCompletenessPct,
    greeksCompletenessPct,
    openInterestCompletenessPct,
    medianQuoteAgeMs: median(allAges),
    p95QuoteAgeMs: percentile(allAges, 95),
    maxQuoteAgeMs: allAges.length ? Math.max(...allAges) : null,
    opraMedianSpreadPct: median(opraSpreads),
    indicativeMedianSpreadPct: median(indicativeSpreads),
    universeCoverage: {
      targetCount: targetUniverse.length,
      coveredCount: coveredSymbols.length,
      coveragePct,
      coveredSymbols,
      missingSymbols,
      perSymbol,
    },
    blockers,
    notes,
    sessions: sessionRows,
  };
}
