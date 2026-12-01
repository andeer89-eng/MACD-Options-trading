import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiAssetEvidencePack, type MultiAssetEvidencePack } from './multiAssetEvidencePack.ts';
import { createGeminiCommitteeAdapters } from './geminiCommitteeAdapter.ts';
import { GeminiCommitteeResponseCache } from './geminiCommitteeResponseCache.ts';
import { GeminiRequestGovernor } from './geminiRequestGovernor.ts';
import { COMMITTEE_PROMPT_VERSION } from './multiAgentCommittee.ts';

const digest = 'a'.repeat(64);

function buildStockPack(): MultiAssetEvidencePack {
  const now = Date.now();
  const result = buildMultiAssetEvidencePack({
    assetClass: 'STOCK',
    symbol: 'AAPL',
    generatedAt: now,
    asOf: now - 1_000,
    sources: [{
      kind: 'market',
      provider: 'fixture',
      retrievedAt: now - 1_000,
      sha256: digest,
    }],
    risk: {
      evaluatedAt: now - 500,
      allowNewEntries: true,
      status: 'OK',
      reasons: [],
      policyVersion: 'risk-v1',
    },
    stock: {
      symbol: 'AAPL',
      market: {
        provider: 'fixture',
        retrievedAt: now - 1_000,
        timeframe: '1d',
        candles: [{ close: 200, dateStr: '2026-11-30' }],
        payloadSha256: digest,
      },
      technical: { ml4tScore: 70 },
    },
  });
  if (!result.ok) throw new Error(result.reason);
  return result.pack;
}

function committeeFor(pack: MultiAssetEvidencePack, generatedAt: number) {
  const roles = ['STRATEGIST', 'BULL', 'BEAR', 'RISK'] as const;
  const assessments = roles.map((role) => ({
    role,
    assetClass: pack.assetClass,
    packSha256: pack.canonicalSha256,
    generatedAt,
    finding: {
      summary: `${role} evidence assessment`,
      stance: role === 'BULL' ? 'BULLISH' : role === 'BEAR' ? 'BEARISH' : 'NEUTRAL',
      confidence: 0.7,
      sourceRefs: ['source:0'],
      risks: ['market risk'],
    },
    ...(role === 'RISK'
      ? { riskControls: { vetoNewRisk: false, maxRiskMultiplier: 0.8, reasons: ['bounded size'] } }
      : {}),
  }));
  return {
    schemaVersion: '1.0.0',
    packId: pack.packId,
    assetClass: pack.assetClass,
    decision: 'ADVANCE_TO_JUDGE',
    assessments,
    riskMultiplierCeiling: 0.8,
    reasons: [],
    generatedAt,
    executionEligible: false,
    model: 'gemini-4-hydrogen',
    promptVersion: COMMITTEE_PROMPT_VERSION,
    limitations: [],
  } as any;
}

function testGovernor() {
  return new GeminiRequestGovernor({
    maxConcurrent: 2,
    maxQueue: 8,
    maxRequestsPerMinute: 600,
    requestTimeoutMs: 5_000,
  });
}

test('reuses only a validated agent response for the same immutable pack and rehydrates generatedAt', async () => {
  const pack = buildStockPack();
  const responseCache = new GeminiCommitteeResponseCache({ maxEntries: 10 });
  let providerCalls = 0;
  const adapters = createGeminiCommitteeAdapters({
    model: 'gemini-test',
    responseCache,
    requestGovernor: testGovernor(),
    clientOverride: {
      models: {
        generateContent: async () => {
          providerCalls++;
          return {
            text: JSON.stringify({
              summary: 'Momentum and trend evidence align.',
              stance: 'BULLISH',
              confidence: 0.76,
              sourceRefs: ['source:0'],
              risks: ['Volatility may expand.'],
            }),
          };
        },
      },
    },
  });
  const first = await adapters.runAgent('BULL', pack, {
    allowedSourceRefs: ['source:0'],
    assetClass: 'STOCK',
    generatedAt: Date.now() + 10,
  });
  const secondGeneratedAt = Date.now() + 20;
  const second = await adapters.runAgent('BULL', pack, {
    allowedSourceRefs: ['source:0'],
    assetClass: 'STOCK',
    generatedAt: secondGeneratedAt,
  });

  assert.equal(providerCalls, 1);
  assert.equal((first as any).generatedAt === (second as any).generatedAt, false);
  assert.equal((second as any).generatedAt, secondGeneratedAt);
  assert.equal(adapters.getResponseCacheStats()?.hits, 1);
  assert.equal(adapters.getResponseCacheStats()?.writes, 1);
});

test('does not cache malformed, oversized, or unrecognized agent response fields', async () => {
  const pack = buildStockPack();
  const responseCache = new GeminiCommitteeResponseCache({ maxEntries: 10 });
  let providerCalls = 0;
  const invalidResponses = [
    {
      summary: 'Malformed confidence must not be cached.',
      stance: 'BULLISH',
      confidence: 1.5,
      sourceRefs: ['source:0'],
      risks: ['bad fixture'],
    },
    {
      summary: 'Unknown provider fields must not be cached.',
      stance: 'BULLISH',
      confidence: 0.8,
      sourceRefs: ['source:0'],
      risks: ['bad fixture'],
      providerDebug: 'unmodeled field',
    },
    {
      summary: 'Oversized risk text must not be cached.',
      stance: 'BULLISH',
      confidence: 0.8,
      sourceRefs: ['source:0'],
      risks: ['x'.repeat(501)],
    },
  ];
  const adapters = createGeminiCommitteeAdapters({
    model: 'gemini-test',
    responseCache,
    requestGovernor: testGovernor(),
    clientOverride: {
      models: {
        generateContent: async () => {
          const value = invalidResponses[Math.min(providerCalls, invalidResponses.length - 1)];
          providerCalls++;
          return { text: JSON.stringify(value) };
        },
      },
    },
  });
  const context = {
    allowedSourceRefs: ['source:0'],
    assetClass: 'STOCK' as const,
    generatedAt: Date.now() + 10,
  };
  await adapters.runAgent('BULL', pack, context);
  await adapters.runAgent('BULL', pack, { ...context, generatedAt: context.generatedAt + 1 });
  await adapters.runAgent('BULL', pack, { ...context, generatedAt: context.generatedAt + 2 });

  assert.equal(providerCalls, 3);
  assert.equal(adapters.getResponseCacheStats()?.writes, 0);
});

test('Judge cache ignores transport generatedAt but invalidates when committee evidence changes', async () => {
  const pack = buildStockPack();
  const responseCache = new GeminiCommitteeResponseCache({ maxEntries: 10 });
  let providerCalls = 0;
  const adapters = createGeminiCommitteeAdapters({
    model: 'gemini-test',
    responseCache,
    requestGovernor: testGovernor(),
    clientOverride: {
      models: {
        generateContent: async () => {
          providerCalls++;
          return {
            text: JSON.stringify({
              disposition: 'APPROVE',
              summary: 'The stock thesis is sufficiently supported.',
              confidence: 0.82,
              sourceRefs: ['source:0'],
              evidenceCompleteness: 'COMPLETE',
              riskMultiplier: 0.8,
              reasons: ['Evidence is internally consistent.'],
              thesisInvalidationReviewed: true,
              fundamentalsReviewed: false,
            }),
          };
        },
      },
    },
  });
  const firstCommitteeAt = Date.now() + 10;
  const secondCommitteeAt = firstCommitteeAt + 1_000;
  const baseContext = {
    assetClass: 'STOCK' as const,
    allowedSourceRefs: ['source:0'],
    riskMultiplierCeiling: 0.8,
    reviewChecklist: ['check source quality', 'review thesis invalidation'],
  };
  const first = await adapters.judge(pack, committeeFor(pack, firstCommitteeAt), {
    ...baseContext,
    generatedAt: firstCommitteeAt + 5,
  });
  const second = await adapters.judge(pack, committeeFor(pack, secondCommitteeAt), {
    ...baseContext,
    generatedAt: secondCommitteeAt + 5,
  });

  assert.equal(providerCalls, 1);
  assert.equal((first as any).committeeGeneratedAt, firstCommitteeAt);
  assert.equal((second as any).committeeGeneratedAt, secondCommitteeAt);
  assert.equal((second as any).generatedAt, secondCommitteeAt + 5);
  assert.equal(adapters.getResponseCacheStats()?.hits, 1);

  const changedCommittee = committeeFor(pack, secondCommitteeAt + 1);
  changedCommittee.assessments[1].finding.summary = 'A materially different bullish argument.';
  await adapters.judge(pack, changedCommittee, {
    ...baseContext,
    generatedAt: secondCommitteeAt + 10,
  });
  assert.equal(providerCalls, 2);
});
