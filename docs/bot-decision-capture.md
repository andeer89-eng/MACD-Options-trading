# Trusted STOCK / OPTION bot decision capture

## Purpose

Wave 3 / PR #87 connects completed server-side STOCK and OPTION shadow evaluations to the owner-scoped Prediction Journal. The records preserve what each bot actually proposed or risk-rejected, with immutable provenance back to the shadow run inputs.

This is an operational decision record, **not a probabilistic forecast**. It deliberately contains no synthetic confidence or positive/neutral/negative probabilities. `BOT_DECISION_RECORDED` events are part of the same append-only, hash-chained owner journal, but are excluded from forecast calibration, Brier score, log loss, accuracy and walk-forward prediction reports. The existing `recordBotPrediction` boundary remains reserved for a real evidence-pack + Committee + independent-Judge prediction after both have completed and passed validation.

## Capture boundary

Only the trusted server-side endpoints below create bot decision records:

- `POST /api/alpaca/bot/cycles/STOCK/shadow`
- `POST /api/alpaca/bot/cycles/OPTION/shadow`

The handler reuses the same `runId` for the shadow-run journal and every decision record from that evaluation. Decision IDs are deterministic hashes of the bot, run, candidate identity and decision type. A repeated write with the same decision payload is idempotent; a changed payload under the same decision ID is an identity conflict.

The capture adapter fails closed unless the result is:

- a completed `EVALUATED` result for the requested asset class;
- produced by the matching server strategy version and manifest;
- explicitly read-only with `ordersSubmitted === 0` and `brokerSideEffects === false`;
- backed by valid config, broker, market-data and market-health digests and a valid risk snapshot.

No browser-facing POST route accepts a `STOCK_BOT` or `OPTION_BOT` claim. The authenticated browser research route remains limited to `MANUAL` and `RESEARCH` origins.

## Decision coverage

| Bot | Approved decision | Rejected decision | Deliberately excluded |
|---|---|---|---|
| STOCK | Entries in the server shadow `decisions.ordersToPlace` list, with actual side and quantity | Contract-free symbol rows in `decisions.skippedByRiskGates` | Position closes, reversal exits and records without a concrete symbol/side/quantity |
| OPTION | Contract-specific entries in `decisions.candidateEntries`, recorded as one short-put contract | Contract-specific rows in `decisions.skippedByRiskGates` | Position closes, underlying-only strategy filters, adjusted/non-OCC candidates and records without a valid OCC contract |

STOCK and OPTION are never pooled. An OPTION record must carry its OCC contract symbol and is validated against its underlying root. A STOCK record cannot carry an option contract ID.

Every record includes the bot/run/candidate identity, strategy version, decision type, disposition, actual action/quantity when applicable, reasons, risk snapshot, candidate-payload digest and source references to the shadow manifest's four input digests. Raw broker payloads are not copied into the decision event; the separate shadow-run journal retains the corresponding replay snapshot under its existing access and integrity controls.

## Read API

`GET /api/research/bot-decisions` returns authenticated, owner-scoped, read-only decision history from the verified journal chain.

Supported query parameters:

- `assetClass=STOCK|OPTION`
- `botId=STOCK_BOT|OPTION_BOT`
- `limit=1..100` and `offset=0..100000`

The API returns journal integrity (`valid`, `headMatches`, sequence length and head hash), filter metadata, pagination and decision records. Incompatible bot/asset filters are rejected. An unavailable or tampered journal fails closed; the response is not served from a partial or unverified event history.

## Accounting, execution and calibration separation

`BOT_DECISION_RECORDED` events do not create order intents, submit/cancel/amend orders, import fills, mutate positions, change broker cash, arm either bot or modify the kill switch. They do not create `PREDICTION_RECORDED` events and cannot be labeled with forecast outcomes. Forecast calibration continues to consume only completed Committee/Judge prediction snapshots with their actual probability distributions.

Capture errors are surfaced in the shadow-cycle response as `predictionCapture.status = CAPTURE_FAILED`. The shadow result and its existing journal entry are preserved; the failure does not trigger a broker action or silently convert a decision into a forecast. `NOT_CONFIGURED` is an explicit deployment gap, not a successful capture.

## Validation and release boundary

Tests cover domain validation, OCC/asset-class separation, idempotency, identity collisions, hash-chain integrity, Firestore persistence, owner-scoped reads, API filter validation and exclusion from forecast calibration. Capture is tested only with deterministic shadow fixtures.

These tests do not constitute a live Alpaca Paper smoke test. Production sign-off still requires explicit Paper authorization, proof of configured journal persistence, zero capture failures, and inspection of real STOCK and OPTION shadow decision records. No Live Trading test is part of this integration.
