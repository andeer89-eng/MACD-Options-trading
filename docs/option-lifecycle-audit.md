# OPTION lifecycle audit and reconciliation

## Endpoint

The authenticated Alpaca Paper endpoint is:

`GET /api/alpaca/option-lifecycle/reconciliation`

The response keeps the existing lifecycle position-provenance summary (`groups` and `summary`) and includes an integrity-verified `audit` object. The audit is deliberately nested under the existing route so it does not replace or shadow the previously established reconciliation contract.

The endpoint requires a configured, verified Alpaca Paper account and owner-scoped persistent lifecycle history. It returns HTTP 503 when the persistent history or a valid Paper account snapshot is unavailable.

## Event coverage and identity

Supported Alpaca activity types:

- `OPASN`: option assignment
- `OPEXC`: option exercise
- `OPEXP`: option expiration
- `OPTRD`: option/underlying trade activity
- `OPCA`: option corporate action
- `OPCSH`: option cash settlement

Both legacy schema-v1 and current schema-v2 records are supported. Schema-v2 uses the composite immutable key:

`activityKey = activityId + activityType + symbol`

This is necessary because Alpaca can reuse an activity ID for paired option and underlying rows, and for corporate-action remove/add rows. An activity ID alone is not a unique lifecycle-row identifier.

## Integrity and coverage

The audit verifies:

- authenticated owner scope, Paper source and mode;
- each lifecycle event digest using its persisted schema version;
- the latest sync-manifest digest;
- observed event count and aggregate event digest against the manifest;
- complete local ledger pagination;
- sync freshness (24-hour default);
- completeness of the current broker activity-history snapshot.

The `audit.coverage.reconciliationComplete` flag is true only when the immutable manifest and event digests verify, the event history is not truncated, the sync is recent, the persisted source history is complete, and the current broker activity history is complete.

Important coverage fields include `syncManifestIntegrityVerified`, `eventIntegrityVerified`, `eventDigestMatchesSync`, `eventCountMatchesSync`, `syncStale`, `historyTruncated`, `currentBrokerHistoryComplete`, `integrityVerified` and `reconciliationComplete`.

A complete result means that the available evidence is internally consistent and current. It does not mean that every economic effect has been posted to an accounting ledger.

## Classification and review

The audit parses standard OCC symbols when possible and reports:

- assignment, exercise, expiration, option trade, corporate action and cash-settlement event counts;
- underlying and option position quantities from the current broker snapshot;
- related same-day event references for lifecycle correlation;
- review reasons for equity inventory, expiration cross-checks, option-trade correlation, adjusted contracts, cash settlement and missing OCC symbols.

Current broker positions are a point-in-time snapshot. They cannot establish what stock or option inventory existed on the historical lifecycle date. Non-standard deliverables require broker corporate-action details and cannot be inferred safely from a standard OCC symbol.

## Accounting and execution safety boundary

This is a read-only audit and reconciliation projection. It does not:

- create synthetic option or stock fills;
- close an OPTION lot or mark an expiration at a guessed value;
- mutate broker or local positions;
- post cash or stock deliverables;
- transfer option premium into stock cost basis;
- calculate or post realized P&L;
- submit orders, arm bots, or activate live trading.

The response explicitly returns `accountingApplied: false` and `positionMutationPerformed: false`. Assignment and exercise require separate, evidence-backed accounting work before their share and cash effects can be posted without double-counting.

## Validation

Automated tests cover schema-v1 and schema-v2 activity rows, paired events that reuse an activity ID, corporate-action siblings, owner isolation, tampering and duplicate detection, manifest/event digest mismatches, stale or incomplete source history, truncated pagination and the read-only accounting boundary.
