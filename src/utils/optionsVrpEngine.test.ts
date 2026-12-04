import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrateTargetDteFromVolatility,
  classifyVrpRegime,
  computeAnnualizedHistoricalVolPct,
  evaluateOptionVrpSignal,
} from './optionsVrpEngine.ts';

function buildCandlesWithDailyMove(dailyPct: number, bars = 35) {
  const out: Array<{ close: number }> = [];
  let price = 100;
  for (let i = 0; i < bars; i++) {
    const sign = i % 2 === 0 ? 1 : -0.8;
    price = price * (1 + (sign * dailyPct) / 100);
    out.push({ close: Number(price.toFixed(2)) });
  }
  return out;
}

test('computeAnnualizedHistoricalVolPct produces positive finite annualized volatility', () => {
  assert.equal(computeAnnualizedHistoricalVolPct([{ close: 100 }, { close: 101 }]), null);

  const calm = buildCandlesWithDailyMove(0.4, 35);
  const volatile = buildCandlesWithDailyMove(2.2, 35);
  const hvCalm = computeAnnualizedHistoricalVolPct(calm, 30)!;
  const hvVol = computeAnnualizedHistoricalVolPct(volatile, 30)!;

  assert.ok(hvCalm > 3 && hvCalm < 15, `Expected calm HV ~6-10%, got ${hvCalm}%`);
  assert.ok(hvVol > 25 && hvVol < 60, `Expected volatile HV ~30-45%, got ${hvVol}%`);
  assert.ok(hvVol > hvCalm * 3);
});

test('evaluateOptionVrpSignal favors SELL_PUT on rich VRP and guards extreme mispricings', () => {
  const rich = evaluateOptionVrpSignal({
    impliedVolatility: 0.34,
    hv30PctOverride: 21.0,
    vixSpot: 24.5,
  });
  assert.equal(rich.vrpRegime, 'VRP_RICH');
  assert.equal(rich.vrpSpreadPct, 13.0);
  assert.equal(rich.preferredModeInBoth, 'SELL_PUT');
  assert.equal(rich.shortPutEligible, true);
  assert.equal(rich.longBuyEligible, true);
  assert.ok(rich.scoreBonusForShortPut > 0);
  assert.ok(rich.vixHistoricalPercentile! > 75);

  const underpricedShortPut = evaluateOptionVrpSignal({
    impliedVolatility: 0.14,
    hv30PctOverride: 25.0,
    vixSpot: 18.0,
  });
  assert.equal(underpricedShortPut.vrpRegime, 'VRP_CHEAP');
  assert.equal(underpricedShortPut.preferredModeInBoth, 'BUY_LONG');
  assert.equal(underpricedShortPut.shortPutEligible, false);
  assert.equal(underpricedShortPut.longBuyEligible, true);

  const ivCrushTrap = evaluateOptionVrpSignal({
    impliedVolatility: 0.72,
    hv30PctOverride: 25.0,
    vixSpot: 20.0,
  });
  assert.equal(ivCrushTrap.vrpRegime, 'VRP_RICH');
  assert.equal(ivCrushTrap.longBuyEligible, false);
  assert.equal(ivCrushTrap.shortPutEligible, true);
});

test('evaluateOptionVrpSignal degrades gracefully when IV or HV is unavailable or near-zero glitch (<3%)', () => {
  const missingIv = evaluateOptionVrpSignal({
    impliedVolatility: null,
    hv30PctOverride: 20,
    vixSpot: 25,
  });
  assert.equal(missingIv.vrpRegime, 'UNAVAILABLE');
  assert.equal(missingIv.shortPutEligible, true);
  assert.equal(missingIv.longBuyEligible, true);
  assert.equal(missingIv.preferredModeInBoth, 'SELL_PUT');
  assert.equal(classifyVrpRegime(null, null), 'UNAVAILABLE');

  // After-hours delayed chain IV glitch (0.8% vs 24.8% HV30) should not produce bogus VRP_CHEAP
  const glitchIv = evaluateOptionVrpSignal({
    impliedVolatility: 0.008,
    hv30PctOverride: 24.8,
    vixSpot: 18.0,
  });
  assert.equal(glitchIv.impliedVolPct, null);
  assert.equal(glitchIv.vrpSpreadPct, null);
  assert.equal(glitchIv.vrpRegime, 'UNAVAILABLE');
});

test('evaluateOptionVrpSignal integrates 20-year PutWrite VIX velocity regime & SPY VRP percentile', () => {
  const crisisExpanding = evaluateOptionVrpSignal({
    impliedVolatility: 0.38,
    hv30PctOverride: 30.0,
    vixSpot: 36.0,
    vix5dChangePct: 12.0,
  });
  assert.equal(crisisExpanding.putWriteRegimeKey, 'CRISIS_EXPANDING_GE_33');
  assert.equal(crisisExpanding.shortPutEligible, false);
  assert.equal(crisisExpanding.preferredModeInBoth, 'BUY_LONG');
  assert.ok(crisisExpanding.vrpHistoricalPercentile !== null && crisisExpanding.vrpHistoricalPercentile >= 95);

  const sweetSpotRecovery = evaluateOptionVrpSignal({
    impliedVolatility: 0.25,
    hv30PctOverride: 21.0,
    vixSpot: 24.0,
    vix5dChangePct: -8.5,
  });
  assert.equal(sweetSpotRecovery.putWriteRegimeKey, 'ELEVATED_FALLING_20_TO_33');
  assert.equal(sweetSpotRecovery.shortPutEligible, true);
  assert.equal(sweetSpotRecovery.preferredModeInBoth, 'SELL_PUT');
  assert.ok(sweetSpotRecovery.shortPutNote.includes('Sweet Spot'));
});

test('calibrateTargetDteFromVolatility adapts target DTE window to IV Rank and VRP across strategies', () => {
  const richCredit = calibrateTargetDteFromVolatility({
    baseMinDte: 7,
    strategyIntent: 'CREDIT_SPREAD',
    vixSpot: 28,
    vrpAssessment: { vrpRegime: 'VRP_RICH', vrpSpreadPct: 8.5, vixHistoricalPercentile: 85, vrpHistoricalPercentile: 80 },
  });
  assert.equal(richCredit.regimeTag, 'HIGH_IV_FAST_THETA');
  assert.ok(richCredit.maxDte <= 16);

  const cheapCredit = calibrateTargetDteFromVolatility({
    baseMinDte: 5,
    strategyIntent: 'CREDIT_SPREAD',
    vixSpot: 12.5,
    vrpAssessment: { vrpRegime: 'VRP_CHEAP', vrpSpreadPct: -3.0, vixHistoricalPercentile: 18, vrpHistoricalPercentile: 20 },
  });
  assert.equal(cheapCredit.regimeTag, 'LOW_IV_EXTENDED');
  assert.ok(cheapCredit.minDte >= 14 && cheapCredit.maxDte >= 30);

  const lowIvLong = calibrateTargetDteFromVolatility({
    baseMinDte: 5,
    strategyIntent: 'LONG_DIRECTIONAL',
    vixSpot: 13.0,
  });
  assert.equal(lowIvLong.regimeTag, 'LOW_IV_EXTENDED');
  assert.equal(lowIvLong.minDte, 21);
  assert.equal(lowIvLong.maxDte, 42);
});


