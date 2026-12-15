import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { coldPacks, specQuery } from '../../tools/bench.ts';
import { benchTreeRequest, coldRows, parseBenchTrees } from '../../tools/bench/trees.ts';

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

test('a cold WebGL tree row keeps its backend and reads the pack built from that tree', async () => {
  const trees = parseBenchTrees(['base=older tree'], resolve('output'), ['zorza', 'zorza-webgl2']);
  const gl = 'base:backend=webgl2';
  const rows = ['zorza-webgl2', gl, 'base', 'base:backend=webgpu', 'zorza', 'three-webgl'];
  assert.deepEqual(coldRows([...rows, 'babylon-webgpu:snapshot=fast', 'base:tier=low'], trees), rows);
  assert.deepEqual(coldRows([gl], trees), [gl]);
  assert.equal(specQuery(gl, 'load', trees), 'engine=zorza&scene=load&backend=webgl2');
  assert.equal(specQuery(gl, 'load:ktx2', trees), 'engine=zorza&scene=load&backend=webgl2&ktx2');
  const packed: string[] = [];
  const files = await coldPacks(rows, trees, async tree => {
    packed.push(tree.name);
    if (tree.name === 'base') assert.equal(tree.root, resolve('older tree'));
    return `/data/tree-packs/${tree.name}/load-0.bin`;
  });
  assert.deepEqual(packed, ['zorza', 'base']);
  assert.equal(files.get(gl), '/data/tree-packs/base/load-0.bin');
  assert.equal(files.get('base'), files.get(gl));
  assert.equal(files.get('base:backend=webgpu'), files.get(gl));
  assert.equal(files.get('zorza-webgl2'), '/data/tree-packs/zorza/load-0.bin');
  assert.equal(files.get('zorza'), files.get('zorza-webgl2'));
  assert.equal(files.has('three-webgl'), false);
  assert.equal((await coldPacks(['zorza'], new Map(), async () => assert.fail('default packs'))).size, 0);
  for (const bad of ['unknown:backend=webgl2', 'base:backend=other', gl + '&tier=low', gl + '&backend=webgpu']) {
    assert.throws(() => coldRows(['zorza', bad], trees), /Unsupported cold row.*--zorza-tree/);
  }
});
