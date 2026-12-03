# CBOE delayed data and Options analytics contract

## Providers and intended use

| Dataset | Provider | Meaning | Execution eligibility |
|---|---|---|---|
| VIX, VIX9D, VIX3M, SKEW | Cboe public delayed quote JSON | Exchange-published delayed index snapshots | No |
| SPX / equity delayed option chains | Cboe public delayed quote JSON | Public delayed chain; source timestamp retained when supplied | No |
| Historical option bars | Alpaca historical options endpoint | Explicit OPRA or Indicative feed; entitlement and completeness remain caller-visible | No |
| Forward option snapshots | Alpaca OPRA recorder | Captured OPRA snapshots with quality audit and content hash | Research/calibration only until full release proof |
| Real-time order decision inputs | Alpaca Paper market data and existing execution gates | Account/feed entitlement and freshness checked by runtime | Only through existing deterministic Paper risk gate |

## Cboe public delayed endpoints

The server adapter currently reads these public, unversioned Cboe JSON resources:

- `https://cdn.cboe.com/api/global/delayed_quotes/_VIX.json`
- `https://cdn.cboe.com/api/global/delayed_quotes/_VIX9D.json`
- `https://cdn.cboe.com/api/global/delayed_quotes/_VIX3M.json`
- `https://cdn.cboe.com/api/global/delayed_quotes/_SKEW.json`
- `https://cdn.cboe.com/api/global/delayed_quotes/options/_SPX.json`
- `https://cdn.cboe.com/api/global/delayed_quotes/options/{SYMBOL}.json`

These public endpoints are not a versioned API contract. The parser allowlists index symbols, validates the payload shape and price, retains source timestamps where available, and returns unavailable rather than manufacturing values when the schema is missing or changes. Public delayed data is strictly read-only and never authorizes an order.

Cboe's commercial All Access APIs are a separate product. Live/delayed options prices require an OPRA subscription; live/delayed index prices require the relevant index-data entitlement. Do not infer these entitlements from access to public delayed JSON.

## Metric semantics and limitations

- **IV Rank / historical IV Percentile:** deliberately unavailable until the platform has a sufficiently long, point-in-time history for a consistent option-surface definition. A cross-sectional distribution across strikes/expirations is not historical IV Rank.
- **30-day realized volatility:** computed from underlying daily closes; it is not a substitute for historical implied volatility.
- **OI-weighted gamma proxy:** the existing call-minus-put open-interest calculation is a descriptive proxy. Open interest does not identify whether customers or dealers are long/short; therefore it cannot prove dealer net gamma or a long/short gamma regime. The UI labels it as a proxy and the market-maker regime remains unavailable.
- **Max Pain:** a mechanical open-interest payout calculation, not a predictive price target.
- **Underlying synchronization:** Cboe public chain underlying marks are not asserted to be synchronized with Alpaca OPRA snapshots or executable NBBO.

## Remaining work

1. Capture and retain consistent option-surface snapshots by symbol, expiration, strike and timestamp; calculate true IV Rank/Percentile only after sufficient coverage.
2. Build a point-in-time historical Options replay using OPRA quote snapshots, contract-universe history, spread-aware fills, fees and corporate-action adjustments.
3. Complete option lifecycle accounting for exercise, assignment, expiration, adjusted deliverables and cash settlement.
4. Keep Cboe public delayed values as context/research only. Validate all broker-side Paper decisions using the Alpaca Paper account's entitled feed and the existing execution gate.

## Official references

- Cboe API documentation: https://datashop.cboe.com/documentation
- Cboe All Access API and licensed-data requirements: https://datashop.cboe.com/cboe-all-access-api
- Cboe historical Options Analytics overview: https://www.cboe.com/solutions/options-analytics/historical-data/
