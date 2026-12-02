# Alpaca Paper autonomous testing runbook

## Purpose

Use the Alpaca Paper account as the integration environment for real order routing, broker fills, reconciliation and outcome measurement. The application rejects non-Paper trading endpoints. Paper execution is not the production-readiness certification gate: the runtime may be enabled for controlled testing while the release gate continues to report missing evidence.

## Server configuration

Configure these values in the server deployment environment (never commit credentials):

```dotenv
APCA_API_BASE_URL=https://paper-api.alpaca.markets
APCA_API_KEY_ID=<Alpaca Paper key>
APCA_API_SECRET_KEY=<Alpaca Paper secret>
ALPACA_ALLOWED_UIDS=<authorized Firebase UID>
ALPACA_BOT_EXECUTION_ENABLED=true
ALPACA_TRADING_KILL_SWITCH=false
EXECUTION_LEDGER_REQUIRED=true
FIREBASE_SERVICE_ACCOUNT_JSON=<service account JSON>
```

The Firestore service account and persistent ledger are required for autonomous order routing. Do not use the local JSON ledger as the production ledger. The server must be able to persist order intents, risk reservations, reconciliation events and worker runs across restarts.

The Paper API URL is mandatory. Any other trading API hostname is rejected. Do not put Alpaca credentials into browser storage or client-side environment variables.

## Arm and start the bots

1. Sign in with the Firebase account whose UID is listed in `ALPACA_ALLOWED_UIDS`.
2. Open **Execution Operations** and confirm **Alpaca Paper Runtime** reports `PAPER_BOTS_DISARMED` or `PAPER_READY`, with **Paper endpoint = Verified**. Any `PAPER_SAFETY_BLOCKED` or `PAPER_BROKER_UNVERIFIED` status must be resolved before routing.
3. On the Stock and/or Options portfolio page, use **Server Execution Gate → Arm Stock Bot / Arm Option Bot**. This is an explicit, owner-scoped server control. The execution master flag alone does not arm a bot.
4. Use **Resume Bot** in the selected portfolio to start its browser Auto-Pilot scheduler. The scheduler checks every 60 seconds and runs only while the US market session is OPEN.
5. To run an immediate cycle, use **Run Auto-Pilot Cycle** (Stocks) or **Run Options Auto-Pilot Cycle** (Options). These are real Alpaca Paper order-routing paths, not shadow evaluation. An order is submitted only if its candidate, market-data, account, portfolio and order-boundary risk checks pass.
6. Keep the authenticated portfolio page open during automated observation. The current periodic Auto-Pilot scheduler is browser-hosted; it is not a server-side 24/7 scheduler. A browser refresh deliberately pauses Auto-Pilot and requires Resume Bot again.
7. Use **Execution Operations** to inspect open orders, fill activities, reconciliation runs, integrity/coverage audits and active incidents. Confirm broker fills and reconciled positions rather than relying only on the UI's submitted-order message.

Stock and Options share the account-level risk reservations and unified portfolio risk engine. Test one cycle at a time initially, then run both after verifying account exposure and the combined risk gate.

## Options-specific prerequisites

- Long Call/Put routing requires an Alpaca options approval level that permits long options.
- Cash-secured Short Put routing requires the higher approval level used by Alpaca for short puts.
- The Options candidate selector requests OPRA snapshots. A missing entitlement, indicative-only quote, stale quote, crossed market, zero-size NBBO or excessive spread must block the entry.
- The supported autonomous short-option path is cash-secured Short Put. Naked short Calls remain blocked.
- The Options bot supports both short-put and long-option strategy modes, but each path has separate risk checks and should be evaluated from actual Paper fills.
- Assignment, exercise, expiry and corporate-action previews remain conservative. Do not treat a preview as posted cash/position accounting; broker balances and positions remain authoritative.

## Stop and recovery

- Use **Activate Kill Switch** to stop new entries. Risk-reducing exits remain subject to the order-boundary controls.
- Disarm each bot in the server-side Trading Control bar before changing credentials, account identity, strategy configuration or risk limits.
- After a timeout or uncertain submit response, do not manually resend the order with a new client order ID. Reconcile the original client order ID first.
- If the ledger, risk reservation, broker order state or fill history disagrees, leave the reservation in place, keep entries halted and investigate the broker history. Never clear an alert by editing immutable ledger events.
- Paper orders can still produce meaningful simulated fills, fees and realized/unrealized P&L. They are not evidence of live-market execution quality.

## Interpreting the dashboards

- **PAPER_READY** means the configured broker is strictly Paper, the server execution master is enabled, kill switches are clear and at least one owner bot is armed. It does not mean the browser Auto-Pilot scheduler is resumed; the dashboard explicitly reports that it must be resumed on the portfolio page.
- **PAPER_BOTS_DISARMED** is a valid, safe state before an operator arms the selected bot.
- **Paper Production Release Gate** is a separate nine-domain certification assessment. It may remain PARTIAL/BLOCKED/NOT_CERTIFIED while Paper testing is active because actual rehearsal evidence, data entitlements, lifecycle accounting and independent review may still be outstanding. It must not be used as a reason to avoid running controlled Paper integration tests.
- A merged PR or passing CI proves deterministic code/fixture behavior. Only actual broker Paper order/fill/reconciliation records prove an operational rehearsal.

## Options market-data provenance

- Option contract metadata and option snapshots are requested through Alpaca's authenticated market-data API. The collector requests the OPRA feed explicitly; an indicative response is retained as indicative and excluded from OPRA calibration.
- The underlying reference used to compute option moneyness and persist an OPRA session now comes from Alpaca IEX latest trades, not Yahoo Finance or a previous daily close. The trade timestamp and feed are retained; the collector rejects non-IEX, invalid, future-dated, or older-than-90-second trades. This is an IEX-only trade reference, not SIP/OPRA consolidated underlying NBBO.
- CBOE's public delayed-quotes chain is a delayed research/analytics source. Yahoo Finance is a fallback only and must be identified as such. Neither source is a substitute for an entitled OPRA NBBO when validating an order or calibrating quote-sensitive execution.
- OPRA calibration requires fresh, valid OPRA quotes with usable bid/ask sizes and verified snapshot integrity. Indicative-only, stale, incomplete, crossed, or zero-size quotes are not promoted into the calibration set.
- A CBOE/Yahoo dashboard snapshot is not an exchange-authoritative consolidated feed. It is not evidence of real-time quote entitlement, complete historical OPRA coverage, or executable liquidity.
- Authenticated historical option-bar research is exposed at `GET /api/research/options/historical-bars`. It requires explicit OCC symbols, date range, timeframe, and `feed=indicative|opra`; it returns per-symbol bars, pagination completeness, and feed provenance. The endpoint is read-only and explicitly execution-ineligible.
- Alpaca historical options coverage begins in February 2024. Indicative is a derived feed (including delayed trades and modified quotes); OPRA is consolidated BBO and requires entitlement. A 403/entitlement error is surfaced and never silently retried against Indicative.
- Historical option bars are now available as a provider adapter and authenticated research endpoint. They are not yet a full options backtest engine: contract-universe selection, point-in-time chain membership, quote-based fills, corporate actions, and lifecycle settlement must be implemented before promotion.
- Cboe DataShop Option Quotes offers historical interval NBBO summaries (1-minute or longer intervals) with optional Greeks and open interest; this is a separate licensed dataset path, not the public delayed-quotes endpoint and not yet imported by this application.

## Data and research provenance

Stock daily backtests and optimizations use Alpaca Paper IEX history when the Paper broker is configured. If the Paper account is not configured, the backtest may use Yahoo chart data for exploratory research, but its manifest explicitly marks the source as unverified and the dataset as ineligible for strategy promotion. Incomplete Alpaca history is a hard failure and is not silently replaced with Yahoo.

The optimizer reports DSR, walk-forward diagnostics and CSCV PBO over all declared grid trials. PBO uses a synchronized per-bar series built from exit-bar net P&L and terminal marks for open trades; it is not a full mark-to-market equity curve and must be interpreted as a diagnostic, not as standalone proof of alpha.
