import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expansion, translationGrids } from '../../bench/quality/instancing-expansion.ts';
import { parseGlb, readFloatAccessor } from '../../src/pack/glb.ts';
import { GltfBuilder } from '../pack/fixtures.ts';

// A single triangle with dedicated views in the layout of SimpleInstancing. No corpus download for CI.
function fixture(indexType = 'SCALAR') {
  const g = new GltfBuilder();
  const indices = g.accessor([0, 1, 2], 'SCALAR', { componentType: 5125 });
  g.json.accessors[indices].type = indexType;
  const POSITION = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  const NORMAL = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  const mesh = g.mesh({ primitives: [{ indices, attributes: { POSITION, NORMAL } }] });
  const TRANSLATION = g.accessor([0, 0, 0, 5, 0, 0], 'VEC3');
  const ROTATION = g.accessor([0, 0, 0, 1, 0, 0, 0, 1], 'VEC4');
  const SCALE = g.accessor([1, 1, 1, 1, 1, 1], 'VEC3');
  const attributes = { TRANSLATION, ROTATION, SCALE };
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  g.scene([g.node({ mesh, extensions: { EXT_mesh_gpu_instancing: { attributes } } })]);
  return g.glb();
}

test('the original TRS and translation-only grids count source bytes and baked sections separately', async () => {
  const file = fixture(), before = file.slice();
  const source = expansion(file);
  assert.equal(source.instances, 2);
  assert.equal(source.transforms, 'TRS');
  assert.equal(source.glb.transformBytes, 80);
  const sizes: number[] = [];
  for await (const { count, bytes } of translationGrids(file)) {
    sizes.push(count);
    const row = expansion(bytes);
    assert.equal(row.instances, count);
    assert.equal(row.transforms, 'translation');
    assert.equal(row.glb.vertexBytes, 72);
    assert.equal(row.glb.indexBytes, 12);
    assert.equal(row.glb.transformBytes, 12 * count);
    assert.equal(row.glb.fileBytes, bytes.length);
    assert.equal(row.pack.transformBytes, 0);
    assert.equal(row.pack.triangles, count);
    assert.equal(row.pack.vertices, 3 * count);
    assert.equal(row.pack.indexBytes, 6 * count);
    assert.equal(row.pack.indexPaddingBytes, count % 2 ? 2 : 0);
    assert.equal(row.pack.indexSectionBytes, 6 * count + (count % 2 ? 2 : 0));
    assert.equal(row.pack.vertexBytes, 72 * count);
    assert.equal(row.packMs, null);
    assert.equal(row.frameMs, null);
    const converted = parseGlb(bytes, 'grid.glb');
    const translations = readFloatAccessor(converted, 3, 'offsets', ['VEC3']).data;
    const edge = (Math.round(Math.cbrt(count)) - 1) * 2.5;
    assert.deepEqual([...translations.slice(-3)], [edge, edge, edge]);
    assert.deepEqual(converted.buffers[0].subarray(0, 84), parseGlb(file, 'original.glb').buffers[0].subarray(0, 84));
  }
  assert.deepEqual(sizes, [1, 8, 125, 1000]);
  assert.deepEqual(file, before);
});

test('the expansion benchmark refuses a mismatched fixture layout', () => {
  assert.throws(() => expansion(fixture('VEC2')), /SCALAR/);
});
