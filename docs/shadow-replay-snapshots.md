# Shadow replay input snapshots

## Scope

Completed STOCK and OPTION shadow evaluations now persist the exact normalized decision inputs in an immutable, owner-scoped Firestore snapshot package. The existing input manifest hashes are checked against the snapshot before the journal commit and again when the snapshot is read back.

The snapshot package contains:
- versioned strategy/configuration inputs, including STOCK candidate queue and active learning memory;
- a broker risk snapshot containing only fields required by the decision/risk code;
- the raw STOCK and OPTION underlying candle responses plus validated decision candles, and OPTION OCC contract/OPRA quote inputs;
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

Both STOCK and OPTION now support deterministic read-only replay verification against the immutable journal. Replay does not compare the legacy browser scheduler's live decision path yet; browser/server parity reporting remains the next validation milestone. Replay remains read-only and Paper-only.


## Deterministic replay status

OPTION replay verification is available at `GET /api/alpaca/bot/cycles/OPTION/shadow/{runId}/replay/verify`. It re-runs the supported short-put evaluator with the captured timestamps and compares the canonical result SHA-256 with the immutable journal. HTTP 200 means exact match; HTTP 409 means the replay output differs. STOCK and OPTION deterministic replay verification are both available. Neither path submits or cancels broker orders.


STOCK deterministic replay verification is available at `GET /api/alpaca/bot/cycles/STOCK/shadow/{runId}/replay/verify` for strategy version SERVER_STOCK_SHADOW_V2. OPTION verification is available at the corresponding OPTION path for strategy versions SERVER_OPTION_SHADOW_V2 and SERVER_OPTION_SHADOW_V3. V2 replay uses the preserved legacy evaluator; V3 revalidates the raw underlying candle snapshot. Both endpoints are owner-authenticated, read-only, and compare canonical result digests; HTTP 200 means MATCH and HTTP 409 means MISMATCH.


OPTION strategy V2 also includes profit-target/expiry exit proposals and both proposed-portfolio and single-trade short-put risk gates. Exit proposals remain informational; they do not cancel orders or close positions.

## STOCK replay input hardening

New STOCK runs use strategy version `SERVER_STOCK_SHADOW_V3` and store the raw Yahoo candle arrays rather than only the filtered closed-candle arrays. Replay re-runs the exact closed-bar/OHLC/ordering validation against each raw array and its captured validation timestamp, and checks rejected-data outcomes. Historical STOCK V2 snapshots remain supported using their original validated-candle format. The authenticated replay endpoint accepts both versions; V1 snapshots remain unsupported.

The journal now binds the stored record source, result source, snapshot strategy version and input-manifest strategy version. Writes fail closed if those identities disagree; reads and replay verification repeat the check before evaluating inputs.



## OPTION learned risk-policy snapshot

New OPTION V3 snapshots include a bounded Active Memory policy summary containing `calibratedMaxDelta`, `calibratedProfitTakePct`, learning iteration count and update timestamp. The current browser execution path and server V3 shadow use the same pure policy functions. The calibrated delta cap can only lower the configured target delta; the calibrated profit-take cap can only lower the configured exit threshold and therefore trigger an earlier risk-reducing close. The current recalculation code fixes `calibratedProfitTakePct` at 75%, so it is a conservative policy default rather than a history-adaptive estimate. V3 replay re-applies both policies from the captured summary; V2 records continue to replay with their legacy V2 evaluator.
