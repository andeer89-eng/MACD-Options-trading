# OPTION Server-Side Shadow Adapter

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

## Versioned input provenance

Each evaluated run includes an inputManifest with schemaVersion 1, strategy version, and independent SHA-256 digests for normalized OPTION configuration, the broker risk snapshot, the OCC contract/OPRA quote inputs, and market-health input. This makes the exact input domains comparable across runs and prevents a config-only digest from hiding quote or broker-snapshot changes.

The manifest stores digests and metadata, not raw broker or market-data payloads. The separate immutable replay snapshot stores sanitized, whitelisted inputs for historical verification. The browser/server parity endpoint described below is deliberately different: it evaluates a browser-submitted snapshot in memory and does not persist a second journal record.

## Replay snapshot

Each evaluated OPTION cycle stores its sanitized, versioned configuration, whitelisted broker risk inputs, raw underlying candle responses, OCC contract directory results, OPRA quote snapshots, market-health input, and evaluation timestamps in immutable Firestore chunks. The owner-authenticated replay-input endpoint is documented in `docs/shadow-replay-snapshots.md`. The snapshot is integrity-verified on write/read and consumed by the deterministic V2/V3 replay verifiers described below.

## Current limitations

- Strategy scope is short puts only; calls, spreads, collars, covered calls, and other multi-leg entry strategies remain unsupported by this adapter.
- The server evaluator mirrors the bounded Active Memory delta/profit-take policies, but it does not reproduce every UI annotation or the complete learning-memory archive.
- Standard equity-option assignment/exercise delivery, FIFO premium transfer previews, local journal mapping, and resulting equity position reconciliation are integrated. Adjusted/non-standard OPCA deliverables still require manual review; fees are excluded and broker cash/positions remain authoritative.
- The adapter depends on Alpaca OPRA snapshots and the current Alpaca contract directory. Missing/invalid quote data is rejected rather than replaced by indicative or Yahoo option data.
- Shadow and parity endpoints are read-only. They are not authorization to arm or activate autonomous OPTION execution.

## Validation

Unit tests cover Paper unavailability, incomplete broker history, OPRA-only quote selection, fresh quote requirements, authenticated owner-scoped portfolio loading, and the OPTION lease namespace. The standard P0, P1.4 portfolio-risk, and options-accounting workflows remain mandatory before merge.


## TradingWarz and market-structure gates

OPTION shadow V3 fetches and snapshots daily candles for the configured underlying symbols (falling back to the six default symbols when no list is configured). It preserves the raw provider response, rejects invalid/non-monotonic OHLCV, excludes daily candles younger than 24 hours, and requires at least 15 valid closed bars. It applies TradingWarz setup grading, the configurable strict A/A+ filter, the CAUTIOUS-market A+ requirement, volume-gap and heavy-MTF-selling exclusions, and the structural recommended-put-floor anchor before querying OCC contracts. OCC queries are bounded by the anchored maximum strike and a 12-contract limit. Underlying candle provenance is included in the replay manifest.

## Exit and entry risk gates

OPTION shadow V2 now emits read-only exit proposals for positions reaching the configured profit-take threshold or expiration. Each proposal includes close side, quantity, reason, and working-order IDs that must be cancelled before close. These exits are risk-reducing and are not blocked by entry-risk halts. New short-put entries must pass both a proposed-portfolio risk evaluation and `evaluateShortPutOrderRisk` before appearing in `candidateEntries`.

## Deterministic replay

OPTION V2 and V3 support owner-authenticated read-only verification at `GET /api/alpaca/bot/cycles/OPTION/shadow/{runId}/replay/verify`. V2 historical records retain their original evaluator; V3 replays the raw underlying candle response through the same closed-candle validator before re-running TradingWarz, structural, short-put, exit, and risk gates against the immutable broker, OCC and OPRA snapshot. It compares the canonical replay result digest with the journaled result digest; mismatches return HTTP 409 and do not trigger broker actions.

## Shared-snapshot browser/server parity (Wave 2 P2.13)

The browser OPTION cycle retains a sanitized immutable decision snapshot containing its normalized strategy configuration, whitelisted broker risk inputs, underlying daily candles, OCC contracts, OPRA quote snapshots, decision-relevant market-health fields, and deterministic evaluation timestamps. The browser computes a canonical SHA-256 digest over the exact JSON payload it submits.

The authenticated endpoint `POST /api/alpaca/bot/cycles/OPTION/parity` accepts `{ startedAt, snapshot }` and re-evaluates that snapshot through the deterministic OPTION V3 evaluator used by historical replay. The route does not call Alpaca, fetch market data, acquire a trading lease, write the shadow journal, or submit/cancel orders. The request parser and snapshot evaluator both enforce a 2 MiB limit. The evaluator asserts `ordersSubmitted: 0` and `brokerSideEffects: false` before returning.

The response includes the server-computed canonical `inputDigest`, a replay `resultDigest`, and the read-only result. The browser comparator reports:
- `MATCH`: both evaluators ran and produced the same candidate identities from an identical snapshot digest;
- `MISMATCH`: both evaluators ran on the same snapshot digest but candidate identities differ;
- `INCOMPARABLE`: a run is blocked, a candidate list is invalid/missing, or input digests differ.

The independent live server shadow cycle remains a separate operational view and is not used as proof of same-snapshot parity. A digest proves that both evaluators received the same submitted payload; it does not attest that a browser-originated snapshot is an independently broker-signed or server-originated market-data record. Historical server shadow journal replay retains its own immutable server-captured snapshot and integrity checks.

## Remaining work

1. Validate the shared-snapshot parity workflow with representative live Paper snapshots, including no-candidate, blocked-risk, quote-rejection, duplicate-candidate, and stale-data cases.
2. Complete an operator runbook for lifecycle exceptions, non-standard deliverables, and unresolved broker evidence before any future autonomous OPTION execution review.
