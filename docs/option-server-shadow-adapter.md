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

The manifest stores digests and metadata, not raw broker or market-data payloads. It is therefore provenance evidence, not a replay package. Deterministic replay requires a later bounded, sanitized snapshot store for contracts, OPRA quotes, and broker-risk inputs.

## Replay snapshot

Each evaluated OPTION cycle stores its sanitized, versioned configuration, whitelisted broker risk inputs, raw underlying candle responses, OCC contract directory results, OPRA quote snapshots, market-health input, and evaluation timestamps in immutable Firestore chunks. The owner-authenticated replay-input endpoint is documented in `docs/shadow-replay-snapshots.md`. The snapshot is integrity-verified on write/read and consumed by the deterministic V2/V3 replay verifiers described below.

## Current limitations

- Strategy scope is short puts only; calls, spreads, collars, covered calls, and other multi-leg strategies remain unsupported by this adapter.
- It does not yet reproduce the browser bot's full learning-memory logic or all UI-only setup annotations; TradingWarz and the primary market-structure gates are now enforced server-side.
- Profit-target and expiry exits are proposed, but full OCC lifecycle handling for assignment, exercise, early exercise, and resulting equity positions remains incomplete.
- The adapter depends on Alpaca OPRA snapshots and the current Alpaca contract directory. Missing/invalid quote data is rejected rather than replaced with indicative or Yahoo data.
- This is a shadow-evaluation slice, not authorization to run autonomous OPTION execution.

## Validation

Unit tests cover Paper unavailability, incomplete broker history, OPRA-only quote selection, fresh quote requirements, authenticated owner-scoped portfolio loading, and the OPTION lease namespace. The standard P0, P1.4 portfolio-risk, and options-accounting workflows remain mandatory before merge.


## TradingWarz and market-structure gates

OPTION shadow V3 fetches and snapshots daily candles for the configured underlying symbols (falling back to the six default symbols when no list is configured). It preserves the raw provider response, rejects invalid/non-monotonic OHLCV, excludes daily candles younger than 24 hours, and requires at least 15 valid closed bars. It applies TradingWarz setup grading, the configurable strict A/A+ filter, the CAUTIOUS-market A+ requirement, volume-gap and heavy-MTF-selling exclusions, and the structural recommended-put-floor anchor before querying OCC contracts. OCC queries are bounded by the anchored maximum strike and a 12-contract limit. Underlying candle provenance is included in the replay manifest.

## Exit and entry risk gates

OPTION shadow V2 now emits read-only exit proposals for positions reaching the configured profit-take threshold or expiration. Each proposal includes close side, quantity, reason, and working-order IDs that must be cancelled before close. These exits are risk-reducing and are not blocked by entry-risk halts. New short-put entries must pass both a proposed-portfolio risk evaluation and `evaluateShortPutOrderRisk` before appearing in `candidateEntries`.

## Deterministic replay

OPTION V2 and V3 support owner-authenticated read-only verification at `GET /api/alpaca/bot/cycles/OPTION/shadow/{runId}/replay/verify`. V2 historical records retain their original evaluator; V3 replays the raw underlying candle response through the same closed-candle validator before re-running TradingWarz, structural, short-put, exit, and risk gates against the immutable broker, OCC and OPRA snapshot. It compares the canonical replay result digest with the journaled result digest; mismatches return HTTP 409 and do not trigger broker actions.

## Next steps

1. Add browser/server decision parity reporting for the supported short-put subset, with explicit input-equivalence checks.
2. Extend OCC lifecycle modeling for assignment, exercise, early exercise, and resulting equity positions before considering autonomous execution.


## Active Memory delta ceiling

The current browser OPTION entry selector and server shadow V3 use the same `resolveOptionsTargetDeltaPolicy` helper. The configured target delta is clamped to 0.08–0.16; a valid learned `activeMemory.calibratedMaxDelta` is applied as an upper ceiling, so it can make the target more conservative but can never increase it. A corrupt-but-present learned value fails conservatively to the 0.08 minimum. The Server Shadow dashboard action persists only the small policy summary (calibrated cap, learning iteration count, last-updated timestamp), not the complete episode archive. V3 fingerprints this summary and records both configured and effective delta values in the result and replay snapshot. OPTION V2 historical replay remains on its original evaluator and is not retroactively changed.




## Active Memory exit threshold

The browser OPTION cycle and shadow V3 also apply `calibratedProfitTakePct` as an upper ceiling on the configured profit-take threshold. The lower effective percentage can only propose/trigger a sooner close of an existing short put; it cannot delay an exit. The bounded policy summary now persists both calibrated caps, together with learning iteration count and update timestamp. The current memory-recalculation routine sets `calibratedProfitTakePct` to a fixed 75%; applying it closes earlier when the user-selected threshold is higher. A data-driven profit-take calibration rule remains future work. OPTION V3 includes configured/effective values in its result, manifest, and replay snapshot. OPTION V2 historical replay remains unchanged.


## Browser/server parity comparator (Wave 2 increment)

The first parity primitive is available in `src/utils/optionsDecisionParity.ts`. It compares normalized OPTION candidate identities (underlying, OCC symbol, strike, expiration), reports browser-only/server-only candidates, detects duplicate keys, and refuses to claim parity unless both runs are evaluated and carry the same valid SHA-256 digest for their complete decision inputs. Missing or unequal input digests produce `INCOMPARABLE`, not a misleading strategy mismatch. The comparator is pure and has no broker side effects.

This remains a parity primitive, not a completed end-to-end parity workflow. Candidate normalization now validates the OCC root, expiration and encoded strike, and malformed candidates or missing candidate arrays cannot produce MATCH. The browser can compute deterministic SHA-256 digests with recursively sorted object keys; unsupported values, non-finite numbers, undefined fields and cycles are rejected. The browser cycle must still capture its complete decision-input snapshot and candidate set before order routing, and the server shadow must evaluate that exact snapshot before parity can be claimed. Independently fetched browser and server runs remain INCOMPARABLE unless their complete input digests are identical. The server shadow remains read-only.
