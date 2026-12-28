// The four UV sets experiment (examples/four-uv-sets-experiment, docs/development/experiments/four-uv-sets.md): the
// offline remap through the real packer and reader, today's refusals it answers, the byte table and the sampler counts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateLayout, currentLayout, type MeshNeeds } from '../../examples/four-uv-sets-experiment/layouts.ts';
import { decomposeAffine, fitAffine, remapUvSets, writeGlb } from '../../examples/four-uv-sets-experiment/remap.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { parseGlb, readFloatAccessor } from '../../src/pack/glb.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { CLEARCOAT_TEXTURES, FRAME_GROUP, MATERIAL_GROUP } from '../../src/render/bindings.ts';
import { fragmentTextures } from '../../src/render/material-options.ts';
import { fitGlMaterials } from '../../src/render/gl/unit-fit.ts';
import { GL_IRRADIANCE_GRID, optionsOf } from '../../src/render/gl/programs.ts';
import { coatCode, materialFeatures } from '../../src/render/materials.ts';
import { COAT } from '../../src/render/coat.ts';
import { forwardFragmentSamplers } from '../../shaders/gl/forward.glsl.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng } from '../pack/fixtures.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const INDICES = [0, 1, 2, 0, 2, 3];
// Four sets no two of which are affine copies: A is the unit square, B to D each move one corner their own way.
const A = [0, 1, 1, 1, 1, 0, 0, 0];
const B = [0, 1, 1, 1, 0.75, 0.25, 0, 0];
const C = [0.5, 0.5, 1, 1, 1, 0, 0, 0];
const D = [0, 1, 1, 0.5, 1, 0, 0.25, 0.25];

/** KHR_texture_transform as its specification writes it: offset + rotation(scale · uv), V growing downwards. */
function transformed(uv: number[], t: { offset?: number[]; rotation?: number; scale?: number[] }): number[] {
  const [ox, oy] = t.offset ?? [0, 0], [sx, sy] = t.scale ?? [1, 1], r = t.rotation ?? 0;
  const out: number[] = [];
  for (let i = 0; i < uv.length; i += 2) {
    const u = uv[i] * sx, v = uv[i + 1] * sy;
    out.push(u * Math.cos(r) + v * Math.sin(r) + ox, -u * Math.sin(r) + v * Math.cos(r) + oy);
  }
  return out;
}

type Info = (set: number, extra?: Record<string, unknown>) => Record<string, unknown>;

function quad(sets: Record<number, number[]>, material: (info: Info) => Record<string, unknown>, edit?: (g: GltfBuilder, prim: any) => void): Uint8Array {
  const g = new GltfBuilder();
  const attributes: Record<string, number> = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3') };
  for (const [set, data] of Object.entries(sets)) attributes[`TEXCOORD_${set}`] = g.accessor(data, 'VEC2');
  let images = 0;
  const info: Info = (set, extra = {}) => ({ index: g.texture(g.image(fakePng(64, 64, ++images), 'image/png', `i${images}`)), ...(set ? { texCoord: set } : {}), ...extra });
  const prim = { attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material: g.material({ name: 'm', ...material(info) }) };
  edit?.(g, prim);
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [prim] }) })]);
  return g.glb();
}

const base = (ref: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ pbrMetallicRoughness: { baseColorTexture: ref }, ...extra });
const pack = (bytes: Uint8Array) => buildPack([{ file: 'q.glb', bytes }], { codecs: nodeCodecs });
const attributesOf = (bytes: Uint8Array): Record<string, number> => parseGlb(bytes, 'q.glb', { allowUnsupported: true }).json.meshes[0].primitives[0].attributes;
const materialOf = (bytes: Uint8Array): any => parseGlb(bytes, 'q.glb', { allowUnsupported: true }).json.materials[0];
function values(bytes: Uint8Array, set: number): number[] {
  const glb = parseGlb(bytes, 'q.glb', { allowUnsupported: true });
  return Array.from(readFloatAccessor(glb, glb.json.meshes[0].primitives[0].attributes[`TEXCOORD_${set}`], 'uv', ['VEC2']).data);
}
const close = (actual: number[], expected: number[], eps: number, what: string): void => {
  assert.equal(actual.length, expected.length, what);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= eps, `${what}[${i}]: ${v} is not ${expected[i]}`));
};

test('a set above 1 is refused today, and after the remap the pack holds its values', async () => {
  const source = quad({ 0: A, 1: B, 2: C }, i => base(i(0), { normalTexture: i(2) }));
  assert.throws(() => pack(source), /normalTexture: uses TEXCOORD_2; packs store uv0 and uv1 only/);
  const { bytes, report } = remapUvSets(source, 'q.glb');
  assert.deepEqual(report.renamed, ["material 'm': TEXCOORD_2 is now TEXCOORD_1"]);
  // Set 1 gave its slot to set 2: it was sampled by nothing, and the report says it left.
  assert.deepEqual(report.dropped, ['meshes[0].primitives[0]: TEXCOORD_1, which no texture samples']);
  close(values(bytes, 1), C, 0, 'TEXCOORD_1');
  const opened = await openPack(pack(bytes).bytes);
  const content = await opened.content();
  assert.deepEqual(content.materials[0].secondaryUv, ['normal']);
  const stream = content.meshes[0].secondaryUv!;
  assert.equal(stream.byteLength, 4 * 8);
  const got = Array.from(new Float32Array(stream.slice().buffer));
  // The packer reorders vertices; compare them as a set of points.
  const points = (uv: number[]): string[] => [0, 2, 4, 6].map(i => `${uv[i]},${uv[i + 1]}`).sort();
  assert.deepEqual(points(got), points(C));
});

test('what the packer and the reader do today with further UV sets, colours and samplers', async () => {
  const load = async (bytes: Uint8Array) => {
    const built = pack(bytes), opened = await openPack(built.bytes), content = await opened.content();
    return { built, content, mesh: content.meshes[0], packed: built.warnings.join('\n'), loaded: content.warnings.join('\n') };
  };
  const colours = (g: GltfBuilder, prim: any): void => { prim.attributes.COLOR_0 = g.accessor([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1], 'VEC4'); };

  const unused = await load(quad({ 0: A, 1: B, 2: C, 3: D }, i => base(i(0))));
  assert.match(unused.packed, /attribute TEXCOORD_2 is ignored[\s\S]*attribute TEXCOORD_3 is ignored/);

  const second = await load(quad({ 0: A, 1: B }, i => base(i(1), { normalTexture: i(1) })));
  assert.equal(second.mesh.secondaryUv, undefined, 'one sampled set is baked into uv0');
  assert.equal(second.packed, '');

  const mixed = await load(quad({ 0: A, 1: B }, i => base(i(0), { normalTexture: i(1) })));
  assert.equal(mixed.mesh.secondaryUv!.byteLength, 4 * 8);

  const coat = await load(quad({ 0: A, 1: B }, i => base(i(0), { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: i(1) } } })));
  assert.match(coat.loaded, /clearcoatTexture samples the second UV set, which the coat does not read yet; left out/);
  assert.equal(coat.mesh.secondaryUv!.byteLength, 4 * 8);

  const lightmap = await load(quad({ 0: A, 1: B }, i => base(i(0)), colours));
  assert.match(lightmap.packed, /TEXCOORD_1 of 'quad' is not kept as lightmap UV: COLOR_0 takes that slot/);
  assert.equal(lightmap.mesh.vertexColors, true);
  assert.equal(lightmap.mesh.secondaryUv, undefined);

  const both = await load(quad({ 0: A, 1: B }, i => base(i(0), { normalTexture: i(1) }), colours));
  assert.equal(both.mesh.vertexColors, true);
  assert.equal(both.mesh.secondaryUv!.byteLength, 4 * 8);

  const samplers = await load(quad({ 0: A }, i => base(i(0), { normalTexture: i(0) }), (g) => {
    g.json.textures[1].sampler = g.sampler({ wrapS: 33071, wrapT: 33071 });
  }));
  assert.match(samplers.packed, /normalTexture asks for a sampler of its own[^\n]*is sampled like baseColorTexture[^\n]*one sampler serves a material's textures/);
});

test('a file that samples only set 3 lands on set 0, through the transform override too', () => {
  const source = quad({ 0: A, 3: D }, i => base(i(0, { extensions: { KHR_texture_transform: { texCoord: 3, offset: [0.5, 0] } } })));
  assert.throws(() => pack(source), /uses TEXCOORD_3/);
  const { bytes } = remapUvSets(source, 'q.glb');
  const ref = materialOf(bytes).pbrMetallicRoughness.baseColorTexture;
  assert.equal(ref.texCoord, 0);
  assert.deepEqual(ref.extensions.KHR_texture_transform, { offset: [0.5, 0] });
  close(values(bytes, 0), D, 0, 'TEXCOORD_0');
  assert.deepEqual(Object.keys(attributesOf(bytes)).filter(k => k.startsWith('TEX')), ['TEXCOORD_0']);
  pack(bytes);
});

test('a set that is an affine copy becomes a texture transform that samples the same points', () => {
  const t = { offset: [0.25, 0.5], rotation: Math.PI / 2, scale: [2, 3] };
  const copy = transformed(A, t);
  const own = { offset: [0.125, 0], scale: [0.5, 0.5] };
  const source = quad({ 0: A, 1: B, 2: copy }, i => base(i(0), {
    emissiveFactor: [1, 1, 1], emissiveTexture: i(2, { extensions: { KHR_texture_transform: own } }), normalTexture: i(1),
  }));
  assert.throws(() => pack(source), /uses TEXCOORD_2/);
  const { bytes, report } = remapUvSets(source, 'q.glb');
  assert.deepEqual(report.merged, ["material 'm': TEXCOORD_2 is an affine copy of TEXCOORD_0"]);
  assert.deepEqual(report.refused, []);
  const ref = materialOf(bytes).emissiveTexture;
  assert.equal(ref.texCoord, 0);
  // What the file sampled: its own transform of set 2. What it samples now: the new transform of set 0.
  close(transformed(A, ref.extensions.KHR_texture_transform), transformed(copy, own), 1e-5, 'emissive');
  assert.ok(parseGlb(bytes, 'q.glb').json.extensionsUsed.includes('KHR_texture_transform'));
  pack(bytes);
});

test('a duplicate set is merged into the lower one and costs no second stream', async () => {
  const source = quad({ 0: A, 1: A }, i => base(i(0), { normalTexture: i(1) }));
  const before = await (await openPack(pack(source).bytes)).content();
  assert.equal(before.meshes[0].secondaryUv!.byteLength, 32);
  const { bytes, report } = remapUvSets(source, 'q.glb');
  assert.deepEqual(report.merged, ["material 'm': TEXCOORD_1 is a duplicate of TEXCOORD_0"]);
  const after = await (await openPack(pack(bytes).bytes)).content();
  assert.equal(after.meshes[0].secondaryUv, undefined);
  // TEXCOORD_1 stays in the file: a pack keeps it in uv.zw as the lightmap set, which costs nothing.
  close(values(bytes, 1), A, 0, 'TEXCOORD_1');
});

test('what the remap cannot do without changing the picture is left as it was and named', () => {
  const three = quad({ 0: A, 1: B, 2: C }, i => base(i(0), { normalTexture: i(1), emissiveTexture: i(2) }));
  const left = remapUvSets(three, 'q.glb');
  assert.equal(left.bytes, three);
  assert.deepEqual(left.report.refused, ["material 'm': samples 3 different UV sets (0, 1, 2); a pack holds two"]);

  const shear = [0.5, 1, 1.5, 1, 1, 0, 0, 0];
  const sheared = remapUvSets(quad({ 0: A, 1: B, 2: shear }, i => base(i(0), { emissiveTexture: i(2), normalTexture: i(1) })), 'q.glb').report;
  assert.match(sheared.refused[0], /emissiveTexture would need a sheared transform/);

  const turned = transformed(A, { rotation: Math.PI / 2 });
  const normal = remapUvSets(quad({ 0: A, 1: turned }, i => base(i(0), { normalTexture: i(1) })), 'q.glb').report;
  assert.deepEqual(normal.merged, []);
  assert.match(normal.refused[0], /normalTexture would turn or mirror against its tangents/);

  const pointer = '/materials/0/emissiveTexture/extensions/KHR_texture_transform/offset';
  const clip = remapUvSets(quad({ 0: A, 1: transformed(A, { offset: [0.5, 0] }) }, i => base(i(0), { emissiveTexture: i(1) }), g => {
    g.animation({ channels: [{ sampler: 0, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer } } } }], samplers: [] });
  }), 'q.glb').report;
  assert.match(clip.refused[0], /a clip moves its texture transform/);

  const missing = remapUvSets(quad({ 0: A }, i => base(i(2))), 'q.glb').report;
  assert.match(missing.refused[0], /has no TEXCOORD_2, which its material samples/);
});

test('variant materials share one renaming, and morph and Draco attribute maps follow it', () => {
  const source = quad({ 2: C, 3: D }, i => base(i(2)), (g, prim) => {
    const other = g.material({ name: 'other', pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 3 } } });
    prim.extensions = {
      KHR_materials_variants: { mappings: [{ material: other, variants: [0] }] },
      KHR_draco_mesh_compression: { bufferView: 0, attributes: { TEXCOORD_2: 7, TEXCOORD_3: 8 } },
    };
    prim.targets = [{ TEXCOORD_2: prim.attributes.TEXCOORD_2 }];
  });
  const { bytes, report } = remapUvSets(source, 'q.glb');
  assert.deepEqual(report.renamed, ["material 'm', material 'other': TEXCOORD_2 is now TEXCOORD_0", "material 'm', material 'other': TEXCOORD_3 is now TEXCOORD_1"]);
  const json = parseGlb(bytes, 'q.glb', { allowUnsupported: true }).json, prim = json.meshes[0].primitives[0];
  assert.deepEqual(prim.extensions.KHR_draco_mesh_compression.attributes, { TEXCOORD_0: 7, TEXCOORD_1: 8 });
  assert.deepEqual(Object.keys(prim.targets[0]), ['TEXCOORD_0']);
  assert.equal(json.materials[1].pbrMetallicRoughness.baseColorTexture.texCoord, 1);
});

test('affine fit, decomposition and the GLB writer', () => {
  assert.equal(fitAffine([{ from: A, to: B }], 1 / 65536), null);
  assert.equal(fitAffine([{ from: [0, 0, 1, 1, 2, 2], to: [0, 0, 1, 1, 2, 2] }], 1e-6), null, 'collinear UVs fix no map');
  assert.equal(decomposeAffine([1, 0.5, 0, 1, 0, 0]), null);
  assert.equal(decomposeAffine([0, 0, 0, 0, 0, 0]), null);
  const glb = writeGlb({ asset: { version: '2.0' } }, null);
  assert.equal(glb.length % 4, 0);
  assert.deepEqual(parseGlb(glb, 'empty.glb').json.asset, { version: '2.0' });
});

test('bytes per vertex', () => {
  const need = (extraSets: number, color: boolean, lightmap: boolean, lightmapIsASet: boolean): MeshNeeds => ({ extraSets, color, lightmap, lightmapIsASet });
  const rows: [string, MeshNeeds, boolean, number | null, number, number][] = [
    // needs, material mixes sets, bytes today, bytes in a candidate (both), of them in the second buffer
    ['two sets', need(1, false, false, false), false, 24, 24, 0],
    ['two sets, both sampled', need(1, false, false, false), true, 32, 24, 0],
    ['colour, two sampled sets', need(1, true, false, false), true, 32, 28, 4],
    ['two sets one a lightmap, colour', need(1, true, true, true), false, null, 28, 4],
    ['two sets, colour, lightmap', need(1, true, true, false), false, null, 32, 8],
    ['four sets one a lightmap, colour', need(3, true, true, true), false, null, 36, 12],
    ['four sets, colour, lightmap', need(3, true, true, false), false, null, 40, 16],
  ];
  for (const [name, needs, mixes, today, candidate, extra] of rows) {
    const now = currentLayout(needs, mixes);
    assert.equal(now === null ? null : now.main + now.extra, today, name);
    const split = candidateLayout('extra-stream', needs), one = candidateLayout('one-stream', needs);
    assert.deepEqual([split.main, split.extra, one.main, one.extra], [24, extra, candidate, 0], name);
    assert.equal(split.attributes, one.attributes, name);
  }
  assert.equal(candidateLayout('one-stream', { ...need(3, true, true, false), skinned: true }).main, 48);
});

test('sampler counts of the worst lit material, and what a small WebGL 2 context gives up', () => {
  coatCode.m = COAT;
  const desc = { colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3, emissive: [1, 1, 1] as [number, number, number], clearcoat: { strength: 1, strengthTexture: 4, roughnessTexture: 5, normalTexture: 6 } };
  const word = materialFeatures(resolveMaterial(desc, 0));
  // 4 maps + 3 coat maps + material table, lights, environment, ambient, lightmaps, shadows; then a BRDF table and the grid.
  assert.equal(forwardFragmentSamplers(optionsOf(word, 0, 0, false, 0)), 13);
  assert.equal(forwardFragmentSamplers(optionsOf(word, 0, 0, true, GL_IRRADIANCE_GRID)), 14, 'the grid is counted apart');
  // WebGPU: textures only, the frame's five, the material's four and the coat's three; lobes would add six.
  assert.equal(fragmentTextures(FRAME_GROUP) + fragmentTextures(MATERIAL_GROUP) + fragmentTextures(CLEARCOAT_TEXTURES), 12);

  const given = (fragment: number): string => {
    const reports: string[] = [];
    fitGlMaterials({ fragment, vertex: 16, combined: 32, tight: true, uniformBlock: 16384 } as never, { onError: m => { reports.push(m); } }, 'test', [resolveMaterial(desc, 0)], 0, 7,
      { fog: null, glassFallback: false, custom: true, mode: 0 });
    return reports[0]?.replace(/^.*draws material 0 \(material0\) /, '') ?? '';
  };
  assert.equal(given(16), '');
  assert.equal(given(13), 'without clearcoat.normalTexture');
  assert.equal(given(8), 'without clearcoat.normalTexture, clearcoat.roughnessTexture, clearcoat, normalTexture, ormTexture, emissiveTexture and its emission');
});
