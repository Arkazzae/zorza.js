// The packer and the reader on a separate occlusion map: compatible PNGs become one ORM image (R from occlusion, G and
// B from metallic-roughness); a map with a UV set, placement, sampler or encoding of its own keeps a binding of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { GltfJson } from '../../src/pack/glb.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { fakePng, GltfBuilder } from './fixtures.ts';

const AO = [40, 1, 2, 255], MR = [3, 101, 190, 255];
const png = (colour: readonly number[]): Uint8Array => encodeRgbaPng(2, 2, Uint8Array.from({ length: 16 }, (_, i) => colour[i % 4]), nodeCodecs.deflateRaw);

interface Options {
  readonly ao?: object;
  readonly mr?: object | null;
  readonly aoSampler?: number;
  readonly aoBytes?: Uint8Array;
  readonly material?: (j: GltfJson) => void;
}

function glb(o: Options = {}): Uint8Array {
  const g = new GltfBuilder();
  const linear = g.sampler({}), other = g.sampler({ wrapS: 33071, wrapT: 33071 });
  const mime = o.aoBytes === undefined ? 'image/png' : 'image/jpeg';
  const ao = g.texture(g.image(o.aoBytes ?? png(AO), mime as 'image/png'), o.aoSampler === 1 ? other : linear);
  const mr = o.mr === null ? undefined : { index: g.texture(g.image(png(MR), 'image/png'), linear), ...o.mr };
  const material = g.material({ name: 'm', occlusionTexture: { index: ao, strength: 0.75, ...o.ao }, pbrMetallicRoughness: { metallicRoughnessTexture: mr } });
  const attributes = {
    POSITION: g.accessor([-1, -1, 0, 1, -1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 0], 'VEC2'), TEXCOORD_1: g.accessor([0, 0, 1, 0, 0, 1], 'VEC2'),
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes, material, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }) }] }) })]);
  o.material?.(g.json);
  return g.glb();
}

async function load(bytes: Uint8Array) {
  const r = buildPack([{ file: 'ao.glb', bytes }], { codecs: nodeCodecs });
  const pc = await (await openPack(r.bytes)).content();
  const mesh = pc.meshes[0];
  return { pc, mesh, material: pc.materials[mesh.submeshes[0].material], toc: r.toc.materials[0], warnings: [...r.warnings, ...pc.warnings] };
}

function pixel(loaded: Awaited<ReturnType<typeof load>>, texture: number): number[] {
  return Array.from(decodePngPixels(loaded.pc.textures[texture].bytes!, nodeCodecs.inflate).rgba.slice(0, 4));
}

test('two compatible PNGs become one ORM image: R of the occlusion map, G and B of metallic-roughness', async () => {
  const r = await load(glb());
  assert.equal(r.material.occlusion, undefined);
  assert.equal(r.toc.ormPacked, true);
  assert.deepEqual(pixel(r, r.material.ormTexture!), [40, 101, 190, 255]);
  assert.equal(r.material.occlusionStrength, 0.75);
  assert.equal(r.pc.textures.length, 1);
});

test('a map on the second UV set keeps its own binding and gives the mesh the stream', async () => {
  const r = await load(glb({ ao: { texCoord: 1 } }));
  assert.equal(r.toc.ormPacked, false);
  assert.deepEqual(r.material.occlusion, { texture: r.material.occlusion!.texture });
  assert.deepEqual(r.material.secondaryUv, ['occlusion']);
  assert.ok(r.mesh.secondaryUv);
  assert.deepEqual(pixel(r, r.material.occlusion!.texture), AO);
  assert.deepEqual(pixel(r, r.material.ormTexture!), MR);
  assert.equal(r.material.occlusionStrength, 0.75);
  assert.ok(!r.warnings.some(w => /dropped/.test(w)), r.warnings.join('\n'));
});

test('a placement of its own is applied on the uv0 the other maps fold', async () => {
  // Metallic-roughness at (0.5 u + 0.25, v), occlusion at (u, 2 v): with uv0 = (0.5 u + 0.25, v), occlusion is (2 x - 0.5, 2 y).
  const r = await load(glb({
    mr: { extensions: { KHR_texture_transform: { offset: [0.25, 0], scale: [0.5, 1] } } },
    ao: { extensions: { KHR_texture_transform: { scale: [1, 2] } } },
  }));
  assert.deepEqual(Array.from(r.material.uvScaleOffset!), [0.5, 1, 0.25, 0]);
  const uv = r.material.occlusion!.uv!;
  for (const [u, v] of [[0, 0], [1, 1], [0.3, 0.7]]) {
    const x = 0.5 * u + 0.25, y = v;
    assert.ok(Math.abs(uv[0] * x + uv[1] * y + uv[4] - u) < 1e-12, 'u');
    assert.ok(Math.abs(uv[2] * x + uv[3] * y + uv[5] - 2 * v) < 1e-12, 'v');
  }
  assert.equal(r.material.secondaryUv, undefined);
});

test('a sampler or an encoding of its own keeps a binding of its own', async () => {
  const r = await load(glb({ aoSampler: 1 }));
  assert.equal(r.material.occlusion!.sampler!.addressModeU, 'clamp-to-edge');
  assert.equal(r.material.sampler, undefined);
  // A JPEG is stored as it is (the packer decodes none).
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 2, 1, 1, 0x11, 0, 0xff, 0xd9]);
  const j = await load(glb({ aoBytes: jpeg }));
  assert.equal(j.pc.textures[j.material.occlusion!.texture].mime, 'image/jpeg');
});

test('occlusion alone is bound on its own, and the metallic and roughness factors stay', async () => {
  const r = await load(glb({ mr: null }));
  assert.equal(r.material.ormTexture, undefined);
  assert.deepEqual(pixel(r, r.material.occlusion!.texture), AO);
  assert.equal(r.material.occlusionStrength, 0.75);
});

test('transmission takes no separate map, and the drop names the material', async () => {
  const r = await load(glb({
    ao: { texCoord: 1 },
    material: j => { j.materials[0].extensions = { KHR_materials_transmission: { transmissionFactor: 1 } }; j.extensionsUsed = ['KHR_materials_transmission']; },
  }));
  assert.equal(r.material.occlusion, undefined);
  assert.equal(r.material.occlusionStrength, 0);
  assert.ok(r.warnings.some(w => w.includes('separate occlusion texture is not drawn on a transmissive material')), r.warnings.join('\n'));
});

test('a damaged image is stored as it is, with a warning that names the material', async () => {
  const broken = fakePng(2, 2);
  const r = buildPack([{ file: 'ao.glb', bytes: glb({ material: j => { void j; } }) }], { codecs: nodeCodecs });
  assert.equal(r.warnings.filter(w => w.includes('not merged')).length, 0);
  const g = new GltfBuilder();
  const a = g.texture(g.image(broken, 'image/png'), g.sampler({}));
  const b = g.texture(g.image(png(MR), 'image/png'), 0);
  const material = g.material({ name: 'm', occlusionTexture: { index: a }, pbrMetallicRoughness: { metallicRoughnessTexture: { index: b } } });
  const attributes = { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }), TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 0], 'VEC2') };
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes, material }] }) })]);
  const out = await load(g.glb());
  assert.equal(out.toc.ormPacked, false);
  assert.ok(out.warnings.some(w => w.includes("materials[0] ('m')") && w.includes('not merged')), out.warnings.join('\n'));
});
