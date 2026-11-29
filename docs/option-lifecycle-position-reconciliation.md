# OPTION lifecycle position reconciliation

The immutable lifecycle activity ledger, sync manifest and event classifier are already integrated on `main` by PR #104. This increment adds position-provenance integration on top of that foundation.

The Paper position reconciliation endpoint can use the immutable Alpaca option-lifecycle history as additional position provenance.

## What is included

- Only broker-reported `OPTRD` rows with a valid underlying equity symbol, non-zero signed quantity, finite net cash amount, and `executed` status are eligible to contribute to equity position quantities.
- The share quantity is taken from the actual `OPTRD` activity. The 100-share OCC multiplier is used only as a diagnostic heuristic; it never replaces or normalizes the broker-reported share quantity.
- A lifecycle `OPTRD` already represented by a regular application `FILL_RECORDED` event is skipped by matching `activityId + symbol`, preventing duplicate position quantity.
- Assignment/exercise events without a paired underlying trade remain pending evidence. Orphan `OPTRD` events still contribute their broker-reported executed share movement, but they are flagged for follow-up.
- The route requires a complete broker source-history manifest, complete local lifecycle pagination, and a sync no older than 24 hours relative to the broker position snapshot before lifecycle rows can explain position quantities.

## Cash and option-accounting boundary

The reconciler exposes signed cash evidence from underlying trades, cash settlements and corporate-action rows. It does **not** reconcile that evidence against the broker cash balance, post cash movements, close option lots, create option exercise/assignment P&L, or derive adjusted contract deliverables.

Any assignment, exercise, expiration, cash settlement, or corporate-action lifecycle event keeps the reconciliation run in a follow-up state and creates an operational alert. A matching underlying equity quantity is not proof that the option contract and its economic result have been fully accounted for.

## API behaviour

`GET /api/alpaca/reconciliation/positions` now returns:

- `rows[].ledgerNetFillQty`: net quantity from ordinary application order fills;
- `rows[].lifecycleNetQty`: additional executed share quantity from eligible option lifecycle `OPTRD` activities after fill de-duplication;
- `rows[].reconciledNetQty`: sum of the two sources compared with the broker's current position;
- `optionLifecycle`: evidence coverage, sync age, skipped duplicates, signed share movement, cash evidence, and outstanding follow-up counts.

An incomplete, stale or future-dated lifecycle sync is not used to explain broker positions. In that case the endpoint retains the ordinary fill comparison and reports why lifecycle evidence was not applied.

This is a read-only reconciliation projection. It does not create broker orders or mutate positions, cash, execution fills, journal lots, or realized P&L.
