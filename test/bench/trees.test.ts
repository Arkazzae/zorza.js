import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { coldPacks, specQuery } from '../../tools/bench.ts';
import { benchTreeRequest, coldRows, parseBenchTrees, TREE_ADAPTER, treeAdapterEntry } from '../../tools/bench/trees.ts';
import { buildEngineTrees } from '../../tools/bench-driver/suite-build.ts';
import { setEngineTrees } from '../../tools/bench-driver/suite-paths.ts';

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

test('a tree with its own adapter draws through it: the adapter and its imports come from the tree, the harness from here', () => {
  const out = resolve('output');
  const trees = parseBenchTrees(['base=older', 'plain=oldest'], out, []);
  trees.get('base')!.ownAdapter = true;
  const base = join(out, '.engine-trees', 'base');
  // The harness imports ../adapters/zorza.js from /trees/base/bench/harness/main.js: it gets the re-exporting entry.
  assert.deepEqual(benchTreeRequest('/trees/base/bench/adapters/zorza.js', trees, out), { root: base, path: 'tree-entry/zorza.js' });
  const target = new URL(/export \* from '([^']+)'/.exec(treeAdapterEntry())![1], 'http://h/trees/base/bench/adapters/zorza.js').pathname;
  assert.equal(target, `/trees/base/own/${TREE_ADAPTER}`);
  assert.deepEqual(benchTreeRequest(target, trees, out), { root: base, path: TREE_ADAPTER });
  // What the tree's adapter imports resolves under own/ to the tree's files, bench/ and examples/ included.
  for (const path of ['bench/shared/churn.js', 'src/engine.js', 'examples/shared/scene-materials.js']) {
    assert.deepEqual(benchTreeRequest(`/trees/base/own/${path}`, trees, out), { root: base, path });
  }
  // The harness and scene data of a tree row stay this checkout's.
  assert.deepEqual(benchTreeRequest('/trees/base/bench/harness/main.js', trees, out), { root: out, path: 'bench/harness/main.js' });
  assert.deepEqual(benchTreeRequest('/trees/base/bench/shared/scenes.js', trees, out), { root: out, path: 'bench/shared/scenes.js' });
  // A tree without its own adapter keeps this checkout's, and has no own/ namespace.
  assert.deepEqual(benchTreeRequest('/trees/plain/bench/adapters/zorza.js', trees, out), { root: out, path: 'bench/adapters/zorza.js' });
  assert.equal(benchTreeRequest('/trees/plain/own/src/engine.js', trees, out), null);
});

test('building a tree with its own adapter emits the adapter, its bench imports and the entry beside the engine', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'older');
  const files: Record<string, string> = {
    'src/engine.ts': 'export const version: string = "old";\n',
    'bench/shared/own.ts': 'export const marker: string = "older shared";\n',
    'bench/harness/adapter.ts': 'export interface Adapter { readonly id: string }\n',
    'bench/adapters/zorza.ts': 'import { version } from "../../src/engine.ts";\nimport { marker } from "../shared/own.ts";\nexport function createAdapter() { return { id: version + marker }; }\n',
  };
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  mkdirSync(join(root, 'shaders'));
  const trees = parseBenchTrees([`older=${root}`], join(dir, 'out'), []);
  setEngineTrees(trees);
  t.after(() => setEngineTrees(new Map()));
  const warn = console.warn, log = console.log, warnings: string[] = [];
  console.warn = (line: string) => { warnings.push(line); };
  console.log = () => {};
  try { await buildEngineTrees(false, false); } finally { console.warn = warn; console.log = log; }
  const tree = trees.get('older')!;
  assert.equal(tree.ownAdapter, true);
  assert.equal(readFileSync(join(tree.output, 'tree-entry/zorza.js'), 'utf8'), treeAdapterEntry());
  assert.match(readFileSync(join(tree.output, TREE_ADAPTER), 'utf8'), /from ["']\.\.\/shared\/own\.js["']/);
  assert.match(readFileSync(join(tree.output, 'bench/shared/own.js'), 'utf8'), /older shared/);
  assert.ok(existsSync(join(tree.output, 'src/engine.js')));
  assert.ok(warnings.some(w => /another bench\/harness\/adapter\.ts/.test(w)), 'a different adapter interface is named');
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
