import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { benchTreeRequest, parseBenchTrees } from '../../tools/bench/trees.ts';

test('engine trees preserve spaces and equals in checkout paths, and reject name collisions', () => {
  const out = resolve('output');
  const trees = parseBenchTrees(['base=older tree=1', 'candidate=new tree'], out, ['zorza', 'three-webgpu:batch=1']);
  assert.equal(trees.get('base')?.root, resolve('older tree=1'));
  assert.equal(trees.get('candidate')?.output, join(out, '.engine-trees', 'candidate'));
  for (const spec of ['without-path', 'empty=', '../parent=engine', 'zorza=reserved', 'three-webgpu=reserved']) {
    assert.throws(() => parseBenchTrees([spec], out, ['zorza', 'three-webgpu:batch=1']), /--zorza-tree/);
  }
  assert.throws(() => parseBenchTrees(['first=older', 'First=newer'], out, []), /already in use/);
});

test('alternate pages and adapters use their own engine module paths', () => {
  const out = resolve('output');
  const trees = parseBenchTrees(['base=older', 'candidate=newer'], out, []);
  assert.deepEqual(benchTreeRequest('/trees/base/bench/adapters/zorza.js', trees, out), { root: out, path: 'bench/adapters/zorza.js' });
  assert.deepEqual(benchTreeRequest('/trees/base/src/engine.js', trees, out),
    { root: join(out, '.engine-trees', 'base'), path: 'src/engine.js' });
  assert.deepEqual(benchTreeRequest('/trees/candidate/shaders/forward.wgsl.js', trees, out),
    { root: join(out, '.engine-trees', 'candidate'), path: 'shaders/forward.wgsl.js' });
  assert.equal(benchTreeRequest('/trees/missing/src/engine.js', trees, out), null);
  assert.equal(benchTreeRequest('/trees/base/tools/pack.js', trees, out), null);
});
