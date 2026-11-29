# Alpaca option lifecycle activity ingestion

The Alpaca Paper overview now fetches the documented option lifecycle activity types from the Trading API account-activities endpoint:

- `OPASN`: option assignment
- `OPEXC`: option exercise
- `OPEXP`: option expiration
- `OPTRD`: underlying-security trade paired with assignment or exercise
- `OPCA`: option corporate action
- `OPCSH`: cash deliverable for a non-standard option contract

Each activity is normalized into a broker-sourced DTO containing activity ID, type, date, OCC/equity symbol, quantity, net amount, price, status, and description. The endpoint is paginated with `page_token`, de-duplicates activity IDs, and caps retrieval at 100 pages of 100 records. The overview exposes `optionLifecycleHistoryComplete` and `optionLifecycleHistoryError`; an incomplete or failed lifecycle query does not invalidate otherwise successful account, position, order, or fill data.

## Accounting boundary

This increment is a read-only broker activity snapshot in the authenticated overview response. It does not yet persist a separate local lifecycle event store and does not mutate the local share inventory, cash, or trade journal. Alpaca's Positions and Account endpoints remain authoritative for current holdings and balances.

For a short put assignment, Alpaca can report an `OPASN` event for the option and a paired `OPTRD` event showing the underlying shares purchased at strike. A short call assignment can similarly produce an underlying sale. Both records are retained in the response as separate source events; the paired underlying trade must not be counted again as a new synthetic fill if Alpaca's position snapshot already includes it.

## Paper Trading timing

Alpaca documents that option non-trade activities on Paper may appear in the Activities endpoint at the start of the following day even though balances and positions update immediately. Therefore a missing same-day assignment/exercise activity is not proof that no settlement occurred. Reconcile the event snapshot against current broker positions and cash, and treat an incomplete history as inconclusive.

## Sources

- https://docs.alpaca.markets/us/docs/options-trading-overview
- https://docs.alpaca.markets/us/docs/non-trade-activities-for-option-events
- https://docs.alpaca.markets/us/docs/account-activities
