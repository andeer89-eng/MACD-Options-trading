/**
 * Client identity helpers shared by the rate limiter and the app bootstrap.
 *
 * The subtle part is the proxy boundary: `req.ip` is only the real client when Express
 * knows how many proxies sit in front of the process. Every helper here exists so that
 * decision is made once, explicitly, instead of reading `X-Forwarded-For` directly.
 */

/**
 * Resolves `TRUST_PROXY` / `trustProxyOverride` into an Express trust-proxy setting.
 *
 * `true` is deliberately downgraded to a single hop: Express treats `true` as "trust the
 * whole chain", which lets any caller pick its own IP with `X-Forwarded-For` and thereby
 * get a fresh rate-limit bucket per request.
 */
/** Value accepted by `app.set('trust proxy', ...)`; `true` is never produced. */
export function resolveTrustProxySetting(value: unknown): number | string | false {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : false;
  }
  if (typeof value === 'boolean') return value ? 1 : false;

  const raw = String(value).trim();
  if (!raw || raw === 'false' || raw === '0') return false;
  if (raw === 'true') return 1;
  if (/^\d+$/.test(raw)) return Number(raw);
  // Named subnets ('loopback', 'linklocal'), CIDR blocks or a comma-separated list are
  // passed through to proxy-addr unchanged.
  return raw;
}

/**
 * Canonical form of a client address, so one peer never lands in two buckets.
 *
 * - `::ffff:203.0.113.9` and `203.0.113.9` are the same IPv4 peer on a dual-stack socket.
 * - `::1` and `127.0.0.1` are both loopback.
 */
export function normalizeClientAddress(address?: string | null): string {
  if (!address) return 'unknown';
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return 'unknown';
  if (trimmed.startsWith('::ffff:')) return trimmed.slice('::ffff:'.length);
  if (trimmed === '::1') return '127.0.0.1';
  return trimmed;
}
