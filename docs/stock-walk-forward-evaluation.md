# STOCK walk-forward evaluation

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

The single-fold API evaluates one explicitly configured fold. The rolling API evaluates multiple disjoint OOS folds in chronological order; every later training window must start after the previous OOS window ends. Neither API yet implements purged label construction, Deflated Sharpe Ratio, Probability of Backtest Overfitting, Monte Carlo/block bootstrap or parameter sensitivity. Drawdown summaries are based on closed-trade P&L in exit-time order rather than intraday mark-to-market equity.

The increment applies to the existing STOCK backtester. OCC option quote/IV modelling, option-specific fills, expiry, early exercise, assignment and cash settlement remain separate work.

## Rolling multi-fold evaluation

`runRollingWalkForwardOptimization` evaluates an ordered array of folds. Each fold repeats the train → validation → frozen-OOS process independently. The next fold's training period must begin after the previous fold's OOS end; only then may those previously observed OOS bars become historical input for the later fold.

The report includes the selected candidate per fold and OOS-only aggregates for trade count, wins/losses, gross/net P&L, fixed-capital net return and per-fold closed-trade drawdown. It also reports how many folds met the configured minimum OOS trade count.

The total OOS return is explicitly calculated as the sum of fold OOS net P&L divided by one fixed starting balance. It is not a compounded equity curve because each fold's underlying backtest is initialized separately. Drawdown is reported as the worst and mean fold drawdown, not as a continuous portfolio drawdown across folds.

OOS metrics remain report-only and do not influence any fold's candidate selection.


## Hikyuu native walk-forward boundary

The TypeScript Stock Bot walk-forward evaluator and Hikyuu's native
`SYS_WalkForward` serve different purposes. The former evaluates the existing
Stock Bot strategy modes and their bounded configuration fields. The latter is
an independent research baseline using native Hikyuu EMA-crossover systems,
`SE_PerformanceOptimal`, and rolling train/test windows. Their results must
not be mixed or treated as identical strategy implementations. The Hikyuu
runner's cost model, share sizing and OOS NAV are recorded with every output.
