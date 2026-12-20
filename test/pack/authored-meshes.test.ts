import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { authoredFixture } from './authored-fixture.ts';
import { GltfBuilder, grid } from './fixtures.ts';

test('source node grouping is opt-in and keeps the ordinary static bake byte-identical', () => {
  const g = authoredFixture();
  const input = { file: 'door.glb', bytes: g.glb() };
  const plain = buildPack([input]);
  assert.equal(plain.toc.meshes.length, 1);
  assert.equal(plain.toc.models[0].authored, undefined);
  assert.deepEqual(buildPack([{ ...input, authored: false }]).bytes, plain.bytes);
  const { toc } = buildPack([{ ...input, authored: true }]);
  assert.equal(toc.meshes.length, 2);
  assert.deepEqual(toc.meshes.map(m => m.parts[0].name), ['Panel', 'Panel']);
  assert.equal(new Set(toc.meshes.map(m => m.name)).size, 2);
  const owners = toc.models[0].authored!.nodes.filter(n => n.meshes);
  assert.deepEqual(owners.map(n => [n.source, n.meshes]), [[0, [0]], [1, [1]]]);
});

test('one node owns every attribute group, counting expanded placements once', async () => {
  const g = new GltfBuilder();
  const POSITION = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true });
  const _bend = g.accessor([1, 2, 3], 'SCALAR');
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION, _bend } }, { attributes: { POSITION } }] });
  const attributes = { TRANSLATION: g.accessor([0, 0, 0, 3, 0, 0], 'VEC3') };
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  g.scene([g.node({ mesh, extensions: { EXT_mesh_gpu_instancing: { attributes } } }), g.node({ mesh })]);
  const result = buildPack([{ file: 'forest.glb', bytes: g.glb(), attributes: ['bend'], authored: true }]);
  const pack = await openPack(result.bytes);
  const nodes = pack.toc.models[0].authored!.nodes;
  assert.deepEqual(nodes.map(n => n.meshes), [[0, 1], [2, 3]]);
  assert.deepEqual(pack.toc.meshes.map(m => m.attributes?.[0]?.name), [undefined, 'bend', undefined, 'bend']);
  assert.deepEqual(pack.toc.meshes.map(m => m.indexCount), [6, 6, 3, 3]);
  const groups = result.stats.assets[0].meshes;
  assert.equal(groups.reduce((sum, m) => sum + m.instancedNodes, 0), 1);
  assert.equal(groups.reduce((sum, m) => sum + m.instances, 0), 2);
});

test('a source node retains its full set of uint16 chunks', () => {
  const g = new GltfBuilder();
  const { positions, normals, indices } = grid(181);
  const primitive = {
    attributes: {
      POSITION: g.accessor(positions, 'VEC3', { minMax: true }),
      NORMAL: g.accessor(normals, 'VEC3'),
    },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [primitive, primitive] }) })]);
  const { toc } = buildPack([{ file: 'split.glb', bytes: g.glb(), authored: true }]);
  assert.deepEqual(toc.meshes.map(m => m.indexFormat), ['uint16', 'uint16']);
  assert.deepEqual(toc.models[0].authored!.nodes[0].meshes, [0, 1]);
});

test('nodes sharing a morph mesh keep their own target defaults', () => {
  const g = authoredFixture();
  const POSITION = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3', { minMax: true });
  g.json.meshes[0].primitives[0].targets = [{ POSITION }];
  g.json.nodes[0].weights = [0.25];
  g.json.nodes[1].weights = [0.75];
  const { toc } = buildPack([{ file: 'door.glb', bytes: g.glb(), authored: true }]);
  assert.deepEqual(toc.meshes.map(m => m.morph?.weights), [[0.25], [0.75]]);
  assert.deepEqual(toc.models[0].authored!.nodes.flatMap(n => n.meshes ?? []), [0, 1]);
});

test('splitting a static mesh by visibility charges all retained output and one peak workspace', () => {
  const g = new GltfBuilder();
  const { positions, normals, indices } = grid(18);
  const mesh = g.mesh({ primitives: [{
    attributes: {
      POSITION: g.accessor(positions, 'VEC3', { minMax: true }),
      NORMAL: g.accessor(normals, 'VEC3'),
    },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  }] });
  g.scene(Array.from({ length: 8 }, (_, i) => g.node({ mesh, translation: [i, 0, 0] })));
  const input = { file: 'panels.glb', bytes: g.glb() };
  const budget = { bytes: 2 * 1024 * 1024 };
  assert.equal(buildPack([input], { budget }).toc.meshes.length, 1);
  const live = { ...input, authored: true };
  const result = buildPack([live], { budget });
  assert.equal(result.toc.meshes.length, 8);
  assert.equal(result.toc.meshes.reduce((n, m) => n + m.indexCount, 0), 8 * indices.length);
  assert.throws(() => buildPack([live], { budget: { bytes: 900000 } }), /building mesh .*budget.bytes/);
  assert.throws(() => buildPack([live], { budget: { steps: 50000 } }), /building mesh .*budget.steps/);
});
