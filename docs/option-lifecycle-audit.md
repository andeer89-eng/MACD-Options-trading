# OPTION lifecycle audit

This endpoint provides a read-only, owner-scoped audit projection over immutable Alpaca Paper lifecycle activity, its sync manifest, and the current broker position snapshot.

## Evidence contract

- Supports both legacy schema-v1 rows and current schema-v2 lifecycle rows.
- Schema-v2 rows use `activityId + activityType + symbol` (`activityKey`) as their immutable identity. Alpaca may reuse one activity ID for paired option/underlying rows and OPCA remove/add siblings; rejecting repeated activity IDs would incorrectly invalidate valid broker activity.
- Verifies each event digest, the sync-manifest digest, total event count, aggregate event digest, owner scope, source, and Paper mode.
- Refuses to report complete reconciliation if source history is incomplete, the local ledger is truncated, the sync is older than 24 hours, or the latest broker activity coverage is incomplete.
- Shows current OCC contract details and current option/underlying position quantities where the symbols permit parsing.

## Interpretation boundary

The result is an audit and review queue, not an accounting posting. It does not synthesize deliverables, option close fills, option lot prices, cash adjustments, cost basis or realized P&L. Current positions are a snapshot and cannot prove historical ownership at the lifecycle event date.

The existing `/api/alpaca/option-lifecycle/reconciliation` endpoint remains the position-provenance classifier. This audit is exposed separately at `GET /api/alpaca/option-lifecycle/audit` to avoid shadowing or changing that established response contract.

No broker orders, bot arming, scheduler execution or live-trading behaviour is changed.
