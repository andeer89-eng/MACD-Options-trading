export const FIREBASE_ID_TOKEN_HEADER = 'X-Firebase-Id-Token';

/**
 * Attaches the user's Firebase ID token in a dedicated header instead of
 * `Authorization: Bearer ...` so reverse proxies (such as Cloud Run / AI Studio
 * preview gateways) do not intercept the Firebase JWT as a Cloud IAM/OIDC token
 * and reject the call with a proxy HTML HTTP 403 page.
 */
export function buildFirebaseAuthHeaders(
  idToken: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    ...extra,
    [FIREBASE_ID_TOKEN_HEADER]: idToken,
  };
}
