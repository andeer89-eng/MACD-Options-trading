# OPTION lifecycle journal preservation

## Problem

The Alpaca Paper journal is reconstructed from broker orders and fills. An OPTION lot can disappear from the broker's current positions after assignment, exercise, expiration, cash settlement, or a corporate action even though no ordinary option closing fill exists.

A missing current option position is not evidence that the option closed at zero value. Deleting the journal lot at that point discards its opening premium and removes the unresolved economic event from the journal.

## This increment

When the FIFO reconstruction finds an open OPTION lot with no matching broker position and no fill-level closing execution, the local journal now retains it with:

- `OPTION_LIFECYCLE_ACCOUNTING_PENDING`;
- a specific `option-lifecycle-review:<reason>` tag;
- an explanatory note;
- a typed pending-review item in `JournalSyncResult.optionLifecycleReview`.

The review reason distinguishes incomplete broker lifecycle history, incomplete fill history, assignment, exercise, expiry, corporate action, cash settlement, and an unexplained missing contract.

The pending marker is replay-idempotent. It is removed only after the FIFO reconstruction sees an actual broker closing fill. At that point the journal continues to calculate realized P&L from the fill prices and records that the pending review has been resolved.

## Accounting safety

This change does **not** invent an exit price, assign a zero-cost expiry, close a contract at intrinsic value, create a synthetic fill, transfer an option premium to equity basis, or post realized P&L.

The server-side position reconciliation (PR #109) already uses complete/fresh lifecycle evidence to explain broker-reported OPTRD share quantities. This client-side journal change deliberately does not convert OPTRD into an ordinary FIFO fill: the currently normalized lifecycle activity supplies a transaction date but not a trusted execution timestamp, so ordering it against other same-day fills could corrupt FIFO lots.

OPASN/OPEXC/OPCA/OPCSH and OPEXP remain visible as pending economic work until a later accounting increment has sufficient broker evidence to close the option lot and transfer the associated stock/cash effects without double-counting.

## Validation

Regression tests cover assignment, expiry with incomplete history, repeated sync idempotency, and removal of the pending marker only after an actual fill-level closing execution.
