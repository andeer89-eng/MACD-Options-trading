import { createHash } from 'node:crypto';

export interface GeminiCommitteeResponseCacheKeyInput {
  packSha256: string;
  model: string;
  promptVersion: string;
  role: string;
  schemaVersion: string;
  requestDigest: string;
}

export interface GeminiCommitteeResponseCacheOptions {
  maxEntries?: number;
  maxTtlMs?: number;
  now?: () => number;
}

export interface GeminiCommitteeResponseCacheStats {
  entries: number;
  inFlight: number;
  hits: number;
  misses: number;
  writes: number;
  evictions: number;
  expired: number;
  coalesced: number;
  skippedWrites: number;
}

type CacheValue = Record<string, unknown>;
type CacheEntry = { value: CacheValue; expiresAt: number };

export interface GeminiCachedComputation<T extends CacheValue> {
  value: T;
  cacheHit: boolean;
  coalesced: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('GEMINI_CACHE_NON_FINITE_NUMBER');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return '{' + entries.map(([key, item]) =>
      `${JSON.stringify(key)}:${canonicalJson(item)}`,
    ).join(',') + '}';
  }
  throw new Error('GEMINI_CACHE_UNSUPPORTED_VALUE');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const isDigest = (value: string) => /^[a-f0-9]{64}$/.test(value);

export function digestGeminiRequest(input: {
  systemInstruction: string;
  prompt: string;
  responseSchema: unknown;
}): string {
  if (!input || typeof input.systemInstruction !== 'string' ||
      typeof input.prompt !== 'string' || !input.systemInstruction || !input.prompt) {
    throw new Error('GEMINI_CACHE_INVALID_REQUEST_DIGEST_INPUT');
  }
  return sha256(canonicalJson(input));
}

/**
 * Hashes the complete semantic cache identity. The request digest includes the
 * exact prompt, system instruction and response schema; raw prompt/response
 * content is never stored in the cache index.
 */
export function buildGeminiCommitteeResponseCacheKey(
  input: GeminiCommitteeResponseCacheKeyInput,
): string {
  if (!input || !isDigest(input.packSha256) || !isDigest(input.requestDigest) ||
      ![input.model, input.promptVersion, input.role, input.schemaVersion]
        .every(value => typeof value === 'string' && value.trim().length > 0)) {
    throw new Error('GEMINI_CACHE_INVALID_KEY_INPUT');
  }
  return sha256(canonicalJson(input));
}

/**
 * Process-local, bounded LRU/TTL cache for validated Gemini JSON assessments.
 * Values are cloned on both ingress and egress so a caller cannot mutate a
 * cached result. In-flight requests for the same key are coalesced.
 *
 * Cache contents are memory-only and are not written to Firestore or logs.
 */
export class GeminiCommitteeResponseCache {
  readonly maxEntries: number;
  readonly maxTtlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlightComputations = new Map<string, Promise<CacheValue>>();
  private hits = 0;
  private misses = 0;
  private writes = 0;
  private evictions = 0;
  private expired = 0;
  private coalesced = 0;
  private skippedWrites = 0;

  constructor(options: GeminiCommitteeResponseCacheOptions = {}) {
    this.maxEntries = Number.isSafeInteger(options.maxEntries) && Number(options.maxEntries) > 0
      ? Math.min(Number(options.maxEntries), 5000)
      : 500;
    this.maxTtlMs = Number.isSafeInteger(options.maxTtlMs) && Number(options.maxTtlMs) > 0
      ? Math.min(Number(options.maxTtlMs), 30 * 60_000)
      : 5 * 60_000;
    this.now = options.now ?? Date.now;
  }

  get<T extends CacheValue = CacheValue>(key: string): T | null {
    if (!isDigest(key)) {
      this.misses++;
      return null;
    }
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.expired++;
      this.misses++;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;
    return structuredClone(entry.value) as T;
  }

  set<T extends CacheValue>(key: string, value: T, ttlMs: number): boolean {
    if (!isDigest(key) || !value || typeof value !== 'object' || Array.isArray(value) ||
        !Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.skippedWrites++;
      return false;
    }
    const boundedTtl = Math.min(Math.floor(ttlMs), this.maxTtlMs);
    if (boundedTtl <= 0) {
      this.skippedWrites++;
      return false;
    }
    const expiresAt = this.now() + boundedTtl;
    if (!Number.isFinite(expiresAt)) {
      this.skippedWrites++;
      return false;
    }

    this.entries.delete(key);
    this.entries.set(key, { value: structuredClone(value), expiresAt });
    this.writes++;
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
      this.evictions++;
    }
    return true;
  }

  async getOrCompute<T extends CacheValue>(
    key: string,
    ttlMs: number,
    compute: () => Promise<T>,
    cacheable: (value: T) => boolean,
  ): Promise<GeminiCachedComputation<T>> {
    const cached = ttlMs > 0 ? this.get<T>(key) : null;
    if (cached) return { value: cached, cacheHit: true, coalesced: false };

    if (ttlMs <= 0) {
      this.skippedWrites++;
      return { value: structuredClone(await compute()), cacheHit: false, coalesced: false };
    }

    const pending = this.inFlightComputations.get(key);
    if (pending) {
      this.coalesced++;
      return {
        value: structuredClone(await pending) as T,
        cacheHit: false,
        coalesced: true,
      };
    }

    let shared!: Promise<CacheValue>;
    shared = Promise.resolve()
      .then(compute)
      .then((value) => {
        if (cacheable(value)) this.set(key, value, ttlMs);
        else this.skippedWrites++;
        return structuredClone(value);
      })
      .finally(() => {
        if (this.inFlightComputations.get(key) === shared) {
          this.inFlightComputations.delete(key);
        }
      });
    this.inFlightComputations.set(key, shared);
    return {
      value: structuredClone(await shared) as T,
      cacheHit: false,
      coalesced: false,
    };
  }

  getStats(): GeminiCommitteeResponseCacheStats {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        this.expired++;
      }
    }
    return {
      entries: this.entries.size,
      inFlight: this.inFlightComputations.size,
      hits: this.hits,
      misses: this.misses,
      writes: this.writes,
      evictions: this.evictions,
      expired: this.expired,
      coalesced: this.coalesced,
      skippedWrites: this.skippedWrites,
    };
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.writes = 0;
    this.evictions = 0;
    this.expired = 0;
    this.coalesced = 0;
    this.skippedWrites = 0;
  }
}

/** Shared only within this Node.js process; multi-replica coordination is a separate work package. */
export const GEMINI_COMMITTEE_RESPONSE_CACHE = new GeminiCommitteeResponseCache({
  maxEntries: 500,
  maxTtlMs: 5 * 60_000,
});
