# Reverse proxy, `TRUST_PROXY` and rate limiting

Short operator note for the request path between the client and this process. The
compiled policy lives in `server/services/clientAddress.ts`,
`server/services/rateLimit.ts` and `server.ts`.

## What is limited

Fixed window of 60 s, per normalized client address:

| Route | Limit |
| --- | --- |
| `POST /api/scan` | 8/min |
| `POST /api/backtest`, `POST /api/luxalgo/pinets-run`, `POST /api/optimize-strategy` | 20/min |
| `GET /api/stream` (SSE connection attempts) | 10/min |

The SSE route additionally caps open streams at 5 per client and 100 per process.
Past either cap it answers `503` with `Retry-After` instead of holding another
connection, so one client cannot exhaust every slot. A closed stream releases both
slots immediately.

The web client reads `text/event-stream` with `fetch` instead of `EventSource`, because
`EventSource` hides the status and retries by itself roughly every 3 s — enough to spend
the 10 attempts/minute budget within half a minute without ever learning why. With
`fetch` the client sees the `429`/`503` and reads `Retry-After`, which it treats as a
floor: it waits `max(backoff, Retry-After)`, so a `429` with `Retry-After: 60` produces
one attempt per minute instead of one every three seconds. Without the header it falls
back to its own schedule of 1 s, doubling up to 30 s with ±20% jitter, and it resets the
delay as soon as a frame arrives. A `200` whose `Content-Type` is not
`text/event-stream` — a proxy login page, a captive portal — is a failure and the
backoff keeps growing, so the app cannot fall back into 1 s retries against a portal.
The jitter keeps clients that failed together (a
deploy, a proxy restart) from retrying on the same second and exhausting the budget as
a herd. An unreadable or absurd `Retry-After` is clamped to five minutes, so one header
cannot stall every client for longer than that.

A rejected request gets `429`, `Retry-After` and a structured log line:

```json
{"event":"rate_limit_exceeded","route":"/api/optimize-strategy","key":"203.0.113.9","max":20,"windowMs":60000,"retryAfterSeconds":42}
```

Capacity rejections on the SSE route log a different event, so the reason is visible
without guessing:

```json
{"event":"stream_rejected","reason":"client_cap","key":"203.0.113.9","openConnections":5,"maxConcurrentConnections":100,"maxConcurrentConnectionsPerClient":5}
```

`reason` is `client_cap` when one caller exhausted its own slots and `process_cap` when
the process-wide ceiling is reached. The same counters appear on
`GET /api/system-health` under `streams` (`openConnections`, `clients`,
`rejectedForClientCap`, `rejectedForProcessCap`).

## Setting `TRUST_PROXY`

`req.ip` is only the real client when Express knows how many proxies sit in front of
it. Set `TRUST_PROXY` to that number:

- **direct connection** (no proxy): leave it empty; `req.ip` is the socket peer;
- **one load balancer / CDN / ingress**: `TRUST_PROXY=1`, the right value for most
  deployments;
- **two or more hops you control**: the exact count, e.g. `TRUST_PROXY=2`;
- named subnets or CIDR blocks (`loopback`, `10.0.0.0/8, 172.16.0.0/12`) are passed
  through to Express unchanged when the hop count is not enough to describe the path.

### Why `true` is downgraded to a single hop

Express reads `trust proxy = true` as "trust the whole `X-Forwarded-For` chain", so a
caller can send `X-Forwarded-For: 1.2.3.4` and pick its own `req.ip` — a fresh
rate-limit bucket on every request, i.e. no limit at all. `resolveTrustProxySetting`
therefore turns `true` (and `"true"`) into `1` and never into an unbounded chain.

### What happens if it is missing behind a proxy

Every request then carries the proxy's address, so all users share **one** bucket:
8 scans per minute for the whole desk instead of 8 per user, and one noisy client
throttles everybody. It is visible in the log line above — `key` is the proxy address
(e.g. `127.0.0.1` or a private IP) instead of the caller's. No error is raised; the
only symptom is unexplained 429s.

## The limiter is per process

Buckets live in an in-memory `Map` in a single Node process:

- a restart or redeploy resets every counter;
- N replicas behind a load balancer allow N × the limits above, because each process
  counts independently;
- the window is fixed, not sliding: a client can burst at a window boundary.

That is intentional while this server runs as one process. Moving to several replicas
means replacing the store with a shared one (Redis or equivalent); until then, size
the limits for one process.
