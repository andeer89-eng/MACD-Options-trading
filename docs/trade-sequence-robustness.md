# STOCK trade-sequence Monte Carlo diagnostics

The module `src/utils/tradeSequenceRobustness.ts` adds deterministic resampling diagnostics for the net P&L series of one STOCK strategy.

## Input contract

Use the output of one STOCK backtest run. The convenience adapter `runBacktestTradeSequenceRobustness` reads `netPnl` from closed trades and the initial balance from the backtest configuration; end-of-window open trades are automatically excluded. Do not mix strategies, assets, portfolios, or folds into one input series.

Example:

```ts
const robustness = runBacktestTradeSequenceRobustness({
  backtestResult,
  options: {
    iterations: 2_000,
    randomSeed: 20261129,
    blockLength: 5,
    minimumTradesForSufficiency: 30,
    equityThresholdPct: 50,
  },
});
```

For callers that already own a validated closed-trade series, the lower-level `runTradeSequenceRobustness` function also accepts `closedTradeNetPnls` and `initialBalance` directly.

## Methods

**IID trade bootstrap** samples the original closed-trade P&L observations with replacement. It estimates the dispersion of terminal net P&L, loss probability, user-threshold breach probability and max drawdown under an independent-trade resampling assumption.

**Circular moving-block bootstrap** samples short, contiguous blocks of adjacent trade outcomes with replacement. It retains some local serial clustering in wins/losses and P&L values. The block length is configurable and should be stress-tested; the default is up to five trades.

**Sequence permutation** shuffles the original trade outcomes without replacement. It preserves the exact trade set and terminal total P&L while estimating how sensitive maximum drawdown and threshold breaches are to trade ordering. It does not estimate expectancy uncertainty.

All methods use the same fixed number of observations as the original sample, a seeded PRNG and deterministic quantiles. Re-running the same input and seed returns the same report.

## Controls and resource limits

- Default 1,000 iterations; supported range 100–20,000.
- Maximum 10,000 closed trades.
- Iterations multiplied by observation count cannot exceed 20 million.
- Block length must be an integer from one through the sample size.
- Default minimum sample-size flag is 30 closed trades. Falling below it does not suppress diagnostics; the report marks `sufficientlySampled: false`.
- The equity breach threshold defaults to 50% of the starting balance. It is an explicit research threshold, not a broker liquidation rule or a contractual risk boundary.
- Invalid, non-finite or arithmetically unsafe inputs fail closed.

## Interpretation

The report returns 5th, 50th and 95th percentile net P&L, mean net P&L, probability of loss, probability of breaching the configured equity threshold, and median/95th percentile maximum drawdown for both bootstrap methods. The permutation report isolates order-dependent drawdown risk while keeping terminal net P&L fixed.

A sample-size flag is not a statistical significance claim. This tool is one component of the roadmap's Statistical Robustness Suite; it does not implement Deflated Sharpe Ratio, Probability of Backtest Overfitting, purged/embargoed label validation, parameter sensitivity, regime analysis or cost stress testing.

## Limitations

- Resampling operates on a single strategy's trade-level net P&L; it does not preserve simultaneous cross-asset or cross-strategy dependence.
- It does not reconstruct holding periods, overlapping positions, time-varying capital use, position sizing changes or intratrade mark-to-market excursions.
- Circular blocks preserve only local adjacency over the chosen block length and do not establish stationarity.
- The equity threshold is an illustrative user-defined boundary; it is not a calibrated risk-of-ruin estimate.
- OPTION tail risk, Greeks, IV, liquidity, early exercise, assignment, contract adjustments and cash settlement require a separate options-specific model.
