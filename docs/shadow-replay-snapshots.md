# Shadow replay input snapshots

## Scope

Completed STOCK and OPTION shadow evaluations now persist the exact normalized decision inputs in an immutable, owner-scoped Firestore snapshot package. The existing input manifest hashes are checked against the snapshot before the journal commit and again when the snapshot is read back.

The snapshot package contains:
- versioned strategy/configuration inputs, including STOCK candidate queue and active learning memory;
- a broker risk snapshot containing only fields required by the decision/risk code;
- the exact validated STOCK candles or OPTION OCC contract and OPRA quote inputs;
- market-health input and evaluation timestamps needed to reproduce time-dependent gates.

## Privacy boundary

Broker snapshot construction uses field allowlists. Account IDs, account numbers, credentials, and unrelated broker metadata are excluded. Replay snapshots are stored under a hashed owner namespace and can only be retrieved through the Firebase-authenticated owner-scoped API.

## Storage and integrity

- Each snapshot is canonical JSON, SHA-256 fingerprinted, and split into 128 KiB raw chunks encoded as Base64.
- The maximum snapshot size is 4 MiB (at most 32 chunks).
- The journal document and all chunks are committed in one Firestore commit with create-only preconditions.
- The journal stores byte length, chunk count, encoding, and snapshot digest.
- Retrieval validates owner/bot/run identity, chunk order and metadata, byte length, snapshot SHA-256, schema/strategy version, and every component digest against the run's input manifest.
- Missing, oversized, conflicting, malformed, or tampered snapshots fail closed; no partial replay package is returned.

## API

Authenticated read-only endpoint:

`GET /api/alpaca/bot/cycles/{STOCK|OPTION}/shadow/{runId}/replay`

Returns the verified input snapshot and integrity metadata. It does not execute a strategy, submit orders, or mutate broker state.

## Validation boundary

This slice captures and verifies replay inputs; it does not yet execute deterministic replay or compare browser/server decisions. The next step is to extract pure `evaluateFromSnapshot` functions for STOCK and OPTION, pin strategy versions, and prove replay output hashes match the original journaled result. Replay remains read-only and Paper-only.


## Deterministic replay status

OPTION replay verification is available at `GET /api/alpaca/bot/cycles/OPTION/shadow/{runId}/replay/verify`. It re-runs the supported short-put evaluator with the captured timestamps and compares the canonical result SHA-256 with the immutable journal. HTTP 200 means exact match; HTTP 409 means the replay output differs. STOCK and OPTION deterministic replay verification are both available. Neither path submits or cancels broker orders.


STOCK deterministic replay verification is available at `GET /api/alpaca/bot/cycles/STOCK/shadow/{runId}/replay/verify` for strategy version SERVER_STOCK_SHADOW_V2. OPTION verification is available at the corresponding OPTION path for SERVER_OPTION_SHADOW_V1. Both endpoints are owner-authenticated, read-only, and compare canonical result digests; HTTP 200 means MATCH and HTTP 409 means MISMATCH.


## STOCK deterministic replay

STOCK replay verification is available at `GET /api/alpaca/bot/cycles/STOCK/shadow/{runId}/replay/verify` for strategy version `SERVER_STOCK_SHADOW_V2`. It rebuilds indicators, risk and candidate selection from the exact ordered raw candle inputs, per-symbol timestamps/statuses, whitelisted broker snapshot, market-health snapshot and captured risk/candidate clock values. Rejected raw candle inputs are revalidated; provider failures are retained as explicit per-symbol failures. The legacy equity position projection takes an explicit as-of date to avoid replay drift from wall-clock time. HTTP 200 means exact result-digest match; HTTP 409 means a verified replay mismatch. Unsupported legacy STOCK V1 runs return HTTP 422.
