// The packer and the reader on EXT_materials_bump (the draft at KhronosGroup/glTF 1901df9): the height map becomes
// MaterialDesc.bump with its factor, space, placement, sampler and UV set.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { GltfJson } from '../../src/pack/glb.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';

const png = (): Uint8Array => encodeRgbaPng(2, 2, new Uint8Array(16).fill(100), nodeCodecs.deflateRaw);

function glb(bump: object, material: (j: GltfJson) => void = () => {}, info: object = {}): Uint8Array {
  const g = new GltfBuilder();
  const height = g.texture(g.image(png(), 'image/png'), g.sampler({ wrapS: 33071, wrapT: 33071 }));
  const at = g.material({ name: 'm', extensions: { EXT_materials_bump: { bumpFactor: 0.02, bumpTexture: { index: height, ...info }, ...bump } } });
  const attributes = {
    POSITION: g.accessor([-1, -1, 0, 1, -1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 0], 'VEC2'), TEXCOORD_1: g.accessor([0, 0, 1, 0, 0, 1], 'VEC2'),
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes, material: at, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }) }] }) })]);
  g.json.extensionsUsed = ['EXT_materials_bump'];
  material(g.json);
  return g.glb();
}

async function load(bytes: Uint8Array) {
  const r = buildPack([{ file: 'bump.glb', bytes }], { codecs: nodeCodecs });
  const pc = await (await openPack(r.bytes)).content();
  const mesh = pc.meshes[0];
  return { pc, mesh, material: pc.materials[mesh.submeshes[0].material], toc: r.toc, warnings: [...r.warnings, ...pc.warnings] };
}

test('the height map, its factor and its sampler reach the material; object space is the default', async () => {
  const r = await load(glb({}));
  const bump = r.material.bump!;
  assert.equal(bump.factor, 0.02);
  assert.equal(bump.heightSpace, undefined);
  assert.equal(bump.sampler!.addressModeU, 'clamp-to-edge');
  assert.equal(r.pc.textures[bump.texture].usage, 'orm');
  assert.deepEqual(r.toc.textures[r.toc.materials[0].bump!.texture.texture].usages, ['bump']);
  assert.ok(!r.warnings.some(w => /bump/.test(w)), r.warnings.join('\n'));
});

test('a world height, a negative factor, a placement and the second UV set', async () => {
  const r = await load(glb({ heightSpace: 'world', bumpFactor: -0.5 }, undefined, { texCoord: 1, extensions: { KHR_texture_transform: { scale: [2, 3] } } }));
  const bump = r.material.bump!;
  assert.equal(bump.heightSpace, 'world');
  assert.equal(bump.factor, -0.5);
  assert.deepEqual(Array.from(bump.uv!), [2, 0, 0, 3, 0, 0]);
  assert.deepEqual(r.material.secondaryUv, ['bump']);
  assert.ok(r.mesh.secondaryUv);
});

test('a factor of zero bends nothing, and an unlit or transmissive material is drawn without the map, with a warning', async () => {
  assert.equal((await load(glb({ bumpFactor: 0 }))).material.bump, undefined);
  for (const ext of ['KHR_materials_unlit', 'KHR_materials_transmission']) {
    const r = await load(glb({}, j => { j.materials[0].extensions[ext] = ext.endsWith('unlit') ? {} : { transmissionFactor: 1 }; j.extensionsUsed.push(ext); }));
    assert.equal(r.material.bump, undefined);
    assert.ok(r.warnings.some(w => w.includes(`has EXT_materials_bump with ${ext.endsWith('unlit') ? ext : 'transmission'}`)), r.warnings.join('\n'));
  }
});

test('a height map the draft does not allow is refused, naming the material', () => {
  for (const [bad, message] of [[{ bumpFactor: 'a' }, /bumpFactor is not a finite number/], [{ heightSpace: 'view' }, /heightSpace/], [{ bumpTexture: undefined }, /no bumpTexture/]] as const) {
    assert.throws(() => buildPack([{ file: 'bump.glb', bytes: glb(bad) }], { codecs: nodeCodecs }), message);
  }
});
