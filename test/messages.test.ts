import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { build } from 'esbuild';

test('shared messages import neither server nor browser code, including types', async () => {
  const source = readFileSync(new URL('../src/shared/messages.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:import|require)\b|\bfrom\s*['"]/);
  const result = await build({
    entryPoints: ['src/shared/messages.ts'], bundle: true, write: false, metafile: true,
  });
  assert.deepEqual(Object.keys(result.metafile.inputs), ['src/shared/messages.ts']);
});
