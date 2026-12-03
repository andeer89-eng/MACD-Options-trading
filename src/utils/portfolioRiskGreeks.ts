import type { PortfolioRiskPosition } from './portfolioRiskEngine.ts';

/**
 * Minimal shape shared by the OPRA snapshot DTO returned by the Alpaca service
 * and the browser snapshot hook. Only the fields needed for risk aggregation
 * are required, so server and client callers can pass their own DTOs.
 */
export interface OpraOptionGreeksQuote {
  symbol: string;
  feed: string;
  quoteStatus?: string | null;
  quoteTimestamp?: string | null;
  theta?: number | null;
  vega?: number | null;
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isOccOption(symbol: string, assetClass?: string): boolean {
  return assetClass === 'us_option' || /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);
}

/**
 * Copies Vega/Theta from fresh OPRA snapshots onto option positions before the
 * portfolio risk evaluation. Indicative, stale or invalid quotes are ignored so
 * the risk report marks those Greeks as uncovered instead of pricing them from
 * a non-executable feed. Delta/Gamma are deliberately left untouched: dollar
 * delta also needs a trusted underlying spot, which this DTO does not carry.
 */
export function applyOpraGreeksToRiskPositions(
  positions: PortfolioRiskPosition[],
  quotes: Iterable<OpraOptionGreeksQuote>,
): PortfolioRiskPosition[] {
  const freshBySymbol = new Map<string, OpraOptionGreeksQuote>();
  for (const quote of quotes) {
    const symbol = String(quote?.symbol || '').trim().toUpperCase();
    if (!symbol) continue;
    if (String(quote.feed || '').toLowerCase() !== 'opra') continue;
    if (String(quote.quoteStatus || '').toUpperCase() !== 'FRESH') continue;
    freshBySymbol.set(symbol, quote);
  }
  if (freshBySymbol.size === 0) return positions;

  return positions.map((position) => {
    const symbol = String(position.symbol || '').trim().toUpperCase();
    if (!isOccOption(symbol, position.asset_class)) return position;
    const quote = freshBySymbol.get(symbol);
    if (!quote) return position;

    const theta = finiteOrNull(quote.theta);
    const vega = finiteOrNull(quote.vega);
    if (theta === null && vega === null) return position;

    const timestampMs = quote.quoteTimestamp ? Date.parse(quote.quoteTimestamp) : NaN;
    return {
      ...position,
      ...(vega !== null ? { vega } : {}),
      ...(theta !== null ? { theta } : {}),
      ...(Number.isFinite(timestampMs) ? { deltaTimestampMs: timestampMs } : {}),
    };
  });
}
