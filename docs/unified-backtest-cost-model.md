# Unified deterministic STOCK backtest cost model

The STOCK backtester uses one versioned cost policy across Trullàs divergence, TTM Squeeze and Stacked EMA Pullback strategy modes.

## Version 1 defaults

`BacktestConfig.costModel` is optional. When omitted, the resolved configuration records:

- `version: 1`
- `entryCostBps: 5`
- `exitCostBps: 5`
- `commissionPerShare: 0`
- `minimumCommissionPerOrder: 0`

The entry and exit basis-point assumptions represent combined spread, slippage and market-impact allowance applied to the notional of each execution leg. Commission is calculated per share, subject to a minimum for each simulated leg.

## Calculation

For each execution leg:

`executionCost = notional * costBps / 10,000 + max(minimumCommissionPerOrder, quantity * commissionPerShare)`

The trade's `feeAndSlippageDollars` is the rounded sum of its entry cost, every partial-exit cost and its final-exit cost. The same breakdown is written to the journal-core execution fees, so trade net P&L and execution-level fees reconcile.

A position still open at the end of the historical window is marked with an estimated liquidation cost at the final candle close. This avoids giving open trades a cheaper cost assumption simply because the dataset ended before the exit.

The model applies costs to cash P&L and execution fee fields; it does not shift OHLC prices or claim to simulate market impact through a changed fill price. The basis-point inputs are transparent, deterministic assumptions that can be stressed during research.

Invalid, negative, non-finite, or out-of-range assumptions fail closed. The resolved cost model is persisted in the returned backtest configuration.

## Capital sizing guard

Both the Trullàs and TOS strategy paths now reject an entry when:
- the risk budget cannot fund at least one share at the calculated stop distance; or
- the 40% per-position capital cap cannot fund one share at the entry price.

The engine no longer forces a one-share position when either constraint produces a zero-share quantity.

## Validation boundary

Tests cover:
- per-leg entry and exit costs;
- partial exits and final exits;
- commission minimums;
- default model versioning and invalid settings;
- identical signals/fills with zero versus non-zero cost assumptions;
- positions marked open at the end of the data window;
- rejection of entries that exceed the available capital cap.

This increment applies to the STOCK historical backtest modes. It does not implement an OCC options fill simulator, option bid/ask and IV-dependent slippage, assignment/early-exercise modelling, or options cash settlement. Those remain separate Phase 6 deliverables.
