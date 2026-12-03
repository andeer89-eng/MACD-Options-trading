import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFirebaseAuthHeaders, FIREBASE_ID_TOKEN_HEADER } from './firebaseAuthHeaders';

test('buildFirebaseAuthHeaders emits X-Firebase-Id-Token without Authorization header', () => {
  const headers = buildFirebaseAuthHeaders('tok-123', { 'Content-Type': 'application/json' });
  assert.equal(headers[FIREBASE_ID_TOKEN_HEADER], 'tok-123');
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal('Authorization' in headers, false);
  assert.equal('authorization' in headers, false);
});
