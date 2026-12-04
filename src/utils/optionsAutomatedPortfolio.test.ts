import { test } from 'node:test';
import assert from 'node:assert';
import {
  initDefaultOptionsPortfolio,
  calculateOptionsStats,
  processOptionsAutonomousCycle,
  manualCloseOptionsPosition,
  exportOptionsLogsToCSV,
  relearnOptionsMemoryFromHistory,
  loadOptionsPortfolio,
  synthesizeOptionsEpisodesFromHistory,
  optionsLegCommission,
  OPTIONS_COMMISSION_PER_CONTRACT,
  OPTIONS_COMMISSION_PER_CONTRACT_MAX,
  resolveOptionsCommissionPerContract,
  resetOptionsPortfolio,
  saveOptionsPortfolio,
  evaluateOptionPositionExitDecision,
  computeOptionMidpointLimitPrice,
  selectClosedValidDailyCandlesFrontend,
  evaluateOptionRegimePolicy,
  selectVerticalCreditSpreadCandidate,
} from './optionsAutomatedPortfolio.ts';

function runOptionsCycle(
  account: ReturnType<typeof initDefaultOptionsPortfolio>,
  marketItems: Array<{ symbol: string; currentPrice: number; candles?: Array<{ open: number; high: number; low: number; close: number }> }>,
  allowExtendedHours = true,
) {
  return processOptionsAutonomousCycle({ ...account, isAutoPilotActive: true }, marketItems, allowExtendedHours);
}

test('initDefaultOptionsPortfolio initializes clean empty journal with zero synthetic trades or seeded income', () => {
  const account = initDefaultOptionsPortfolio(2000);
  assert.strictEqual(account.startingBalance, 2000);
  assert.strictEqual(account.isAutoPilotActive, false);
  assert.strictEqual(account.cash, 2000);
  assert.strictEqual(account.positions.length, 0);
  assert.strictEqual(account.tradeHistory.length, 0, 'Active trade history starts clean with 0 trades');
  assert.strictEqual(account.legacyHistory.length, 0, 'No synthetic archive trades seeded');
  assert.strictEqual(account.activeMemory.totalThetaHarvested, 0);
  assert.strictEqual(account.activeMemory.episodes.length, 0);

  const stats = calculateOptionsStats(account);
  assert.strictEqual(stats.startingBalance, 2000);
  assert.strictEqual(stats.currentEquity, 2000);
  assert.strictEqual(stats.totalRealizedIncome, 0.0);
  assert.strictEqual(stats.totalTradesCount, 0);
  assert.strictEqual(stats.winRatePercent, 0.0);
});

test('processOptionsAutonomousCycle scans and opens a qualified SPY position cleanly', () => {
  const account = initDefaultOptionsPortfolio(2000);
  assert.strictEqual(account.positions.length, 0);

  const testCandles = [
    { open: 585, high: 589, low: 582, close: 588 },
    { open: 588, high: 591, low: 584, close: 589.5 },
    { open: 589.5, high: 594.5, low: 587.5, close: 592 },
    { open: 592, high: 593.5, low: 589, close: 591.5 }, // Outside/Inside setup
    { open: 591.5, high: 593, low: 590, close: 592 },
  ];
  const marketItems = [
    { symbol: 'SPY', currentPrice: 592.0, candles: testCandles },
  ];

  const { updatedAccount } = runOptionsCycle(account, marketItems, true);
  assert.ok(updatedAccount.positions.length >= 1, `Expected at least 1 position opened, got ${updatedAccount.positions.length}`);
  assert.ok(updatedAccount.equity > 0);
  assert.ok(updatedAccount.positions[0].executionSession, 'Expected position to have executionSession');
  assert.strictEqual(typeof updatedAccount.dailyThetaIncome, 'number');
});

test('manualCloseOptionsPosition closes an option, updates realized income, and learns from real trade history', () => {
  const account = initDefaultOptionsPortfolio(2000);
  const testCandles = [
    { open: 585, high: 589, low: 582, close: 588 },
    { open: 588, high: 591, low: 584, close: 589.5 },
    { open: 589.5, high: 594.5, low: 587.5, close: 592 },
    { open: 592, high: 593.5, low: 589, close: 591.5 },
    { open: 591.5, high: 593, low: 590, close: 592 },
  ];
  const marketItems = [{ symbol: 'SPY', currentPrice: 592.0, candles: testCandles }];
  const { updatedAccount: populatedAccount } = runOptionsCycle(account, marketItems, true);
  assert.ok(populatedAccount.positions.length > 0);

  const initialIncome = populatedAccount.totalRealizedIncome;
  const targetPos = populatedAccount.positions[0];

  const updatedAccount = manualCloseOptionsPosition(
    populatedAccount,
    targetPos.id,
    0.10, // buy back near worthless
    'Take profit on test'
  );

  assert.strictEqual(updatedAccount.positions.some((p) => p.id === targetPos.id), false);
  assert.ok(updatedAccount.totalRealizedIncome !== initialIncome || updatedAccount.cash > 0);
  assert.ok(updatedAccount.sessionLogs.length > 0);
  assert.strictEqual(updatedAccount.tradeHistory.length, 1);

  const relearned = relearnOptionsMemoryFromHistory(updatedAccount);
  assert.strictEqual(relearned.activeMemory.episodes.length, 1);
  assert.strictEqual(relearned.activeMemory.learningIterations, 1);
  assert.ok(relearned.activeMemory.learnedRules.length >= 5);
  assert.ok(relearned.activeMemory.episodes[0].reflectionCritique.length > 0);

  const csv = exportOptionsLogsToCSV(relearned);
  assert.ok(csv.includes('Date,Ticker,Session,Bought/Sold,Contract,Expiration'));
  assert.ok(csv.includes(targetPos.contract));
});

test('manual close reports percentages net of commissions, so they match the dollars', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'manual-close-net-percent',
    ticker: 'SPY',
    contract: 'SPY261204P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-30',
    expirationDateStr: '2026-12-04',
    expirationLabel: 'Friday, December 4, 2026',
    dteDaysRemaining: 3,
    contractsCount: 2,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 500,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 300,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Manual close net percent fixture',
  };

  const updated = manualCloseOptionsPosition(
    { ...base, positions: [position] },
    position.id,
    0.1,
    'Roll down test'
  );

  const [trade] = updated.tradeHistory;
  const [log] = updated.sessionLogs;
  assert.ok(trade && log);

  // 2 contracts: $500 collected - $20 buy-back - $2.60 commissions ($0.65 x 2 legs x 2 contracts).
  assert.equal(trade.profitDollars, 477.4);
  assert.equal(trade.profitPercent, 95.5, '477.40 / 500 premium at risk = 95.48%, not the 96% gross capture');
  assert.equal(log.realizedPnLPercent, 95.48);
  assert.match(log.reason, /Banked \+\$477\.40 after \$2\.60 commissions \(95\.5%\)/);
  assert.equal(trade.outcomeReason, 'Early Take-Profit');
  assert.equal(updated.positions.length, 0);
  assert.equal(updated.cash, 2477.4);
  assert.equal(updated.totalRealizedIncome, 477.4);
});

test('processOptionsAutonomousCycle does not mutate input account arrays and issues unique IDs on same-tick multi-exit', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const sharedExpiringPos = (ticker: string, contract: string, strike: number) => ({
    id: `opt-pos-${ticker}-1`,
    ticker,
    contract,
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike,
    entryDate: '2026-11-10',
    expirationDateStr: '2026-11-17',
    expirationLabel: 'Tuesday, November 17, 2026',
    dteDaysRemaining: 1, // Decays to 0 DTE in cycle -> triggers simultaneous expiry
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1.0,
    totalPremiumCollected: 250.0,
    underlyingPriceAtEntry: strike + 20,
    underlyingCurrentPrice: strike + 25,
    strikeDistancePercent: 4.0,
    delta: -0.09,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150.0,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: strike + 4,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Test position',
  });

  const inputAccount = {
    ...base,
    positions: [
      sharedExpiringPos('QQQ', 'QQQ261117P00480000', 480),
      sharedExpiringPos('SPY', 'SPY261117P00570000', 570),
    ],
  };

  const originalHistoryRef = inputAccount.tradeHistory;
  const originalEpisodesRef = inputAccount.activeMemory.episodes;

  const { updatedAccount } = runOptionsCycle(
    inputAccount,
    [
      { symbol: 'QQQ', currentPrice: 505 },
      { symbol: 'SPY', currentPrice: 595 },
    ],
    true
  );

  // Input arrays must remain completely untouched
  assert.strictEqual(originalHistoryRef.length, 0);
  assert.strictEqual(originalEpisodesRef.length, 0);

  // Both positions closed cleanly with strictly unique IDs across history, episodes, and logs
  assert.strictEqual(updatedAccount.tradeHistory.length, 2);
  const tradeIds = new Set(updatedAccount.tradeHistory.map((t) => t.id));
  assert.strictEqual(tradeIds.size, 2, 'Closed trade IDs must be strictly unique');

  const episodeIds = new Set(updatedAccount.activeMemory.episodes.map((e) => e.id));
  assert.strictEqual(episodeIds.size, 2, 'Active memory episode IDs must be strictly unique');

  const logIds = new Set(updatedAccount.sessionLogs.map((l) => l.id));
  assert.strictEqual(logIds.size, updatedAccount.sessionLogs.length, 'Session log IDs must be strictly unique');
});


test('short put expiration realizes premium less intrinsic liability instead of assuming 100% premium retained', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'expired-short-put-itm',
    ticker: 'SPY',
    contract: 'SPY261127P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-20',
    expirationDateStr: '2026-11-27',
    expirationLabel: 'Friday, November 27, 2026',
    dteDaysRemaining: 1,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Short put settlement fixture',
  };

  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [position], maxOpenPositions: 0 },
    [{ symbol: 'SPY', currentPrice: 90 }],
    true
  );

  const closed = updatedAccount.tradeHistory[0];
  assert.ok(closed, 'Expected the expired option to be closed');
  assert.equal(closed.outcomeReason, 'Expired ITM / Assigned');
  assert.equal(closed.profitDollars, -750.65, '($2.50 credit - $10 intrinsic) * 100 = -$750.65 net of the single entry-leg commission');
  assert.equal(closed.profitPercent, -300.3);
  assert.match(closed.whyOpenedThesis, /commissions 0\.65/i);
  assert.equal(closed.boughtSold, 'Sold');
  assert.equal(closed.optionType, 'PUT');
  assert.equal(updatedAccount.totalRealizedIncome, -750.65);
  assert.equal(updatedAccount.cash, 1249.35);
  assert.equal(updatedAccount.positions.length, 0);
  assert.equal(updatedAccount.sessionLogs[0].action, 'EXPIRED_ITM_ASSIGNED');
  assert.match(updatedAccount.sessionLogs[0].reason, /underlying assignment\/exercise inventory is not represented/i);
  assert.equal(updatedAccount.activeMemory.episodes[0].outcome, 'LOSS');

  const [episode] = synthesizeOptionsEpisodesFromHistory([closed]);
  assert.equal(episode.outcome, 'LOSS', 'Negative expiry P&L must not be trained as a win');
});

test('short put expiration OTM retains the premium and is the only expiry classified as worthless', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'expired-short-put-otm',
    ticker: 'SPY',
    contract: 'SPY261127P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-20',
    expirationDateStr: '2026-11-27',
    expirationLabel: 'Friday, November 27, 2026',
    dteDaysRemaining: 1,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Short put OTM fixture',
  };

  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [position], maxOpenPositions: 0 },
    [{ symbol: 'SPY', currentPrice: 105 }],
    true
  );

  const closed = updatedAccount.tradeHistory[0];
  assert.ok(closed);
  assert.equal(closed.outcomeReason, 'Expired Worthless');
  assert.equal(closed.profitDollars, 249.35, 'Full $250 credit minus the $0.65 entry-leg commission');
  assert.equal(closed.profitPercent, 99.7);
  assert.equal(updatedAccount.sessionLogs[0].action, 'EXPIRED_WORTHLESS');
  assert.equal(updatedAccount.activeMemory.episodes[0].outcome, 'WIN');
});

test('long put expiration ITM realizes intrinsic value less premium debit', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'expired-long-put-itm',
    ticker: 'SPY',
    contract: 'SPY261127P00100000',
    boughtSold: 'Bought' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-20',
    expirationDateStr: '2026-11-27',
    expirationLabel: 'Friday, November 27, 2026',
    dteDaysRemaining: 1,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: 0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: 0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Long put exercise fixture',
  };

  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [position], maxOpenPositions: 0 },
    [{ symbol: 'SPY', currentPrice: 90 }],
    true
  );

  const closed = updatedAccount.tradeHistory[0];
  assert.ok(closed);
  assert.equal(closed.outcomeReason, 'Expired ITM / Exercised');
  assert.equal(closed.profitDollars, 749.35, '($10 intrinsic - $2.50 debit) * 100 = +$749.35 after the entry-leg commission');
  assert.equal(closed.profitPercent, 299.7);
  assert.equal(closed.boughtSold, 'Bought');
  assert.equal(updatedAccount.sessionLogs[0].action, 'EXPIRED_ITM_EXERCISED');
  assert.equal(updatedAccount.activeMemory.episodes[0].outcome, 'WIN');
});

test('optionsLegCommission charges per contract at the default or the account rate', () => {
  assert.equal(OPTIONS_COMMISSION_PER_CONTRACT, 0.65);
  assert.equal(optionsLegCommission(0), 0);
  assert.equal(optionsLegCommission(1), 0.65);
  assert.equal(optionsLegCommission(3), 1.95);
  assert.equal(optionsLegCommission(-2), 1.3, 'Sizing is an absolute count');
  assert.equal(optionsLegCommission(Number.NaN), 0);

  // A configured rate, including a commission-free broker, wins over the default.
  assert.equal(optionsLegCommission(2, 1.25), 2.5);
  assert.equal(optionsLegCommission(1, 0), 0);
  // A corrupt rate must not turn commissions into free trades.
  assert.equal(optionsLegCommission(1, Number.NaN), OPTIONS_COMMISSION_PER_CONTRACT);
  assert.equal(optionsLegCommission(1, -2), OPTIONS_COMMISSION_PER_CONTRACT);
});

test('an empty or invalid commission input keeps the previous rate, not a free broker', () => {
  // A blank settings field yields NaN from parseFloat, and Number('') is 0: neither
  // may turn a configured broker into commission-free trading.
  assert.equal(resolveOptionsCommissionPerContract(Number.NaN, 1.25), 1.25, 'Keeps the previous rate');
  assert.equal(resolveOptionsCommissionPerContract(undefined, 1.25), 1.25);
  assert.equal(resolveOptionsCommissionPerContract('', 1.25), 1.25);
  assert.equal(resolveOptionsCommissionPerContract('   ', 1.25), 1.25);
  assert.equal(resolveOptionsCommissionPerContract(-1, 1.25), 1.25);
  assert.equal(resolveOptionsCommissionPerContract(Number.NaN), OPTIONS_COMMISSION_PER_CONTRACT, 'Falls back to the default');
  assert.equal(resolveOptionsCommissionPerContract(0), 0, 'An explicit zero is a real commission-free broker');
  assert.equal(resolveOptionsCommissionPerContract('1.1'), 1.1, 'Numeric strings from the input are accepted');
});

test('a commission rate above the field maximum is clamped instead of saved as typed', () => {
  // The settings input advertises max=5; the save path must honour that bound.
  assert.equal(OPTIONS_COMMISSION_PER_CONTRACT_MAX, 5);
  assert.equal(resolveOptionsCommissionPerContract(7), 5);
  assert.equal(resolveOptionsCommissionPerContract('1e9'), 5);
  assert.equal(resolveOptionsCommissionPerContract(Number.POSITIVE_INFINITY, 2), 2, 'An infinite rate is unusable, not clamped');
  assert.equal(resolveOptionsCommissionPerContract(Number.NaN, 9), 5, 'The previous rate is bounded too');
  assert.equal(resolveOptionsCommissionPerContract(5), 5, 'The boundary itself is accepted');
  assert.equal(resolveOptionsCommissionPerContract(4.99), 4.99);
  assert.equal(optionsLegCommission(2, 7), 10, 'A raw stored rate is bounded at the exit too');
});

test('resetOptionsPortfolio clears the journal but keeps the configured commission rate', () => {
  const storageMap = new Map<string, string>();
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
    },
  };

  try {
    const seeded = initDefaultOptionsPortfolio(2000);
    seeded.commissionPerContract = 1.25;
    saveOptionsPortfolio(seeded);

    const reset = resetOptionsPortfolio(5000);
    assert.equal(reset.commissionPerContract, 1.25, 'A reset must not revert the fee schedule to the 0.65 default');
    assert.equal(reset.startingBalance, 5000);
    assert.equal(reset.cash, 5000);
    assert.equal(reset.tradeHistory.length, 0);

    const persisted = JSON.parse(storageMap.get('rich_sp500_options_portfolio_v1')!);
    assert.equal(persisted.commissionPerContract, 1.25, 'The kept rate is persisted with the fresh account');
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('manual close charges the account commission rate instead of the 0.65 default', () => {
  const base = initDefaultOptionsPortfolio(2000);
  assert.equal(base.commissionPerContract, OPTIONS_COMMISSION_PER_CONTRACT);

  const position = {
    id: 'manual-close-custom-commission',
    ticker: 'SPY',
    contract: 'SPY261204P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-30',
    expirationDateStr: '2026-12-04',
    expirationLabel: 'Friday, December 4, 2026',
    dteDaysRemaining: 3,
    contractsCount: 2,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 500,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 300,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Custom commission fixture',
  };

  const updated = manualCloseOptionsPosition(
    { ...base, positions: [position], commissionPerContract: 1.25 },
    position.id,
    0.1,
    'Custom rate test'
  );

  const [trade] = updated.tradeHistory;
  const [log] = updated.sessionLogs;
  assert.ok(trade && log);
  // 2 contracts x 2 legs x $1.25 = $5.00, not the $2.60 the default would charge.
  assert.equal(trade.profitDollars, 475);
  assert.equal(trade.profitPercent, 95);
  assert.match(log.reason, /Banked \+\$475\.00 after \$5\.00 commissions \(95\.0%\)/);
  assert.equal(updated.cash, 2475);
  assert.equal(updated.totalRealizedIncome, 475);
});

test('an autonomous expiry exit charges the account commission rate', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'expired-short-put-custom-commission',
    ticker: 'SPY',
    contract: 'SPY261127P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-20',
    expirationDateStr: '2026-11-27',
    expirationLabel: 'Friday, November 27, 2026',
    dteDaysRemaining: 1,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Custom commission expiry fixture',
  };

  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [position], maxOpenPositions: 0, commissionPerContract: 1.25 },
    [{ symbol: 'SPY', currentPrice: 90 }],
    true
  );

  const [closed] = updatedAccount.tradeHistory;
  assert.ok(closed);
  // ($2.50 credit - $10 intrinsic) * 100 = -$750, minus the $1.25 entry leg.
  assert.equal(closed.profitDollars, -751.25);
  assert.equal(updatedAccount.cash, 1248.75);
  assert.match(closed.whyOpenedThesis, /commissions 1\.25/i);
});

test('an opened position snapshots the account commission rate', () => {
  const account = { ...initDefaultOptionsPortfolio(2000), commissionPerContract: 1.25 };
  const testCandles = [
    { open: 585, high: 589, low: 582, close: 588 },
    { open: 588, high: 591, low: 584, close: 589.5 },
    { open: 589.5, high: 594.5, low: 587.5, close: 592 },
    { open: 592, high: 593.5, low: 589, close: 591.5 },
    { open: 591.5, high: 593, low: 590, close: 592 },
  ];

  const { updatedAccount } = runOptionsCycle(
    account,
    [{ symbol: 'SPY', currentPrice: 592.0, candles: testCandles }],
    true
  );

  assert.ok(updatedAccount.positions.length >= 1, 'Expected a position to open');
  for (const position of updatedAccount.positions) {
    assert.equal(position.entryCommissionPerContract, 1.25);
  }
});

test('a parked position keeps its entry commission rate when the account rate changes', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const parked = {
    id: 'rate-snapshotted-at-entry',
    ticker: 'SPY',
    contract: 'SPY261127P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-20',
    expirationDateStr: '2026-11-27',
    expirationLabel: 'Friday, November 27, 2026',
    dteDaysRemaining: 1,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    entryCommissionPerContract: 1.25,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Entry-rate snapshot fixture',
  };

  // The account rate is now lower than the one the position was opened at.
  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [parked], maxOpenPositions: 0, commissionPerContract: 0 },
    [{ symbol: 'SPY', currentPrice: 90 }],
    true
  );

  const [closed] = updatedAccount.tradeHistory;
  assert.ok(closed);
  // Same expiry math as the account-rate test: the $1.25 entry leg still applies.
  assert.equal(closed.profitDollars, -751.25);
  assert.equal(updatedAccount.cash, 1248.75);
  assert.match(closed.whyOpenedThesis, /commissions 1\.25/i);

  const manuallyClosed = manualCloseOptionsPosition(
    { ...base, positions: [parked], commissionPerContract: 0 },
    parked.id,
    0.1,
    'Rate changed after entry'
  );
  const [manualTrade] = manuallyClosed.tradeHistory;
  assert.ok(manualTrade);
  // $250 credit - $10 buy-back - (1 contract x 2 legs x $1.25) = $237.50.
  assert.equal(manualTrade.profitDollars, 237.5);
  assert.equal(manualTrade.profitPercent, 95);
});

test('early take-profit pays both option legs while an expiry pays only the entry leg', () => {
  const base = initDefaultOptionsPortfolio(2000);
  const position = {
    id: 'early-take-profit-commission',
    ticker: 'SPY',
    contract: 'SPY261204P00100000',
    boughtSold: 'Sold' as const,
    optionType: 'PUT' as const,
    strike: 100,
    entryDate: '2026-11-30',
    expirationDateStr: '2026-12-04',
    expirationLabel: 'Friday, December 4, 2026',
    dteDaysRemaining: 5,
    contractsCount: 1,
    entryPremiumPerContract: 2.5,
    currentPremiumPerContract: 1,
    totalPremiumCollected: 250,
    underlyingPriceAtEntry: 105,
    underlyingCurrentPrice: 105,
    strikeDistancePercent: 4.76,
    delta: -0.12,
    gamma: 0.001,
    dailyTheta: 1.5,
    vega: -0.5,
    ivRankPercent: 18,
    unrealizedPnL: 150,
    unrealizedPnLPercent: 60,
    profitTargetPercent: 75,
    status: 'Open' as const,
    tradingWarzPattern: 'Inside Bar',
    goldenZoneSupportLevel: 102,
    setupGrade: 'A+' as const,
    whyOpenedThesis: 'Early take-profit commission fixture',
  };

  const { updatedAccount } = runOptionsCycle(
    { ...base, positions: [position], maxOpenPositions: 0 },
    [{ symbol: 'SPY', currentPrice: 130 }],
    true
  );

  const [closed] = updatedAccount.tradeHistory;
  const [log] = updatedAccount.sessionLogs;
  assert.ok(closed && log);
  assert.equal(closed.outcomeReason, 'Early Take-Profit');
  assert.equal(log.action, 'BUY_TO_CLOSE');

  const roundTripCommission = Number((optionsLegCommission(position.contractsCount) * 2).toFixed(2));
  assert.equal(roundTripCommission, 1.3);

  // Gross P&L is derived from the fill the simulator actually logged, so the
  // assertion stays honest even if the pricing model changes.
  const grossPnL = Number(((position.entryPremiumPerContract - log.premium) * 100).toFixed(2));
  assert.equal(closed.profitDollars, Number((grossPnL - roundTripCommission).toFixed(2)));
  assert.equal(closed.profitDollars, 243.7, '$245 gross credit minus $1.30 for the open and close legs');
  assert.equal(updatedAccount.cash, base.cash + 243.7);
  assert.equal(updatedAccount.totalRealizedIncome, 243.7);
  assert.match(log.reason, /Commissions \$ 1\.30/);
});

test('loadOptionsPortfolio repairs persisted duplicate IDs in localStorage and filters legacy futures records', () => {
  const storageMap = new Map<string, string>();
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
    },
  };

  try {
    const seed = initDefaultOptionsPortfolio(2000);
    seed.isAutoPilotActive = true; // legacy browser state must not arm the bot
    const dupId = 'rich-opt-live-1794587680533';
    seed.tradeHistory = [
      {
        id: dupId,
        date: '2026-11-18',
        ticker: 'QQQ',
        boughtSold: 'Sold',
        contract: 'QQQ261118P00480000',
        strike: 480,
        optionType: 'PUT',
        expiration: 'Nov 18, 2026',
        expirationDateStr: '2026-11-18',
        profitDollars: 24.5,
        profitPercent: 80,
        status: 'Closed',
        outcomeReason: 'Early Take-Profit',
        underlyingPriceAtEntry: 500,
        strikeDistancePercent: 4.0,
        delta: 0.1,
        thetaPerDay: 1.8,
        tradingWarzPattern: 'INSIDE_BAR',
        goldenZoneSupportLevel: 485,
        whyOpenedThesis: 'Trade 1',
      },
      {
        id: dupId,
        date: '2026-11-18',
        ticker: 'SPY',
        boughtSold: 'Sold',
        contract: 'SPY261118P00570000',
        strike: 570,
        optionType: 'PUT',
        expiration: 'Nov 18, 2026',
        expirationDateStr: '2026-11-18',
        profitDollars: 18.0,
        profitPercent: 76,
        status: 'Closed',
        outcomeReason: 'Early Take-Profit',
        underlyingPriceAtEntry: 590,
        strikeDistancePercent: 3.4,
        delta: 0.11,
        thetaPerDay: 1.2,
        tradingWarzPattern: 'HOLY_GRAIL_OBIB',
        goldenZoneSupportLevel: 575,
        whyOpenedThesis: 'Trade 2',
      },
    ];
    delete seed.commissionPerContract; // account persisted before the rate was configurable
    storageMap.set('rich_sp500_options_portfolio_v1', JSON.stringify(seed));

    const loaded = loadOptionsPortfolio();
    assert.strictEqual(loaded.isAutoPilotActive, false, 'Persisted autopilot state must be disarmed');
    assert.strictEqual(
      loaded.commissionPerContract,
      OPTIONS_COMMISSION_PER_CONTRACT,
      'Legacy accounts without a rate fall back to the default instead of trading commission-free'
    );
    assert.strictEqual(loaded.tradeHistory.length, 2, 'All trades preserved after repair');
    const uniqueIds = new Set(loaded.tradeHistory.map((t) => t.id));
    assert.strictEqual(uniqueIds.size, 2, 'Duplicate IDs must be repaired to unique values on load');

    // Persisted JSON should also be repaired
    const savedRaw = storageMap.get('rich_sp500_options_portfolio_v1');
    assert.ok(savedRaw);
    const savedParsed = JSON.parse(savedRaw);
    assert.strictEqual(new Set(savedParsed.tradeHistory.map((t: any) => t.id)).size, 2);
    assert.strictEqual(savedParsed.commissionPerContract, OPTIONS_COMMISSION_PER_CONTRACT);
  } finally {
    (globalThis as any).window = prevWindow;
  }
});



test('live broker metrics are explicitly unavailable when option Greeks are missing', () => {
  const account = initDefaultOptionsPortfolio(25_000);
  account.dailyThetaAvailable = false;
  account.positions.push({
    id: 'paper-option-no-greeks',
    ticker: 'AAPL',
    contract: 'AAPL261218C00180000',
    boughtSold: 'Bought',
    optionType: 'CALL',
    strike: 180,
    entryDate: '2026-11-30',
    expirationDateStr: '2026-12-18',
    expirationLabel: '18 DEC 2026',
    dteDaysRemaining: 18,
    contractsCount: 1,
    entryPremiumPerContract: 5,
    currentPremiumPerContract: 4,
    totalPremiumCollected: 500,
    underlyingPriceAtEntry: 0,
    underlyingCurrentPrice: 0,
    strikeDistancePercent: 0,
    delta: 0,
    greeksAvailable: false,
    underlyingReferenceAvailable: false,
    gamma: 0,
    dailyTheta: 0,
    vega: 0,
    ivRankPercent: 0,
    unrealizedPnL: 100,
    unrealizedPnLPercent: 20,
    profitTargetPercent: 75,
    status: 'Open',
    goldenZoneSupportLevel: 0,
    setupGrade: 'NEUTRAL',
    whyOpenedThesis: 'No OPRA Greeks',
  });
  const stats = calculateOptionsStats(account);
  assert.equal(stats.dailyThetaAvailable, false);
  assert.equal(stats.netDeltaExposureAvailable, false);
  assert.equal(stats.dailyThetaIncome, 0);
  assert.equal(stats.netDeltaExposure, 0);
});

test('evaluateOptionPositionExitDecision enforces SL, Rule #4 strike defense, and Long 2-DTE theta guard', () => {
  // 1. Short put Rule #4 strike-test defense when spot comes within 1% of strike
  const shortStrikeDefense = evaluateOptionPositionExitDecision(
    { boughtSold: 'Sold', optionType: 'PUT', strike: 580, dteDaysRemaining: 6, unrealizedPnLPercent: -25 },
    75,
    584.5, // (584.5 - 580) / 584.5 = 0.77% <= 1.0%
  );
  assert.equal(shortStrikeDefense.shouldExit, true);
  assert.equal(shortStrikeDefense.reasonCode, 'STRIKE_DEFENSE_RULE_4');

  // 2. Short put safe cushion stays open
  const shortHold = evaluateOptionPositionExitDecision(
    { boughtSold: 'Sold', optionType: 'PUT', strike: 560, dteDaysRemaining: 6, unrealizedPnLPercent: 30 },
    75,
    595, // ~5.88% OTM
  );
  assert.equal(shortHold.shouldExit, false);
  assert.equal(shortHold.reasonCode, 'HOLD');

  // 3. Long option hard stop-loss at <= -45%
  const longStop = evaluateOptionPositionExitDecision(
    { boughtSold: 'Bought', optionType: 'CALL', strike: 600, dteDaysRemaining: 10, unrealizedPnLPercent: -48 },
    75,
    592,
  );
  assert.equal(longStop.shouldExit, true);
  assert.equal(longStop.reasonCode, 'STOP_LOSS');

  // 4. Long option 2-DTE theta guard
  const longDteGuard = evaluateOptionPositionExitDecision(
    { boughtSold: 'Bought', optionType: 'CALL', strike: 600, dteDaysRemaining: 2, unrealizedPnLPercent: 5 },
    75,
    599,
  );
  assert.equal(longDteGuard.shouldExit, true);
  assert.equal(longDteGuard.reasonCode, 'LONG_DTE_THETA_GUARD');
});

test('computeOptionMidpointLimitPrice prices sells at midpoint and buys cleanly inside NBBO', () => {
  assert.equal(computeOptionMidpointLimitPrice(2.00, 2.40, 'sell'), 2.20);
  assert.equal(computeOptionMidpointLimitPrice(2.00, 2.40, 'buy'), 2.26);
  // Wide spread edge clamp
  const sellWide = computeOptionMidpointLimitPrice(1.10, 1.35, 'sell');
  assert.ok(sellWide >= 1.10 && sellWide <= 1.35);
});

test('selectClosedValidDailyCandlesFrontend drops open intraday bar and malformed bars', () => {
  const nowMs = Date.UTC(2026, 11, 4, 15, 0, 0);
  const bars = [
    { timestamp: Date.UTC(2026, 11, 2, 0, 0, 0), open: 100, high: 102, low: 99, close: 101, volume: 1000 },
    { timestamp: Date.UTC(2026, 11, 3, 0, 0, 0), open: 101, high: 98, low: 99, close: 100, volume: 1000 }, // malformed high < low
    { timestamp: Date.UTC(2026, 11, 4, 0, 0, 0), open: 101, high: 103, low: 100, close: 102, volume: 500 }, // open intraday (<24h)
  ];
  const valid = selectClosedValidDailyCandlesFrontend(bars, nowMs);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].close, 101);
});

test('relearnOptionsMemoryFromHistory isolates Long Option win rates from Short Put delta cap and calibrates TP', () => {
  const base = initDefaultOptionsPortfolio(100_000);
  base.tradeHistory = [
    // 3 winning short puts @ 68%, 70%, 72% -> median 70.0%, Bayesian Short WR high -> delta stays 0.12
    {
      id: 'sp-1', date: '2026-11-01', ticker: 'SPY', boughtSold: 'Sold', contract: 'SPY261108P00560000',
      strike: 560, optionType: 'PUT', expiration: 'Nov 08, 2026', expirationDateStr: '2026-11-08',
      profitDollars: 140, profitPercent: 70, status: 'Closed', outcomeReason: 'Early Take-Profit',
      underlyingPriceAtEntry: 590, strikeDistancePercent: 5.0, delta: 0.12, thetaPerDay: 2,
      tradingWarzPattern: 'INSIDE_BAR', goldenZoneSupportLevel: 565, whyOpenedThesis: 'Win SP1',
    },
    {
      id: 'sp-2', date: '2026-11-05', ticker: 'QQQ', boughtSold: 'Sold', contract: 'QQQ261112P00480000',
      strike: 480, optionType: 'PUT', expiration: 'Nov 12, 2026', expirationDateStr: '2026-11-12',
      profitDollars: 136, profitPercent: 68, status: 'Closed', outcomeReason: 'Early Take-Profit',
      underlyingPriceAtEntry: 505, strikeDistancePercent: 4.9, delta: 0.11, thetaPerDay: 2,
      tradingWarzPattern: 'HOLY_GRAIL', goldenZoneSupportLevel: 485, whyOpenedThesis: 'Win SP2',
    },
    {
      id: 'sp-3', date: '2026-11-10', ticker: 'IWM', boughtSold: 'Sold', contract: 'IWM261117P00210000',
      strike: 210, optionType: 'PUT', expiration: 'Nov 17, 2026', expirationDateStr: '2026-11-17',
      profitDollars: 144, profitPercent: 72, status: 'Closed', outcomeReason: 'Early Take-Profit',
      underlyingPriceAtEntry: 222, strikeDistancePercent: 5.4, delta: 0.12, thetaPerDay: 1.5,
      tradingWarzPattern: 'NIRVANA', goldenZoneSupportLevel: 212, whyOpenedThesis: 'Win SP3',
    },
    // 2 losing directional Long Calls (Bought) that would otherwise tank overall win rate to 60%!
    {
      id: 'lc-1', date: '2026-11-12', ticker: 'NVDA', boughtSold: 'Bought', contract: 'NVDA261126C00145000',
      strike: 145, optionType: 'CALL', expiration: 'Nov 26, 2026', expirationDateStr: '2026-11-26',
      profitDollars: -90, profitPercent: -45, status: 'Closed', outcomeReason: 'Stop-Loss',
      underlyingPriceAtEntry: 140, strikeDistancePercent: 0, delta: 0.42, thetaPerDay: -1.5,
      tradingWarzPattern: 'BREAKOUT', goldenZoneSupportLevel: 138, whyOpenedThesis: 'Long Call Loss 1',
    },
    {
      id: 'lc-2', date: '2026-11-14', ticker: 'AAPL', boughtSold: 'Bought', contract: 'AAPL261128C00235000',
      strike: 235, optionType: 'CALL', expiration: 'Nov 28, 2026', expirationDateStr: '2026-11-28',
      profitDollars: -80, profitPercent: -40, status: 'Closed', outcomeReason: 'Stop-Loss',
      underlyingPriceAtEntry: 230, strikeDistancePercent: 0, delta: 0.40, thetaPerDay: -1.2,
      tradingWarzPattern: 'BREAKOUT', goldenZoneSupportLevel: 226, whyOpenedThesis: 'Long Call Loss 2',
    },
  ];

  const relearned = relearnOptionsMemoryFromHistory(base);
  assert.equal(relearned.activeMemory.calibratedMaxDelta, 0.12, 'Short put delta ceiling stays 0.12 because Long Call losses do not penalize Short Puts');
  assert.equal(relearned.activeMemory.calibratedProfitTakePct, 70, 'Empirical TP calibrates to median short-put winner (70%)');
  assert.match(relearned.activeMemory.episodes[3].strategy, /Long Call Momentum/);
  assert.equal(relearned.activeMemory.episodes[3].dte, 14);
  assert.ok(relearned.activeMemory.learnedRules.some((r) => r.includes('LONG OPTIONS CONVEXITY')));
});

test('evaluateOptionRegimePolicy throttles weak setups when Bayesian multiplier <= 0.78', () => {
  const policy = evaluateOptionRegimePolicy(
    {
      'OPTIONS|SENT|Fear': {
        regimeKey: 'OPTIONS|SENT|Fear',
        assetMode: 'OPTIONS',
        axis: 'SENTIMENT',
        label: 'Fear',
        tradesCount: 5,
        effectiveN: 4.5,
        winsCount: 1,
        lossesCount: 4,
        winRate: 20,
        totalPnL: -500,
        expectancyDollars: -100,
        avgRealizedR: -0.8,
        rawPerformanceFactor: 0.55,
        shrunkMultiplier: 0.65,
        recommendedMinQualityDelta: 6,
        recommendedAtrStopDelta: 0.2,
        sampleSufficient: false,
        confidenceRating: 'CAUTIONARY',
      },
    },
    { current: { label: 'Fear', vix: 24 } } as any,
  );
  assert.equal(policy.shouldThrottleWeakSetups, true);
  assert.equal(policy.multiplier, 0.65);
});

test('selectVerticalCreditSpreadCandidate picks defined-risk Bull Put and Bear Call spreads <= 1% equity risk', () => {
  const bullPutSelection = selectVerticalCreditSpreadCandidate({
    strategyType: 'BULL_PUT_SPREAD',
    underlyingPrice: 590,
    equity: 100_000,
    contracts: [
      {
        symbol: 'SPY261218P00570000',
        expiration_date: '2026-12-18',
        type: 'put',
        strike_price: 570,
        tradable: true,
        quote: { isUsable: true, bidPrice: 2.30, askPrice: 2.50, spreadPercent: 8.3, delta: -0.18, impliedVolatility: 0.21 },
      },
      {
        symbol: 'SPY261218P00565000',
        expiration_date: '2026-12-18',
        type: 'put',
        strike_price: 565,
        tradable: true,
        quote: { isUsable: true, bidPrice: 1.25, askPrice: 1.45, spreadPercent: 14.8, delta: -0.12, impliedVolatility: 0.21 },
      },
      {
        symbol: 'SPY261218P00550000',
        expiration_date: '2026-12-18',
        type: 'put',
        strike_price: 550,
        tradable: true,
        quote: { isUsable: true, bidPrice: 0.45, askPrice: 0.55, spreadPercent: 20.0, delta: -0.05, impliedVolatility: 0.22 },
      },
    ],
    targetDelta: 0.16,
    floorOrCeilingStrike: 575,
    maxSingleOptionLossPct: 1.0,
  });
  assert.equal(bullPutSelection.selected, true);
  if (bullPutSelection.selected) {
    assert.equal(bullPutSelection.spreadType, 'BULL_PUT_CREDIT_SPREAD');
    assert.equal(bullPutSelection.shortSymbol, 'SPY261218P00570000');
    assert.equal(bullPutSelection.longSymbol, 'SPY261218P00565000');
    assert.equal(bullPutSelection.width, 5);
    assert.equal(bullPutSelection.netCreditPerShare, 1.05);
    assert.equal(bullPutSelection.limitPrice, -1.05);
    assert.equal(bullPutSelection.maxLossUsd, 395);
    assert.ok(bullPutSelection.maxLossPct <= 1.0);
  }

  const bearCallTooWide = selectVerticalCreditSpreadCandidate({
    strategyType: 'BEAR_CALL_SPREAD',
    underlyingPrice: 590,
    equity: 20_000,
    contracts: [
      {
        symbol: 'SPY261218C00610000',
        expiration_date: '2026-12-18',
        type: 'call',
        strike_price: 610,
        tradable: true,
        quote: { isUsable: true, bidPrice: 2.00, askPrice: 2.20, spreadPercent: 9.5, delta: 0.18, impliedVolatility: 0.20 },
      },
      {
        symbol: 'SPY261218C00620000',
        expiration_date: '2026-12-18',
        type: 'call',
        strike_price: 620,
        tradable: true,
        quote: { isUsable: true, bidPrice: 0.90, askPrice: 1.10, spreadPercent: 20.0, delta: 0.09, impliedVolatility: 0.20 },
      },
    ],
    targetDelta: 0.16,
    maxSingleOptionLossPct: 1.0, // $200 max allowed, $10 spread = $890 loss
  });
  assert.equal(bearCallTooWide.selected, false);
});

