import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GLASS_COUNTS, glassAssetName } from '../../bench/shared/glass-scene.ts';
import { buildGlassAssets } from '../../bench/gen/glass-glb.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { parseGlb, readNodes, type Glb } from '../../tools/pack/glb.ts';

function placements(glb: Glb): { name: string; translation: number[]; mesh: number }[] {
  const { nodes } = glb.json;
  return readNodes(glb).order.map(i => nodes[i]);
}

for (const count of GLASS_COUNTS) {
  test(`glass benchmark packs the same ${count} placements as the reference GLB`, () => {
    const assets = buildGlassAssets(count, true, encodePng);
    const full = parseGlb(assets.full, 'glass.glb');
    const room = parseGlb(assets.room, 'room.glb');
    const objects = parseGlb(assets.objects, 'objects.glb');
    const transparent = placements(objects);
    assert.equal(transparent.length, count);
    assert.deepEqual(placements(full), [...placements(room), ...transparent]);

    const of = (mesh: number) => full.json.materials[full.json.meshes[mesh].primitives[0].material];
    if (count === 64) {
      assert.equal(transparent.filter(n => of(n.mesh).alphaMode === 'MASK').length, 16);
      assert.equal(transparent.filter(n => of(n.mesh).pbrMetallicRoughness.roughnessFactor >= 0.3).length, 16);
    }
    assert.ok(transparent.every(n => of(n.mesh).extensions.KHR_materials_transmission.transmissionFactor === 1));

    const opaque = parseGlb(buildGlassAssets(count, false, encodePng).full, 'opaque.glb');
    assert.equal(opaque.json.extensionsUsed, undefined);
    assert.ok(opaque.json.materials.every((m: { alphaMode?: string }) => m.alphaMode === undefined));
    const poses = (glb: Glb) => placements(glb).map(({ name, translation }) => [name, translation]);
    assert.deepEqual(poses(full), poses(opaque));
    assert.deepEqual(full.buffers[0].subarray(0, opaque.buffers[0].length), opaque.buffers[0]);

    const packed = buildPack([{ file: room.file, bytes: assets.room }, { file: objects.file, bytes: assets.objects }], { codecs: nodeCodecs });
    assert.deepEqual(packed.warnings, []);
    assert.deepEqual(packed.toc.models.map(m => m.name), ['room', 'objects']);
    const materials = (i: number) => packed.toc.models[i].meshes.flatMap(
      m => packed.toc.meshes[m].submeshes.map(s => packed.toc.materials[s.material]));
    assert.ok(materials(0).every(m => m.glass === undefined));
    assert.ok(materials(1).length > 0 && materials(1).every(m => m.glass?.transmissionFactor === 1));
  });
}

test('glass benchmark parameters select only generated files', () => {
  assert.equal(glassAssetName(new URLSearchParams()), 'glass-64');
  assert.equal(glassAssetName(new URLSearchParams('count=1')), 'glass-1');
  assert.equal(glassAssetName(new URLSearchParams('glass=0')), 'opaque-64');
  assert.equal(glassAssetName(new URLSearchParams('glass=0&count=1')), 'opaque-1');
  assert.throws(() => glassAssetName(new URLSearchParams('count=2')), /count expects/);
  assert.throws(() => glassAssetName(new URLSearchParams('glass=2')), /glass expects/);
});
