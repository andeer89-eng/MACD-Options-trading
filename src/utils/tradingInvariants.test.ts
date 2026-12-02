/**
 * Deterministic invariant harness for the trading stack.
 *
 * Five properties, each falsifiable on fixture data:
 *  1. Causality: truncating the series must not change any trade that already closed,
 *     for both the Trullàs divergence engine and the TOS engines.
 *  2. Accounting: simulated P&L must reconcile to entry/exit/fee legs and to the metrics.
 *  3. Risk: drawdown circuit breakers must block new entries and zero out sizing.
 *  4. Execution: a stop touched through a gap fills at the gap, never at the stop level.
 *  5. Data hygiene: a still-forming bar never reaches a simulation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runBacktest,
  resolveStopFillPrice,
  type BacktestConfig,
  type BacktestResult,
} from './backtestEngine.ts';
import { dropFormingBar, isBarSettled, isUtcDayBar } from './closedBarGuard.ts';
import type { Candle } from './trullasStrategy.ts';
import {
  evaluatePortfolioRisk,
  type PortfolioEquityPoint,
} from './portfolioRiskEngine.ts';
import {
  evaluateDrawdownCircuitBreaker,
  evaluatePreTradeDiscipline,
  type DrawdownCircuitBreakerReport,
} from './circuitBreakerEngine.ts';
import { computePositionSizeFromSetup, DEFAULT_RISK_SETTINGS } from './riskSettings.ts';

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Deterministic trend/pullback/breakout cycles: the stacked-EMA playbook fires on every
 * cycle, and nothing depends on wall-clock time or RNG state.
 */
function fixtureCandles(cycles = 6): Candle[] {
  const candles: Candle[] = [];
  const start = Date.UTC(2024, 0, 1, 14, 30);
  let previousClose = 100;

  const push = (open: number, high: number, low: number, close: number) => {
    const timestamp = start + candles.length * 86_400_000;
    candles.push({
      timestamp,
      dateStr: new Date(timestamp).toISOString().slice(0, 10),
      open: round2(open),
      high: round2(high),
      low: round2(low),
      close: round2(close),
      volume: 1_000_000,
    });
    previousClose = close;
  };

  for (let cycle = 0; cycle < cycles; cycle++) {
    for (let k = 0; k < 14; k++) push(previousClose, previousClose + 0.65, previousClose - 0.15, previousClose + 0.45);
    for (let k = 0; k < 5; k++) push(previousClose, previousClose + 0.1, previousClose - 0.85, previousClose - 0.55);
    push(previousClose, previousClose + 1.65, previousClose - 0.1, previousClose + 1.4);
    for (let k = 0; k < 10; k++) push(previousClose, previousClose + 0.5, previousClose - 0.1, previousClose + 0.35);
  }

  return candles;
}

/**
 * Synthetic series with three descending swing lows whose MACD lows rise: the
 * textbook bullish triple divergence that `trullas_divergence` trades. Built by
 * linear legs so the fixture is stable and free of RNG state.
 */
function divergenceCandles(): Candle[] {
  const candles: Candle[] = [];
  const start = Date.UTC(2024, 0, 1, 14, 30);
  let price = 100;

  const push = (open: number, high: number, low: number, close: number) => {
    const timestamp = start + candles.length * 86_400_000;
    candles.push({
      timestamp,
      dateStr: new Date(timestamp).toISOString().slice(0, 10),
      open: round2(open),
      high: round2(high),
      low: round2(low),
      close: round2(close),
      volume: 1_000_000,
    });
    price = close;
  };

  const leg = (bars: number, changePct: number) => {
    const target = price * (1 + changePct / 100);
    const step = (target - price) / bars;
    for (let k = 0; k < bars; k++) {
      const open = price;
      const close = price + step;
      const wick = Math.max(0.12, Math.abs(step) * 0.35);
      push(open, Math.max(open, close) + wick, Math.min(open, close) - wick, close);
    }
  };

  leg(40, 8); // warm-up uptrend
  leg(16, -22); // steep decline: deep MACD trough
  leg(8, 7);
  leg(10, -12); // slower decline: higher MACD trough
  leg(8, 8);
  leg(7, -10); // slowest decline: highest MACD trough
  leg(16, 22); // breakout leg that triggers the entry

  return candles;
}

const config: BacktestConfig = {
  symbol: 'FIXTURE',
  timeframe: '1d',
  range: '1y',
  initialBalance: 100_000,
  riskPerTradePct: 1,
  targetMode: 'tp1',
  minQualityScore: 55,
  strategyMode: 'stacked_ema_pullback',
};

const divergenceConfig: BacktestConfig = {
  ...config,
  symbol: 'PROBE',
  strategyMode: 'trullas_divergence',
};

function run(candles: Candle[]): BacktestResult {
  return runBacktest(candles, config);
}

function runDivergence(candles: Candle[]): BacktestResult {
  return runBacktest(candles, divergenceConfig);
}

function comparableTrade(trade: BacktestResult['trades'][number]) {
  return {
    tradeNumber: trade.tradeNumber,
    direction: trade.direction,
    entryIndex: trade.entryIndex,
    entryPrice: trade.entryPrice,
    stopLoss: trade.stopLoss,
    tp1: trade.tp1,
    tp2: trade.tp2,
    quantity: trade.quantity,
    exitIndex: trade.exitIndex,
    exitPrice: trade.exitPrice,
    exitReason: trade.exitReason,
    grossPnl: trade.grossPnl,
    feeAndSlippageDollars: trade.feeAndSlippageDollars,
    netPnl: trade.netPnl,
  };
}

test('no look-ahead: truncating the series never changes an already-closed trade', () => {
  const candles = fixtureCandles();
  const full = run(candles);

  for (const cut of [90, 120, 150]) {
    const truncated = run(candles.slice(0, cut));
    const settledInFull = full.trades.filter(
      (trade) => trade.status !== 'open' && trade.exitIndex < cut - 1
    );
    assert.ok(settledInFull.length > 0, `fixture must produce closed trades before bar ${cut}`);

    assert.equal(
      truncated.trades.length >= settledInFull.length,
      true,
      `truncated run at ${cut} lost trades that had already closed`
    );
    assert.deepEqual(
      truncated.trades.slice(0, settledInFull.length).map(comparableTrade),
      settledInFull.map(comparableTrade),
      `bars up to ${cut} must be reproducible without future data`
    );
  }
});

function assertTradeAccounting(result: BacktestResult) {
  const closed = result.trades.filter((trade) => trade.status !== 'open');
  assert.ok(closed.length > 0, 'fixture must produce closed trades');

  for (const trade of closed) {
    const direction = trade.direction === 'long' ? 1 : -1;
    const legPnl = direction * (trade.exitPrice - trade.entryPrice) * trade.quantity;

    assert.ok(
      Math.abs(trade.grossPnl - legPnl) <= 0.01 * trade.quantity + 0.05,
      `gross P&L ${trade.grossPnl} does not reconcile to ${legPnl} for trade ${trade.tradeNumber}`
    );
    assert.ok(
      Math.abs(trade.netPnl - (trade.grossPnl - trade.feeAndSlippageDollars)) <= 0.01,
      `net P&L must equal gross minus fees for trade ${trade.tradeNumber}`
    );
    assert.ok(trade.feeAndSlippageDollars > 0, 'every execution leg must carry friction');
  }

  const netFromTrades = round2(closed.reduce((sum, trade) => sum + trade.netPnl, 0));
  const feesFromTrades = round2(closed.reduce((sum, trade) => sum + trade.feeAndSlippageDollars, 0));

  assert.ok(
    Math.abs(result.metrics.netPnl - netFromTrades) <= 0.5,
    `metrics.netPnl ${result.metrics.netPnl} != trade sum ${netFromTrades}`
  );
  assert.ok(
    Math.abs(result.metrics.fees - feesFromTrades) <= 0.5,
    `metrics.fees ${result.metrics.fees} != trade fees ${feesFromTrades}`
  );
}

test('accounting: net P&L reconciles to legs, fees and aggregate metrics', () => {
  assertTradeAccounting(run(fixtureCandles()));
});

type SimulatedTrade = BacktestResult['trades'][number];

function sizeForBudget(activeConfig: BacktestConfig, trade: SimulatedTrade, budget: number): number {
  const riskPerShare = Math.max(0.1, Math.abs(trade.entryPrice - trade.stopLoss));
  return Math.min(
    Math.floor((budget * activeConfig.riskPerTradePct) / 100 / riskPerShare),
    Math.floor((budget * 0.4) / trade.entryPrice)
  );
}

function assertCompoundedSizing(result: BacktestResult, activeConfig: BacktestConfig) {
  const closed = result.trades.filter((trade) => trade.status !== 'open');
  assert.ok(closed.length >= 2, 'fixture must close several trades');

  const flatQuantities = closed.map((trade) =>
    sizeForBudget(activeConfig, trade, activeConfig.initialBalance)
  );
  let equity = activeConfig.initialBalance;

  for (const trade of closed) {
    assert.equal(
      trade.quantity,
      sizeForBudget(activeConfig, trade, equity),
      `trade ${trade.tradeNumber} must size off current equity ($${equity}), not the initial balance`
    );
    equity = round2(equity + trade.netPnl);
  }

  assert.notDeepEqual(
    closed.map((trade) => trade.quantity),
    flatQuantities,
    'sizing must follow the equity curve, not stay pinned to the initial balance'
  );
  assert.ok(
    Math.abs(equity - (activeConfig.initialBalance + result.metrics.netPnl)) <= 0.5,
    'the running equity must end at the balance the metrics report'
  );
}

/** Replaces the bar after entry with one that opens below the stop (a gap down). */
function gapThroughStop(candles: Candle[], trade: SimulatedTrade) {
  const barIndex = trade.entryIndex + 1;
  const gapOpen = round2(trade.stopLoss * 0.94);
  const gapped = candles.map((candle, index) =>
    index === barIndex
      ? {
          ...candle,
          open: gapOpen,
          high: Math.max(gapOpen, candle.open),
          low: round2(gapOpen * 0.995),
          close: gapOpen,
        }
      : candle
  );
  return { candles: gapped, gapOpen, barIndex };
}

test('sizing compounds on current equity in both engines', () => {
  assertCompoundedSizing(run(fixtureCandles()), config);
  assertCompoundedSizing(runDivergence(divergenceCandles()), divergenceConfig);
});

test('drawdown percentage is anchored on peak equity, not the deposit', () => {
  const candles = fixtureCandles();
  const closed = run(candles).trades.filter((trade) => trade.status !== 'open');
  assert.equal(closed[0].status, 'win', 'fixture must bank a gain before the injected loss');

  // The first trade raises the peak, so the drawdown percentage must be measured
  // against peak equity rather than against the original deposit.
  const lossRun = run(gapThroughStop(candles, closed[1]).candles);
  assert.ok(lossRun.metrics.maxDrawdown > 0, 'the injected gap must produce a drawdown');

  let peak = 0;
  let maxDrawdown = 0;
  let peakAtWorst = 0;
  for (const point of lossRun.equityCurvePoints) {
    peak = Math.max(peak, point.cumNetPnl);
    const drawdown = peak - point.cumNetPnl;
    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown;
      peakAtWorst = peak;
    }
  }

  assert.ok(Math.abs(lossRun.metrics.maxDrawdown - maxDrawdown) <= 0.01);
  const equityAnchored = maxDrawdown / (config.initialBalance + peakAtWorst);
  assert.ok(
    Math.abs((lossRun.metrics.maxDrawdownPct ?? 0) - equityAnchored) < 1e-9,
    'drawdown percentage must be measured against peak equity'
  );
  assert.ok(
    equityAnchored < maxDrawdown / config.initialBalance,
    'anchoring on the deposit would overstate risk once the account has grown'
  );
});

test('execution: a stop touched through a gap fills at the gap, not the stop level', () => {
  assert.equal(resolveStopFillPrice({ open: 90 }, 95, 'long'), 90, 'gap-down long fills at the open');
  assert.equal(resolveStopFillPrice({ open: 100 }, 95, 'long'), 95, 'clean long stop fills at the stop');
  assert.equal(resolveStopFillPrice({ open: 110 }, 105, 'short'), 110, 'gap-up short fills at the open');
  assert.equal(resolveStopFillPrice({ open: 100 }, 105, 'short'), 105, 'clean short stop fills at the stop');
  assert.equal(resolveStopFillPrice({ open: Number.NaN }, 95, 'long'), 95, 'a bad print must not invent a fill');

  const candles = fixtureCandles();
  const base = run(candles);
  const first = base.trades[0];
  assert.ok(first && first.status !== 'open', 'fixture must close its first trade');

  const { candles: gapped, gapOpen, barIndex: gapBarIndex } = gapThroughStop(candles, first);
  const trade = run(gapped).trades[0];
  assert.equal(trade.entryIndex, first.entryIndex, 'the gap bar must not move the entry');
  assert.equal(trade.exitIndex, gapBarIndex);
  assert.equal(trade.exitReason, 'STOP_LOSS');
  assert.equal(trade.exitPrice, gapOpen, 'fill must be the opening print, never the stop level');
  assert.ok(trade.exitPrice < trade.stopLoss);
  assert.ok(trade.realizedR < -1, 'a 6% gap through the stop must lose more than the planned 1R');
});

test('data hygiene: a still-forming bar never reaches the simulation', () => {
  const clock = Date.UTC(2026, 4, 6, 15, 0, 0);
  const at = (offsetMs: number) => ({ timestamp: clock + offsetMs }) as Candle;

  assert.equal(isBarSettled(at(-60_000), '5m', clock), false, '5m bar opened a minute ago is forming');
  assert.equal(isBarSettled(at(-301_000), '5m', clock), true, '5m bar older than its interval is settled');
  assert.equal(isBarSettled(at(-3 * 3_600_000), '1d', clock), false, 'daily bar inside its session is forming');
  assert.equal(isBarSettled(at(-8 * 3_600_000), '1d', clock), true, 'daily bar after the close is settled');
  assert.equal(isBarSettled(at(60_000), '1d', clock), false, 'future-dated bar is treated as unsettled');
  assert.equal(isBarSettled(at(-1_000), '4h', clock), true, 'unknown interval passes through untouched');

  // Crypto and 24h indices: Yahoo stamps daily bars at 00:00 UTC, so the bar
  // stays open for the whole UTC day instead of closing with the US session.
  const utcMidnight = Date.UTC(2026, 4, 6, 0, 0, 0);
  const utcBar = (offsetDays: number) => ({ timestamp: utcMidnight + offsetDays * 86_400_000 }) as Candle;
  assert.equal(isUtcDayBar(utcMidnight), true);
  assert.equal(isUtcDayBar(utcMidnight + 13 * 3_600_000), false, 'session-stamped daily bars are not UTC days');
  assert.equal(
    isBarSettled(utcBar(0), '1d', utcMidnight + 12 * 3_600_000),
    false,
    'a 00:00 UTC daily bar is still forming at 12:00 UTC'
  );
  assert.equal(
    isBarSettled(utcBar(0), '1d', utcMidnight + 24 * 3_600_000),
    true,
    'a 00:00 UTC daily bar settles when the UTC day ends'
  );
  assert.equal(
    isBarSettled(utcBar(-1), '1d', utcMidnight + 12 * 3_600_000),
    true,
    'the previous UTC day is settled mid-session'
  );
  assert.equal(isBarSettled(utcBar(0), '5d', utcMidnight + 4 * 86_400_000), false, '5d UTC bar is open before 5 days');
  assert.equal(isBarSettled(utcBar(0), '5d', utcMidnight + 5 * 86_400_000), true, '5d UTC bar settles after 5 days');

  // Weekly and monthly bars: five / twenty-one sessions when stamped at the
  // session open, full calendar periods when stamped at 00:00 UTC.
  const sessionOpen = Date.UTC(2026, 4, 4, 13, 30, 0); // a Monday open
  const sessionBar = { timestamp: sessionOpen } as Candle;
  assert.equal(isBarSettled(sessionBar, '1wk', sessionOpen + 2 * 86_400_000), false, 'weekly bar is open mid-week');
  assert.equal(isBarSettled(sessionBar, '1wk', sessionOpen + 5 * 86_400_000), true, 'weekly bar settles after five sessions');
  assert.equal(isBarSettled(sessionBar, '1mo', sessionOpen + 20 * 86_400_000), false, 'monthly bar is open after twenty sessions');
  assert.equal(isBarSettled(sessionBar, '1mo', sessionOpen + 21 * 86_400_000), true, 'monthly bar settles after twenty-one sessions');

  const utcWeek = { timestamp: Date.UTC(2026, 4, 4, 0, 0, 0) } as Candle;
  assert.equal(isBarSettled(utcWeek, '1wk', utcWeek.timestamp + 3 * 86_400_000), false, 'UTC weekly bar is open before the week ends');
  assert.equal(isBarSettled(utcWeek, '1wk', utcWeek.timestamp + 7 * 86_400_000), true, 'UTC weekly bar settles after 7 days');

  const utcMonth = { timestamp: Date.UTC(2026, 4, 1, 0, 0, 0) } as Candle;
  assert.equal(isBarSettled(utcMonth, '1mo', utcMonth.timestamp + 30 * 86_400_000), false, 'UTC monthly bar is open before the month ends');
  assert.equal(isBarSettled(utcMonth, '1mo', utcMonth.timestamp + 31 * 86_400_000), true, 'UTC monthly bar settles after 31 days');

  const base = fixtureCandles();
  const last = base[base.length - 1];
  const forming: Candle = {
    timestamp: last.timestamp + 86_400_000,
    dateStr: '2024-12-31',
    open: last.close,
    high: round2(last.close * 1.4),
    low: round2(last.close * 0.6),
    close: round2(last.close * 1.35),
    volume: 5_000_000,
  };
  const series = [...base, forming];
  const duringSession = last.timestamp + 60_000; // both the appended bar and the prior bar are unsettled

  assert.deepEqual(dropFormingBar([], '1d', duringSession), []);
  assert.deepEqual(
    dropFormingBar(series, '1d', duringSession),
    base.slice(0, -1),
    'the guard must trim exactly the unsettled tail'
  );
  assert.equal(dropFormingBar(series, '4h', duringSession).length, series.length);
  assert.equal(dropFormingBar(series, '1d', forming.timestamp + 8 * 3_600_000).length, series.length);
  assert.equal(run(dropFormingBar(series, '1d', duringSession)).candleCount, base.length - 1);

  // Same contract for a crypto-style series stamped at 00:00 UTC.
  const cryptoSeries: Candle[] = [-3, -2, -1, 0].map((offset) => ({
    timestamp: utcMidnight + offset * 86_400_000,
    dateStr: new Date(utcMidnight + offset * 86_400_000).toISOString().slice(0, 10),
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 1_000,
  }));
  const cryptoNow = utcMidnight + 12 * 3_600_000;
  assert.equal(
    dropFormingBar(cryptoSeries, '1d', cryptoNow).length,
    cryptoSeries.length - 1,
    'the current UTC day is dropped while the prior days survive'
  );
  assert.equal(
    dropFormingBar(cryptoSeries, '1d', cryptoNow)[2].dateStr,
    '2026-05-05',
    'the last settled UTC day is kept'
  );
});

test('causality: trullas divergence setups and exits are reproducible from a prefix', () => {
  const candles = divergenceCandles();
  const full = runDivergence(candles);

  assert.ok(full.detectedSetups.length > 0, 'fixture must detect a divergence setup');
  assert.ok(
    full.trades.some((trade) => trade.status !== 'open'),
    'fixture must close at least one divergence trade'
  );

  for (const cut of [90, 100]) {
    const truncated = runDivergence(candles.slice(0, cut));
    const settledInFull = full.trades.filter(
      (trade) => trade.status !== 'open' && trade.exitIndex < cut - 1
    );
    assert.ok(settledInFull.length > 0, `fixture must close a trade before bar ${cut}`);
    assert.deepEqual(
      truncated.trades.slice(0, settledInFull.length).map(comparableTrade),
      settledInFull.map(comparableTrade),
      `divergence decisions up to bar ${cut} must not depend on future bars`
    );
  }

  assertTradeAccounting(full);
});

test('risk: the drawdown breaker halts entries and zeroes sizing', () => {
  const now = new Date('2026-03-02T15:00:00Z');
  const equityHistory: PortfolioEquityPoint[] = [
    { timestamp: Math.floor(now.getTime() / 1000) - 45 * 86_400, equity: 98_000 },
    { timestamp: Math.floor(now.getTime() / 1000) - 20 * 86_400, equity: 99_800 },
    { timestamp: Math.floor(now.getTime() / 1000) - 5 * 86_400, equity: 100_500 },
  ];

  const base = {
    account: { equity: 100_000, day_pnl_pct: 0.4, status: 'ACTIVE' },
    positions: [],
    openOrders: [],
    equityHistory,
    fetchedAt: new Date(now.getTime() - 1_000).toISOString(),
    now,
  };

  const healthy = evaluatePortfolioRisk(base);
  assert.equal(healthy.allowNewEntries, true, 'a fresh, funded account may open risk');

  const losingDay = evaluatePortfolioRisk({
    ...base,
    account: { equity: 97_000, day_pnl_pct: -3, status: 'ACTIVE' },
  });
  assert.equal(losingDay.allowNewEntries, false, 'daily loss above the 2% limit must halt entries');
  assert.equal(losingDay.status, 'HALTED');

  const stale = evaluatePortfolioRisk({
    ...base,
    fetchedAt: new Date(now.getTime() - 10 * 60_000).toISOString(),
  });
  assert.equal(stale.allowNewEntries, false, 'stale broker data must fail closed');
  assert.equal(stale.status, 'DATA_INVALID');

  // Equity 100k against a 110k weekly high-water mark = 9.1% drawdown > 5% weekly limit.
  const noBaseline = evaluatePortfolioRisk({ ...base, equityHistory: [equityHistory[2]] });
  assert.equal(noBaseline.allowNewEntries, false, 'no monthly baseline yet must fail closed');

  const weeklyBreach = evaluatePortfolioRisk({
    ...base,
    account: { equity: 100_000, day_pnl_pct: 0, status: 'ACTIVE' },
    equityHistory: [
      { timestamp: Math.floor(now.getTime() / 1000) - 20 * 86_400, equity: 110_000 },
      { timestamp: Math.floor(now.getTime() / 1000) - 5 * 86_400, equity: 108_000 },
    ],
  });
  assert.equal(weeklyBreach.allowNewEntries, false, 'weekly drawdown above 5% must halt entries');
});

test('risk: the consecutive-losing-session halt is opt-in and counts only completed sessions', () => {
  const now = new Date('2026-03-02T15:00:00Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  // 40 daily closes, the last one from yesterday: today is still trading.
  const equityPath = (tail: number[]): PortfolioEquityPoint[] => {
    const equities = [...Array(40 - tail.length).fill(100_000), ...tail];
    return equities.map((equity, index) => ({
      timestamp: nowSec - 86_400 - (equities.length - 1 - index) * 86_400,
      equity,
    }));
  };
  const params = (equity: number, tail: number[], dayPnlPct = -1) => ({
    account: { equity, day_pnl_pct: dayPnlPct, status: 'ACTIVE' },
    positions: [],
    openOrders: [],
    equityHistory: equityPath(tail),
    fetchedAt: new Date(now.getTime() - 1_000).toISOString(),
    now,
  });

  const withRule = (equity: number, tail: number[], dayPnlPct = -1) =>
    evaluatePortfolioRisk({ ...params(equity, tail, dayPnlPct), limits: { maxConsecutiveLosingDays: 2 } });

  // The engine must not invent a streak policy: without the opt-in, a bleed that
  // stays inside the daily/weekly limits keeps trading enabled.
  assert.equal(
    evaluatePortfolioRisk(params(99_000, [99_000, 98_000], 0.5)).allowNewEntries,
    true,
    'consecutive losing sessions must not halt anything until a caller opts in'
  );

  assert.equal(
    withRule(99_000, []).allowNewEntries,
    true,
    'an intraday dip must not count as a completed losing session'
  );

  const streak = withRule(100_500, [99_000, 98_000], 0.5);
  assert.equal(streak.allowNewEntries, false, 'completed losing sessions must halt once opted in');
  assert.equal(streak.status, 'HALTED');
  assert.ok(
    streak.reasons.some((reason) => /consecutive sessions/.test(reason)),
    'the halt must name the losing streak'
  );

  assert.equal(
    withRule(100_200, [99_000, 98_000, 98_500], 0.5).allowNewEntries,
    true,
    'a higher close breaks the streak'
  );
});

test('risk: the journal breaker and pre-trade gate refuse adverse sequences', () => {
  const now = new Date('2026-03-02T15:00:00Z');
  const entry = (realizedPnL: number, exitDate: string, id: string) => ({
    id,
    status: realizedPnL < 0 ? 'CLOSED_LOSS' : 'CLOSED_WIN',
    realizedPnL,
    entryDate: exitDate,
    exitDate,
    createdAt: Date.parse(exitDate),
  }) as any;

  const entries = [
    entry(-400, '2026-03-02', 'a'),
    entry(-350, '2026-03-02', 'b'),
  ];

  const breaker: DrawdownCircuitBreakerReport = evaluateDrawdownCircuitBreaker(entries, 20_000, now);
  assert.equal(breaker.allowNewTrades, false, 'a 3.75% day against a 2% limit must halt');
  assert.equal(breaker.sizeMultiplier, 0);
  assert.equal(breaker.status, 'HALTED');

  const verdict = evaluatePreTradeDiscipline({
    direction: 'long',
    entryPrice: 100,
    stopPrice: 101.5,
    targetPrice: 110,
    plannedRiskUsd: 500,
    maxRiskBudgetUsd: 200,
    circuitBreaker: breaker,
  });
  assert.equal(verdict.verdict, 'NO_GO', 'a wrong-side stop and an unaffordable risk must be refused');

  const sizing = computePositionSizeFromSetup(
    {
      type: 'BULLISH_TRIPLE_DIVERGENCE',
      triggerPrice: 100,
      stopLoss: 99.8,
      targets: { tp1: 101, tp2: 102, tp3: 103 },
    } as any,
    { ...DEFAULT_RISK_SETTINGS, accountEquity: 25_000, maxPositionCapDollar: 15_000, maxRiskDollarCap: 1_000 }
  );
  assert.ok(
    sizing.totalPositionValue <= 15_000,
    'the absolute position cap must bind before leverage allows a bigger trade'
  );
  assert.ok(sizing.calculatedDollarRisk <= 1_000, 'the dollar risk cap must bind');
});
