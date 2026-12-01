## Stock Bot indicator parity report

After running `tools.hikyuu.run_engine`, pass the original normalized Alpaca
bars and the complete Hikyuu JSON output to
`compareHikyuuIndicators` in
`server/services/hikyuuIndicatorParity.ts`. It validates engine/source
provenance, aligns rows on the New York trading date, and compares EMA(12/26),
MACD line/signal/histogram, RSI(14), and ATR(14) against the existing
`calculateIndicators` implementation from the Stock Bot.

The report excludes the first 35 bars by default and emits mean absolute error,
root mean squared error, and maximum absolute error for each field. It is
strictly diagnostic: there are no automatic pass thresholds and
`promotionEligible` is always false. EMA/MACD/RSI still need convention-specific
review before a strict parity threshold is meaningful. ATR is deliberately
marked non-comparable because Hikyuu uses SMA(True Range), while Stock Bot uses
Wilder smoothing. The report carries the Hikyuu dataset digest so downstream
research records can identify the exact input dataset.

## End-to-end API

The authenticated app endpoint `POST /api/alpaca/research/hikyuu/parity`
accepts the Hikyuu engine output and re-fetches its original Alpaca symbol/range
server-side. The endpoint checks completeness and recomputes the canonical
cross-language SHA-256 digest. HTTP 409 `HIKYUU_DATASET_CHANGED` means the data
was truncated, adjusted, or otherwise changed since the Hikyuu run. The report
is diagnostic only; the endpoint does not authorize Stock Bot entries.

The native CI workflow also generates Hikyuu output with the actual 3.0.2
extension and feeds it to this comparator against Stock Bot's TypeScript
indicator functions on identical synthetic bars. It checks row alignment and
that error metrics are produced; it does not assert numerical equivalence.
