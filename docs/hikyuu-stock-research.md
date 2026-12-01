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

## Alpaca historical-data adapter

The authenticated read-only endpoint
`GET /api/alpaca/research/hikyuu/bars` exports daily US-equity bars from Alpaca
for the Hikyuu research pipeline. Example query parameters:

- `symbol=SPY`
- `start=2025-01-01T00:00:00Z`
- `end=2026-01-01T00:00:00Z`
- `limit=10000` (maximum per page; at most ten pages are followed)

The adapter requests the IEX feed, daily bars, ascending order, and
`adjustment=all` (splits, dividends, and spin-offs). Returned timestamps are UTC epoch
milliseconds in the bridge contract. The response includes `complete`; do not
use a truncated result when it is false. IEX is not the consolidated SIP feed,
so the selected feed and the account's data entitlements must be recorded in
every comparison. The endpoint requires the app's Firebase-authenticated
session and never exposes broker credentials to the client.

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

## Running the Hikyuu engine (daily bars)

Save the full JSON response body returned by the authenticated
`GET /api/alpaca/research/hikyuu/bars` endpoint as `input.json`, then install
the optional native runtime in an isolated Python environment:

```bash
python -m pip install -r tools/hikyuu/requirements.txt
python -m tools.hikyuu.run_engine input.json indicators.json
```

The runner accepts only a complete Paper-mode IEX daily dataset with
`adjustment=all`, explicit UTC timestamps and source-range metadata. It imports
the data into a temporary external Hikyuu `Stock` and calculates EMA(12),
EMA(26), MACD, RSI(14), and ATR(14) from the daily bar series. Its SHA-256 digest covers both
the normalized bars and their data-source provenance. The Stock is removed from
Hikyuu's process-wide `StockManager` when the run finishes.

Hikyuu ATR uses simple averaging of True Range (TDX convention), whereas the Stock Bot's ATR uses Wilder smoothing; the runner labels its result `atr_sma14` so the two are not mistaken for equivalent calculations. The current Alpaca daily-bar adapter does not provide dollar turnover. The
runner therefore sets Hikyuu's `amount` field to zero as an explicit placeholder
and labels that limitation in its output. Do not use amount/turnover-based
indicators or strategies until turnover is supplied by the data adapter.
The runner creates no trading signals, orders, or positions. Intraday bars are
not supported by this first runner.
 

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


## Authenticated parity verification endpoint

Once the offline Hikyuu runner has produced `indicators.json`, submit that
complete object to `POST /api/alpaca/research/hikyuu/parity` with the app's
Firebase bearer token:

```json
{
  "engineOutput": { "...": "contents of indicators.json" },
  "warmupBars": 35
}
```

The endpoint re-fetches the exact symbol/range from the authenticated server-side
Alpaca data adapter (maximum 5,000 bars for the parity request), requires the
complete IEX / `adjustment=all` response, and recomputes the canonical
cross-language SHA-256 digest before calculating the report. It returns HTTP
409 with `HIKYUU_DATASET_CHANGED` if the original bars are no longer available
or any bar/provenance value differs. It never trusts a client-supplied OHLCV
array as the comparison reference and does not create trading signals, orders,
or positions. The report remains diagnostic and cannot promote a strategy.

## Native Hikyuu rolling walk-forward

Use `tools.hikyuu.run_walkforward` for Hikyuu's built-in `SYS_WalkForward`
with Hikyuu's native `SE_PerformanceOptimal` selector on a bounded grid of EMA crossover candidates.
The runner accepts the same complete Alpaca Paper/IEX/adjustment=all JSON
response as the indicator runner:

```bash
python -m tools.hikyuu.run_walkforward input.json walkforward.json
```

The default is 252 training bars and 63 OOS bars per rolling selection window,
with three EMA crossover candidates (5/20, 8/26 and 12/40). A window ranks
candidate systems using only its trailing training period; the selected system
then trades the following test period. `SE_PerformanceOptimal` ranks candidates
by account average annual return over the training window. The selection never
sees the subsequent OOS test bars. Hikyuu's window starts advance by the
test length, and only test-window NAV/trades are reported as OOS. The report
includes each selected candidate, date span, OOS equity curve, annualized return,
Sharpe, maximum drawdown, and the trade records.

The default simulated cost assumptions are a 5 bp commission rate, no minimum
commission, and 5 bp fixed-percentage slippage. Slippage is applied by Hikyuu's
native `SP_FixedPercent`. For parallel native selector stability, the Hikyuu
account uses native `TC_Zero`; the runner estimates commission on each realized
fill (rate plus per-trade minimum) and deducts cumulative fees from the OOS NAV
on the fill date. This is a post-trade NAV adjustment and does not change native
order-feasibility checks. The output preserves gross NAV and gross metrics
alongside commission-adjusted NAV/metrics. Configure these assumptions in the
optional `walkForward` object in the input JSON. US regulatory/exchange fees,
stamp taxes, borrow costs, dividends and tax are not modelled. The runner is long-only and uses a fixed share count per entry;
it is not a portfolio risk or position-sizing replacement for the Stock Bot.

Hikyuu's selector requires a registered market record even when all bars are
external. The runner creates a temporary SQLite metadata store with a minimal
SH bootstrap record (no SH securities or bars) and a US MarketInfo record whose
calendar index code is the imported external symbol (for example `USSPY`).
The selector is bound to the US market; its calendar therefore resolves from
the same imported US daily bars used by the candidates. The temporary metadata
database is removed when the process exits.

The first OOS observation starts after the initial training window. With the
default 252/63 settings, at least 315 daily bars are needed for the first full
test window. Incomplete Alpaca datasets are rejected. The output digest matches
the indicator runner's canonical digest over the same source provenance and
OHLCV bars.

## Validation status

The runner targets the published Hikyuu 3.0.2 core package. A dedicated native
integration workflow installs Hikyuu on Ubuntu 24.04 / Python 3.12 and exercises
the external-Stock API, daily indicators, and native `SYS_WalkForward` selector
against synthetic daily bars. It also generates native indicator output for a
160-bar synthetic New York daily dataset and compares it with the Stock Bot's
TypeScript implementation using the same normalized bars and canonical digest.
This verifies execution, date alignment, digest compatibility, and metric
generation; it does not establish numerical equivalence, historical Alpaca
entitlements, or a passing indicator-parity threshold.

For a real data-specific report, run the authenticated parity endpoint with a
complete Alpaca IEX / `adjustment=all` dataset. The report remains diagnostic:
no Hikyuu result is eligible for Paper or Live execution before a separate,
human-reviewed release.
