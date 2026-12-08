import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-store-test-'));
const { JsonStore } = await import('../src/store.js');

test('store returns the fallback when the file is missing', () => {
  const store = new JsonStore(path.join(dir, 'missing.json'), { items: [] });
  assert.deepEqual(store.read(), { items: [] });
});

test('store writes and reads back; file is owner-only', async () => {
  const file = path.join(dir, 'data.json');
  const store = new JsonStore(file, {});
  await store.write({ hello: 'world', n: 42 });
  assert.deepEqual(store.read(), { hello: 'world', n: 42 });
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('store update is atomic across concurrent writers', async () => {
  const file = path.join(dir, 'counter.json');
  const store = new JsonStore(file, { n: 0 });
  await Promise.all(
    Array.from({ length: 25 }, () => store.update((d) => ({ n: d.n + 1 })))
  );
  assert.equal(store.read().n, 25);
});
