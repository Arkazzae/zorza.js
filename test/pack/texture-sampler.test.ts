// glTF samplers through the packer and the reader: the TOC keeps every texture reference's sampler as
// the file gives it (as every pack has since the format's first version), and the reader hands the
// renderer one sampler per material, warning where a material's textures ask for different ones.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNORM16_MAX } from '../../src/asset/pack-format.ts';
import type { TocSampler } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { PackResult } from '../../tools/pack/build.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
const INDICES = [0, 1, 2, 0, 2, 3];

const REPEAT = 10497, CLAMP = 33071, MIRROR = 33648;
const NEAREST = 9728, LINEAR = 9729, NEAREST_MIPMAP_NEAREST = 9984, LINEAR_MIPMAP_NEAREST = 9985, NEAREST_MIPMAP_LINEAR = 9986, LINEAR_MIPMAP_LINEAR = 9987;

interface Mat {
  /** glTF sampler of the base colour texture (undefined: no sampler, the glTF default). */
  base?: Record<string, number>;
  /** glTF sampler of a normal texture, when the material has one; null: none. */
  normal?: Record<string, number> | null;
  /** The base colour image: two materials naming the same one share it. */
  image?: number;
  transform?: Record<string, unknown>;
  alphaMode?: string;
}

/** One quad per material, each in a node of its own; images 0 and 1 are distinct PNGs, image 2 is a normal map. */
function glb(mats: Mat[]): Uint8Array {
  const g = new GltfBuilder();
  const images = [g.image(fakePng(64, 32, 1), 'image/png', 'a'), g.image(fakePng(32, 32, 2), 'image/png', 'b'), g.image(fakePng(16, 16, 3), 'image/png', 'n')];
  const nodes: number[] = [];
  mats.forEach((m, i) => {
    const tex = (image: number, s: Record<string, number> | undefined) => g.texture(images[image], s === undefined ? undefined : g.sampler(s));
    const base = tex(m.image ?? 0, m.base);
    const material = g.material({
      name: `m${i}`,
      pbrMetallicRoughness: { baseColorTexture: { index: base, ...(m.transform ? { extensions: { KHR_texture_transform: m.transform } } : {}) } },
      ...(m.normal !== undefined && m.normal !== null ? { normalTexture: { index: tex(2, m.normal) } } : {}),
      ...(m.alphaMode ? { alphaMode: m.alphaMode } : {}),
    });
    const attributes = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(UV0, 'VEC2') };
    const mesh = g.mesh({ name: `quad${i}`, primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
    nodes.push(g.node({ name: `quad${i}`, mesh, translation: [i * 2, 0, 0] }));
  });
  if (mats.some((m) => m.transform)) g.json.extensionsUsed = ['KHR_texture_transform'];
  g.scene(nodes);
  return g.glb();
}

const pack = (bytes: Uint8Array): PackResult => buildPack([{ file: 'samplers.glb', bytes }], { codecs: nodeCodecs });
const tocSampler = (u: string, v: string, mag: string, min: string, mip: string, mipmaps: boolean): TocSampler =>
  ({ addressModeU: u, addressModeV: v, magFilter: mag, minFilter: min, mipmapFilter: mip, mipmaps } as TocSampler);

test('the TOC keeps each texture reference\'s sampler as the file gives it, with the fields of the first pack format', () => {
  const r = pack(glb([
    {},
    { base: { wrapS: REPEAT, wrapT: CLAMP } },
    { base: { wrapS: MIRROR, wrapT: REPEAT, magFilter: NEAREST } },
    { base: { minFilter: NEAREST } },
    { base: { minFilter: LINEAR } },
    { base: { minFilter: NEAREST_MIPMAP_NEAREST } },
    { base: { minFilter: LINEAR_MIPMAP_NEAREST } },
    { base: { minFilter: NEAREST_MIPMAP_LINEAR, magFilter: LINEAR } },
    { base: { minFilter: LINEAR_MIPMAP_LINEAR, magFilter: LINEAR, wrapS: REPEAT, wrapT: REPEAT } },
  ]));
  const got = r.toc.materials.map((m) => m.baseColorTexture!.sampler);
  assert.deepEqual(got, [
    tocSampler('repeat', 'repeat', 'linear', 'linear', 'linear', true),
    tocSampler('repeat', 'clamp-to-edge', 'linear', 'linear', 'linear', true),
    tocSampler('mirror-repeat', 'repeat', 'nearest', 'linear', 'linear', true),
    tocSampler('repeat', 'repeat', 'linear', 'nearest', 'linear', false),
    tocSampler('repeat', 'repeat', 'linear', 'linear', 'linear', false),
    tocSampler('repeat', 'repeat', 'linear', 'nearest', 'nearest', true),
    tocSampler('repeat', 'repeat', 'linear', 'linear', 'nearest', true),
    tocSampler('repeat', 'repeat', 'linear', 'nearest', 'linear', true),
    tocSampler('repeat', 'repeat', 'linear', 'linear', 'linear', true),
  ]);
  for (const s of got) assert.deepEqual(Object.keys(s), ['addressModeU', 'addressModeV', 'magFilter', 'minFilter', 'mipmapFilter', 'mipmaps']);
  assert.deepEqual(r.warnings, []);
});

test('the reader gives each material its sampler, and none to one whose sampler is the default, spelled out or not', async () => {
  const r = pack(glb([
    {},
    { base: { minFilter: LINEAR_MIPMAP_LINEAR, magFilter: LINEAR, wrapS: REPEAT, wrapT: REPEAT } },
    { base: { wrapS: REPEAT, wrapT: CLAMP } },
    { base: { wrapS: MIRROR, wrapT: REPEAT, magFilter: NEAREST } },
    { base: { minFilter: NEAREST } },
    { base: { minFilter: LINEAR }, image: 1 },
    { base: { minFilter: NEAREST_MIPMAP_LINEAR, magFilter: LINEAR, wrapS: CLAMP, wrapT: CLAMP } },
  ]));
  const content = await (await openPack(r.bytes)).content();
  const byName = new Map(content.materials.map((m) => [m.name, m]));
  for (const name of ['m0', 'm1']) {
    assert.ok(!('sampler' in byName.get(name)!), name);
    assert.ok(!('wrap' in byName.get(name)!), name);
  }
  const s = (name: string) => byName.get(name)!.sampler;
  assert.deepEqual(s('m2'), { addressModeU: 'repeat', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
  assert.deepEqual(s('m3'), { addressModeU: 'mirror-repeat', addressModeV: 'repeat', magFilter: 'nearest', minFilter: 'linear', mipmapFilter: 'linear' });
  assert.deepEqual(s('m4'), { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'nearest', mipmapFilter: 'none' });
  assert.deepEqual(s('m5'), { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'none' });
  assert.deepEqual(s('m6'), { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'nearest', mipmapFilter: 'linear' });
  // Nothing is degraded, so nothing is said.
  assert.deepEqual(content.warnings, []);
  // Image 0 is mipmapped (m0 … m4 and m6 sample it, most with mipmaps); image 1 only through LINEAR, so it has one level.
  const tex = (name: string) => content.textures.find((t) => t.name === name)!;
  assert.equal(tex('a').mipmaps, true);
  assert.equal(tex('b').mipmaps, false);
});

test('an image is mipmapped when any of its references asks, whichever comes first', async () => {
  for (const order of [[{ minFilter: LINEAR }, {}], [{}, { minFilter: LINEAR }]] as Record<string, number>[][]) {
    const content = await (await openPack(pack(glb([{ base: order[0] }, { base: order[1] }])).bytes)).content();
    assert.equal(content.textures.length, 1);
    assert.equal(content.textures[0].mipmaps, true, JSON.stringify(order));
    // The material that asked for no mipmaps still samples the full-size level only, through its sampler.
    assert.equal(content.materials.find((m) => m.sampler)!.sampler!.mipmapFilter, 'none');
  }
});

test('textures of one material with different samplers: sampled like the first textured slot, said when packing and again at load', async () => {
  const r = pack(glb([{ base: { wrapS: CLAMP, wrapT: CLAMP }, normal: { minFilter: NEAREST } }, { base: {}, normal: {} }]));
  const said = r.warnings.filter((w) => /sampler/.test(w));
  assert.equal(said.length, 1, r.warnings.join('\n'));
  assert.match(said[0], /samplers\.glb: materials\[0\] \('m0'\): normalTexture asks for a sampler of its own \(repeat, linear magnification, nearest minification, no mipmaps\) and is sampled like baseColorTexture \(clamp-to-edge, linear magnification, linear minification, linear mipmaps\)/);
  const content = await (await openPack(r.bytes)).content();
  assert.deepEqual(content.materials[0].sampler, { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
  assert.ok(!('sampler' in content.materials[1]));
  assert.deepEqual(content.warnings.filter((w) => /sampler/.test(w)).length, 1);
  assert.match(content.warnings.find((w) => /sampler/.test(w))!, /^material 'm0': normalTexture asks for a sampler of its own/);
});

test('a sampler value glTF does not define is read as its field\'s default, with a warning naming the sampler', () => {
  const r = pack(glb([{ base: { wrapS: 12345, magFilter: 1, minFilter: 2 } }]));
  assert.deepEqual(r.toc.materials[0].baseColorTexture!.sampler, tocSampler('repeat', 'repeat', 'linear', 'linear', 'linear', true));
  assert.equal(r.warnings.filter((w) => /samplers\[0\] has (wrapS 12345|magFilter 1|minFilter 2), which glTF does not define/.test(w)).length, 3, r.warnings.join('\n'));
});

test('default samplers: the same pack bytes spelled out or left out, and materials without a sampler, as before', async () => {
  // The pack format did not change (the TOC has kept samplers since its first version), so every pack written
  // before reads with its samplers; one with only default samplers reads exactly as it did.
  const implicit = pack(glb([{}, { image: 1 }]));
  const explicit = pack(glb([{ base: { wrapS: REPEAT, wrapT: REPEAT, magFilter: LINEAR, minFilter: LINEAR_MIPMAP_LINEAR } }, { base: {}, image: 1 }]));
  assert.deepEqual(explicit.bytes, implicit.bytes);
  const content = await (await openPack(implicit.bytes)).content();
  for (const m of content.materials) for (const key of ['sampler', 'wrap']) assert.ok(!(key in m), key);
  for (const t of content.textures) assert.equal(t.mipmaps, true);
  assert.deepEqual(content.warnings, []);
});

test('a rotated, clamped base colour: the UVs the sampler sees are the file\'s transform of TEXCOORD_0, so clamping applies where the file asks', async () => {
  const transform = { offset: [0.2, -0.1], rotation: 0.6, scale: [1.5, 0.75] };
  const r = pack(glb([{ base: { wrapS: CLAMP, wrapT: MIRROR }, transform, normal: {} }]));
  const p = await openPack(r.bytes);
  const content = await p.content();
  const m = content.materials[0];
  assert.deepEqual(m.sampler, { addressModeU: 'clamp-to-edge', addressModeV: 'mirror-repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
  assert.ok(m.uvBaked, 'the rotation is written into uv0 when packing');
  const fold = m.uvScaleOffset ?? [1, 1, 0, 0];
  const mesh = content.meshes[0];
  const dv = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const want = affineOfTransform({ offset: [0.2, -0.1], rotation: 0.6, scale: [1.5, 0.75] });
  for (let v = 0; v < mesh.vertexCount; v++) {
    const q = (at: number) => dv.getUint16(v * 24 + at, true) / UNORM16_MAX;
    const px = mesh.aabbMin[0] + q(0) * (mesh.aabbMax[0] - mesh.aabbMin[0]);
    const py = mesh.aabbMin[1] + q(2) * (mesh.aabbMax[1] - mesh.aabbMin[1]);
    const k = [0, 1, 2, 3].find((c) => Math.hypot(POSITIONS[c * 3] - px, POSITIONS[c * 3 + 1] - py) < 1e-3)!;
    const [u, w] = [UV0[k * 2], UV0[k * 2 + 1]];
    // What the vertex shader computes: the stored uv0 dequantised, then the material's fold from the instance record.
    const s = [0, 1].map((c) => mesh.uvMin[c] + q(16 + c * 2) * (mesh.uvMax[c] - mesh.uvMin[c]));
    const seen = [s[0] * fold[0] + fold[2], s[1] * fold[1] + fold[3]];
    const file = [want[0] * u + want[1] * w + want[4], want[2] * u + want[3] * w + want[5]];
    for (let c = 0; c < 2; c++) assert.ok(Math.abs(seen[c] - file[c]) < 1e-4, `corner ${k}: ${seen} vs ${file}`);
  }
});
