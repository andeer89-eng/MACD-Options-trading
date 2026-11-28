# OPTION Server-Side Shadow Adapter V1

## Scope

This slice adds an authenticated, server-side, read-only OPTION shadow evaluation endpoint:

`POST /api/alpaca/bot/cycles/OPTION/shadow`

It is deliberately separate from the STOCK shadow cycle and uses the `OPTION` portfolio document and distributed cycle-lease namespace. The strategy currently models the application's supported cash-secured short-put entry path; it does not claim parity with every historical browser-side heuristic.

## Safety properties

- Firebase authentication and verified owner identity are required.
- Portfolio preferences are loaded from the owner's persisted `OPTION` state. The client cannot supply a portfolio override to the cycle endpoint.
- The cycle uses the OPTION lease and fencing-token verification through the trading orchestrator.
- Alpaca remains Paper-only through the existing Alpaca service configuration.
- No order submission, cancellation, position close, broker write, scheduler activation, or bot arming occurs. The result explicitly reports `ordersSubmitted: 0` and `brokerSideEffects: false`.
- Missing Alpaca Paper credentials or any incomplete order, portfolio-history, or fill-history snapshot blocks the cycle.
- New-entry proposals require an OPRA snapshot, fresh/usable quote status, valid NBBO and displayed size, spread <= 20%, and absolute delta in the configured target band (bounded to 0.08–0.16).
- Portfolio-wide risk, account options approval level >= 2, market-health halt, existing underlying positions, pending contracts, and configured position limits gate new candidate proposals.
- Candidate output is advisory shadow data only. It is not an order intent and cannot be submitted by this endpoint.

## Durable shadow run journal

Every completed OPTION shadow cycle is persisted as an immutable, owner-scoped Firestore run record with portfolio version, lease fencing token, strategy source, timestamps, configuration digest when available, and canonical result SHA-256. Authenticated history is available from `GET /api/alpaca/bot/cycles/OPTION/shadow?limit=20`; the API bounds history requests to 100 records. A journal persistence failure prevents the endpoint from reporting a successful audited cycle.

## Current limitations

- Strategy scope is short puts only; calls, spreads, collars, covered calls, and other multi-leg strategies remain unsupported by this adapter.
- It does not yet reproduce TradingWarz setup grading, market-structure filters, or the browser bot's full learning-memory logic.
- It does not yet produce a complete option lifecycle exit/assignment/exercise decision model.
- The adapter depends on Alpaca OPRA snapshots and the current Alpaca contract directory. Missing/invalid quote data is rejected rather than replaced with indicative or Yahoo data.
- This is a shadow-evaluation slice, not authorization to run autonomous OPTION execution.

## Validation

Unit tests cover Paper unavailability, incomplete broker history, OPRA-only quote selection, fresh quote requirements, authenticated owner-scoped portfolio loading, and the OPTION lease namespace. The standard P0, P1.4 portfolio-risk, and options-accounting workflows remain mandatory before merge.
