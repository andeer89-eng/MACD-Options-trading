# OPTION Paper Operations Runbook

## Purpose and safety boundary

This runbook covers evidence collection and reconciliation for the supported standard equity-option lifecycle: assignment, exercise, early exercise, resulting equity delivery, FIFO premium transfer, and position reconciliation.

All endpoints below require an authenticated Firebase owner. The server-side lifecycle and shadow/parity services are Paper-only. This runbook does not authorize Live Trading, bot arming, or automatic order routing.

**Important distinction:** the server OPTION shadow and shared-snapshot parity endpoints are read-only with respect to Alpaca. The browser OPTION cycle that currently produces the browser-side candidate snapshot is not read-only: it can cancel/close existing Paper positions and submit new Paper orders. Do not run that browser cycle solely to obtain a parity snapshot unless Paper order routing has been explicitly approved for the test.

## Preflight

1. Confirm the account owner is authenticated.
2. Call `GET /api/alpaca/overview`.
3. Verify `mode === "PAPER"`, `configured === true`, and `paperViolation !== true`.
4. Verify order, portfolio-history, fill, and option-lifecycle source-history completeness flags before relying on any settlement preview.
5. Record the broker snapshot timestamp. Do not reconcile lifecycle evidence against a stale or future-dated snapshot.
6. Keep Live Trading disabled. Do not change bot arming, kill-switch, or scheduler settings as part of this runbook.

If the account is not confirmed Paper-only, stop.

## Lifecycle evidence collection

Use the following sequence:

1. `POST /api/alpaca/option-lifecycle/sync` to ingest the latest broker lifecycle activities into the owner-scoped immutable ledger.
2. Verify the response reports the expected history completeness and fetch timestamp.
3. Read `GET /api/alpaca/option-lifecycle/events` and follow pagination until the complete event history is established.
4. Read `GET /api/alpaca/option-lifecycle/reconciliation`.
5. Review `audit`, `summary`, `groups`, and `settlementPreview`. The endpoint reports `settlementPreviewReadOnly: true`, `accountingApplied: false`, and `positionMutationPerformed: false`.
6. Read `GET /api/alpaca/reconciliation/positions` and review the lifecycle contribution, broker quantity, reconciled quantity, unexplained quantity, and follow-up alerts.

Do not interpret a matched share quantity as proof that all option economics have been accounted for. The OPTION opening lot and FIFO premium allocation must also be verified.

## Settlement-preview decision table

| Evidence condition | Required handling |
|---|---|
| Executed OPASN/OPEXC plus one matching executed OPTRD; OCC root, signed shares, strike price and cash leg all match; complete FIFO history | Preview may be `PREVIEW_READY`; review the premium allocation and adjusted share basis/proceeds |
| OPASN/OPEXC has no paired OPTRD | Keep pending; do not create an equity delivery from the OCC multiplier alone |
| Multiple or ambiguous OPTRD legs | Manual review; do not infer which leg belongs to the option event |
| Wrong underlying root, share direction/quantity, strike execution price, or cash amount | Review required; do not normalize quantities to 100 shares |
| Opening option FIFO lot missing or insufficient | Keep the preview blocked; do not close the option lot or invent premium |
| Same-day option/underlying ordering is ambiguous | Keep the preview blocked; resolve ordering from broker evidence |
| OPEXP is same-day, history incomplete, or broker still reports the contract | Do not treat as worthless expiry; wait for next-day evidence and position disappearance |
| OPCSH or OPCA indicates a cash/non-standard or adjusted deliverable | Manual review unless the exact supported cash-settlement evidence shape is present; do not invent replacement contracts or shares |
| Source history incomplete, local ledger pagination incomplete, sync stale, or digest integrity fails | Lifecycle evidence must not explain broker positions; resync and investigate |

The preview excludes fees. Alpaca broker positions and cash remain authoritative. A server preview's `accountingApplied: false` means the server has not posted accounting; the separate local journal mapper consumes only integrity-verified, eligible preview items idempotently.

## OPTION shadow and parity workflow

### Server shadow

`POST /api/alpaca/bot/cycles/OPTION/shadow` runs the server-side OPTION V3 shadow evaluator using the owner's persisted OPTION portfolio. It reads live Paper broker/market inputs and persists an owner-scoped shadow-run journal record. It does not submit, cancel, or amend broker orders.

Use the shadow result to inspect entry blocks, exit proposals, OPRA quality, risk gates, and candidate proposals. A persisted shadow result is not an order intent.

### Shared-snapshot parity

`POST /api/alpaca/bot/cycles/OPTION/parity` accepts a browser-captured `{ startedAt, snapshot }` and re-evaluates that exact payload with the deterministic server OPTION V3 evaluator. It does not call Alpaca, fetch market data, persist a shadow journal record, or submit/cancel orders. Payloads are limited to 2 MiB and the evaluation clock must be complete and monotonic.

Interpret the result as follows:

- `MATCH`: browser and server candidate identities are identical and both used the same valid snapshot digest.
- `MISMATCH`: the same snapshot digest was evaluated, but candidate identities differ. Investigate strategy gates, thresholds, candidate sorting, or time-dependent calculations before considering any execution change.
- `INCOMPARABLE`: the snapshot is absent/invalid, one evaluator did not complete, candidate data is invalid, or the input digests differ. Do not treat this as a strategy mismatch.

The digest proves equality of the submitted payload, not that a browser-originated snapshot is broker-signed. The separate live server shadow run is not the server side of the parity comparison.

## Escalation and recovery

1. Preserve the original broker activity IDs, activity types, OCC symbols, dates, quantities, net amounts, descriptions, and sync-manifest digest.
2. Re-run the idempotent lifecycle sync; do not edit or delete immutable ledger events to force a match.
3. Compare the new broker snapshot with the complete local event history and the local journal's lifecycle-review marker.
4. If evidence remains incomplete or contradictory, leave the option lot in review and retain the operational alert.
5. Escalate non-standard deliverables, OPCA replacements, ambiguous same-day sequencing, missing FIFO lots, or cash/position discrepancies for manual accounting review.
6. Never fabricate OPTRD/OPCSH events, force a 100x multiplier, post a synthetic broker fill, or change broker cash/positions to clear an alert.

## Validation status and production caveat

CI regression fixtures cover short PUT assignment, long CALL exercise, short CALL assignment, and long PUT exercise through classification, FIFO premium preview, and equity position reconciliation. They also verify that the server preview remains non-posting.

These fixture tests do not replace a controlled live Alpaca Paper smoke test. Such a test requires an authorized Paper account, complete histories, and explicit approval before running the browser OPTION cycle because that browser cycle can route Paper orders. No Live Trading validation or Live order routing is part of this Wave 2 implementation.
