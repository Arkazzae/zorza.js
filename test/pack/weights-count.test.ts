// The hostile-input review's case (review-pack/weights-count.test.ts). A mesh may have up to 65536 morph targets in
// the TOC (TocMorph.targets in [1, 65536]), but a clip's weights channel stores how many weights it drives in bits
// 16–31 of its path word (skin.ts, `c.count << 16`): 65536 wrapped to 0, so buildPack wrote a pack whose clip the reader
// then refused. The packer now holds a mesh to 65535 targets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, GlbError } from '../../src/pack/index.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { GltfBuilder } from './fixtures.ts';

function morphedGlb(targets: number): Uint8Array {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  const delta = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor }, targets: Array.from({ length: targets }, () => ({ POSITION: delta })) }] }) })]);
  const values = new Array(2 * targets).fill(0);
  values[targets] = 1;
  g.animation({ channels: [{ sampler: 0, target: { node: 0, path: 'weights' } }], samplers: [{ input: g.accessor([0, 1], 'SCALAR'), output: g.accessor(values, 'SCALAR') }] });
  return g.glb();
}

test('a pack buildPack writes for a mesh of 65536 morph targets with a weights clip loads its clip, or buildPack refuses it', async () => {
  let packed;
  try {
    packed = buildPack([{ file: 'w.glb', bytes: morphedGlb(65536) }]);
  } catch (e) {
    assert.ok(e instanceof GlbError, String(e));
    return;
  }
  const pack = await openPack(packed.bytes);
  const clip = await pack.clip(0);
  assert.equal(clip.channelWeights?.[0], 65536);
});

test('a mesh of 65536 morph targets is refused naming the mesh; 65535 is the most a pack holds', () => {
  assert.throws(() => buildPack([{ file: 'w.glb', bytes: morphedGlb(65536) }]),
    /^GlbError: w\.glb: meshes\[0\]: has 65536 morph targets; a pack holds at most 65535 for a mesh$/);
});
