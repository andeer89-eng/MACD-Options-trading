import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { createSecurityHeaders, PRODUCTION_CSP } from './securityHeaders.ts';

function applyHeaders(production: boolean) {
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
      return res;
    },
  } as unknown as Response;

  let nextCalls = 0;
  createSecurityHeaders({ production })({} as Request, res, (() => {
    nextCalls++;
  }) as NextFunction);

  return { headers, nextCalls };
}

describe('security headers middleware', () => {
  it('always sends the baseline hardening headers and calls next once', () => {
    const { headers, nextCalls } = applyHeaders(false);

    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin-allow-popups');
    assert.equal(nextCalls, 1);
  });

  it('adds HSTS, frame denial and the CSP in production', () => {
    const { headers } = applyHeaders(true);

    assert.equal(headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
    assert.equal(headers['x-frame-options'], 'DENY');
    assert.equal(headers['content-security-policy'], PRODUCTION_CSP);
    // Baseline headers must survive the production branch.
    assert.equal(headers['x-content-type-options'], 'nosniff');
  });

  it('keeps the production CSP restrictive but compatible with the app stack', () => {
    const directives = new Map(
      PRODUCTION_CSP.split(';').map((directive) => {
        const [name, ...values] = directive.trim().split(/\s+/);
        return [name, values];
      })
    );

    assert.deepEqual(directives.get('default-src'), ["'self'"]);
    assert.deepEqual(directives.get('object-src'), ["'none'"]);
    assert.deepEqual(directives.get('frame-ancestors'), ["'none'"]);
    assert.deepEqual(directives.get('base-uri'), ["'self'"]);
    assert.deepEqual(directives.get('form-action'), ["'self'"]);

    const scriptSrc = directives.get('script-src') ?? [];
    assert.ok(scriptSrc.includes("'self'"), 'app bundles stay same-origin');
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), 'no inline script allowance');
    assert.ok(!scriptSrc.includes("'unsafe-eval'"), 'no eval allowance');
    assert.ok(!scriptSrc.includes('*'), 'no wildcard script source');

    const connectSrc = directives.get('connect-src') ?? [];
    assert.ok(connectSrc.includes("'self'"), 'frontend talks to its own API');
    assert.ok(
      connectSrc.some((value) => value.startsWith('wss://')),
      'Firestore realtime channels stay reachable'
    );
  });
});
