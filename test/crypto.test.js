import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PANEL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-crypto-test-'));

const { hashPassword, verifyPassword, encryptSecret, decryptSecret, sign, verifySignature, randomToken } =
  await import('../src/crypto.js');

test('password hashing round-trips and rejects wrong passwords', () => {
  const hash = hashPassword('correct horse battery');
  assert.match(hash, /^scrypt\$/);
  assert.ok(verifyPassword('correct horse battery', hash));
  assert.ok(!verifyPassword('wrong', hash));
  assert.ok(!verifyPassword('correct horse battery', 'garbage'));
});

test('two hashes of the same password differ (salted)', () => {
  assert.notEqual(hashPassword('same-password'), hashPassword('same-password'));
});

test('secret encryption round-trips', () => {
  const enc = encryptSecret('a github webhook secret');
  assert.match(enc, /^v1\./);
  assert.equal(decryptSecret(enc), 'a github webhook secret');
});

test('signatures verify and reject tampering', () => {
  const token = randomToken();
  const sig = sign(token);
  assert.ok(verifySignature(token, sig));
  assert.ok(!verifySignature(token + 'x', sig));
  assert.ok(!verifySignature(token, 'bogus'));
});

test('random tokens are unique and url-safe', () => {
  const a = randomToken();
  const b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});
