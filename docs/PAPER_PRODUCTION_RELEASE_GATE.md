# Wave 3 — Paper Production Release Gate

## Purpose and boundary

The authenticated GET /api/alpaca/paper-release-gate endpoint produces a read-only, owner-scoped assessment of the nine production-readiness domains in the implementation plan:

1. Safety
2. Risk
3. Market data
4. Execution
5. Accounting
6. Backtesting
7. Quant validation
8. Operations
9. Paper release

The endpoint reads the current Alpaca overview and owner-scoped trading control, portfolio risk report, persistent execution ledger audits, reconciliation history, worker state and active operational alerts. It does not submit, cancel, amend or replace orders; does not mutate positions or cash; and does not arm or disarm either bot. It never enables Live Trading.

The UI is part of the execution operations dashboard. The assessment is refreshed with the normal 30-second dashboard refresh while the page is visible.

## Status semantics

| Status | Meaning |
|---|---|
| PASS | The assessment has current, explicit evidence satisfying the criterion. |
| PARTIAL | The implementation/control exists, but an operational proof or strategy-specific artifact remains outstanding. PARTIAL is not a release pass. |
| BLOCKED | Required current evidence is absent, incomplete, stale or not verifiable. |
| FAIL | A hard safety, integrity or operational contradiction was detected. |

The overall release is eligible only when all nine criteria are PASS. The current implementation intentionally does not allow CI fixtures, a merged PR, a source-code reference or a manual checkbox to substitute for an actual controlled Paper rehearsal.

## Gate requirements

### 1. Safety

The assessment must verify:
- broker mode is PAPER and the Paper endpoint has no violation;
- the broker account is configured and available;
- persistent owner control exists and both STOCK and OPTION bots are disarmed;
- the deployment autonomous execution master gate is disabled.

A non-Paper mode, Paper endpoint violation, deployment execution enabled, or either bot armed is FAIL. An unknown or unavailable account/control record is BLOCKED.

### 2. Risk

The server runs the existing unified portfolio risk engine against the current broker account, positions, open orders, portfolio history and snapshot timestamp. Missing/stale history, invalid equity, a hard account block or allowNewEntries=false blocks the gate.

A clean current report is PARTIAL until actual Paper order-boundary tests verify portfolio exposure, short-put collateral, per-trade maximum loss, daily/weekly/monthly drawdown and fail-closed behavior.

### 3. Market data

This assessment does not fetch or trade a contract solely to test a feed. Market data remains BLOCKED until a separately authorized rehearsal demonstrates:
- OPRA entitlement and feed=opra;
- fresh quote timestamps and valid/non-crossed NBBO;
- positive bid and ask sizes;
- spread and absolute delta entry filters;
- correct underlying candle provenance and freshness;
- explicit failure behavior when OPRA is unavailable or stale.

No quote sample is currently signed into the release gate; broker history completeness alone is not proof of live market-data entitlement.

### 4. Execution

PARTIAL requires a configured persistent execution ledger, complete order/portfolio/fill/lifecycle source histories, a completed zero-finding account integrity audit, a completed zero-finding broker/index coverage audit and a persisted successful reconciliation run.

A clean audit is necessary but not sufficient. The Paper rehearsal must exercise order intent, submit/fill synchronization, partial fills, cancellation, unknown submission timeout, same-client-order-id idempotency and recovery. An unresolved hash-chain or index-integrity defect is FAIL/BLOCKED, never auto-repaired.

### 5. Accounting

A complete set of broker histories and no active OPTION lifecycle accounting follow-up is only PARTIAL. The rehearsal must verify cash, shares, fills, FIFO premium transfer and position reconciliation.

Current known limitations remain explicit:
- fees are excluded from the OPTION settlement preview;
- adjusted/non-standard OCC deliverables and OPCA replacements require manual review;
- incomplete or ambiguous same-day lifecycle evidence remains blocked;
- Alpaca broker positions and cash remain authoritative.

### 6. Backtesting

Wave 2 includes the causal strategy engine and explicit backtest fill model. The production gate remains PARTIAL until a strategy-specific, reproducible out-of-sample report is attached with prefix-invariance, spread, slippage, fee and partial-fill sensitivity. Implementation presence alone does not certify a strategy.

### 7. Quant validation

Walk-forward optimization, statistical robustness and adaptive-strategy controls are integrated. This gate remains PARTIAL until there is a preregistered strategy-level promotion dossier with OOS/WF evidence, PBO/DSR or equivalent robustness measures and separate STOCK versus OPTION decisions.

A positive fixture test or in-sample result cannot promote a strategy.

### 8. Operations

The incident summary, severity mapping, persisted worker history and dashboard are checked. Any active CRITICAL incident is FAIL. A configured worker, available persisted history and a completed latest run with no active critical incidents are PARTIAL until external on-call delivery, incident ownership and worker restart/lease recovery are rehearsed.

The new incident feature does not claim Telegram, Discord, email or third-party on-call delivery for execution incidents.

### 9. Paper release

This gate requires a controlled, account-bound Paper rehearsal with:
- Paper account identity fingerprint;
- evidence digest;
- all required rehearsal cases;
- an operator and a distinct independent reviewer;
- completed time and immutable review evidence.

The current assessment supplies no Paper smoke-test attestation. Therefore PAPER_RELEASE remains BLOCKED and certificationStatus remains NOT_CERTIFIED. The release gate does not trigger the browser OPTION cycle or place any test orders. The browser cycle can cancel/close existing Paper positions and submit Paper orders; it must not be run solely to obtain parity or release evidence without explicit order-routing authorization.

Required rehearsal cases:
1. PAPER_PREFLIGHT_AND_ACCOUNT_IDENTITY
2. STOCK_ORDER_INTENT_SUBMIT_AND_FILL_RECONCILIATION
3. OPTION_SHORT_PUT_ORDER_INTENT_AND_OPRA_QUOTE_GUARD
4. PARTIAL_FILL_AND_CANCEL_RECONCILIATION
5. TIMEOUT_IDEMPOTENCY_AND_RECOVERY
6. POSITION_AND_CASH_RECONCILIATION
7. OPTION_LIFECYCLE_RECONCILIATION
8. KILL_SWITCH_AND_DISARM_VERIFICATION

The test case list is a specification, not a record that the tests have occurred.

## Current release position

The release gate is deliberately conservative:
- CI proves deterministic code and fixture behavior only.
- This release assessment is read-only and reports live account/config/history observations.
- Market-data entitlement and Paper execution rehearsals require explicit authorization and real Paper evidence.
- No actual Alpaca Paper smoke test is claimed.
- No Live Trading validation, activation or order routing is part of Wave 3.

## API

GET /api/alpaca/paper-release-gate

Requires a verified Firebase owner identity. The owner UID comes from the verified token, not from a query parameter. The response includes:
- schemaVersion, assessedAt and mode;
- certificationStatus and releaseReady;
- summary counts for PASS/PARTIAL/BLOCKED/FAIL;
- nine gate objects with evidence and required actions;
- required Paper smoke-test cases and explicit system limitations;
- brokerSideEffects=false and autoRemediation=false.

The API never changes trading controls or stores a certification approval. The current branch does not manufacture a signed Paper smoke-test record; PAPER_RELEASE is therefore blocked until an independently reviewed evidence workflow and authorized Paper rehearsal are completed.
