# P1.4 — Unified Alpaca Portfolio Risk Controls

## Enforcement layers

The same risk evaluator is used by both the equity and options automation managers. The Alpaca service repeats the check immediately before every new order submission; the browser check is for operator feedback, not a security boundary.

## Limits

- Daily account-equity loss: 2% (Alpaca account equity versus prior close).
- Rolling 7-calendar-day drawdown: 5%.
- Rolling 30-calendar-day drawdown: 8%.
- Gross marked exposure: 150% of account equity.
- Short-put strike collateral: 50% of account equity, including accepted/working short-put orders.
- Worst-case loss for a newly submitted short put: 1% of account equity.

The rolling periods use Alpaca's 1-year daily portfolio-history response and the current account equity. If history is missing, too short, or does not contain the required weekly/monthly baseline, new entries fail closed. This intentionally prefers a missed entry over opening risk with an unverifiable drawdown state.

## What remains enabled during a halt

The risk gate blocks new entries. Existing risk-reducing close/cancel operations remain available; the options cycle continues to evaluate take-profit and expiry exits before it considers new short puts.

## Working-order snapshot integrity

The server retrieves working orders with the same cursor-based pagination discipline as historical orders. If the broker snapshot reaches the pagination cap, repeats a cursor, or otherwise cannot be proven complete, the order request fails closed with HTTP 503; it does not evaluate risk against a silently truncated first page.

## Concurrency

A shared in-tab lock prevents the equity and options automation managers from running overlapping cycles in the same browser tab. The server-side risk check is independently executed on every POST /api/alpaca/orders request, so a second tab or direct API caller cannot rely on the UI lock.

The in-tab lock is not a distributed lock across browsers/devices. Server-side account snapshots and Alpaca buying-power validation remain authoritative. A true distributed order-intent lock/idempotency ledger is a separate follow-up.

## Exposure methodology

- Equity and option marked market values contribute to gross marked exposure.
- Short put collateral is computed from OCC strike × 100 × contract count.
- Pending/working short-put sell orders are included in collateral before fills.
- Per-contract short-put worst-case loss is strike notional less the submitted limit credit. Market orders receive no assumed premium credit for this conservative pre-trade check.

## Option Greeks exposure (Vega/Theta)

The cross-bot report also aggregates the two Greeks that the broker does not
provide with a position snapshot:

- **Vega**: contract per-share USD change per `1.00` volatility point (`1%` IV),
  measured the same way as `calculateBlackScholesGreeks`. Position exposure is
  `Q_signed × vega × multiplier`; the portfolio total is `netVegaUsdPerVolPoint`.
  `grossVegaUsdPerVolPoint` is the sum of the absolute per-position and
  per-order contributions, so offsetting long and short Vega on the same
  underlying cannot reduce it.
- **Theta**: contract per-share USD change per calendar day. Position exposure
  is `Q_signed × theta × multiplier`; `netThetaUsdPerDay` is positive when the
  book collects time decay and negative when it pays it.
- Both are broken down per underlying (`vegaUsdPerVolPoint`, `thetaUsdPerDay`)
  and per sector.

Inputs are optional. Vega/Theta reuse the Greeks observation timestamp
(`deltaTimestampMs`) and the `maxDeltaAgeMs` freshness limit. A missing, stale
or non-finite Greek is never replaced by a synthetic value: the engine leaves
that position out of the aggregate and reports it in `optionGreeksCoverage`
(`missingVegaSymbols`, `missingThetaSymbols`, priced counts and a `status` of
`COMPLETE`, `PARTIAL` or `NOT_AVAILABLE`). This is a reporting layer: unlike
the delta caps and the short-put collateral check, it does not add a new halt
threshold.

Opening option orders that carry OPRA Greeks are included in the same Vega and
Theta aggregates. Working orders that close an existing option position are
excluded until the fill, because the position is still held and otherwise the
close order would net it away before execution. Order delta deliberately stays
out of the delta caps: pending orders are already represented through gross
exposure and short-put collateral, and adding their delta would double count
the same intent.

In the browser options cycle, held OCC positions are enriched from one batched
OPRA snapshot request before the risk gate runs, and the proposed short put or
long call carries its own snapshot Greeks on the synthetic working order. Only
`feed === 'opra'` and `quoteStatus === 'FRESH'` quotes are used; any other quote
leaves the position uncovered and the report `PARTIAL`/`NOT_AVAILABLE`.

## Validation

Unit tests cover daily/weekly/monthly loss thresholds, missing history fail-closed behavior, short-put collateral, per-trade short-put loss, and cross-manager lock ownership. Server integration tests cover broker history ingestion and the server-side rejection of oversized short-put orders.

## Operational boundary

These are deterministic pre-trade guardrails, not a guarantee against gaps, slippage, broker outages, corporate actions, or assignment risk. Alpaca can still reject an order after the pre-trade check if buying power or account permissions change between snapshot and submission.


## Projected equity order exposure and close-order aggregation

The server includes the proposed equity order's estimated notional in the gross-exposure calculation. Limit and stop prices are used when supplied; market orders use the current held-position mark or a fresh Alpaca IEX latest trade. If a reliable price cannot be obtained for a market order or existing working equity order, the request fails closed. Existing working equity orders are also included using their remaining quantity.

Risk-reducing exits are allowed only to the extent that the requested close plus already-working close-side quantities do not exceed the current broker position. An attempted over-close is rejected with HTTP 409 rather than being treated as a fresh entry.

## P1.6a — Alpaca broker-native order idempotency

Every order submission through `POST /api/alpaca/orders` must include a stable
`client_order_id` (maximum 48 characters, as required by Alpaca). The caller
must reuse the same ID for every retry of the same order intent and use a new
ID for a genuinely new order.

Before running the portfolio risk snapshot, the server queries Alpaca by
`client_order_id`. If the broker already knows the order, the server returns
that order without submitting another POST. If the initial POST has an
ambiguous transport failure or duplicate-ID response, the server queries the
same broker identifier and returns the accepted order when found. Reusing an
identifier with a different symbol, side, quantity, order type, time-in-force,
limit price, or stop price is rejected with HTTP 409.

Uniqueness is delegated to Alpaca's account-level `client_order_id`
constraint rather than an in-memory server cache. This protects retries across
server restarts and concurrent application instances, provided the caller
retains the same ID. It is not a substitute for a durable local execution
ledger: broker lookup availability and persistence of local risk/audit
decisions remain separate P1.6 follow-up work. All order submission remains
Paper-only.


## P1.6b — Persistent execution ledger

The server can persist broker order-acceptance events in a dedicated Firestore collection,
separate from the browser-owned journal and localStorage audit chain.

### Server configuration

Set these variables in the server runtime (never in Vite/client-prefixed variables):

- `FIREBASE_PROJECT_ID`: the Firebase project containing the default Firestore database.
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete service-account JSON document. Store it as a secret; never commit it.
- `EXECUTION_LEDGER_REQUIRED=true`: require the ledger before accepting an order. Production defaults to required unless explicitly set to `false`.

The service account needs Firestore data access (for example, the **Cloud Datastore User**
IAM role) on the same project. The server uses a server-side service-account OAuth assertion
and the Firestore REST API; no service-account credential is exposed to the browser. Firestore
Security Rules do not authorize or constrain this privileged server identity, so IAM is the
authorization boundary. Use a dedicated least-privilege service account.

### Stored records and guarantees

- One parent document per SHA-256 hash of `client_order_id`.
- Event documents are immutable-by-convention and have deterministic IDs, preventing duplicate
  event creation when the same accepted order is retried.
- A metadata head document stores the latest sequence and hash.
- Event append writes the event and advances the head in one Firestore commit with document
  preconditions; concurrent writers retry on contention.
- Each event includes sequence, timestamp, broker order ID, client order ID, symbol, payload,
  previous hash and SHA-256 entry hash.
- Authenticated history endpoint:
  `GET /api/alpaca/orders/:clientOrderId/ledger`
  returns events and a chain-verification result.

If Alpaca accepts an order but Firestore persistence fails, the API returns HTTP 503 with the
broker and client order IDs. The caller must retry using the **same** `client_order_id`;
Alpaca idempotency recovers the original order and the ledger append can be retried safely.
Never create a new client order ID for that retry.

### Current scope / not yet claimed

This increment records accepted order submissions. The schema supports fill and cancellation
events, but automatic fill-activity ingestion, order-state reconciliation after restart,
retention/backup policy, and production IAM verification remain follow-up work. Do not treat
this increment as a complete execution/fill ledger until those items are implemented and
validated against a configured Paper account.

## P1.6c — Broker fill reconciliation

The authenticated endpoint
`POST /api/alpaca/orders/:clientOrderId/reconcile` performs an on-demand reconciliation
for one existing Paper order:

1. Resolves the broker order by its stable `client_order_id`.
2. Retrieves the complete paginated Alpaca FILL activity history and selects activities
   matching that broker `order_id`.
3. Refuses to write if activity pagination is incomplete, a fill row is malformed, or
   the sum of activity quantities differs from Alpaca's `filled_qty`.
4. Appends one deterministic `FILL_RECORDED` event per broker activity ID.
5. Appends a broker-state event: `ORDER_CANCELED`, `ORDER_REJECTED`, or
   `RECONCILIATION` (including partial/full fill state and aggregate broker quantity).
6. Reads back and verifies the complete SHA-256 chain before returning success.

Repeated calls are safe: deterministic event IDs make already-recorded fills and identical
broker-state snapshots idempotent. New fills or a changed broker status create new events.
The endpoint is on-demand; it does not run a background scheduler. Automated periodic
reconciliation, handling of broker corporate actions/adjustments, and live Paper-account
validation remain follow-up work. Do not claim that the ledger is continuously synchronized.

## P1.6d — automated broker reconciliation worker

When a server-side Firestore service account is configured, the direct server process
starts a periodic Paper-order reconciliation worker. The default interval is 60 seconds;
`EXECUTION_RECONCILIATION_INTERVAL_MS` may override it (minimum 30 seconds).

Every new ledger append atomically updates a separate `alpacaExecutionOrderIndex`
document alongside the event and hash-chain head. The worker paginates this index,
skips orders already in terminal states, and reconciles remaining orders with bounded
concurrency (3 by default). Each run:

- resolves the broker order by its stable `client_order_id`;
- verifies broker order identity and complete fill-activity pagination;
- requires aggregate activity quantity to equal broker `filled_qty`;
- appends deterministic fill events and the latest broker-state snapshot;
- reads back and verifies the order's full hash chain.

The worker is non-overlapping within one process. Repeated runs are idempotent because
event IDs are deterministic. Its latest run summary is available at the authenticated
`GET /api/alpaca/reconciliation/status` endpoint.

Operational boundaries:
- This worker only reconciles orders; it never submits, replaces, or cancels orders.
- It starts only in the direct server lifecycle, not when tests call `createApp`.
- It requires Firestore service-account configuration and working Alpaca Paper credentials.
- The order index is populated by ledger appends after this version is deployed. Existing
  pre-index ledger histories require a one-time backfill before they can be discovered by
  the worker; this increment does not silently assume historical orders were indexed.
- Multiple server replicas may run the worker concurrently. Deterministic event IDs and
  Firestore optimistic concurrency protect writes, but this release does not implement a
  distributed lease; configure one active worker replica until that is added.
- No production Firestore or live Paper-account validation is implied by CI.

## P1.7 — distributed reconciliation control and run audit

The reconciliation worker now acquires a Firestore lease at
`alpacaExecutionControl/reconciliationLease` before polling Alpaca. Lease acquisition,
renewal, and release use Firestore document update-time preconditions so competing server
instances cannot both acquire the same unexpired lease. The worker renews the lease while
processing and stops starting further order batches if renewal fails.

Every run writes an immutable record to `alpacaExecutionRuns/{runId}`, including start/end
timestamps, outcome, scanned/reconciled/terminal/failed counts, and a bounded list of errors.
A worker that cannot acquire the lease records a `skipped` run and makes no broker requests.

The lease duration is at least 120 seconds and otherwise four times the configured worker
interval. Only the server-side worker uses this coordination; no order submission, replace,
or cancel capability is added.

This increment does not backfill historical order-index documents and does not compare
broker positions against ledger-derived positions. Position differences can be caused by
manual trades, exercises/assignments, transfers, and corporate actions; those require a
separate provenance-aware reconciliation design before any mismatch can be classified.

## P1.8 — historical order-index backfill

The authenticated endpoint `POST /api/alpaca/reconciliation/backfill-index` reconstructs missing
`alpacaExecutionOrderIndex` documents from the Firestore collection-group history of
`events` under `alpacaExecutionLedger`.

- Reads the full event collection group in document-name cursor pages (1,000 per page).
- Validates each event's `clientOrderId` against the SHA-256 order key in its document path.
- Reconstructs the latest event type, broker order ID, symbol, and latest known broker status.
- Creates only missing index documents using Firestore `exists=false` preconditions; it never
  overwrites an index that a live append or another backfill has already created.
- Repeated calls are idempotent. Default safety limit is 500,000 events; request body may set
  `maxEvents` from 1 through 1,000,000. Exceeding the limit fails before writing index rows.
- Response reports scanned events, newly indexed orders, already-indexed orders, and invalid
  historical rows skipped.

Run the backfill once after deploying the index schema and before relying on the worker to
discover all pre-existing orders. The endpoint requires the same Firebase-authenticated
Alpaca API access as the other reconciliation endpoints. No broker order mutation occurs.

## P1.9 — provenance-aware position reconciliation

The authenticated read-only endpoint
`GET /api/alpaca/reconciliation/positions` retrieves the current Alpaca Paper positions,
reads every indexed order's complete ledger history in bounded batches, verifies each
per-order SHA-256 chain, and compares signed broker quantities with net `FILL_RECORDED`
quantities attributable to orders submitted through this application.

Classifications are deliberately conservative:

- `LEDGER_NET_EQUALS_BROKER`: application fill net equals the current broker quantity.
- `UNATTRIBUTED_OR_EXTERNAL_ACTIVITY`: broker holds a position with no application fill provenance.
- `UNEXPLAINED_VARIANCE`: application fill net and current broker quantity differ, or ledger fills exist for a symbol with no current broker position.

These are provenance indicators, not confirmed broker defects. The app ledger does not
establish opening balances and may not include manual broker trades, activity before ledger
coverage, option exercise/assignment, transfers, or corporate actions. In particular, a
numerical match does not prove complete provenance, and a variance must not trigger automatic
trading or position mutation.

Each successful snapshot is written as an immutable `POSITION_SNAPSHOT` record in
`alpacaExecutionRuns`, including aggregate counts and up to 500 symbol-level rows.
Invalid quantities, malformed fills, incomplete ledger reads, or a broken hash chain fail
closed rather than producing a classified result. The endpoint performs only GET requests
against Alpaca and Firestore writes for the audit record; it never submits, replaces, or
cancels an order and never closes or changes a position.

## P1.10 — operational reconciliation alerts

The authenticated operational endpoints are:

- `GET /api/alpaca/reconciliation/alerts?status=ACTIVE&limit=100` — list persisted alerts; status may be `ACTIVE` or `RESOLVED`, and limit is 1–200.
- `GET /api/alpaca/reconciliation/worker-status` — expose the in-process worker state and last run.

Alerts are stored in the append/update operational collection `alpacaExecutionAlerts`
with a deterministic alert ID, severity, type, source, first/last seen timestamps,
occurrence count, evidence, status, and resolution metadata. Repeated observations update
the same active alert rather than creating a new document each time.

Position reconciliation raises:
- `INFO` for a broker position without application fill provenance.
- `WARNING` for a broker-vs-ledger quantity variance.
- `CRITICAL` when position reconciliation cannot complete or a ledger hash chain fails.

A matching position resolves its corresponding position alert. A symbol absent from a later
broker/ledger comparison resolves its stale position alert. Successful worker order
reconciliation resolves its order-level failure alert; worker infrastructure failures
raise a separate critical alert.

Alert listing and worker status are read-only. The position snapshot endpoint remains
on-demand; this stage does not add a new background position polling schedule or outbound
email/SMS/push delivery. If Firestore itself is unavailable, alert persistence may also
fail; the API reports the underlying operation as unavailable and does not claim the alert
was saved. No alert triggers a broker order or position mutation.

## P1.11 — execution operations dashboard

The Ops & Alerts workspace now includes an Execution Operations view. It obtains a Firebase
ID token from the signed-in user and calls the authenticated Alpaca routes:

- `GET /api/alpaca/overview` — account, current broker positions, recent orders and fills.
- `GET /api/alpaca/reconciliation/alerts` — active and optionally resolved operational alerts.
- `GET /api/alpaca/reconciliation/worker-status` — current process worker state and its in-memory last run.
- `GET /api/alpaca/reconciliation/positions` — explicit user-triggered position audit; this endpoint also persists the reconciliation run and updates alert lifecycle in Firestore.

Dashboard refresh is manual; there is no aggressive polling. The position audit is not invoked on page load or normal refresh. It performs no broker order or position mutation. Worker status is process-local and may have no last-run value after a server restart; durable run history remains in Firestore, but this dashboard stage does not yet expose a run-history endpoint.

The view is intended for Alpaca Paper operations. It does not add live trading, order controls,
external alert delivery, or deployment configuration.

## P1.12 — Audit & Traceability Center

The authenticated read-only operations dashboard exposes persisted reconciliation history through
`GET /api/alpaca/reconciliation/runs?limit=50` (limit 1–100). The API reads the Firestore
`alpacaExecutionRuns` collection, returns bounded run records, and fails closed on unavailable
storage or repeated pagination tokens.

The dashboard provides:
- A bounded reconciliation-run timeline with status, timestamps, counts, run IDs, and available
  position snapshot symbols. A local text filter searches the loaded records.
- Per-order ledger inspection using the existing
  `GET /api/alpaca/orders/:clientOrderId/ledger` endpoint. The full event history is returned
  with sequence, payload, previous hash, entry hash, and SHA-256 chain verification.
- JSON export of the currently loaded run history and selected order ledger.
- CSV export of the selected order's event records, including hash fields.

Limits and interpretation:
- The dashboard loads the latest 50 run records; this is not an exhaustive archive browser.
- CSV export is for one selected order, not a combined all-account fill export.
- Per-order integrity is verified only for the order explicitly inspected; no claim of account-wide
  hash-chain verification is made by this UI.
- The order ledger lookup requires the exact `client_order_id`; this increment does not expose a
  new account-wide order search endpoint.
- Historical run records are displayed as persisted, bounded evidence; they do not prove that a
  broker account has been fully reconciled outside the recorded scope.
- No order submission, replacement, cancellation, position mutation, background broker polling,
  or deployment behavior is added.


## P1.13 — Account-wide execution-ledger integrity audit

The authenticated Execution Operations dashboard exposes an explicit, read-only account integrity audit. It pages the Firestore order index in bounded batches (maximum 10,000 indexed orders per API run; dashboard default 5,000), reads each order's complete event history, and verifies sequence continuity, previous-hash links, and SHA-256 entry hashes.

Classifications are mutually exclusive: `VALID`, `INVALID`, `UNVERIFIABLE`, `MISSING_LEDGER`, and `INDEX_MISMATCH`. Audit reports are append-only documents in `alpacaExecutionIntegrityAudits`; the API exposes the latest 100 reports. Evidence is bounded to 250 exception rows per report, while aggregate counts cover every scanned index entry. `status` describes coverage completion (`completed` or `partial`); `integrityStatus` separately reports `CLEAN` or `FINDINGS`, so detected integrity exceptions do not incorrectly imply that the scan itself was incomplete.

Coverage is explicitly limited to orders present in `alpacaExecutionOrderIndex`. A run that reaches its configured order cap while more index pages remain is marked partial (`coverageComplete=false`). It is not evidence that unindexed broker orders or orders outside the local index do not exist. Firestore read or report-persistence failures return HTTP 503; an unpersisted partial result is not presented as a durable audit.

The audit does not call Alpaca, modify orders or positions, append ledger events, or run automatically on dashboard load. It only reads Firestore and writes a separate immutable audit report.


## P1.14 — Broker ↔ order-index coverage audit

The authenticated `POST /api/alpaca/reconciliation/coverage-audit` compares a bounded Alpaca Paper order-history snapshot with the Firestore `alpacaExecutionOrderIndex`. The default scan limit is 5,000 and the API accepts 1–10,000 orders. The broker adapter uses its existing cursor pagination and explicitly reports whether the history reached a natural end; the Firestore index is independently paginated with repeated-token detection.

The report identifies broker orders missing from the local index, index entries absent from the broker snapshot, symbol mismatches, and broker orders without a usable `client_order_id`. Reports are append-only in `alpacaExecutionCoverageAudits` and can be listed through `GET /api/alpaca/reconciliation/coverage-audits`. Evidence is capped at 250 rows per mismatch category; aggregate counts cover the scanned snapshots. The dashboard exposes an explicit run action and the latest reports.

A report is complete only when both source snapshots are complete. This is a current broker-order-history comparison, not proof of lifetime historical completeness: Alpaca's endpoint retention/availability, broker pagination cap, local index cap, and orders without client IDs constrain what can be matched. Index-only entries may be legitimate if broker history omits older/archived orders; they are evidence for investigation, not automatic corruption. The audit performs no broker mutations and does not backfill or alter the index.
