import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server.ts';
import { PRODUCTION_CSP } from './services/securityHeaders.ts';

describe('production security headers on real responses', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const { app } = await createApp({
      attachFrontend: false,
      // Exercises the production header policy without depending on NODE_ENV.
      productionOverride: true,
      // Production defaults to requiring the execution ledger; irrelevant for header checks.
      executionLedgerRequiredOverride: false,
      fetchYahooDataOverride: async () => [],
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });

  it('sends HSTS, the CSP and frame denial on an API response', async () => {
    const res = await fetch(`${baseUrl}/api/system-health`);
    assert.equal(res.status, 200);
    await res.arrayBuffer();

    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('content-security-policy'), PRODUCTION_CSP);
    // The production branch must not drop the baseline headers.
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('keeps the frame denial and CSP on JSON 404 responses', async () => {
    const res = await fetch(`${baseUrl}/api/not-a-real-route`);
    assert.equal(res.status, 404);

    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('content-security-policy'), PRODUCTION_CSP);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  });
});
