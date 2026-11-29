# Alpaca option lifecycle activity ingestion and ledger

The Alpaca Paper overview fetches these option lifecycle activity types from the Trading API account-activities endpoint:

- `OPASN`: option assignment
- `OPEXC`: option exercise
- `OPEXP`: option expiration
- `OPTRD`: underlying-security trade paired with assignment or exercise
- `OPCA`: option corporate action
- `OPCSH`: cash deliverable for a non-standard option contract

The reader paginates with `page_token`, caps retrieval at 100 pages of 100 records, and reports `optionLifecycleHistoryComplete` and `optionLifecycleHistoryError`. A lifecycle history failure is isolated from otherwise successful account, position, order, and fill data.

## Event identity

Alpaca's option-event examples reuse the same raw activity `id` for an option event and its paired `OPTRD` row. The reader therefore deduplicates by the composite `activityId + activityType`, not by raw ID alone. The Firestore ledger stores a stable `activityKey` derived from those two fields. `OPTRD` rows use a sibling-safe document key; primary option events retain compatibility with the earlier schema-v1 records. Payload changes under an existing activity key are rejected as immutable-ledger conflicts.

## Persistence and API

The authenticated sync endpoint `POST /api/alpaca/option-lifecycle/sync` persists events in a separate owner-scoped Firestore collection using create-only writes and canonical SHA-256 payload digests. Repeated syncs are idempotent. A sync manifest records the source fetch time, event digest, and whether the broker history was complete.

Read persisted events through `GET /api/alpaca/option-lifecycle/events` with bounded pagination. Both endpoints require a verified Firebase owner and a configured Alpaca Paper account.

## Reconciliation classification

The owner-authenticated read-only endpoint `GET /api/alpaca/option-lifecycle/reconciliation` reads the complete locally persisted event history (up to a bounded 50,000 records) and groups rows by the shared Alpaca activity ID. It classifies assignment/exercise with paired `OPTRD`, pending pairs, expiry without delivery, OPCA contract replacements, cash settlements, orphan underlying trades, and unclassified groups. It also returns signed underlying-share deltas and net cash deltas as broker evidence.

A 100-share-per-contract comparison is reported only as a standard-multiplier heuristic. A mismatch is labeled `DIFFERENT_OR_NONSTANDARD`; it is not used to infer a corrected deliverable or to force a 100x position adjustment. For assignment/exercise groups, the response additionally reports a broker-leg check: OCC underlying symbol, expected signed share direction/quantity, strike against the OPTRD execution price, and OPTRD cash against signed quantity times price. A matched broker leg is still **not complete accounting**; the opening option lot must be found in FIFO history so its premium can be transferred without double-counting. Every lifecycle group remains in follow-up until that accounting is posted. OPCA and OPCSH groups remain review-only because adjusted contract deliverables and cash postings are not transformed into local lots.

The response keeps two completeness signals separate: `sourceHistoryComplete` describes the latest Alpaca fetch, while `ledgerHistoryComplete` describes whether the local immutable ledger was fully paginated. A partial broker fetch or a capped local read must not be presented as a complete reconciliation.

## Accounting boundary

The lifecycle event store is an immutable evidence ledger. It does not mutate broker positions, cash, or broker orders. Alpaca's Positions and Account endpoints remain authoritative for current holdings and balances.

The reconciliation response and Paper `/api/alpaca/overview` include a read-only `settlementPreview` for OPASN/OPEXC deliveries. The overview route refreshes the owner-scoped immutable lifecycle ledger from the broker snapshot at most once every five minutes (or when the latest sync is absent or its completeness state changes), then verifies the sync manifest, event digests, ledger pagination and current broker history before marking the preview eligible for local journal processing. A missing ledger, stale/incomplete history, integrity failure, or preview enrichment error returns no eligible preview and does not block the rest of the Paper overview.

The preview reconstructs open OPTION lots from complete historical orders and fill activities, applies closing option executions in FIFO order, and allocates the delivered contract quantity to the remaining opening lots. It reports the weighted opening premium, signed premium cash adjustment, and the resulting effective underlying execution price (basis for a share purchase or proceeds for a share sale). If fill rows do not reconcile to an order's filled quantity, the broker order's filled average price is used and identified as the pricing source.

The preview fails closed when any lifecycle/order/fill history is incomplete, the broker OPTRD leg is not verified, a required OPTION lot or enough contracts cannot be found, or same-day option or underlying orders/deliveries cannot be ordered unambiguously. Fees are excluded. The stock sale proceeds are premium-adjusted before the regular equity FIFO matcher calculates realized stock P&L against the actual opening share lots.

## Local Paper journal accounting

Only an integrity-verified `PREVIEW_READY` item is consumed by the local Alpaca Paper journal. The journal creates deterministic, local-only execution legs from the broker's lifecycle evidence; these are not sent to Alpaca and are not represented as new broker orders or fills.

For every allocated OPTION lot, the journal closes the delivered contracts at their own weighted opening premium. This produces zero standalone OPTION P&L because the premium is transferred into the underlying delivery price rather than counted a second time as option income/expense. The paired underlying `OPTRD` leg is then reflected in the equity FIFO ledger at the premium-adjusted effective price:
- A share purchase (for example, short PUT assignment or long CALL exercise) records the adjusted acquisition basis.
- A share sale (for example, short CALL assignment or long PUT exercise) records adjusted proceeds; the existing equity FIFO lots determine the realized stock P&L, or a short residual is retained if no long share lot exists.

Lifecycle activity IDs are stored in journal provenance tags so repeated overview syncs replay to the same entry IDs without duplicate lots. The local sync persists updated entry basis, quantity, status and audit notes to Firestore. This journal projection never posts to broker cash/positions and never submits, cancels, or amends an order.

If integrity is not verified, any source history is incomplete, the same-day ordering is ambiguous, OPTRD does not match, or the OPTION lot cannot be fully allocated, the original OPTION journal entry remains open with an explicit lifecycle-review marker; no underlying journal execution is created. `accountingApplied=false` on the server preview means the server is only supplying broker evidence and a pricing calculation; the separate local journal mapper applies eligible preview items idempotently. `feesIncluded=false` remains explicit, so displayed basis/proceeds are before fees.

For a short put assignment, Alpaca can report an `OPASN` event for the option and a paired `OPTRD` event showing the underlying shares purchased at strike. A short call assignment can similarly produce an underlying sale. The paired `OPTRD` record is retained as broker evidence and must not be counted again as a synthetic fill when the broker position snapshot already reflects the share movement.

`OPCSH` can have an empty symbol and zero quantity while carrying a cash amount; the ledger preserves that cash event without fabricating an underlying position. `OPCA` is retained as corporate-action evidence, but this increment does not yet transform contract deliverables or infer replacement positions.

## Expiration and cash-settled index options

`OPEXP` is treated as a worthless OTM expiry only when the lifecycle history is complete, the event is executed and isolated (no paired OPTRD, OPCSH or corporate-action replacement), the opening OPTION FIFO side and quantity are fully established, the Paper snapshot is at least the following calendar day, and the current broker positions no longer contain the contract. The local journal then closes the option at zero and realizes the opening premium as gain for a short lot or loss for a long lot. A same-day OPEXP record or a still-open broker position remains review-only; position disappearance alone is never used to infer a zero-value close.

For cash-settled index options, the supported evidence shape is one executed `OPEXC` (long exercise) or `OPASN` (short assignment) plus one executed `OPCSH` cash leg in the same broker lifecycle activity group, with no `OPTRD`. The current standard-multiplier whitelist is `SPX`, `SPXW`, `SPXO`, `XSP`, `VIX`, `VIXW`, `DJX` and `DJXW`. The cash leg must be dated after the option event and be present in the current broker snapshot; positive cash is required for a long option and negative cash for a short option. The exit value per contract share is `abs(OPCSH.net_amount) / (contracts × 100)`; realized OPTION P&L is then computed against the allocated FIFO opening premium. Unsupported roots, non-standard deliverables, missing/duplicate legs, invalid signs, incomplete histories or a still-open option position remain in review rather than being normalized to a 100 multiplier.

Cash settlements and worthless expiries close only the local OPTION journal lots. They do not create an underlying equity leg. `OPCSH` is represented in the OPTION close note and provenance tag; the cash balance reported by Alpaca remains authoritative. Fees are excluded from the preview and journal calculations.

## Paper Trading timing

Alpaca documents that option non-trade activities on Paper may appear in the Activities endpoint at the start of the following day even though balances and positions update immediately. A missing same-day assignment/exercise event is therefore not proof that no settlement occurred. Incomplete history remains inconclusive and must be reconciled against broker positions and cash. For OPEXP and OPCSH, the implementation waits for the subsequent broker activity snapshot and verifies that the specific option position is absent before closing the local OPTION lot.

## Sources

- https://docs.alpaca.markets/us/docs/options-trading-overview
- https://docs.alpaca.markets/us/docs/non-trade-activities-for-option-events
- https://docs.alpaca.markets/us/docs/account-activities


## Wave 2 end-to-end regression coverage

The cross-service test at server/services/optionLifecycleEndToEnd.test.ts exercises standard early equity-option delivery from broker lifecycle evidence through the FIFO settlement preview and equity position reconciliation:

- Short PUT assignment: +100 shares, $2.40 opening credit, $147.60 adjusted acquisition basis.
- Long CALL exercise: +100 shares, $5.00 opening debit, $205.00 adjusted acquisition basis.
- Short CALL assignment: -100 shares, $4.00 opening credit, $204.00 adjusted sale proceeds.
- Long PUT exercise: -100 shares, $5.00 opening debit, $145.00 adjusted sale proceeds.

Each scenario requires a matched OCC event and executed OPTRD leg, fully allocates the opening OPTION FIFO lot, and reconciles the resulting signed equity quantity to the broker position snapshot with zero unexplained quantity. The server settlement preview remains non-posting (accountingApplied=false); eligible local journal mapping is a separate idempotent projection.

These are deterministic fixture-based regression tests, not a claim that a live Alpaca Paper account was exercised during CI. Production Paper validation still requires an authorized account with complete broker activity, order and fill histories. Live trading is not enabled by these tests.
