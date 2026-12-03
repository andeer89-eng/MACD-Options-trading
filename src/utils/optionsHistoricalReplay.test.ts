import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OPTIONS_REPLAY_SCHEMA_VERSION,
  buildOptionsHistoricalReplay,
  type OptionsReplayQuote,
} from './optionsHistoricalReplay.ts';

const ENTRY_MS = Date.parse('2026-11-20T15:00:00.000Z');
const EXIT_MS = Date.parse('2026-11-25T18:00:00.000Z');

function quote(overrides: Partial<OptionsReplayQuote> = {}): OptionsReplayQuote {
  return {
    timestampMs: ENTRY_MS,
    bid: 2,
    ask: 2.1,
    bidSize: 25,
    askSize: 25,
    feed: 'opra',
    quoteStatus: 'FRESH',
    quoteAgeMs: 1_500,
    ...overrides,
  };
}

function base(overrides: {
  entry?: OptionsReplayQuote;
  exit?: OptionsReplayQuote;
  entrySide?: 'BUY' | 'SELL';
  policy?: Record<string, unknown>;
} = {}) {
  return buildOptionsHistoricalReplay({
    occSymbol: 'AAPL261218C00200000',
    entrySide: overrides.entrySide ?? 'BUY',
    entry: overrides.entry ?? quote(),
    exit: overrides.exit ?? quote({ timestampMs: EXIT_MS, bid: 3, ask: 3.1 }),
    policy: { contracts: 1, ...(overrides.policy ?? {}) },
  });
}

test('options replay fills a long call at the quoted ask and exits at the quoted bid', () => {
  const result = base();

  assert.equal(result.schemaVersion, OPTIONS_REPLAY_SCHEMA_VERSION);
  assert.equal(result.status, 'FILLED');
  assert.equal(result.ineligibilityReason, null);
  assert.equal(result.executionBasis, 'QUOTE_BID_ASK');
  assert.equal(result.barCloseUsed, false);

  // ask 2.10 + 0.01 adverse slippage; bid 3.00 - 0.01
  assert.equal(result.entryFillPrice, 2.11);
  assert.equal(result.exitFillPrice, 2.99);
  assert.equal(result.entryNotionalDollars, 211);
  assert.equal(result.grossPnlDollars, 88);
  assert.equal(result.commissionsDollars, 1.3);
  assert.equal(result.slippageDollars, 2);
  assert.equal(result.spreadCostDollars, 10);
  assert.equal(result.netPnlDollars, 86.7);
  assert.equal(result.netPnlPercentOfEntryPremium, 41.09);
});

test('options replay sells a short leg at the bid and buys it back at the ask', () => {
  const result = base({
    entrySide: 'SELL',
    entry: quote({ bid: 1.5, ask: 1.55 }),
    exit: quote({ timestampMs: EXIT_MS, bid: 0.75, ask: 0.8 }),
  });

  assert.equal(result.status, 'FILLED');
  assert.equal(result.entryFillPrice, 1.49);
  assert.equal(result.exitFillPrice, 0.81);
  assert.equal(result.grossPnlDollars, 68);
  assert.equal(result.netPnlDollars, 66.7);
  assert.equal(result.netPnlPercentOfEntryPremium, 44.77);
});

test('options replay never fills from indicative, stale, crossed or thin quotes', () => {
  const indicative = base({ entry: quote({ feed: 'indicative' }) });
  assert.equal(indicative.status, 'INELIGIBLE');
  assert.equal(indicative.ineligibilityReason, 'FEED_NOT_OPRA');
  assert.equal(indicative.entryFillPrice, null);
  assert.equal(indicative.netPnlDollars, null);

  assert.equal(base({ entry: quote({ quoteStatus: 'STALE' }) }).ineligibilityReason, 'QUOTE_NOT_FRESH');
  assert.equal(base({ entry: quote({ quoteAgeMs: null }) }).ineligibilityReason, 'QUOTE_AGE_UNKNOWN');
  assert.equal(base({ entry: quote({ quoteAgeMs: 120_000 }) }).ineligibilityReason, 'QUOTE_TOO_STALE');
  assert.equal(base({ entry: quote({ bid: 1.2, ask: 1 }) }).ineligibilityReason, 'CROSSED_QUOTE');
  assert.equal(base({ entry: quote({ bid: 0, ask: 1 }) }).ineligibilityReason, 'QUOTE_PRICE_INVALID');
  assert.equal(base({ entry: quote({ bid: 1, ask: 1.5 }) }).ineligibilityReason, 'SPREAD_TOO_WIDE');
  assert.equal(
    base({ entry: quote({ askSize: 3 }), policy: { contracts: 5 } }).ineligibilityReason,
    'INSUFFICIENT_DEPTH',
  );
});

test('options replay depth requirement can be relaxed only explicitly', () => {
  const thin = base({
    entry: quote({ askSize: 3 }),
    policy: { contracts: 5, requireDepth: false },
  });
  assert.equal(thin.status, 'FILLED');
  assert.equal(thin.policy.contracts, 5);
});

test('options replay rejects unusable timing and policy inputs instead of guessing', () => {
  assert.equal(
    buildOptionsHistoricalReplay({
      occSymbol: 'AAPL261218C00200000',
      entrySide: 'BUY',
      entry: quote({ timestampMs: EXIT_MS }),
      exit: quote({ timestampMs: ENTRY_MS }),
      policy: { contracts: 1 },
    }).ineligibilityReason,
    'ENTRY_NOT_BEFORE_EXIT',
  );
  assert.equal(base({ policy: { contracts: 0 } }).ineligibilityReason, 'INVALID_CONTRACTS');
  assert.equal(base({ policy: { contracts: 1, multiplier: 0 } }).ineligibilityReason, 'INVALID_MULTIPLIER');
  assert.equal(
    base({ policy: { contracts: 1, commissionPerContract: Number.NaN } }).ineligibilityReason,
    'INVALID_COMMISSION',
  );
});

test('options replay clamps commission to the supported per-contract maximum', () => {
  const result = base({ policy: { contracts: 2, commissionPerContract: 9 } });
  assert.equal(result.policy.commissionPerContract, 5);
  assert.equal(result.commissionsDollars, 20);
});

test('options replay is deterministic and zero slippage yields the quoted side price', () => {
  const first = base({ policy: { contracts: 3, slippagePerShare: 0 } });
  const second = base({ policy: { contracts: 3, slippagePerShare: 0 } });

  assert.deepEqual(first, second);
  assert.equal(first.entryFillPrice, 2.1);
  assert.equal(first.exitFillPrice, 3);
  assert.equal(first.netPnlDollars, 266.1);
  assert.equal(first.slippageDollars, 0);
});
