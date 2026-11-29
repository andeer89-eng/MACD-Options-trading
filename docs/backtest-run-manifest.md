# Reproducible STOCK backtest run manifests

The utility `src/utils/backtestRunManifest.ts` creates a deterministic SHA-256 manifest for one STOCK historical backtest result.

## Purpose

A backtest report should identify the exact market bars, strategy definition, configuration, simulator/cost assumptions, universe and resulting ledger/metrics. A displayed Sharpe or P&L without this provenance is not sufficient to reproduce or audit a research result.

The manifest is generated from a completed `BacktestResult` plus explicit caller-supplied run metadata and market-data provenance.

## Example

```ts
const manifest = await createBacktestRunManifest({
  result: backtestResult,
  runId: 'research-spy-2026-11-29-001',
  createdAt: new Date().toISOString(),
  strategyVersion: 'stock-strategies-2.4.0',
  simulatorVersion: 'stock-simulator-1.0.0',
  marketUniverse: ['SPY', 'QQQ', 'AAPL'],
  dataProvenance: {
    provider: 'ALPACA',
    snapshotId: 'provider-snapshot-identifier',
    retrievedAt: '2026-11-29T21:05:00.000Z',
    lastBarAt: '2026-11-27T21:00:00.000Z',
    isComplete: true,
    isStale: false,
    adjustmentMode: 'RAW',
  },
});

const verification = await verifyBacktestRunManifest(manifest);
```

The example values for the provider snapshot and version identifiers are illustrative; callers must pass the actual immutable IDs/version labels associated with their own run.

## Hashes produced

- `datasetHash`: exact candle array in its supplied chronological order, including timestamp, OHLCV and date string.
- `strategy.strategyHash`: strategy mode/version and the strategy-selection parameters (target mode, quality threshold and RSI filter).
- `configurationHash`: full resolved backtest configuration, including initial capital, risk and evaluation boundary.
- `costModel.costModelHash`: versioned friction/commission assumptions.
- `marketUniverseHash`: normalized, unique, sorted stock-symbol universe.
- `metricsHash`: calculated backtest metrics.
- `tradeLedgerHash`: ordered simulated-trade ledger.
- `resultDigest`: composition of the component hashes, data provenance, gross P&L, cost totals and rule attribution.
- `manifestDigest`: hash of the complete manifest payload except the digest field itself.

Canonical serialization sorts plain-object keys, preserves array order, normalizes negative zero to zero, omits undefined object properties, and rejects non-finite numeric values, cyclic references and unsupported values.

## Required provenance

The caller must supply:
- a unique run ID;
- a canonical UTC `createdAt` timestamp;
- immutable strategy and simulator version identifiers;
- the exact market universe, including the backtested symbol;
- provider, snapshot ID, retrieval time, last bar time, completeness, staleness and adjustment mode.

The provenance `lastBarAt` must match the final candle timestamp exactly. Candles must be valid, finite and strictly chronological without duplicates. The model requires a resolved, versioned cost model in the returned backtest configuration.

Incomplete or stale snapshots are still manifestable for audit purposes, but `dataQualityEligible` is false and the reasons are retained explicitly. Creating a manifest does not certify the underlying dataset.

## Verification boundary

`verifyBacktestRunManifest` verifies the manifest envelope by recomputing `manifestDigest` and validating SHA-256 field formats.

It does **not** re-fetch the provider dataset, rebuild the strategy, re-run the simulator, or prove that the component files still match their hashes. A full artifact verifier must be given the original dataset/config/trade ledger and recompute each component hash. Persistence, immutable storage and integration with the existing backtest UI/research run journal remain follow-up work.

SHA-256 hashes are content fingerprints, not digital signatures. Anyone who can replace both a manifest and its digest can create a self-consistent replacement. They do not authenticate the author, provide non-repudiation or replace access control and immutable storage.

## Scope

This increment covers the existing STOCK historical backtest. It does not create an OCC options dataset manifest, options quote/IV snapshot hash, option fill model, assignment/exercise simulation or accounting ledger. Those need an asset-class-specific provenance contract.
