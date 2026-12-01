import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiAssetEvidencePack, type MultiAssetEvidencePack } from './multiAssetEvidencePack.ts';
import { COMMITTEE_ROLES, type CommitteeResult } from './multiAgentCommittee.ts';
import { buildCommitteeReviewInput } from './committeeReviewSnapshot.ts';
import type { JudgeResult } from './independentJudge.ts';

const now = Date.parse('2026-12-01T22:00:00.000Z');
const signalAt = Date.parse('2026-11-30T21:00:00.000Z');
const digest = 'a'.repeat(64);

function stockPack(closedDailyBarsOnly = true): MultiAssetEvidencePack {
  const result = buildMultiAssetEvidencePack({
    assetClass: 'STOCK',
    symbol: 'AAPL',
    generatedAt: now - 1_000,
    asOf: now - 2_000,
    sources: [{ kind: 'market', provider: 'fixture', retrievedAt: now - 2_000, sha256: digest }],
    risk: {
      evaluatedAt: now - 2_000,
      allowNewEntries: true,
      status: 'OK',
      reasons: [],
      policyVersion: 'risk-v1',
    },
    stock: {
      symbol: 'AAPL',
      market: {
        provider: 'Yahoo Finance v8',
        retrievedAt: now - 1_000,
        timeframe: '1d',
        candles: [{
          timestamp: signalAt,
          dateStr: '2026-11-30',
          open: 100,
          high: 102,
          low: 99,
          close: 101,
          volume: 1_000_000,
        }],
        payloadSha256: digest,
      },
      technical: {
        direction: 'BULLISH',
        closedDailyBarsOnly,
        confluence360: {
          overallScore: 82,
          executionPlan: {
            entryTrigger: 100,
            stopLoss: 98,
            target1: 104,
            target2: 106,
          },
        },
        ml4tProfile: { ml4tScore: 74 },
        marketHealth: { safetyStatus: 'CAUTIOUS' },
      },
    },
  });
  if (!result.ok) throw new Error(result.reason);
  return result.pack;
}

function optionPack(): MultiAssetEvidencePack {
  const result = buildMultiAssetEvidencePack({
    assetClass: 'OPTION',
    symbol: 'AAPL',
    generatedAt: now - 1_000,
    asOf: now - 2_000,
    sources: [{ kind: 'option', provider: 'Alpaca', retrievedAt: now - 1_000, sha256: digest }],
    risk: {
      evaluatedAt: now - 2_000,
      allowNewEntries: true,
      status: 'OK',
      reasons: [],
      policyVersion: 'option-v1',
    },
    option: {
      contract: {
        occSymbol: 'AAPL261218C00250000',
        underlyingSymbol: 'AAPL',
        optionType: 'CALL',
        expirationDate: '2026-12-18',
        strike: 250,
        multiplier: 100,
      },
      quote: {
        bid: 5,
        ask: 5.2,
        volume: 100,
        openInterest: 500,
        impliedVolatility: 0.3,
        greeks: { delta: 0.55, gamma: 0.02, theta: -0.08, vega: 0.12 },
        quoteAt: now - 2_000,
        underlyingPrice: 252,
      },
      market: {
        provider: 'Alpaca Options Data (OPRA)',
        retrievedAt: now - 1_000,
        payloadSha256: digest,
      },
    },
  });
  if (!result.ok) throw new Error(result.reason);
  return result.pack;
}

function committee(pack: MultiAssetEvidencePack, count = 4, decision: 'ADVANCE_TO_JUDGE' | 'VETO' = 'ADVANCE_TO_JUDGE'): CommitteeResult {
  const assessments = COMMITTEE_ROLES.slice(0, count).map((role) => ({
    role,
    assetClass: pack.assetClass,
    packSha256: pack.canonicalSha256,
    generatedAt: now - 900,
    finding: {
      summary: `${role} independent view`,
      stance: role === 'BEAR' ? 'BEARISH' as const : 'BULLISH' as const,
      confidence: 0.7,
      sourceRefs: ['source:0'],
      risks: ['market risk'],
    },
    ...(role === 'RISK' ? {
      riskControls: { vetoNewRisk: false, maxRiskMultiplier: 0.8, reasons: ['bounded size'] },
    } : {}),
  }));
  return {
    schemaVersion: '1.0.0',
    packId: pack.packId,
    assetClass: pack.assetClass,
    decision,
    assessments: assessments as CommitteeResult['assessments'],
    riskMultiplierCeiling: count === 4 ? 0.8 : 0,
    reasons: count === 4 ? ['DETERMINISTIC_VETO'] : ['INVALID_OR_MISSING_BEAR_ASSESSMENT'],
    generatedAt: now - 900,
    model: 'gemini-test',
    promptVersion: 'committee-v3',
    limitations: [],
    executionEligible: false,
  };
}

function judgeResult(pack: MultiAssetEvidencePack, disposition: 'APPROVE' | 'REDUCE' | 'REJECT' = 'REDUCE'): JudgeResult {
  return {
    schemaVersion: '1.0.0',
    packId: pack.packId,
    assetClass: pack.assetClass,
    disposition,
    assessment: {
      schemaVersion: '1.0.0',
      packId: pack.packId,
      packSha256: pack.canonicalSha256,
      assetClass: pack.assetClass,
      committeeGeneratedAt: now - 900,
      generatedAt: now - 500,
      disposition,
      summary: 'Independent Judge summary',
      confidence: 0.72,
      sourceRefs: ['source:0'],
      conflictDetected: true,
      evidenceCompleteness: 'COMPLETE',
      riskMultiplier: 0.4,
    } as any,
    riskMultiplierCeiling: disposition === 'REJECT' ? 0 : 0.4,
    reasons: ['Judge completed'],
    generatedAt: now - 500,
    executionEligible: false,
  };
}

test('maps STOCK evidence into an exact closed-bar candidate and retains Judge REDUCE', () => {
  const pack = stockPack();
  const result = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack),
    judge: judgeResult(pack, 'REDUCE'),
    capturedAt: now,
  });
  assert.equal(result.assetClass, 'STOCK');
  assert.equal(result.committeeAssessmentsReceived, 4);
  assert.equal(result.governanceDisposition, 'REDUCE');
  assert.equal(result.judgeDisposition, 'REDUCE');
  assert.equal(result.riskMultiplier, 0.4);
  assert.equal(result.candidate?.assetClass, 'STOCK');
  if (result.candidate?.assetClass !== 'STOCK') throw new Error('Expected STOCK candidate.');
  assert.equal(result.candidate.data.signalTimestamp, signalAt);
  assert.equal(result.candidate.data.signalDate, '2026-11-30');
  assert.equal(result.candidate.data.entryReferencePrice, 100);
  assert.equal(result.candidate.data.stopPrice, 98);
  assert.equal(result.candidate.data.atr, 2 / 1.2);
  assert.equal(result.candidate.data.tp1Price, 104);
  assert.equal(result.candidate.data.ml4tScore, 74);
  assert.equal(result.candidate.data.macroSafety, 'CAUTIOUS');
  assert.equal(result.signalTimestamp, signalAt);
});

test('maps missing Judge output to INCOMPLETE rather than a false thesis REJECT', () => {
  const pack = stockPack();
  const result = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack),
    judge: {
      ...judgeResult(pack, 'REJECT'),
      assessment: null,
    },
    capturedAt: now,
  });
  assert.equal(result.committeeDecision, 'ADVANCE_TO_JUDGE');
  assert.equal(result.governanceDisposition, 'INCOMPLETE');
  assert.equal(result.judgeDisposition, null);
  assert.equal(result.judgeSummary, null);
  assert.equal(result.riskMultiplier, 0);
});

test('maps missing Committee roles to INCOMPLETE and a complete Committee veto to REJECT', () => {
  const pack = stockPack();
  const incomplete = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack, 3, 'VETO'),
    judge: null,
    capturedAt: now,
  });
  assert.equal(incomplete.committeeAssessmentsReceived, 3);
  assert.equal(incomplete.governanceDisposition, 'INCOMPLETE');
  assert.equal(incomplete.riskMultiplier, 0);

  const veto = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack, 4, 'VETO'),
    judge: null,
    capturedAt: now,
  });
  assert.equal(veto.committeeAssessmentsReceived, 4);
  assert.equal(veto.governanceDisposition, 'REJECT');
  assert.equal(veto.riskMultiplier, 0);
});

test('maps exact OPTION OCC quote/Greeks but does not calculate an option outcome', () => {
  const pack = optionPack();
  const result = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack),
    judge: judgeResult(pack, 'APPROVE'),
    capturedAt: now,
  });
  assert.equal(result.assetClass, 'OPTION');
  assert.equal(result.contractId, 'AAPL261218C00250000');
  assert.equal(result.candidate?.assetClass, 'OPTION');
  if (result.candidate?.assetClass !== 'OPTION') throw new Error('Expected OPTION candidate.');
  assert.equal(result.candidate.data.entryPremium, 5.1);
  assert.equal(result.candidate.data.feed, 'opra');
  assert.equal(result.candidate.data.quoteAt, now - 2_000);
  assert.equal(result.candidate.data.impliedVolatility, 0.3);
  assert.equal(result.governanceDisposition, 'APPROVE');
});

test('does not create STOCK candidate from non-closed daily evidence', () => {
  const pack = stockPack(false);
  const result = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack),
    judge: judgeResult(pack),
    capturedAt: now,
  });
  assert.equal(result.candidate, null);
});


test('preserves a deterministic Judge policy veto as REJECT without inventing model confidence', () => {
  const pack = stockPack();
  const deterministicReject: JudgeResult = {
    ...judgeResult(pack, 'REJECT'),
    assessment: null,
    reasons: ['STOCK_MARKET_EVIDENCE_STALE'],
    riskMultiplierCeiling: 0,
  };
  const result = buildCommitteeReviewInput({
    ownerId: 'owner_1',
    pack,
    committee: committee(pack),
    judge: deterministicReject,
    capturedAt: now,
  });
  assert.equal(result.governanceDisposition, 'REJECT');
  assert.equal(result.judgeDisposition, 'REJECT');
  assert.equal(result.judgeSummary, 'STOCK_MARKET_EVIDENCE_STALE');
  assert.equal(result.judgeConfidence, null);
  assert.equal(result.riskMultiplier, 0);
});
