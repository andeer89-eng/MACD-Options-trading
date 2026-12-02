import type { NextFunction, Request, Response } from 'express';

/**
 * Production-only policy. The dev server injects inline scripts and an HMR websocket,
 * so applying this in development would break the app; it is asserted by tests instead.
 */
export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://*.googleapis.com wss://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://*.cloudfunctions.net",
  "frame-src https://*.firebaseapp.com https://accounts.google.com",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

export interface SecurityHeaderOptions {
  /** Enables HSTS, frame denial and the CSP. Off in development by design. */
  production: boolean;
}

export function createSecurityHeaders({ production }: SecurityHeaderOptions) {
  return function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // Keeps `signInWithPopup` working: `same-origin` would sever the opener link with Firebase.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    if (production) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', PRODUCTION_CSP);
    }
    next();
  };
}
