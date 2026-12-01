import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createAppPack } from './pkgutil.mjs';

test('package manifest preserves app version and Cribl metadata', async () => {
  const source = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const { closePromise, stdout } = await createAppPack(false);
  const chunks = [];
  for await (const chunk of stdout) chunks.push(chunk);
  await closePromise;

  const result = spawnSync('tar', ['-xzOf', '-', './package.json'], {
    input: Buffer.concat(chunks),
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.name, 'cc-di-data-flow-monitor');
  assert.equal(manifest.version, source.version);
  assert.deepEqual(manifest.tags, { product: ['Stream', 'Edge'] });
  assert.equal(manifest.email, source.email);
  assert.equal('Tags' in manifest, false);
});
