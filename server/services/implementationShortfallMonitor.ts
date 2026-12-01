import type { AlpacaOrderItem } from './alpaca.ts';
import type { BotDecisionSnapshot } from './predictionJournal.ts';

export interface ShadowExecutionReference {
  decisionId: string;
  botId: 'STOCK_BOT' | 'OPTION_BOT';
  assetClass: 'STOCK' | 'OPTION';
  symbol: string;
  contractId?: string;
  action: 'BUY' | 'SELL';
  intendedQty: number;
  arrivalPrice: number;
  expectedHalfSpreadBps?: number | null;
  createdAtMs: number;
  strategyId?: string;
}

export interface ShortfallComparisonRow {
  decisionId: string;
  botId: 'STOCK_BOT' | 'OPTION_BOT';
  assetClass: 'STOCK' | 'OPTION';
  symbol: string;
  contractId?: string;
  action: 'BUY' | 'SELL';
  intendedQty: number;
  filledQty: number;
  fillRatePct: number;
  arrivalPrice: number;
  fillPrice: number | null;
  expectedHalfSpreadBps: number | null;
  implementationShortfallBps: number | null;
  excessOverExpectedSpreadBps: number | null;
  shortfallUsd: number | null;
  executionLatencyMs: number | null;
  matchMethod: 'CLIENT_ORDER_ID' | 'SYMBOL_TIME_WINDOW' | 'UNFILLED_OR_NO_ORDER';
  paperOrderId: string | null;
  paperOrderStatus: string;
}

export interface AssetClassShortfallSummary {
  assetClass: 'STOCK' | 'OPTION';
  proposalCount: number;
  matchedFilledCount: number;
  unfilledCount: number;
  partialFillCount: number;
  fillRatePct: number | null;
  meanShortfallBps: number | null;
  medianShortfallBps: number | null;
  totalShortfallUsd: number;
  meanExecutionLatencyMs: number | null;
}

export interface ImplementationShortfallReport {
  schemaVersion: '1.0.0';
  evaluatedAt: string;
  status: 'OK' | 'NO_PAPER_FILL_EVIDENCE' | 'NO_SHADOW_PROPOSALS';
  matchWindowMs: number;
  stockSummary: AssetClassShortfallSummary;
  optionSummary: AssetClassShortfallSummary;
  rows: ShortfallComparisonRow[];
  notes: string[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Number(val.toFixed(2));
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(2));
}

export function extractShadowReferencesFromBotDecisions(
  decisions: BotDecisionSnapshot[],
  arrivalPriceResolver?: (decision: BotDecisionSnapshot) => number | null,
): ShadowExecutionReference[] {
  const out: ShadowExecutionReference[] = [];
  for (const d of decisions) {
    if (d.decisionType !== 'ENTRY_PROPOSAL' || d.disposition !== 'APPROVE') continue;
    if (!d.action || !d.quantity || d.quantity <= 0) continue;
    const price = arrivalPriceResolver ? arrivalPriceResolver(d) : null;
    if (price === null || !Number.isFinite(price) || price <= 0) continue;
    out.push({
      decisionId: d.decisionId,
      botId: d.botId,
      assetClass: d.assetClass,
      symbol: d.symbol,
      ...(d.contractId ? { contractId: d.contractId } : {}),
      action: d.action,
      intendedQty: d.quantity,
      arrivalPrice: price,
      createdAtMs: d.createdAt,
      strategyId: d.strategyId,
    });
  }
  return out;
}

function summarizeAssetClass(
  assetClass: 'STOCK' | 'OPTION',
  rows: ShortfallComparisonRow[],
): AssetClassShortfallSummary {
  const scoped = rows.filter((r) => r.assetClass === assetClass);
  const matched = scoped.filter((r) => r.fillPrice !== null && r.filledQty > 0);
  const unfilledCount = scoped.filter((r) => r.matchMethod === 'UNFILLED_OR_NO_ORDER').length;
  const partialFillCount = matched.filter((r) => r.filledQty < r.intendedQty).length;
  const totalIntended = scoped.reduce((acc, r) => acc + r.intendedQty, 0);
  const totalFilled = scoped.reduce((acc, r) => acc + r.filledQty, 0);

  const bpsList = matched
    .map((r) => r.implementationShortfallBps)
    .filter((v): v is number => v !== null);
  const usdTotal = matched.reduce((acc, r) => acc + (r.shortfallUsd ?? 0), 0);
  const latencies = matched
    .map((r) => r.executionLatencyMs)
    .filter((v): v is number => v !== null);

  return {
    assetClass,
    proposalCount: scoped.length,
    matchedFilledCount: matched.length,
    unfilledCount,
    partialFillCount,
    fillRatePct: totalIntended > 0 ? Number(((totalFilled / totalIntended) * 100).toFixed(2)) : null,
    meanShortfallBps: mean(bpsList),
    medianShortfallBps: median(bpsList),
    totalShortfallUsd: Number(usdTotal.toFixed(2)),
    meanExecutionLatencyMs: mean(latencies),
  };
}

/**
 * Compares Shadow entry proposals (with expected arrival price / NBBO half-spread)
 * against actual Alpaca Paper orders & fills, strictly separating STOCK and OPTION multipliers.
 */
export function evaluateImplementationShortfall(params: {
  proposals: ShadowExecutionReference[];
  paperOrders: AlpacaOrderItem[];
  matchWindowMs?: number;
  nowMs?: number;
}): ImplementationShortfallReport {
  const evaluatedAt = new Date(params.nowMs ?? Date.now()).toISOString();
  const matchWindowMs = Math.max(60_000, Math.floor(params.matchWindowMs ?? 4 * 3_600_000));
  const sortedProposals = [...params.proposals].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const availableOrders = [...params.paperOrders].sort(
    (a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at),
  );
  const usedOrderIds = new Set<string>();
  const rows: ShortfallComparisonRow[] = [];

  for (const proposal of sortedProposals) {
    const targetInstrument = (proposal.contractId || proposal.symbol).trim().toUpperCase();
    const expectedSide = proposal.action.toLowerCase();
    const expectedAssetClass = proposal.assetClass === 'OPTION' ? 'us_option' : 'us_equity';

    let matchedOrder: AlpacaOrderItem | undefined = availableOrders.find(
      (o) => !usedOrderIds.has(o.id) && o.client_order_id === proposal.decisionId,
    );
    let matchMethod: ShortfallComparisonRow['matchMethod'] = matchedOrder
      ? 'CLIENT_ORDER_ID'
      : 'UNFILLED_OR_NO_ORDER';

    if (!matchedOrder) {
      matchedOrder = availableOrders.find((o) => {
        if (usedOrderIds.has(o.id)) return false;
        if (o.symbol.trim().toUpperCase() !== targetInstrument) return false;
        if (o.side.toLowerCase() !== expectedSide) return false;
        if (o.asset_class && o.asset_class !== expectedAssetClass) return false;
        const submittedMs = Date.parse(o.submitted_at);
        if (!Number.isFinite(submittedMs)) return false;
        return (
          submittedMs >= proposal.createdAtMs - 60_000 &&
          submittedMs <= proposal.createdAtMs + matchWindowMs
        );
      });
      if (matchedOrder) matchMethod = 'SYMBOL_TIME_WINDOW';
    }

    if (matchedOrder) {
      usedOrderIds.add(matchedOrder.id);
    }

    const filledQty = matchedOrder ? Math.max(0, Number(matchedOrder.filled_qty) || 0) : 0;
    const fillPrice =
      matchedOrder &&
      typeof matchedOrder.filled_avg_price === 'number' &&
      Number.isFinite(matchedOrder.filled_avg_price) &&
      matchedOrder.filled_avg_price > 0 &&
      filledQty > 0
        ? matchedOrder.filled_avg_price
        : null;

    const multiplier = proposal.assetClass === 'OPTION' ? 100 : 1;
    const directionSign = proposal.action === 'BUY' ? 1 : -1;

    let implementationShortfallBps: number | null = null;
    let excessOverExpectedSpreadBps: number | null = null;
    let shortfallUsd: number | null = null;

    if (fillPrice !== null && proposal.arrivalPrice > 0) {
      const rawSlip = directionSign * (fillPrice - proposal.arrivalPrice);
      implementationShortfallBps = Number(
        ((rawSlip / proposal.arrivalPrice) * 10_000).toFixed(2),
      );
      shortfallUsd = Number((rawSlip * filledQty * multiplier).toFixed(2));
      if (
        typeof proposal.expectedHalfSpreadBps === 'number' &&
        Number.isFinite(proposal.expectedHalfSpreadBps)
      ) {
        excessOverExpectedSpreadBps = Number(
          (implementationShortfallBps - proposal.expectedHalfSpreadBps).toFixed(2),
        );
      }
    }

    const filledAtMs = matchedOrder?.filled_at ? Date.parse(matchedOrder.filled_at) : NaN;
    const submittedMs = matchedOrder?.submitted_at ? Date.parse(matchedOrder.submitted_at) : NaN;
    const refEndMs = Number.isFinite(filledAtMs) ? filledAtMs : submittedMs;
    const executionLatencyMs =
      matchedOrder && Number.isFinite(refEndMs)
        ? Math.max(0, Math.round(refEndMs - proposal.createdAtMs))
        : null;

    rows.push({
      decisionId: proposal.decisionId,
      botId: proposal.botId,
      assetClass: proposal.assetClass,
      symbol: proposal.symbol,
      ...(proposal.contractId ? { contractId: proposal.contractId } : {}),
      action: proposal.action,
      intendedQty: proposal.intendedQty,
      filledQty,
      fillRatePct: Number(((filledQty / Math.max(1e-9, proposal.intendedQty)) * 100).toFixed(2)),
      arrivalPrice: proposal.arrivalPrice,
      fillPrice,
      expectedHalfSpreadBps: proposal.expectedHalfSpreadBps ?? null,
      implementationShortfallBps,
      excessOverExpectedSpreadBps,
      shortfallUsd,
      executionLatencyMs,
      matchMethod,
      paperOrderId: matchedOrder?.id ?? null,
      paperOrderStatus: matchedOrder?.status ?? 'NO_PAPER_ORDER',
    });
  }

  const stockSummary = summarizeAssetClass('STOCK', rows);
  const optionSummary = summarizeAssetClass('OPTION', rows);
  const totalMatchedFills =
    stockSummary.matchedFilledCount + optionSummary.matchedFilledCount;

  let status: ImplementationShortfallReport['status'] = 'OK';
  const notes: string[] = [];

  if (sortedProposals.length === 0) {
    status = 'NO_SHADOW_PROPOSALS';
    notes.push(
      'No approved Shadow proposals with arrival reference prices have been recorded yet.',
    );
  } else if (totalMatchedFills === 0) {
    status = 'NO_PAPER_FILL_EVIDENCE';
    notes.push(
      'Shadow proposals exist, but 0 matching Alpaca Paper fills were found within the execution window. Synthetic fills are never fabricated.',
    );
  } else {
    notes.push(
      `Matched ${totalMatchedFills}/${sortedProposals.length} Shadow proposals against verified Alpaca Paper fills.`,
    );
  }

  return {
    schemaVersion: '1.0.0',
    evaluatedAt,
    status,
    matchWindowMs,
    stockSummary,
    optionSummary,
    rows,
    notes,
  };
}
