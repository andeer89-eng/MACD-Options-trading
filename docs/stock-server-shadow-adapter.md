# STOCK server-side shadow adapter

## Scope

This change adds the first server-side STOCK decision adapter. It reuses the existing strategy and candidate-selection functions instead of creating a second signal implementation.

The authenticated endpoint is:

- `POST /api/alpaca/bot/cycles/STOCK/shadow`

It loads the owner's persisted STOCK portfolio configuration, acquires the owner's distributed STOCK cycle lease, evaluates the strategy and returns the shadow result. A concurrent cycle for the same owner/bot receives a conflict response while the lease is held. The cycle verifies the fencing token before returning.

## Decision path

1. Read the authenticated owner's persisted STOCK portfolio.
2. Fetch an Alpaca Paper account/positions/orders/history snapshot.
3. Fail closed if the broker is not configured or required history is incomplete.
4. Fetch daily Yahoo candles for the configured symbol set.
5. Exclude daily bars younger than 24 hours and reject invalid OHLCV or non-monotonic timestamps.
6. Reuse `calculateIndicators`, `detectDivergences`, `filterActiveDivergences`, `getLatestVolatilityMetrics`, `evaluatePortfolioRisk`, and `selectAlpacaEquityCandidates`.
7. Return candidate entries, closes, reversals, risk gate results, data-quality errors and a SHA-256 configuration digest.
8. Release the distributed lease. The orchestrator rejects the cycle if the persisted fencing token is no longer valid.

## Safety guarantees

- Shadow execution is read-only. `ordersSubmitted` is always zero and the adapter has no broker order-submission dependency.
- The shadow endpoint does not require trading arming because it cannot submit orders. It does require Firebase authentication and the server-side execution ledger/lease store.
- The STOCK and OPTION cycle lease namespaces remain separate.
- Cancellation from lease loss is propagated through the candle-evaluation loop.
- Alpaca remains Paper-only.
- No browser bot scheduler is removed or activated/deactivated by this change.
- This is not yet a replacement for the browser bot and is not a production auto-trading release.

## Durable shadow run journal

Every completed STOCK shadow cycle is persisted as an immutable, owner-scoped Firestore run record. The record captures the portfolio schema version, lease fencing token, strategy source, start/completion timestamps, configuration digest when available, and SHA-256 digest of the canonical result payload. The authenticated history endpoint is `GET /api/alpaca/bot/cycles/STOCK/shadow?limit=20` (bounded to 100 records). A failed journal write fails the request rather than returning an unaudited successful cycle.

## Versioned input provenance

Each evaluated run includes an inputManifest with schemaVersion 1, the strategy version, and independent SHA-256 digests for normalized configuration, the broker snapshot, market-data inputs, and market-health input. The STOCK configuration digest now includes queued candidates and active learning memory, not only the visible risk settings. Market-data provenance fingerprints the exact validated closed candles used by the evaluator, including per-symbol ordering and scan errors.

The manifest stores digests and metadata, not the raw broker or market-data payloads. It therefore proves whether two runs used identical input domains but is not yet sufficient for deterministic replay. The next slice must persist bounded, sanitized input snapshots and implement a replay evaluator before browser/server parity can become a release gate.

## Replay snapshot

Each evaluated STOCK cycle stores its sanitized, versioned configuration, exact validated daily candles, whitelisted broker risk inputs, market-health input, and evaluation timestamps in immutable Firestore chunks. The owner-authenticated replay-input endpoint is documented in `docs/shadow-replay-snapshots.md`. The snapshot is integrity-verified on write/read. STOCK V3 records ordered per-symbol success/error outcomes, exact raw Yahoo candle responses, candle validation/fetch timestamps, and evaluation clocks. V2 remains supported for historical replay and continues to use the previously stored filtered candle arrays.

## Known validation boundary

The Server Shadow dashboard action now persists the same STOCK risk settings, scanner symbol set, candidate queue, and current Active Memory state used by the browser cycle before invoking the server evaluator. Active Memory includes the calibrated quality/ATR/risk parameters, setup and symbol weights, regime statistics, learned rules, and bounded trade episodes; its complete serialized state is fingerprinted and included in the immutable replay snapshot. The browser's one-minute scheduler remains a separate execution path, so this closes the manual shadow-input gap but does not yet establish automatic browser/server parity for every localStorage-derived value or timing decision. A parity report must compare decisions from the same immutable input snapshot before it becomes a release gate.

Yahoo Finance is treated as a non-contractual market-data source. The conservative 24-hour daily-bar exclusion reduces the chance of consuming an unfinished daily candle but does not establish institutional-grade feed finality or point-in-time market data.

## Next steps

1. Add side-by-side browser-vs-server decision parity reporting and validate settings, queues and active memory.
2. Only after shadow validation, implement final broker submission fencing and migrate the decision pipeline behind the server-side order-intent state machine.


## Deterministic replay

STOCK supports owner-authenticated read-only verification at `GET /api/alpaca/bot/cycles/STOCK/shadow/{runId}/replay/verify`. V3 replay re-runs candle filtering from the raw provider response, then rebuilds indicators and candidates from the broker snapshot, market-health input and captured evaluation times. Historical V2 snapshots remain replayable. The legacy Alpaca position/session projection now accepts an explicit as-of time. HTTP 200 means the canonical result digest matches; HTTP 409 means it differs.
