# Causal divergence confirmation

The Trullàs divergence detector uses a right-side lookback to confirm a swing pivot. A pivot at index `p` is not knowable when that bar closes; it becomes knowable only after the confirmation bar at `p + lookback` has closed.

## Decision-time fields

For every generated divergence setup:

- `confirmationTimestamp` identifies the confirmation bar.
- `confirmationPrice` is the close of that confirmation bar.
- `macdCrossConfirmed` is evaluated from MACD and signal values on that same confirmation bar.
- Double-divergence quality scoring uses the confirmation-bar MACD cross, not the last bar in the full historical dataset.
- `currentPrice` remains the latest close in the supplied query window for display compatibility. It is not a historical signal input and must not be used to score or backdate a decision.

This keeps the signal fields stable when candles later than the confirmation bar are appended.

## Backtest timing

The divergence backtest already waits until the pivot confirmation bar and makes a pending setup eligible from the following candle. The confirmation fix aligns MACD confirmation and double-divergence scoring with that timing; it does not permit the confirmation candle to trigger an entry retroactively.

## Validation

`src/utils/trullasStrategy.test.ts` includes a prefix-invariance test. It compares all setups knowable at each prefix against the same setups calculated from the full series, using only decision-time fields. The fixture also deliberately reverses the final-series MACD cross after a bullish triple divergence has already been confirmed.

## Remaining Phase 6 work

This increment does not complete the roadmap's full quant-validation phase. Still outstanding:

- a shared STOCK strategy contract for backtest and Paper evaluation;
- a unified configurable fill, spread, slippage and commission model (the current backtest still uses different costs for closed trades and positions left open at the end);
- options-specific fill/expiry/assignment simulation;
- walk-forward optimization with frozen out-of-sample windows;
- robustness analysis (DSR, PBO, Monte Carlo/block bootstrap, cost stress and parameter sensitivity);
- persisted dataset, strategy, configuration and simulator hashes for reproducible runs.

No broker execution or trading-permission behavior is changed by this increment.
