# Options historical replay

Deterministic replay of a single option position against persisted OPRA session
snapshots. Fills come from executable quote sides only; a historical option bar
close is never treated as a fill price.

## Data source

The replay reads `OpraUniverseSessionRecord` documents written by the Paper OPRA
snapshot worker (`server/services/opraSnapshotRecorder.ts`). Each record carries
the capture timestamp, session slot, data-quality status and, per contract, the
feed, bid/ask, quoted sizes, quote age, quote status and IV/Greeks.

`POST /api/research/options/replay` scans the latest 1,000 records. A quote is
selected **point in time**: the latest capture at or before the requested
instant, within `maxCaptureDistanceMs` (default 15 minutes). A later capture is
never used, so the replay cannot look ahead.

## Fill model

- Opening a long leg lifts the ask; opening a short leg hits the bid.
- Closing a long leg hits the bid; closing a short leg lifts the ask.
- Adverse slippage (`slippagePerShare`, default `$0.01` per share) is applied
  against the trader on both legs.
- Commission is charged per contract on both legs
  (`commissionPerContract`, default `$0.65`, clamped to the supported maximum of
  `$5`).
- Gross P&L uses the executable fill prices, not the mid price.

A replay is `INELIGIBLE` (no fill, no P&L) when any of these holds:

| Reason | Meaning |
|---|---|
| `FEED_NOT_OPRA` | Indicative capture; research-only data cannot price an execution |
| `QUOTE_NOT_FRESH` | Quote status is `STALE`, `INVALID` or `MISSING` |
| `QUOTE_AGE_UNKNOWN` | No measurable quote age; freshness cannot be proven |
| `QUOTE_TOO_STALE` | Quote older than `maxQuoteAgeMs` (default 90 s) |
| `QUOTE_PRICE_INVALID` | Missing, zero or non-finite bid/ask |
| `CROSSED_QUOTE` | Ask below bid |
| `SPREAD_TOO_WIDE` | Spread above `maxSpreadPercent` (default 12%) |
| `INSUFFICIENT_DEPTH` | Quoted size on the executed side below the contract count |
| `FILL_NOT_POSITIVE` | Slippage would produce a non-positive fill |
| `ENTRY_NOT_BEFORE_EXIT` | Entry timestamp not strictly before exit |
| `INVALID_*` | Contracts, multiplier, commission, slippage, spread or age limit invalid |

`failureReason` reports both engine refusals (for example `FEED_NOT_OPRA`) and
evidence-level failures: `ENTRY_QUOTE_UNAVAILABLE`, `EXIT_QUOTE_UNAVAILABLE` or
`HISTORY_WINDOW_EXHAUSTED` (the requested time predates the loaded record
window); evidence-level failures keep `replay` empty.

## Endpoint

`POST /api/research/options/replay` — Firebase owner authentication required.

```json
{
  "occSymbol": "AAPL261218C00200000",
  "entrySide": "BUY",
  "contracts": 1,
  "entryAt": "2026-06-10T15:00:00.000Z",
  "exitAt": "2026-06-12T18:00:00.000Z",
  "maxCaptureDistanceMs": 900000,
  "policy": {
    "commissionPerContract": 0.65,
    "slippagePerShare": 0.01,
    "maxSpreadPercent": 12,
    "maxQuoteAgeMs": 90000,
    "requireDepth": true
  }
}
```

Response fields include `status`, `failureReason`, the resolved `policy`, per-leg
`entry`/`exit` fill evidence (quote timestamp, feed, status, size, fill price),
`grossPnlDollars`, `commissionsDollars`, `slippageDollars`, `spreadCostDollars`,
`netPnlDollars`, `netPnlPercentOfEntryPremium`, plus `entryEvidence` /
`exitEvidence` record references (`recordId`, `capturedAt`, `quoteTimestamp`).
`executionBasis` is always `QUOTE_BID_ASK` and `barCloseUsed` is always `false`.

The endpoint performs no broker call and no order/position mutation.

## Limitations

- Snapshot cadence (OPEN / MIDDAY / CLOSE by default) limits intraday path
  resolution; the replay answers "what would this entry/exit have filled at the
  captured instants", not a continuous intraday fill simulation.
- Only the loaded 1,000-record window is searched; older history reports
  `HISTORY_WINDOW_EXHAUSTED` instead of guessing.
- Early exercise, assignment and cash settlement are not simulated here; they
  remain in the OPTION lifecycle accounting path.
- Indicative data is preserved for research but can never produce an executable
  replay.
- The replay prices one contract leg per request; multi-leg spreads and rolling
  positions are a follow-up.

## Validation

`src/utils/optionsHistoricalReplay.test.ts` covers long and short fills, adverse
slippage, commission clamping, zero-slippage side pricing, determinism, and
every refusal path (indicative, stale, crossed, wide spread, thin size, invalid
policy, invalid window). `server/routes/quantValidation.test.ts` covers the
authenticated route, persisted-record selection, the filled result and the
missing-quote refusal.
