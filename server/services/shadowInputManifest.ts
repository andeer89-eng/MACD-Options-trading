import { createHash } from 'node:crypto';

export type ShadowAssetClass = 'STOCK' | 'OPTION';

export interface ShadowInputManifest {
  schemaVersion: 1;
  strategyVersion: string;
  assetClass: ShadowAssetClass;
  capturedAt: string;
  configDigest: string;
  brokerSnapshotDigest: string;
  marketDataDigest: string;
  marketHealthDigest: string;
}

/** Stable JSON encoding used only for provenance hashes; object key order is irrelevant. */
export function canonicalShadowJson(value: unknown): string {
  if (value === undefined || value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalShadowJson).join(',') + ']';
  const object = value as Record<string, unknown>;
  return '{' + Object.keys(object).sort().filter((key) => object[key] !== undefined)
    .map((key) => JSON.stringify(key) + ':' + canonicalShadowJson(object[key])).join(',') + '}';
}

export function digestShadowInput(value: unknown): string {
  return createHash('sha256').update(canonicalShadowJson(value)).digest('hex');
}

export function createShadowInputManifest(input: {
  assetClass: ShadowAssetClass;
  strategyVersion: string;
  capturedAt: string;
  config: unknown;
  brokerSnapshot: unknown;
  marketData: unknown;
  marketHealth: unknown;
}): ShadowInputManifest {
  if (!input.strategyVersion.trim() || !Number.isFinite(Date.parse(input.capturedAt))) {
    throw new Error('Invalid shadow input manifest metadata.');
  }
  return {
    schemaVersion: 1,
    strategyVersion: input.strategyVersion,
    assetClass: input.assetClass,
    capturedAt: input.capturedAt,
    configDigest: digestShadowInput(input.config),
    brokerSnapshotDigest: digestShadowInput(input.brokerSnapshot),
    marketDataDigest: digestShadowInput(input.marketData),
    marketHealthDigest: digestShadowInput(input.marketHealth),
  };
}
