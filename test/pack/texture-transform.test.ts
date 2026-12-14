// KHR_texture_transform through the packer and the reader: what stays in the file as it was, what is
// written into the UVs, and what the renderer is handed. The maths: test/asset/texture-transform.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNORM16_MAX, octDecodeSnorm16, validatePackToc } from '../../src/asset/pack-format.ts';
import type { PackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { formatStats } from '../../tools/pack/report.ts';
import type { PackResult } from '../../tools/pack/build.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';

// A unit quad facing +Z. u = x and v = 1 − y, so the tangent is +X, the bitangent (along falling v) +Y and the handedness +1.
const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
const UV1 = [0.25, 0.5, 0.75, 0.5, 0.75, 0, 0.25, 0];
const TANGENTS = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1];
const INDICES = [0, 1, 2, 0, 2, 3];

interface QuadOptions {
  /** Builds the material from texture indices: base 256×128, normal 64×64, ORM 32×32, emissive 16×16. */
  material: (tex: { base: number; normal: number; orm: number; emissive: number }) => any;
  tangents?: boolean;
  uv1?: boolean | number[];
  colors?: boolean;
  /** TEXCOORD_0 in place of UV0. */
  uv0?: number[];
}

function quadGlb(o: QuadOptions): Uint8Array {
  const g = new GltfBuilder();
  const attributes: Record<string, number> = {
    POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(o.uv0 ?? UV0, 'VEC2'),
  };
  if (o.tangents) attributes.TANGENT = g.accessor(TANGENTS, 'VEC4');
  if (o.uv1) attributes.TEXCOORD_1 = g.accessor(o.uv1 === true ? UV1 : o.uv1, 'VEC2');
  if (o.colors) attributes.COLOR_0 = g.accessor([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1], 'VEC4');
  const tex = {
    base: g.texture(g.image(fakePng(256, 128, 1), 'image/png', 'base')),
    normal: g.texture(g.image(fakePng(64, 64, 2), 'image/png', 'normal')),
    orm: g.texture(g.image(fakePng(32, 32, 3), 'image/png', 'orm')),
    emissive: g.texture(g.image(fakePng(16, 16, 4), 'image/png', 'emissive')),
  };
  const material = g.material({ name: 'placed', ...o.material(tex) });
  const mesh = g.mesh({ name: 'quad', primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
  g.json.extensionsUsed = ['KHR_texture_transform'];
  g.scene([g.node({ name: 'quad', mesh })]);
  return g.glb();
}

const tt = (t: Record<string, unknown>): Record<string, unknown> => ({ extensions: { KHR_texture_transform: t } });
const pack = (bytes: Uint8Array): PackResult => buildPack([{ file: 'quad.glb', bytes }], { codecs: nodeCodecs });
/** The stats' counts of materials by where their placement is applied. */
const counts = (r: PackResult): Record<string, number> => {
  const { baked, folded, shader, refused } = r.stats.assets[0].textureTransforms;
  return { baked, folded, shader, refused };
};

interface Vertex { p: number[]; t: number[]; sign: number; uv0: number[]; uv1: number[] }

/** The pack's vertices in the order of the quad's corners (matched by position). */
async function corners(r: PackResult): Promise<Vertex[]> {
  const p = await openPack(r.bytes);
  const m = await p.mesh(0);
  const dv = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const all: Vertex[] = [];
  for (let v = 0; v < m.vertexCount; v++) {
    const o = v * 24;
    const q = (at: number): number => dv.getUint16(o + at, true) / UNORM16_MAX;
    const t = [0, 0, 0];
    octDecodeSnorm16(dv.getInt16(o + 12, true), dv.getInt16(o + 14, true), t);
    all.push({
      p: [0, 1, 2].map((c) => m.aabbMin[c] + q(c * 2) * (m.aabbMax[c] - m.aabbMin[c])),
      t, sign: dv.getUint16(o + 6, true) > 32767 ? 1 : -1,
      uv0: [0, 1].map((c) => m.uvMin[c] + q(16 + c * 2) * (m.uvMax[c] - m.uvMin[c])),
      uv1: [q(20), q(22)],
    });
  }
  return [0, 1, 2, 3].map((k) => {
    const found = all.filter((v) => Math.hypot(v.p[0] - POSITIONS[k * 3], v.p[1] - POSITIONS[k * 3 + 1], v.p[2] - POSITIONS[k * 3 + 2]) < 1e-4);
    assert.equal(found.length, 1, `corner ${k}`);
    return found[0];
  });
}

async function sections(r: PackResult, kinds: string[]): Promise<Uint8Array[]> {
  const p = await openPack(r.bytes);
  const out: Uint8Array[] = [];
  for (let i = 0; i < r.toc.sections.length; i++) if (kinds.includes(r.toc.sections[i].kind)) out.push(await p.section(i));
  return out;
}

const V1_MATERIAL_KEYS = [
  'name', 'model', 'alphaMode', 'alphaCutoff', 'doubleSided', 'unlit', 'baseColorFactor', 'metallicFactor', 'roughnessFactor',
  'emissiveFactor', 'emissiveStrength', 'normalScale', 'occlusionStrength', 'baseColorTexture', 'normalTexture', 'emissiveTexture',
  'occlusion', 'roughness', 'metallic', 'ormPacked',
];

test('a material without a transform packs as before: the same bytes with or without the extension, no new TOC key', async () => {
  const plain = pack(quadGlb({ material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base } }, normalTexture: { index: t.normal } }) }));
  // The extension present with its default values is no transform.
  const identity = pack(quadGlb({ material: (t) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: t.base, ...tt({}) } }, normalTexture: { index: t.normal, ...tt({ offset: [0, 0], rotation: 0, scale: [1, 1], texCoord: 0 }) },
  }) }));
  assert.deepEqual(identity.bytes, plain.bytes);
  assert.deepEqual(Object.keys(plain.toc.materials[0]), V1_MATERIAL_KEYS);
  assert.deepEqual(counts(plain), { baked: 0, folded: 0, shader: 0, refused: 0 });
  const content = await (await openPack(plain.bytes)).content();
  const m = content.materials[0];
  for (const key of ['uvScaleOffset', 'normalUv', 'ormUv', 'emissiveUv', 'uvBaked']) assert.ok(!(key in m), key);
  assert.deepEqual(content.warnings, []);
  // The error in texels is the figure it always was: the larger uv0 error × the larger texture dimension.
  const mesh = plain.stats.assets[0].meshes[0];
  assert.equal(mesh.uv0ErrorTexels, mesh.errors.uv0 * 256);
});

test('a scale and an offset change nothing in the geometry: the reader hands them to the instance record', async () => {
  const plain = pack(quadGlb({ material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base } }, normalTexture: { index: t.normal } }) }));
  const t3 = { offset: [0.25, 0], scale: [3, 2] };
  const tiled = pack(quadGlb({ material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base, ...tt(t3) } }, normalTexture: { index: t.normal, ...tt(t3) } }) }));
  assert.deepEqual(await sections(tiled, ['vertices', 'indices', 'image']), await sections(plain, ['vertices', 'indices', 'image']));
  assert.deepEqual(tiled.toc.meshes, plain.toc.meshes);
  assert.deepEqual(Object.keys(tiled.toc.materials[0]), V1_MATERIAL_KEYS);
  assert.deepEqual(tiled.toc.materials[0].baseColorTexture?.transform, { offset: [0.25, 0], rotation: 0, scale: [3, 2] });
  assert.deepEqual(tiled.warnings, []);
  assert.deepEqual(counts(tiled), { baked: 0, folded: 1, shader: 0, refused: 0 });

  const content = await (await openPack(tiled.bytes)).content();
  const m = content.materials[0];
  assert.deepEqual(m.uvScaleOffset, [3, 2, 0.25, 0]);
  assert.ok(!('normalUv' in m) && !('uvBaked' in m));
  assert.deepEqual(content.warnings, []);

  // Tiling multiplies the quantisation error the texture sees, per axis: U ×3 on 256 texels, V ×2 on 128.
  const mesh = tiled.stats.assets[0].meshes[0];
  const [eu, ev] = mesh.errors.uv0Axis;
  assert.equal(mesh.uv0ErrorTexels, Math.max(3 * eu * 256, 2 * ev * 128, 3 * eu * 64, 2 * ev * 64));
  assert.ok(mesh.uv0ErrorTexels <= 3 * (1 / UNORM16_MAX / 2 + 1e-7) * 256);
});

test('a mirror without a normal map is a negative scale for the record: the geometry and the TOC stay as they were', async () => {
  const plain = pack(quadGlb({ material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base } }, emissiveTexture: { index: t.emissive } }) }));
  const mirror = { offset: [1, 0], scale: [-1, 1] };
  const r = pack(quadGlb({ material: (t) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: t.base, ...tt(mirror) } }, emissiveTexture: { index: t.emissive, ...tt(mirror) },
  }) }));
  assert.equal(r.toc.materials[0].uvBake, undefined);
  assert.deepEqual(await sections(r, ['vertices', 'indices', 'image']), await sections(plain, ['vertices', 'indices', 'image']));
  assert.deepEqual(counts(r), { baked: 0, folded: 1, shader: 0, refused: 0 });
  assert.deepEqual(r.warnings, []);
  const content = await (await openPack(r.bytes)).content();
  assert.deepEqual(content.materials[0].uvScaleOffset, [-1, 1, 1, 0]);
  assert.ok(!('uvBaked' in content.materials[0]) && !('emissiveUv' in content.materials[0]));
  assert.deepEqual(content.warnings, []);
});

test('the uv0 error through a transform is reported in texels, and a warning names the material when tiling takes it past half a texel', () => {
  // u = 0.1 lies between two steps of the 16-bit grid over [0, 1]: the error is about half a step, 7.6e-6.
  const uv0 = [0, 1, 1, 1, 1, 0, 0.1, 0];
  const tiled = (scale: number[], uv = uv0) => pack(quadGlb({ uv0: uv, material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base, ...tt({ scale }) } } }) }));
  const step = 1 / UNORM16_MAX;
  // ×100 along U on 256 texels: about 0.2 texel. Reported, not warned about.
  let r = tiled([100, 1]);
  const eu = r.stats.assets[0].meshes[0].errors.uv0Axis[0];
  assert.ok(eu > 0.4 * step && eu <= 0.5 * step + 1e-9, String(eu));
  assert.ok(Math.abs(r.stats.assets[0].textureTransforms.worstTexels - 100 * eu * 256) < 1e-9);
  assert.equal(r.stats.assets[0].textureTransforms.worstMaterial, 'placed');
  assert.deepEqual(r.warnings, []);
  // ×1000: about 2 texels, where the vertex lands on another texel.
  r = tiled([1000, 1]);
  assert.ok(r.stats.assets[0].textureTransforms.worstTexels > 1.5);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^quad\.glb: material 'placed': its texture transform puts the uv0 quantisation error at 1\.\d\d texel of its baseColorTexture \(0\.00 without the transform\)/);
  // UVs in metres over a long range already miss by texels; a transform that shrinks them is not to blame.
  r = tiled([0.5, 0.5], [0, 1, 1000, 1, 1000, 0, 0.1, 0]);
  assert.ok(r.stats.assets[0].textureTransforms.worstTexels > 0.5);
  assert.deepEqual(r.warnings, []);
  // --stats says where each placement went and the worst error through one.
  assert.match(formatStats(tiled([100, 1]).stats), /\n {2}texture placement: 1 materials with a scale and offset for the instance record, 0 baked into the UVs, 0 with a texture placed in the shader, 0 not shown as the file asks \(see the warnings\); uv0 error through a transform at most 0\.19\d texel \('placed'\)\n/);
  // No transform: nothing to report.
  r = pack(quadGlb({ uv0, material: (t) => ({ pbrMetallicRoughness: { baseColorTexture: { index: t.base } } }) }));
  assert.equal(r.stats.assets[0].textureTransforms.worstMaterial, '');
  assert.doesNotMatch(formatStats(r.stats), /texture placement/);
});

test('a texture placed differently from the base colour reaches the renderer as a transform of its own', async () => {
  const r = pack(quadGlb({ material: (t) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: t.base }, metallicRoughnessTexture: { index: t.orm, ...tt({ scale: [4, 1] }) } },
    normalTexture: { index: t.normal, ...tt({ scale: [2, 2] }) }, emissiveTexture: { index: t.emissive }, emissiveFactor: [1, 1, 1],
  }) }));
  assert.equal(r.toc.materials[0].uvBake, undefined);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(counts(r), { baked: 0, folded: 0, shader: 1, refused: 0 });
  const content = await (await openPack(r.bytes)).content();
  const m = content.materials[0];
  assert.ok(!('uvScaleOffset' in m) && !('emissiveUv' in m));
  assert.deepEqual(m.normalUv, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(m.ormUv, [4, 0, 0, 1, 0, 0]);
  assert.deepEqual(content.warnings, []);
});

test('a rotation is written into the UVs within the quantisation bound; the scale and offset stay for the record', async () => {
  const t = { offset: [0.1, 0.2], rotation: 0.5, scale: [2, 2] };
  const r = pack(quadGlb({ material: (x) => ({ pbrMetallicRoughness: { baseColorTexture: { index: x.base, ...tt(t) } } }) }));
  const bake = r.toc.materials[0].uvBake;
  assert.ok(bake);
  assert.equal(bake.texCoord, 0);
  const c = Math.cos(0.5), s = Math.sin(0.5);
  for (const [k, want] of [c, s, -s, c].entries()) assert.ok(Math.abs(bake.matrix[k] - want) < 1e-15);
  // The source transform stays in the TOC as the file gave it.
  assert.deepEqual(r.toc.materials[0].baseColorTexture?.transform, { offset: [0.1, 0.2], rotation: 0.5, scale: [2, 2] });
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(counts(r), { baked: 1, folded: 1, shader: 0, refused: 0 });

  // Stored uv0 = matrix · TEXCOORD_0 on the 16-bit grid of its own range.
  const mesh = r.toc.meshes[0];
  const bound = Math.max(mesh.uv0Scale[0], mesh.uv0Scale[1]) / UNORM16_MAX / 2 + 1e-6;
  assert.ok(r.stats.assets[0].meshes[0].errors.uv0 <= bound);
  const content = await (await openPack(r.bytes)).content();
  const m = content.materials[0];
  assert.deepEqual(Array.from(m.uvBaked as number[]), [...bake.matrix, 0]);
  const fold = m.uvScaleOffset as number[];
  for (const [k, want] of [2, 2, 0.1, 0.2].entries()) assert.ok(Math.abs(fold[k] - want) < 1e-12);
  const want = affineOfTransform({ offset: [0.1, 0.2], rotation: 0.5, scale: [2, 2] });
  for (const [k, v] of (await corners(r)).entries()) {
    const u0 = UV0[k * 2], v0 = UV0[k * 2 + 1];
    assert.ok(Math.abs(v.uv0[0] - (c * u0 + s * v0)) <= bound && Math.abs(v.uv0[1] - (-s * u0 + c * v0)) <= bound, `corner ${k}`);
    // What the vertex shader computes from the folded record is the file's transform of the source UV.
    const seen = [v.uv0[0] * fold[0] + fold[2], v.uv0[1] * fold[1] + fold[3]];
    assert.ok(Math.abs(seen[0] - (want[0] * u0 + want[1] * v0 + want[4])) <= 2 * bound);
    assert.ok(Math.abs(seen[1] - (want[2] * u0 + want[3] * v0 + want[5])) <= 2 * bound);
  }
  assert.deepEqual(content.warnings, []);
});

test('baked UVs: tangents the packer generates follow them; the file\'s tangents stay as the file gives them', async () => {
  const mirror = { offset: [1, 0], scale: [-1, 1] };
  const quarter = { rotation: Math.PI / 2 };
  const material = (t: Record<string, unknown>) => (x: { base: number; normal: number }) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: x.base, ...tt(t) } }, normalTexture: { index: x.normal, ...tt(t) },
  });
  const close = (a: number[], b: number[]): boolean => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 2e-3;
  for (const tangents of [false, true]) {
    // As authored: tangent +X (u grows with x), bitangent +Y (v falls with y), handedness +1.
    for (const v of await corners(pack(quadGlb({ tangents, material: material({}) })))) {
      assert.ok(close(v.t, [1, 0, 0]) && v.sign === 1, `plain, source tangents ${tangents}: ${v.t} ${v.sign}`);
    }
    // Mirrored along U: generated from the written UVs, the tangent runs along −X and the handedness flips.
    const m = pack(quadGlb({ tangents, material: material(mirror) }));
    assert.deepEqual(m.toc.materials[0].uvBake, { texCoord: 0, matrix: [-1, 0, 0, 1] });
    for (const v of await corners(m)) {
      const want = tangents ? [1, 0, 0] : [-1, 0, 0];
      assert.ok(close(v.t, want) && v.sign === (tangents ? 1 : -1), `mirror, source tangents ${tangents}: ${v.t} ${v.sign}`);
    }
    // A quarter turn (u' = v): generated, the tangent follows the texture's U along the old V, towards −Y; the handedness stays.
    for (const v of await corners(pack(quadGlb({ tangents, material: material(quarter) })))) {
      const want = tangents ? [1, 0, 0] : [0, -1, 0];
      assert.ok(close(v.t, want) && v.sign === 1, `quarter turn, source tangents ${tangents}: ${v.t} ${v.sign}`);
    }
  }
});

test('a normal map turned against the base colour on a part with the file\'s tangents is named when packing', () => {
  const placed = (normal: Record<string, unknown>) => (x: { base: number; normal: number }) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: x.base } }, normalTexture: { index: x.normal, ...tt(normal) },
  });
  // Turned: the shader turns the vertex tangents with the normal map, which the references do not do to the file's.
  let r = pack(quadGlb({ tangents: true, material: placed({ rotation: 0.5 }) }));
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^quad\.glb: part 'quad' has tangents from the file, and material 'placed' places its normal map turned against its other textures/);
  assert.deepEqual(counts(r), { baked: 0, folded: 0, shader: 1, refused: 0 });
  // Generated tangents: turning them is what the normal map's own UVs ask.
  assert.deepEqual(pack(quadGlb({ material: placed({ rotation: 0.5 }) })).warnings, []);
  // A tiling of its own does not turn the frame, whatever the tangents.
  assert.deepEqual(pack(quadGlb({ tangents: true, material: placed({ scale: [4, 2] }) })).warnings, []);
});

test('TEXCOORD_1 is the material\'s UV set when its textures say so, also through the extension\'s texCoord', async () => {
  for (const info of [{ texCoord: 1 }, { texCoord: 0, ...tt({ texCoord: 1 }) }]) {
    const r = pack(quadGlb({ uv1: true, material: (x) => ({ emissiveTexture: { index: x.emissive, ...info }, emissiveFactor: [1, 1, 1] }) }));
    assert.deepEqual(r.toc.materials[0].uvBake, { texCoord: 1, matrix: [1, 0, 0, 1] });
    assert.deepEqual(r.warnings, []);
    for (const [k, v] of (await corners(r)).entries()) {
      // uv0 now holds TEXCOORD_1; uv1 still does (the lightmap set).
      for (const c of [0, 1]) {
        assert.ok(Math.abs(v.uv0[c] - UV1[k * 2 + c]) < 1e-4, `corner ${k}`);
        assert.ok(Math.abs(v.uv1[c] - UV1[k * 2 + c]) < 1e-4);
      }
    }
    const content = await (await openPack(r.bytes)).content();
    assert.deepEqual(content.warnings, []);
    assert.deepEqual(Array.from(content.materials[0].uvBaked as number[]), [1, 0, 0, 1, 1]);
  }
});

test('what is refused is said when packing and again when loading, with the material\'s name', async () => {
  // The part has no TEXCOORD_1.
  let r = pack(quadGlb({ material: (x) => ({ emissiveTexture: { index: x.emissive, texCoord: 1 }, emissiveFactor: [1, 1, 1] }) }));
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /quad\.glb: part 'quad' has no TEXCOORD_1, which the textures of material 'placed' are placed with/);

  // A pack whose TOC lacks the bake record for a rotation (written by an older packer): reported at load.
  r = pack(quadGlb({ material: (x) => ({ pbrMetallicRoughness: { baseColorTexture: { index: x.base, ...tt({ rotation: 0.5 }) } } }) }));
  const old = JSON.parse(JSON.stringify(r.toc)) as PackToc;
  delete old.materials[0].uvBake;
  const { placeMaterialUv } = await import('../../src/asset/texture-transform.ts');
  assert.match(placeMaterialUv(old.materials[0]).notes[0], /rotates and was not applied when this pack was written/);
});

test('mixed UVs round trip through welding and reordering alongside vertex colors', async () => {
  const tiled = UV1.map(v => v * 4 - 1.5);
  for (const basis of [0, 1]) {
    const r = pack(quadGlb({ uv1: tiled, colors: true, material: (x) => ({
      pbrMetallicRoughness: { baseColorTexture: { index: x.base, texCoord: basis, ...tt({ offset: [0.2, 0.1] }) } },
      emissiveTexture: { index: x.emissive, texCoord: 1 - basis, ...tt({ offset: [0.25, 0.5], scale: [-2, 3] }) },
      emissiveFactor: [1, 1, 1],
    }) }));
    const p = await openPack(r.bytes), content = await p.content();
    const [mesh] = content.meshes, [material] = content.materials;
    assert.ok(mesh.secondaryUv);
    assert.equal(mesh.vertexColors, true);
    assert.equal(r.toc.meshes[0].hasUv1, false);
    assert.deepEqual(content.warnings, []);
    assert.deepEqual(material.secondaryUv, ['emissive']);
    assert.deepEqual(material.uvScaleOffset, [1, 1, 0.2, 0.1]);
    assert.deepEqual(material.emissiveUv, [-2, 0, 0, 3, 0.25, 0.5]);
    const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
    const alt = new DataView(mesh.secondaryUv.buffer, mesh.secondaryUv.byteOffset, mesh.secondaryUv.byteLength);
    const source = basis === 0 ? tiled : UV0;
    for (let i = 0; i < mesh.vertexCount; i++) {
      const x = v.getUint16(i * 24, true) > 0;
      const y = v.getUint16(i * 24 + 2, true) > 0;
      const corner = y ? x ? 2 : 3 : x ? 1 : 0;
      assert.deepEqual([alt.getFloat32(i * 8, true), alt.getFloat32(i * 8 + 4, true)], source.slice(corner * 2, corner * 2 + 2));
    }
    const withoutSection = structuredClone(r.toc);
    delete withoutSection.meshes[0].secondaryUv;
    assert.throws(() => validatePackToc(withoutSection, r.toc.sections[0].offset), /secondaryUv.*required/);
  }
});

test('a later model retains its alternate UV section when the writer moves images after geometry', async () => {
  const ordinary = quadGlb({ material: t => ({ emissiveTexture: { index: t.emissive } }) });
  const mixed = quadGlb({ uv1: true, material: t => ({
    pbrMetallicRoughness: { baseColorTexture: { index: t.base } },
    emissiveTexture: { index: t.emissive, texCoord: 1 },
  }) });
  for (const order of ['priority', 'input'] as const) {
    const result = buildPack([{ file: 'ordinary.glb', bytes: ordinary }, { file: 'mixed.glb', bytes: mixed }], { order, codecs: nodeCodecs });
    const pack = await openPack(result.bytes);
    const mesh = await pack.mesh(1);
    assert.ok(mesh.secondaryUv);
    assert.equal(mesh.secondaryUv.byteLength, mesh.vertexCount * 8);
    assert.match(pack.toc.sections[pack.toc.meshes[1].secondaryUv!].name, /secondary-uv$/);
  }
});

test('older mixed-UV packs still use their primary UV placement and report the downgrade', async () => {
  const r = pack(quadGlb({ uv1: true, material: (x) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: x.base } },
    emissiveTexture: { index: x.emissive, texCoord: 1 },
  }) }));
  const old = structuredClone(r.toc.materials[0]);
  delete old.secondaryUv;
  const { placeMaterialUv } = await import('../../src/asset/texture-transform.ts');
  const uv = placeMaterialUv(old);
  assert.deepEqual(uv.secondary, []);
  assert.match(uv.notes[0], /emissiveTexture uses TEXCOORD_1 but baseColorTexture uses TEXCOORD_0/);
});

test('the TOC validator accepts the bake record and rejects a malformed one', () => {
  const r = pack(quadGlb({ material: (x) => ({ pbrMetallicRoughness: { baseColorTexture: { index: x.base, ...tt({ rotation: 0.5 }) } } }) }));
  const tocEnd = r.toc.sections[0].offset;
  const clone = (): any => JSON.parse(JSON.stringify(r.toc));
  assert.doesNotThrow(() => validatePackToc(clone(), tocEnd));
  let bad = clone();
  bad.materials[0].uvBake.texCoord = 2;
  assert.throws(() => validatePackToc(bad, tocEnd), /uvBake\.texCoord/);
  bad = clone();
  bad.materials[0].uvBake.matrix = [1, 0, 0];
  assert.throws(() => validatePackToc(bad, tocEnd), /uvBake\.matrix/);
  bad = clone();
  bad.materials[0].uvBake = 3;
  assert.throws(() => validatePackToc(bad, tocEnd), /uvBake/);
});
