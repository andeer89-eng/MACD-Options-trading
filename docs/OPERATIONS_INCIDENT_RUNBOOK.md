# Paper Execution Operations — Incident and Recovery Runbook

## Scope and safety boundary

This runbook covers operational incidents emitted by the execution reconciliation worker, order/position reconciliation, broker/index coverage checks, and OPTION lifecycle accounting.

All operator APIs listed here are authenticated and Paper-only. The incident summary is read-only. It does not change orders, positions, broker cash, bot arming, scheduler settings, kill-switch state, or journal contents. **Recovery guidance is advisory; automatic remediation is disabled.**

An operational alert is evidence that a check failed or requires follow-up. It is not, by itself, proof that Alpaca is wrong or that the strategy should submit a replacement order.

## Live observability

The authenticated GET /api/alpaca/reconciliation/incidents endpoint returns:

- active and resolved incident records, sorted with active incidents and higher severity first;
- severity counts and an overall HEALTHY, DEGRADED, or CRITICAL operational status;
- incident category, original alert identity, timestamps, occurrence count, bounded evidence fields and a safe next step;
- advisory recovery mode and a suggested endpoint, where a suitable read-only or audit endpoint exists;
- the latest worker run, preferring the newer process-local or persisted ledger record.

The dashboard refreshes the account, alerts, incident summary, worker status and reconciliation history every 30 seconds while the page is visible. Manual refresh remains available.

GET /api/alpaca/reconciliation/worker-status reports process-local running state and the most recent persisted run. After a process restart, lastRunSource: PERSISTED_LEDGER means the latest run was recovered from the append-only reconciliation-run history, not from process memory. historyAvailable: false means the persisted history could not be read; do not infer that the worker has never run.

The incident endpoint is diagnostic. It does not page an external on-call system or send Telegram/Discord messages. The existing divergence alert dispatcher is a separate frontend signal-notification feature, not a delivery channel for execution incidents.

## Incident response matrix

| Incident type | Severity | Safe response |
|---|---|---|
| LEDGER_CHAIN_INVALID | Critical | Stop/escalate. Preserve the exact order ID, sequence, event hashes and broker evidence. Do not rewrite, delete, resequence or backfill the broken chain. Keep bot execution disarmed through the normal operator control until forensic review is complete. |
| ORDER_RECONCILIATION_FAILURE | Warning | Inspect GET /api/alpaca/orders/{clientOrderId}/ledger, verify the broker order identity and complete fill history, then review the next leased worker attempt. Never submit a replacement order to clear a reconciliation error. |
| RECONCILIATION_WORKER_FAILURE | Critical | Inspect GET /api/alpaca/reconciliation/worker-status and GET /api/alpaca/reconciliation/runs. Confirm lease state and persisted failure evidence before restart or retry. A lost lease means remaining work in that run was not processed. |
| POSITION_QUANTITY_VARIANCE | Warning | Run GET /api/alpaca/reconciliation/positions; compare broker quantity with verified fills and eligible OPTION lifecycle evidence. External activity or missing provenance may explain a variance. Never alter broker positions or synthesize fills. |
| UNATTRIBUTED_POSITION | Informational | Inspect the position and broker activity for a matching application fill. Preserve it as external/unattributed until evidence exists; do not invent a local fill. |
| POSITION_RECONCILIATION_UNAVAILABLE | Critical | Verify the authenticated Paper overview and broker connectivity, inspect the error and persisted run history, then rerun the read-only position audit. Do not use a failed audit as evidence of a clean account. |
| OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP | Warning | Run lifecycle sync, read the complete event history and inspect the settlement preview, FIFO opening lot and paired OPTRD evidence. Keep adjusted/non-standard deliverables, missing lots and ambiguous event ordering in manual review. |
| BROKER_INDEX_COVERAGE_GAP / EXECUTION_INDEX_COVERAGE_GAP | Warning | Run the read-only broker/index coverage audit. Compare both source completeness flags, missing IDs and symbol mismatches before considering an index backfill. Preserve broker history as the source evidence. |
| ACCOUNT_INTEGRITY_FAILURE | Critical | Run the account-wide integrity audit and review invalid, missing, unverifiable and index-mismatch findings. Do not silently recreate or mutate ledger events. |
| Unknown incident type | Manual review | Preserve the alert and route it to the owning subsystem. Do not infer a repair action from an unrecognized alert type. |

The exact severity is determined by the source alert. The matrix describes the normal handling expectation; it does not downgrade a higher-severity alert.

## Recovery sequence

1. **Establish account state.** Read GET /api/alpaca/overview. Confirm mode === "PAPER", configured === true, and paperViolation !== true. Confirm the broker snapshot timestamp and source-history completeness flags.
2. **Preserve the incident.** Record alertId, type, source, timestamps, occurrence count, evidence identifiers, run ID and the relevant immutable ledger hash.
3. **Inspect before retrying.** Read worker status, persisted reconciliation runs and the affected order's ledger. Verify the order identity, event chain and fill-activity completeness.
4. **Run only the matching read-only audit.** Use position reconciliation, broker/index coverage or account-integrity audit as indicated by the incident. These audits do not submit or cancel broker orders.
5. **For OPTION lifecycle issues**, resync lifecycle activity, paginate through the complete source history, check for the paired OCC and OPTRD legs, and verify the FIFO premium allocation. A share-quantity match alone does not establish complete option accounting.
6. **Resolve only on new evidence.** A later successful reconciliation may resolve an alert automatically. Do not manually mark an unresolved incident clean when the underlying evidence is incomplete or contradictory.
7. **Escalate integrity failures.** A broken hash chain, conflicting broker order identity, missing complete fill history, unexplained cash/position variance or non-standard OCC deliverable requires manual investigation before resuming execution.

## Explicitly prohibited recovery shortcuts

- Do not rewrite immutable hash-chain events, fabricate fills, change broker cash/positions, or force an index record to match an unverified broker event.
- Do not resubmit an order because a worker reconciliation failed or timed out.
- Do not force an OCC contract multiplier or normalize adjusted deliverables to standard 100-share lots.
- Do not treat a partial broker snapshot or failed history page as complete evidence.
- Do not automatically re-arm STOCK or OPTION, disable the kill switch, or switch to Live Trading as part of incident recovery.

## Validation and release status

Tests cover incident classification, severity ordering, evidence allow-listing, advisory recovery guidance, persisted-worker fallback after process restart, authenticated endpoint access and the zero-broker-side-effect contract.

These tests validate deterministic fixtures and API behavior. They do not prove real-world notification delivery, production uptime, a live Alpaca Paper smoke test, or Live Trading readiness. Execution incident notifications are currently visible in the authenticated operations dashboard; no external on-call delivery is claimed by this feature.
