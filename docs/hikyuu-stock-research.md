# Hikyuu Stock Research Adapter

## Scope and safety boundary

Hikyuu is an optional, offline research engine for the **stock** research workflow.
It is not the Stock Bot execution engine and is not an options pricing/backtesting
engine. The adapter is read-only: it cannot access Alpaca credentials, create
orders, mutate positions, or bypass the existing risk gate and execution ledger.

## Data flow

1. Obtain historical equity OHLCV from the existing market-data provider.
2. Convert bars to the explicit `timestampMs` UTC contract and validate ordering,
   OHLC invariants, positive prices, and non-negative volume.
3. Export through `tools/hikyuu/bridge.py` to Hikyuu's CSV importer format.
4. Run Hikyuu separately with a pinned version and an explicitly configured US
   market calendar / timezone. The standard Hikyuu importer is not assumed to
   provide a ready-made Alpaca US feed.
5. Adapt Hikyuu output to `HikyuuResearchEnvelope`; validate engine version,
   dataset digest, symbol/timeframe, signal timestamps, and as-of boundary.
6. Compare only out-of-sample signals/metrics with the existing Stock Bot.

## Walk-forward protocol

Default research proposal: 252 trading bars train / 63 bars test / 63 bars step.
These are bar counts, not calendar days. Parameter selection must use only the
training segment. A fold's test segment is strictly later and disjoint. Keep a
final untouched holdout and use identical corporate-action-adjusted data,
sessions, commissions, spread, and slippage assumptions for both engines.

## Running the data bridge

```bash
python tools/hikyuu/bridge.py input.json output.csv
python -m unittest discover -s tools/hikyuu -p 'test_*.py' -v
```

Input JSON shape: `{"symbol":"SPY","bars":[{"timestampMs":1700000000000,"open":...,"high":...,"low":...,"close":...,"volume":...}]}`.

The input contract uses UTC epoch milliseconds. The bridge converts these to
`America/New_York` exchange-local wall-clock values (including EST/EDT transitions)
before writing Hikyuu's conventional CSV datetime column. Configure the Hikyuu
importer with the US exchange calendar; do not reinterpret the output wall-clock
values as UTC.

## Current limitations

This first integration milestone provides the data boundary, signal contract,
walk-forward fold generator, and validation/metrics primitives. It does **not**
claim to invoke Hikyuu's C++ engine or calculate Hikyuu indicators yet. The next
milestone is a pinned Hikyuu runtime/container plus an engine-specific runner
whose indicator and signal outputs pass parity tests against the same source
bars. No Hikyuu result is eligible for live or Paper execution before that
validation and a separate human-reviewed release.
