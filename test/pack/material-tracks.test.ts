// Material animation through the packer and the reader (ARCHITECTURE §8, Material animation; owner decision 23):
// KHR_animation_pointer channels on texture transforms become material channels of their clips (pack-format
// CLIP_PATH_TEXTURE_*, TocClip.targets), in a clip of their own (skeleton −1) or in the clip of the animation's
// skeleton; the slots they move are never baked; the reader marks them animated (MaterialDesc.animatedUv) and gives the
// clip's targets; createMaterialTracks / sampleMaterialTracks sample them against the file's keys and write them
// through setTextureTransform, which at a key equal to the file's static transform writes what the build wrote.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { CLIP_PATH_TEXTURE_OFFSET, CLIP_PATH_TEXTURE_ROTATION, CLIP_PATH_TEXTURE_SCALE, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { createMaterialTracks, sampleMaterialTracks, type TextureTransformSink } from '../../src/anim/material-tracks.ts';
import { createClip } from '../../src/anim/clip.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import type { TextureSlot } from '../../src/scene-contract/content-types.ts';
import { buildMaterialTables, FEATURE_DISPERSION, setTextureTransform, type MaterialSet } from '../../src/render/materials.ts';
import { MATERIAL_FLOATS, MG_DISPERSION, MG_THICKNESS_LINEAR, MG_TRANSMISSION_OFFSET, MS_FACTOR, REGION_GLASS, REGION_GLASS_PLACEMENT, REGION_SPECULAR } from '../../src/render/material-layout.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { parseTexturePointer } from '../../src/pack/pointer.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';
import '../support/material-options.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
const INDICES = [0, 1, 2, 0, 2, 3];

const ptr = (material: number, slot: string, property: string): Record<string, unknown> =>
  ({ path: 'pointer', extensions: { KHR_animation_pointer: { pointer: `/materials/${material}/${slot}/extensions/KHR_texture_transform/${property}` } } });

/**
 * Two quads. Material 0: base colour turned 0.3 and tiled ×2 (a rotation the packer bakes when nothing moves it),
 * normal map turned 0.5. Material 1: base colour tiled ×3 and shifted, still. Animation 0 moves material 0 only:
 * the base colour's offset (linear, three keys), its scale (step) and the normal map's rotation (cubic spline); it
 * also points at an alpha cutoff and at a material no part draws with. Animation 1 (with `nodeAnimation`)
 * translates quad 1's node and scrolls material 1's base colour: one clip on the node skeleton.
 */
function glb(nodeAnimation = false, flow = true): Uint8Array {
  const g = new GltfBuilder();
  const base = g.texture(g.image(fakePng(32, 32, 1), 'image/png', 'base'));
  const normal = g.texture(g.image(fakePng(32, 32, 2), 'image/png', 'normal'));
  const tt = (offset: number[], rotation: number, scale: number[]) => ({ extensions: { KHR_texture_transform: { offset, rotation, scale } } });
  const m0 = g.material({
    name: 'water', pbrMetallicRoughness: { baseColorTexture: { index: base, ...tt([0, 0], 0.3, [2, 2]) } },
    normalTexture: { index: normal, ...tt([0, 0], 0.5, [1, 1]) },
  });
  const m1 = g.material({ name: 'tiles', pbrMetallicRoughness: { baseColorTexture: { index: base, ...tt([0.25, 0.5], 0, [3, 3]) } } });
  g.material({ name: 'unused', pbrMetallicRoughness: { baseColorTexture: { index: base } } });
  const nodes: number[] = [];
  for (const [i, material] of [m0, m1].entries()) {
    const attributes = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(UV0, 'VEC2') };
    const mesh = g.mesh({ name: `quad${i}`, primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
    nodes.push(g.node({ name: `quad${i}`, mesh, translation: [i * 2, 0, 0] }));
  }
  const t3 = g.accessor([0, 1, 2], 'SCALAR', { minMax: true });
  const t2 = g.accessor([0, 2], 'SCALAR', { minMax: true });
  if (flow) g.animation({
    name: 'flow',
    samplers: [
      { input: t3, output: g.accessor([0, 0, 0.5, 0.25, 1, 0.5], 'VEC2'), interpolation: 'LINEAR' },
      { input: t3, output: g.accessor([2, 2, 4, 1, 2, 2], 'VEC2'), interpolation: 'STEP' },
      // Cubic spline: per key in-tangent, value, out-tangent.
      { input: t2, output: g.accessor([0, 0.5, 1, -0.5, 1.5, 0], 'SCALAR'), interpolation: 'CUBICSPLINE' },
      { input: t3, output: g.accessor([1, 1, 1, 0, 0, 0, 1, 1, 1], 'VEC3'), interpolation: 'LINEAR' },
      { input: t3, output: g.accessor([0, 0, 1, 1, 0, 0], 'VEC2'), interpolation: 'LINEAR' },
    ],
    channels: [
      { sampler: 0, target: ptr(0, 'pbrMetallicRoughness/baseColorTexture', 'offset') },
      { sampler: 1, target: ptr(0, 'pbrMetallicRoughness/baseColorTexture', 'scale') },
      { sampler: 2, target: ptr(0, 'normalTexture', 'rotation') },
      { sampler: 3, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer: '/materials/0/alphaCutoff' } } } },
      { sampler: 4, target: ptr(2, 'pbrMetallicRoughness/baseColorTexture', 'offset') },
    ],
  });
  if (nodeAnimation) {
    g.animation({
      name: 'slide',
      samplers: [
        { input: t3, output: g.accessor([2, 0, 0, 3, 0, 0, 2, 0, 0], 'VEC3'), interpolation: 'LINEAR' },
        { input: t3, output: g.accessor([0.25, 0.5, 0.75, 0.5, 1.25, 0.5], 'VEC2'), interpolation: 'LINEAR' },
      ],
      channels: [
        { sampler: 0, target: { node: nodes[1], path: 'translation' } },
        { sampler: 1, target: ptr(1, 'pbrMetallicRoughness/baseColorTexture', 'offset') },
      ],
    });
  }
  g.json.extensionsUsed = ['KHR_texture_transform', 'KHR_animation_pointer'];
  g.scene(nodes);
  return g.glb();
}

function targets(write: (index: number, slot: TextureSlot, ou: number, ov: number, r: number, su: number, sv: number) => void): TextureTransformSink['materials'] {
  return Array.from({ length: 64 }, (_, i) => ({
    setTextureTransform(slot: TextureSlot, ou: number, ov: number, r: number, su: number, sv: number) { write(i, slot, ou, ov, r, su, sv); },
  }));
}

/** A sink that records what sampleMaterialTracks writes. */
function recorder(): TextureTransformSink & { calls: [number, TextureSlot, number[]][] } {
  const calls: [number, TextureSlot, number[]][] = [];
  return { calls, materials: targets((m, s, ou, ov, r, su, sv) => { calls.push([m, s, [ou, ov, r, su, sv]]); }) };
}
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number, label: string): void => {
  assert.equal(a.length, b.length, label);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `${label}: [${Array.from(a)}] vs [${Array.from(b)}]`);
};

test('pointers: the texture transforms of the pack\'s slots, and nothing else', () => {
  assert.deepEqual(parseTexturePointer('/materials/3/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/offset'),
    { material: 3, slot: 'baseColor', path: CLIP_PATH_TEXTURE_OFFSET });
  assert.deepEqual(parseTexturePointer('/materials/0/normalTexture/extensions/KHR_texture_transform/rotation'), { material: 0, slot: 'normal', path: CLIP_PATH_TEXTURE_ROTATION });
  assert.deepEqual(parseTexturePointer('/materials/1/pbrMetallicRoughness/metallicRoughnessTexture/extensions/KHR_texture_transform/scale'),
    { material: 1, slot: 'orm', path: CLIP_PATH_TEXTURE_SCALE });
  assert.deepEqual(parseTexturePointer('/materials/2/extensions/KHR_materials_specular/specularColorTexture/extensions/KHR_texture_transform/offset'),
    { material: 2, slot: 'specularColor', path: CLIP_PATH_TEXTURE_OFFSET });
  for (const p of ['/materials/0/emissiveFactor', '/materials/0/occlusionTexture/extensions/KHR_texture_transform/offset',
    '/materials/0/normalTexture/extensions/KHR_texture_transform/texCoord', '/nodes/0/translation', '/materials/x/normalTexture/extensions/KHR_texture_transform/offset']) {
    assert.equal(parseTexturePointer(p), null, p);
  }
});

test('the packer: a clip of its own for material channels (skeleton −1), targets, no bake of a moved slot; other pointers named', () => {
  const r = buildPack([{ file: 'pond.glb', bytes: glb() }], { codecs: nodeCodecs });
  const toc = r.toc;
  assert.equal(toc.clips.length, 1);
  const c = toc.clips[0];
  assert.equal(c.skeleton, -1);
  assert.equal(c.encoding, 'sampled-f32');
  assert.equal(c.channelCount, 3);
  const model = toc.models[0];
  const water = model.materials.findIndex((pm) => toc.materials[pm].name === 'water');
  assert.deepEqual(c.targets, [{ material: water, slot: 'baseColor' }, { material: water, slot: 'normal' }]);
  assert.equal(toc.materials[model.materials[water]].uvBake, undefined, 'its rotation is not baked: a track moves it');
  const tiles = toc.materials.find((m) => m.name === 'tiles')!;
  assert.equal(tiles.uvBake, undefined, 'a scale and an offset are never baked anyway');
  assert.ok(r.warnings.some((w) => /animates \/materials\/0\/alphaCutoff, which the pack does not animate/.test(w)), r.warnings.join('\n'));
  assert.ok(r.warnings.some((w) => /texture transform of material 2, which no part of the model is drawn with/.test(w)), r.warnings.join('\n'));
  // Without the tracks the same rotation is baked, as before, and the clip and its targets are gone.
  const still = buildPack([{ file: 'pond.glb', bytes: glb(false, false) }], { codecs: nodeCodecs }).toc;
  assert.deepEqual(still.materials.find((m) => m.name === 'water')!.uvBake?.texCoord, 0);
  assert.equal(still.clips.length, 0);
  assert.ok(!JSON.stringify(still).includes('targets'));
});

// First of the tests that sample, so its call into the sink has seen one kind of sink only, as a game's has.
test('no allocation: sampling into a scene\'s materials every frame', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const pack = await openPack(buildPack([{ file: 'pond.glb', bytes: glb() }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const entry = content.models.get('pond')!;
  const t = buildMaterialTables(content.materials, content.textures.length);
  const set = { ...t, count: content.materials.length, dirtyFirst: 0, dirtyEnd: 0 } as unknown as MaterialSet;
  // What Material.setTextureTransform does: setTextureTransform hands its numbers on through an array, so once V8 inlines
  // the small calls no number is boxed on the way.
  const sink: TextureTransformSink = { materials: targets((m, s, ou, ov, r, su, sv) => setTextureTransform(set, m, s, ou, ov, r, su, sv)) };
  const tracks = createMaterialTracks(await pack.clip(entry.clips[0]), entry.materials);
  const times: number[] = [{} as unknown as number];
  times.length = 0;
  for (let k = 0; k < 64; k++) times.push(k / 32);
  for (let f = 0; f < 200000; f++) sampleMaterialTracks(tracks, times[f & 63], sink);
  // Optimised code that arrives late on a loaded machine spoils the window it arrives in; a real allocation grows
  // every window, so the smallest of up to eight is held to the bound. A window here takes about a millisecond, so a
  // retry first waits for the compiler thread.
  let best = Infinity;
  for (let round = 0; round < 8 && best >= 32 * 1024; round++) {
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, 200));
    gc();
    const heap = process.memoryUsage().heapUsed;
    for (let f = 0; f < 20000; f++) sampleMaterialTracks(tracks, times[f & 63], sink);
    best = Math.min(best, process.memoryUsage().heapUsed - heap);
  }
  assert.ok(best < 32 * 1024, `the heap grew ${best} B over 20 000 samples (the best window)`);
});

test('round trip: the reader marks the moved slots, and the tracks sample the file\'s keys', async () => {
  const pack = await openPack(buildPack([{ file: 'pond.glb', bytes: glb() }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const entry = content.models.get('pond')!;
  const water = content.materials.findIndex((m) => m.name === 'water');
  const tiles = content.materials.findIndex((m) => m.name === 'tiles');
  const w = content.materials[water];
  assert.deepEqual([...w.animatedUv!].sort(), ['color', 'normal']);
  assert.equal(w.uvScaleOffset, undefined, 'nothing folded: its first textured slot is animated');
  near(w.colorUv!, affineOfTransform({ offset: [0, 0], rotation: 0.3, scale: [2, 2] }), 0, 'colorUv: the file\'s static transform');
  near(w.normalUv!, affineOfTransform({ offset: [0, 0], rotation: 0.5, scale: [1, 1] }), 0, 'normalUv from the mesh UVs');
  assert.equal(content.materials[tiles].animatedUv, undefined);
  assert.equal(entry.materials.length, 2);
  const clip = await pack.clip(entry.clips[0]);
  assert.deepEqual(clip.targets, [
    { material: entry.materials.indexOf(water) >= 0 ? clip.targets![0].material : -1, slot: 'color', rest: [0, 0, 0.3, 2, 2] },
    { material: clip.targets![1].material, slot: 'normal', rest: [0, 0, 0.5, 1, 1] },
  ]);
  assert.equal(entry.materials[clip.targets![0].material], water);
  const tracks = createMaterialTracks(clip, entry.materials);
  const sink = recorder();
  const at = (t: number): Map<TextureSlot, number[]> => {
    sink.calls.length = 0;
    sampleMaterialTracks(tracks, t, sink);
    assert.ok(sink.calls.every((c) => c[0] === water));
    return new Map(sink.calls.map((c) => [c[1], c[2]]));
  };
  // Offset: linear through (0, 0), (0.5, 0.25), (1, 0.5); scale: step 2, 4×1, 2; rotation: Hermite between 0.5 (out 1)
  // and 1.5 (in −0.5) over 2 s; before the first key the first value, after the last the last.
  const hermite = (s: number): number => {
    const dt = 2, p0 = 0.5, m0 = 1, p1 = 1.5, m1 = -0.5;
    return (2 * s ** 3 - 3 * s ** 2 + 1) * p0 + (s ** 3 - 2 * s ** 2 + s) * dt * m0 + (-2 * s ** 3 + 3 * s ** 2) * p1 + (s ** 3 - s ** 2) * dt * m1;
  };
  const cases: [number, number[], number, number[]][] = [
    [-1, [0, 0], 0.5, [2, 2]], [0, [0, 0], 0.5, [2, 2]], [0.5, [0.25, 0.125], hermite(0.25), [2, 2]], [1, [0.5, 0.25], hermite(0.5), [4, 1]],
    [1.5, [0.75, 0.375], hermite(0.75), [4, 1]], [2, [1, 0.5], 1.5, [2, 2]], [3, [1, 0.5], 1.5, [2, 2]],
  ];
  for (const [t, offset, rotation, scale] of cases) {
    const v = at(t);
    near(v.get('color')!, [offset[0], offset[1], 0.3, scale[0], scale[1]], 1e-6, `base colour at ${t}`);
    near(v.get('normal')!, [0, 0, rotation, 1, 1], 1e-6, `normal at ${t}`);
  }
});

test('a constant moment: tracks at the file\'s static transform write, through setTextureTransform, the floats the build wrote', async () => {
  const pack = await openPack(buildPack([{ file: 'pond.glb', bytes: glb() }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const entry = content.models.get('pond')!;
  const t = buildMaterialTables(content.materials, content.textures.length);
  const n = content.materials.length;
  const set = { ...t, count: n, dirtyFirst: 0, dirtyEnd: 0 } as unknown as MaterialSet;
  const built = Array.from(new Uint32Array(set.data.buffer.slice(0)));
  const sink: TextureTransformSink = { materials: targets((m, s, ou, ov, r, su, sv) => setTextureTransform(set, m, s, ou, ov, r, su, sv)) };
  const clip = await pack.clip(entry.clips[0]);
  // At 0 s the offset is the file's (0, 0), the scale its (2, 2) and the normal map's rotation its 0.5.
  sampleMaterialTracks(createMaterialTracks(clip, entry.materials), 0, sink);
  assert.deepEqual(Array.from(new Uint32Array(set.data.buffer)), built);
  assert.ok(set.dirtyEnd <= set.dirtyFirst, 'nothing to upload');
  sampleMaterialTracks(createMaterialTracks(clip, entry.materials), 1, sink);
  assert.ok(set.dirtyEnd > set.dirtyFirst);
});

test('with a skeleton: material channels join the animation\'s clip, which the joint sampler reads as before', async () => {
  const r = buildPack([{ file: 'pond.glb', bytes: glb(true) }], { codecs: nodeCodecs });
  const slide = r.toc.clips.find((c) => c.name === 'slide')!;
  assert.ok(slide.skeleton >= 0);
  assert.equal(slide.encoding, 'sampled-f32');
  const tiles = r.toc.models[0].materials.findIndex((pm) => r.toc.materials[pm].name === 'tiles');
  assert.deepEqual(slide.targets, [{ material: tiles, slot: 'baseColor' }]);
  const pack = await openPack(r.bytes);
  const content = await pack.content();
  const entry = content.models.get('pond')!;
  const data = await pack.clip(r.toc.clips.indexOf(slide));
  assert.ok(data.channelPath.includes(CLIP_PATH_TEXTURE_OFFSET) && data.channelPath.includes(0));
  // The joint clip leaves the material channel out.
  const sk = pack.toc.skeletons[slide.skeleton];
  const skeleton = createSkeleton(await pack.skeleton(slide.skeleton));
  assert.ok(sk && skeleton);
  const joints = createClip(skeleton, data);
  assert.equal(joints.channelCount, 1);
  const sink = recorder();
  sampleMaterialTracks(createMaterialTracks(data, entry.materials), 1.5, sink);
  assert.deepEqual(sink.calls.map((c) => c[0]), [content.materials.findIndex((m) => m.name === 'tiles')]);
  near(sink.calls[0][2], [1, 0.5, 0, 3, 3], 1e-6, 'tiles at 1.5 s');
});

test('glass: a shared image keeps linear data, and each scale variant gets both animated placements', async () => {
  const g = new GltfBuilder();
  const texture = g.texture(g.image(fakePng(32, 32, 3), 'image/png', 'shared'));
  const material = g.material({
    name: 'refractive glass',
    pbrMetallicRoughness: { baseColorTexture: { index: texture } },
    extensions: {
      KHR_materials_ior: { ior: 2 },
      KHR_materials_dispersion: { dispersion: 1.25 },
      KHR_materials_transmission: { transmissionFactor: 0.9, transmissionTexture: { index: texture } },
      KHR_materials_volume: { thicknessFactor: 0.3, thicknessTexture: { index: texture }, attenuationColor: [0.2, 0.7, 1] },
    },
  });
  const attributes = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(UV0, 'VEC2') };
  const mesh = g.mesh({ primitives: [{ attributes, material, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }) }] });
  g.scene([
    g.node({ mesh, scale: [2, 3, 4] }), g.node({ mesh, translation: [5, 0, 0] }),
    g.node({ mesh, translation: [10, 0, 0], scale: [2, 3, 4] }),
  ]);
  const input = g.accessor([0, 1], 'SCALAR', { minMax: true });
  g.animation({
    samplers: [
      { input, output: g.accessor([0, 0, 0.5, 0.25], 'VEC2') },
      { input, output: g.accessor([0, Math.PI / 2], 'SCALAR') },
    ],
    channels: [
      { sampler: 0, target: ptr(material, 'extensions/KHR_materials_transmission/transmissionTexture', 'offset') },
      { sampler: 1, target: ptr(material, 'extensions/KHR_materials_volume/thicknessTexture', 'rotation') },
    ],
  });
  g.json.extensionsRequired = ['KHR_materials_transmission', 'KHR_materials_volume', 'KHR_materials_ior', 'KHR_materials_dispersion', 'KHR_animation_pointer'];
  const r = buildPack([{ file: 'glass.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.equal(r.warnings.length, 0, r.warnings.join('\n'));
  assert.equal(r.toc.materials.length, 2);
  assert.deepEqual(r.toc.materials.map(m => m.glass?.thicknessScale), [[2, 3, 4], undefined]);
  assert.equal(r.toc.materials[0].glass?.attenuationDistance, undefined);
  assert.deepEqual(r.toc.materials.map(m => m.glass?.dispersion), [1.25, 1.25]);
  assert.equal(r.toc.textures[0].colorSpace, 'both');

  const pack = await openPack(r.bytes);
  const c = await pack.content(), entry = c.models.get('glass')!;
  assert.deepEqual(c.textures.map(t => t.colorSpace).sort(), ['linear', 'srgb']);
  assert.ok(c.materials.every(m => m.ior === 2 && m.glass?.dispersion === 1.25 && m.glass?.transmissionTexture === m.glass?.thicknessTexture
    && m.colorTexture !== m.glass?.transmissionTexture));
  assert.deepEqual(c.materials.map(m => m.animatedUv), [['transmission', 'thickness'], ['transmission', 'thickness']]);

  const t = buildMaterialTables(c.materials, c.textures.length), count = c.materials.length;
  const set = { ...t, count, dirtyFirst: 0, dirtyEnd: 0 } as unknown as MaterialSet;
  const tracks = createMaterialTracks(await pack.clip(entry.clips[0]), entry.materials);
  sampleMaterialTracks(tracks, 0.5, { materials: targets((m, slot, x, y, r, u, v) => setTextureTransform(set, m, slot, x, y, r, u, v)) });
  for (let i = 0; i < count; i++) {
    const at = (REGION_GLASS_PLACEMENT * count + i) * MATERIAL_FLOATS;
    near(set.data.subarray(at + MG_TRANSMISSION_OFFSET, at + MG_TRANSMISSION_OFFSET + 2), [0.25, 0.125], 1e-6, 'transmission offset');
    near(set.data.subarray(at + MG_THICKNESS_LINEAR, at + MG_THICKNESS_LINEAR + 4), [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2], 1e-6, 'thickness rotation');
    assert.equal(t.featuresOf[i] & FEATURE_DISPERSION, FEATURE_DISPERSION);
    assert.equal(t.data[(REGION_GLASS * count + i) * MATERIAL_FLOATS + MG_DISPERSION], 1.25);
    const spec = (REGION_SPECULAR * count + i) * MATERIAL_FLOATS + MS_FACTOR;
    near(set.data.subarray(spec, spec + 4), [1 / 9, 1 / 9, 1 / 9, 1], 1e-6, 'IOR 2 normal-incidence reflection');
  }
});

test('dispersion is optional, must be non-negative and applies to transmissive volume', () => {
  function packed(dispersion?: number, volume = true) {
    const g = new GltfBuilder();
    const material = g.material({ extensions: {
      KHR_materials_transmission: { transmissionFactor: 0.9 },
      ...(volume ? { KHR_materials_volume: { thicknessFactor: 0.5 } } : {}),
      ...(dispersion === undefined ? {} : { KHR_materials_dispersion: { dispersion } }),
    } });
    const attributes = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }) };
    const mesh = g.mesh({ primitives: [{ attributes, material, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }) }] });
    g.scene([g.node({ mesh })]);
    return buildPack([{ file: 'volume.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  }
  assert.deepEqual(packed(0).bytes, packed().bytes, 'zero dispersion leaves ordinary packs unchanged');
  assert.throws(() => packed(-1), /dispersion must be non-negative/);
  const noVolume = packed(0.5, false);
  assert.equal(noVolume.toc.materials[0].glass?.dispersion, undefined);
  assert.match(noVolume.warnings[0], /ignores KHR_materials_dispersion without KHR_materials_volume/);
  const malformed = packed(0.5).toc;
  malformed.materials[0].glass!.dispersion = -1;
  assert.throws(() => validatePackToc(malformed, malformed.sections[0].offset), /glass.dispersion/);
});
