import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiAssetEvidencePack } from './multiAssetEvidencePack.ts';
import {
  runMultiAgentCommittee,
  COMMITTEE_ROLES,
  COMMITTEE_LIMITATIONS,
  COMMITTEE_PROMPT_VERSION,
  type CommitteeAgent,
} from './multiAgentCommittee.ts';

const now = Date.UTC(2026, 10, 27, 18);
const digest = 'a'.repeat(64);

function stockPack() {
  const r = buildMultiAssetEvidencePack({
    assetClass: 'STOCK',
    symbol: 'AAPL',
    generatedAt: now,
    asOf: now - 1000,
    sources: [{ kind: 'market', provider: 'fixture', retrievedAt: now - 1000, sha256: digest }],
    risk: { evaluatedAt: now - 500, allowNewEntries: true, status: 'OK', reasons: [], policyVersion: 'risk-v1' },
    stock: {
      symbol: 'AAPL',
      market: { provider: 'fixture', retrievedAt: now - 1000, timeframe: '1d', candles: [{ close: 200 }], payloadSha256: digest },
    },
  });
  if (r.ok === false) throw new Error(r.reason);
  return r.pack;
}

function validAgent(role: string, pack: ReturnType<typeof stockPack>, context: { generatedAt: number }) {
  return {
    role,
    assetClass: pack.assetClass,
    packSha256: pack.canonicalSha256,
    generatedAt: context.generatedAt,
    model: 'gemini-4-hydrogen',
    promptVersion: COMMITTEE_PROMPT_VERSION,
    finding: {
      summary: `${role} view`,
      stance: 'NEUTRAL',
      confidence: 0.7,
      sourceRefs: ['source:0'],
      risks: ['market uncertainty'],
    },
    ...(role === 'RISK'
      ? { riskControls: { vetoNewRisk: false, maxRiskMultiplier: 0.8, reasons: ['reduced size'] } }
      : {}),
  };
}

test('runs all four roles against the same pack and returns research-only decision with audit metadata', async () => {
  const pack = stockPack();
  const seen = new Set<string>();
  const runner: CommitteeAgent = async (role, p, context) => {
    assert.equal(p.canonicalSha256, pack.canonicalSha256);
    seen.add(role);
    return validAgent(role, pack, context);
  };
  const result = await runMultiAgentCommittee(pack, runner, {
    now: () => now + 10,
    model: 'gemini-4-hydrogen',
    promptVersion: COMMITTEE_PROMPT_VERSION,
  });
  assert.deepEqual([...seen].sort(), [...COMMITTEE_ROLES].sort());
  assert.equal(result.decision, 'ADVANCE_TO_JUDGE');
  assert.equal(result.riskMultiplierCeiling, 0.8);
  assert.equal(result.executionEligible, false);
  assert.equal(result.assetClass, 'STOCK');
  assert.equal(result.model, 'gemini-4-hydrogen');
  assert.equal(result.promptVersion, COMMITTEE_PROMPT_VERSION);
  assert.deepEqual(result.limitations, [...COMMITTEE_LIMITATIONS]);
});

test('risk veto prevents advancement', async () => {
  const pack = stockPack();
  const result = await runMultiAgentCommittee(
    pack,
    async (role, p, context) => {
      const v: any = validAgent(role, p, context);
      if (role === 'RISK') v.riskControls.vetoNewRisk = true;
      return v;
    },
    { now: () => now + 10 },
  );
  assert.equal(result.decision, 'VETO');
});

test('missing or malformed agent response fails closed', async () => {
  const pack = stockPack();
  const result = await runMultiAgentCommittee(
    pack,
    async (role, p, context) =>
      role === 'BEAR' ? Promise.reject(new Error('timeout')) : validAgent(role, p, context),
    { now: () => now + 10 },
  );
  assert.equal(result.decision, 'VETO');
  assert.ok(result.reasons.includes('INVALID_OR_MISSING_BEAR_ASSESSMENT'));
});

test('rejects unsupported source references and attempted risk increase', async () => {
  const pack = stockPack();
  const bad = await runMultiAgentCommittee(
    pack,
    async (role, p, context) => {
      const v: any = validAgent(role, p, context);
      if (role === 'BULL') v.finding.sourceRefs = ['source:99'];
      return v;
    },
    { now: () => now + 10 },
  );
  assert.equal(bad.decision, 'VETO');
  const increase = await runMultiAgentCommittee(
    pack,
    async (role, p, context) => {
      const v: any = validAgent(role, p, context);
      if (role === 'RISK') v.riskControls.maxRiskMultiplier = 1.01;
      return v;
    },
    { now: () => now + 10 },
  );
  assert.equal(increase.decision, 'VETO');
});

function optionPack() {
  const r = buildMultiAssetEvidencePack({
    assetClass: 'OPTION',
    symbol: 'AAPL',
    generatedAt: now,
    asOf: now - 1000,
    sources: [{ kind: 'option_quote', provider: 'fixture', retrievedAt: now - 1000, sha256: digest }],
    risk: { evaluatedAt: now - 500, allowNewEntries: true, status: 'OK', reasons: [], policyVersion: 'risk-v1' },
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
        quoteAt: now - 1000,
        underlyingPrice: 252,
      },
      market: { provider: 'fixture', retrievedAt: now - 1000, payloadSha256: digest },
    },
  });
  if (r.ok === false) throw new Error(r.reason);
  return r.pack;
}

test('runs the same committee contract for OPTION evidence without stock payload leakage', async () => {
  const pack = optionPack();
  const result = await runMultiAgentCommittee(pack, async (role, p, context) => validAgent(role, pack, context), {
    now: () => now + 20,
  });
  assert.equal(result.assetClass, 'OPTION');
  assert.equal(result.decision, 'ADVANCE_TO_JUDGE');
  assert.equal(result.executionEligible, false);
  assert.equal((pack.evidence as any).contract.occSymbol, 'AAPL261218C00250000');
});

test('deterministic risk snapshot blocks new risk even if every agent approves', async () => {
  const base = stockPack();
  const blocked = { ...base, risk: { ...base.risk, allowNewEntries: false, status: 'CAUTION' as const } };
  const result = await runMultiAgentCommittee(blocked, async (role, p, context) => validAgent(role, p, context), {
    now: () => now + 30,
  });
  assert.equal(result.decision, 'VETO');
  assert.ok(result.reasons.includes('DETERMINISTIC_RISK_SNAPSHOT_BLOCKS_NEW_RISK'));
});

test('evidence pack and sources remain deeply frozen while shared across all four roles', async () => {
  const pack = stockPack();
  const result = await runMultiAgentCommittee(
    pack,
    async (role, p, context) => {
      assert.equal(Object.isFrozen(p), true);
      assert.equal(Object.isFrozen(p.sources), true);
      if (role === 'BULL') (p as any).symbol = 'MSFT';
      return validAgent(role, p, context);
    },
    { now: () => now + 40 },
  );
  assert.equal(result.decision, 'VETO');
});