# Single-fold STOCK walk-forward evaluation

The research module `src/utils/walkForwardOptimizer.ts` adds a first, explicit train/validation/frozen-out-of-sample evaluator for the existing STOCK backtest modes.

## Window contract

All indexes are zero-based and inclusive. A fold defines:

- `train`: the parameter-ranking window;
- `validation`: the candidate-selection window;
- `outOfSample`: a final frozen evaluation window;
- `embargoBars`: unused bars separating train from validation and validation from OOS.

The current STOCK strategies can hold a trade for up to 45 bars. The evaluator therefore rejects folds with an embargo shorter than 45 bars. The training start must also leave at least 50 bars before it for the longest current strategy warm-up.

## No-lookahead execution boundary

`BacktestConfig.evaluationStartIndex` tells the simulator to retain earlier candles for indicator calculation but suppress entries before the specified bar. The same boundary is used for Trullàs, TTM Squeeze and Stacked EMA Pullback modes.

For each phase, the evaluator passes only:
- the 50 candles immediately preceding that phase's evaluation start (warm-up); and
- candles through that phase's inclusive end index.

No candles after the phase end are passed to that phase's backtest. The validation and OOS warm-up is historical information that occurred before those windows, not future data.

## Candidate selection

A candidate may change only:
- strategy mode;
- target mode;
- minimum signal-quality score;
- RSI filter.

Capital, risk per trade and the versioned cost model remain fixed from the base configuration so candidates are compared under the same execution assumptions.

Candidates are evaluated on training. The top training candidates are carried into validation. The validation winner is frozen and evaluated once on OOS. OOS results are reported with no ranking score and are never used to update the selected parameters.

The current training/validation ranking metric is net return percentage after the configured costs, subject to a minimum closed-trade count. This is a deterministic research baseline, not a claim of statistical significance.

## Explicit limitations

This is one configured fold, not yet a rolling multi-fold walk-forward optimizer. It does not implement purged label construction, Deflated Sharpe Ratio, Probability of Backtest Overfitting, Monte Carlo/block bootstrap or parameter sensitivity. The drawdown summary is based on closed-trade P&L in exit-time order rather than intraday mark-to-market equity.

The increment applies to the existing STOCK backtester. OCC option quote/IV modelling, option-specific fills, expiry, early exercise, assignment and cash settlement remain separate work.
