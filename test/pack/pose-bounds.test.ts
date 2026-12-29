// Bounds of skinned meshes that hold while clips play. The packer measures
// every clip pose and writes the box into the mesh's bounds; the reader hands
// it to the renderer, which culls with the sphere around it. The tests go the
// whole way: generated GLB → pack → reader → the renderer's own mesh tables
// and cull loops (camera and shadow views) on a fake device, and they skin
// every vertex through src/anim at times the packer did not sample.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { computeModel, writeSkin } from '../../src/anim/skinning.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { D_INSTANCE_COUNT } from '../../src/render/draw-list.ts';
import { markDirty, prepareDynamic, spawnDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { writeLight } from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';
import type { MaterialSet } from '../../src/render/materials.ts';
import { createMeshArena } from '../../src/render/meshes-webgpu.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import { TIERS } from '../../src/render/quality.ts';
import * as shadowFrame from '../../src/render/shadow-pass.ts';
import { bindShadowScene, prepareShadows } from '../../src/render/shadow-pass.ts';
import { createShadowSystem } from '../../src/render/shadow-maps.ts';
import type { ShadowPipelines } from '../../src/render/shadow-pipelines.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { BuildOptions, PackResult } from '../../src/pack/build.ts';
import { parseGlb, readNodes } from '../../src/pack/glb.ts';
import { poseBounds } from '../../src/pack/pose-bounds.ts';
import { buildClips, buildSkeleton } from '../../src/pack/skin.ts';
import { formatStats } from '../../src/pack/report.ts';
import { countingDevice } from '../render/fakes.ts';
import { GltfBuilder, mulberry32, tetra } from './fixtures.ts';

const S = Math.SQRT1_2;

/** The fake device of the render tests, with buffers that can be created with their data (createMeshArena does). */
function fakeDevice(): GPUDevice {
  const { device } = countingDevice();
  const plain = (device as unknown as { createBuffer(d: { size: number }): object }).createBuffer;
  (device as unknown as { createBuffer: unknown }).createBuffer = (d: { size: number }) => ({ ...plain(d), getMappedRange: () => new ArrayBuffer(d.size), unmap() {} });
  return device;
}

/** Opaque, single-sided materials: all the cull paths need to know. */
function plainMaterials(count: number): MaterialSet<GPUBuffer, GPUBindGroup> {
  return {
    alphaOf: new Uint8Array(count), doubleSidedOf: new Uint8Array(count), featuresOf: new Uint32Array(count), features2Of: new Uint32Array(count), bindGroupOf: new Uint16Array(count), bindGroups: [{}],
    uvFold: new Uint8Array(count), uv: new Float32Array(count * 4).map((_, i) => (i % 4 < 2 ? 1 : 0)), uvBakeOf: new Uint16Array(count),
    names: Array.from({ length: count }, (_, i) => `m${i}`),
  } as unknown as MaterialSet<GPUBuffer, GPUBindGroup>;
}

/**
 * A crane: a body at the origin and a jib whose pivot is 10 m out. At rest the
 * jib's load hangs back near the body; the clip swings it over the top to
 * 19 m out, far outside anything the rest pose says.
 */
function crane(clip = true): Uint8Array {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3') }, indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }) }] });
  const load = g.node({ name: 'load', mesh, translation: [-9, 0, 0] });
  const jib = g.node({ name: 'jib', children: [load], translation: [10, 0, 0] });
  const body = g.node({ name: 'body', mesh });
  if (clip) {
    // Half a turn about Z in two quarter turns, the keys a third of a second apart (off any pose grid).
    const times = g.accessor([0, 1 / 3, 2 / 3], 'SCALAR', { minMax: true });
    const turns = g.accessor([0, 0, 0, 1, 0, 0, -S, S, 0, 0, -1, 0], 'VEC4');
    g.animation({ name: 'swing', samplers: [{ input: times, output: turns }], channels: [{ sampler: 0, target: { node: jib, path: 'rotation' } }] });
  }
  g.scene([body, jib]);
  return g.glb();
}

/**
 * A skinned strip along X bent by a child joint: vertices between the two
 * joints carry both, so the bound must hold for blended influences too. The
 * clip turns and lifts the outer joint and moves the root.
 */
function bentStrip(clip: 'bend' | 'turn' | 'slide' | null = 'bend'): Uint8Array {
  const g = new GltfBuilder();
  const positions: number[] = [], normals: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  const segments = 8;
  for (let i = 0; i <= segments; i++) {
    const x = (i / segments) * 4, w = Math.min(1, Math.max(0, (x - 1) / 2)); // root up to x = 1, outer joint from x = 3
    for (const z of [-0.5, 0.5]) {
      positions.push(x, 0, z);
      normals.push(0, 1, 0);
      joints.push(0, 1, 0, 0);
      weights.push(1 - w, w, 0, 0);
    }
    if (i < segments) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  }
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(positions, 'VEC3'), NORMAL: g.accessor(normals, 'VEC3'), JOINTS_0: g.accessor(joints, 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor(weights, 'VEC4') },
      indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
    }],
  });
  const outer = g.node({ name: 'outer', translation: [2, 0, 0] });
  const root = g.node({ name: 'root', children: [outer] });
  const inverseBind = g.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1], 'MAT4');
  const strip = g.node({ name: 'strip', mesh, skin: g.skin({ name: 'rig', joints: [root, outer], inverseBindMatrices: inverseBind }) });
  if (clip === 'slide') {
    // The root slides 100 m along X and the outer joint slides back as far, so it stays where it was.
    const times = g.accessor([0, 1], 'SCALAR', { minMax: true });
    g.animation({
      name: 'slide',
      samplers: [{ input: times, output: g.accessor([0, 0, 0, 100, 0, 0], 'VEC3') }, { input: times, output: g.accessor([2, 0, 0, -98, 0, 0], 'VEC3') }],
      channels: [{ sampler: 0, target: { node: root, path: 'translation' } }, { sampler: 1, target: { node: outer, path: 'translation' } }],
    });
  }
  if (clip === 'bend' || clip === 'turn') {
    const times = g.accessor([0, 0.7, 1.9], 'SCALAR', { minMax: true });
    const turn = g.accessor([0, 0, 0, 1, 0, 0, S, S, S, 0, 0, S], 'VEC4');
    const lift = g.accessor([2, 0, 0, 2, 3, 0, 2, 3, 5], 'VEC3');
    const walk = g.accessor([0, 0, 0, 0, 0, -2, -6, 0, -2], 'VEC3');
    // 'turn' is the outer joint alone; 'bend' also moves the root in steps.
    const channels = [{ sampler: 0, target: { node: outer, path: 'rotation' } }, { sampler: 1, target: { node: outer, path: 'translation' } }];
    if (clip === 'bend') channels.push({ sampler: 2, target: { node: root, path: 'translation' } });
    g.animation({
      name: clip,
      samplers: [{ input: times, output: turn }, { input: times, output: lift }, { input: times, output: walk, interpolation: 'STEP' }],
      channels,
    });
  }
  g.scene([root, strip]);
  return g.glb();
}

interface Loaded {
  result: PackResult;
  meshes: MeshDesc[];
  arena: MeshArena<GPUBuffer>;
  materials: MaterialSet<GPUBuffer, GPUBindGroup>;
}

async function load(bytes: Uint8Array, options?: BuildOptions): Promise<Loaded> {
  const result = buildPack([{ file: 'model.glb', bytes }], { ...options, codecs: nodeCodecs });
  const content = await (await openPack(result.bytes)).content();
  const materials = plainMaterials(content.materials.length);
  return { result, meshes: content.meshes, arena: createMeshArena(fakeDevice(), createMemory(), content.meshes, content.materials.length), materials };
}

/**
 * Skins every vertex of the pack's first mesh through src/anim at the given
 * time of each clip (and in the bind and rest poses) and returns how far any
 * of them is outside the mesh's bounds and outside the cull sphere (≤ 0: inside).
 */
async function excess(l: Loaded, timesPerClip: number): Promise<{ box: number; sphere: number; reach: number }> {
  const pack = await openPack(l.result.bytes);
  const toc = pack.toc.meshes[0], m = l.meshes[0];
  const skel = createSkeleton(await pack.skeleton(toc.skeleton));
  const v = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const n = skel.jointCount, pose = createPose(n), model = new Float64Array(n * 12), matrices = new Float32Array(n * 12);
  let box = -Infinity, sphere = -Infinity, reach = 0;
  const measure = (): void => {
    for (let i = 0; i < m.vertexCount; i++) {
      const p = [0, 0, 0], x = v.positions[i * 3], y = v.positions[i * 3 + 1], z = v.positions[i * 3 + 2];
      for (let k = 0; k < 4; k++) {
        const w = (v.weights as Float32Array)[i * 4 + k], o = (v.joints as Uint8Array)[i * 4 + k] * 12;
        for (let c = 0; c < 3; c++) p[c] += w * (matrices[o + c * 4] * x + matrices[o + c * 4 + 1] * y + matrices[o + c * 4 + 2] * z + matrices[o + c * 4 + 3]);
      }
      for (let c = 0; c < 3; c++) box = Math.max(box, toc.boundsMin[c] - p[c], p[c] - toc.boundsMax[c]);
      sphere = Math.max(sphere, Math.hypot(p[0], p[1], p[2]) - l.arena.cullRadius[0]);
      reach = Math.max(reach, Math.hypot(p[0], p[1], p[2]));
    }
  };
  // Bind pose: identity matrices, as an instance without an animation graph is drawn.
  for (let j = 0; j < n; j++) matrices[j * 12] = matrices[j * 12 + 5] = matrices[j * 12 + 10] = 1;
  measure();
  const skin = (): void => {
    computeModel(skel, pose, model);
    writeSkin(skel, model, matrices, 0);
    measure();
  };
  restPose(pose, skel);
  skin();
  const random = mulberry32(11);
  for (const ci of pack.toc.models[0].clips) {
    const clip = createClip(skel, await pack.clip(ci));
    const cursors = createCursors(clip);
    // Times drawn at random: none of them is a key or lies on the packer's pose grid.
    for (let k = 0; k < timesPerClip; k++) {
      sampleClip(clip, cursors, random() * clip.duration, pose, null);
      skin();
    }
  }
  return { box, sphere, reach };
}

test('the bounds of a skinned mesh hold every vertex at every time of its clips', async () => {
  for (const [name, glb] of [['crane (one joint per vertex)', crane()], ['strip (blended influences)', bentStrip()]] as const) {
    const l = await load(glb);
    const toc = l.result.toc.meshes[0];
    assert.equal(toc.layout, 'skinned', name);
    const e = await excess(l, 3000);
    // Positions and matrices are float32: a few parts in ten million of 20 m.
    assert.ok(e.box <= 1e-5, `${name}: a vertex is ${e.box} outside the mesh bounds`);
    assert.ok(e.sphere <= 1e-5, `${name}: a vertex is ${e.sphere} outside the cull sphere`);
    // And the bounds are not simply huge. A sphere around the origin that holds a box is at most √2 times
    // as far as the box's farthest corner, and the box follows the vertices closely.
    assert.ok(l.arena.cullRadius[0] < e.reach * 1.5, `${name}: cull radius ${l.arena.cullRadius[0]} for a reach of ${e.reach}`);
    // The model's own bounds stay those of the rest pose (a game stands the model on the ground with them).
    const still = buildPack([{ file: 'model.glb', bytes: name.startsWith('crane') ? crane(false) : bentStrip(null) }], { codecs: nodeCodecs });
    assert.deepEqual([l.result.toc.models[0].boundsMin, l.result.toc.models[0].boundsMax], [still.toc.models[0].boundsMin, still.toc.models[0].boundsMax], name);
  }
});

test('the crane: the bind pose says 4 m, the swing reaches 19 m, and the pack says so', async () => {
  const l = await load(crane());
  const toc = l.result.toc.meshes[0];
  // At rest everything is within x ≤ 2: the body at the origin, the load at x = 1 … 2.
  assert.ok(toc.positionOffset[0] + toc.positionScale[0] <= 2.001);
  // The load's corner farthest from the pivot is (−9, 2) from it. Swung over the top it passes straight
  // above the pivot and then straight out, and ends with its top edge 2 m below the pivot's height.
  const far = Math.hypot(9, 2);
  assert.ok(Math.abs(toc.boundsMax[0] - (10 + far)) < 0.01, `x reaches ${toc.boundsMax[0]}, expected ${10 + far}`);
  assert.ok(Math.abs(toc.boundsMax[1] - far) < 0.01, `y reaches ${toc.boundsMax[1]}, expected ${far}`);
  assert.ok(Math.abs(toc.boundsMin[1] + 2) < 0.01, `y goes down to ${toc.boundsMin[1]}, expected −2`);
  // Nothing moves along z; the box there is the mesh's own 0 … 3 and the margin, which is a third of the
  // largest sagitta between two poses: 9.2 m turning 4.5° in a sixtieth of a second bulges 7 mm.
  const margin = l.result.stats.assets[0].meshes[0].poseBounds?.margin as number;
  assert.ok(margin > 0.002 && margin < 0.0025, `margin ${margin}`);
  assert.ok(toc.boundsMin[2] <= 0 && toc.boundsMin[2] >= -margin - 1e-6 && toc.boundsMax[2] >= 3 && toc.boundsMax[2] <= 3 + margin + 1e-6);
  const m = l.meshes[0];
  assert.deepEqual([m.boundsMin, m.boundsMax], [toc.boundsMin, toc.boundsMax]);
  const posed = l.result.stats.assets[0].meshes[0].poseBounds;
  if (!posed) return assert.fail('the mesh has clips, so its statistics carry the pose bounds');
  assert.equal(posed.clips, 1);
  assert.equal(posed.cullRadius.length, 1);
  // What the report states is what the renderer's table holds.
  assert.ok(Math.abs(posed.cullRadius[0].posed - l.arena.cullRadius[0]) < 1e-5);
  assert.ok(posed.cullRadius[0].rest < 4.5 && posed.cullRadius[0].posed > 20);
  assert.match(formatStats(l.result.stats), /bounds over \d+ poses of 1 clips \(margin [^)]+\): cull radius 4\.\d+ → 2\d\.\d+ m/);
});

test('a vertex counts for the joints that move it, not for the joint its empty weight slots name', async () => {
  const l = await load(bentStrip('slide'));
  const toc = l.result.toc.meshes[0];
  assert.ok((await excess(l, 500)).box <= 1e-5);
  // The root moves the vertices up to x = 2.5 (from x = 3 on they follow the outer joint alone, which stays).
  // Their box slid 100 m ends at 102.5. The vertices beyond have empty weight slots that name joint 0,
  // the root; counted for it, the strip's far end at x = 4 would be taken to slide too, to 104.
  assert.ok(toc.boundsMax[0] >= 101 && toc.boundsMax[0] <= 102.5 + 1e-3, `x reaches ${toc.boundsMax[0]}`);
});

test('clips stored in the reduced encoding are measured as the runtime plays them', async () => {
  // The pack command stores sampled clips; the packer's clip builder can also reduce them (skin.ts), and
  // the bounds must then come from the reduced clip, which is what would be played.
  const bytes = bentStrip('turn');
  const glb = parseGlb(bytes, 'model.glb');
  const skeleton = buildSkeleton(glb, 0, readNodes(glb), () => {});
  const sampled = buildClips(glb, [skeleton], () => {});
  const reduced = buildClips(glb, [skeleton], () => {}, { compress: true });
  assert.deepEqual([sampled[0].encoding, reduced[0].encoding], ['sampled-f32', 'reduced-q16']);
  const pack = await openPack(buildPack([{ file: 'model.glb', bytes }], { codecs: nodeCodecs }).bytes);
  const toc = pack.toc.meshes[0];
  const chunk = {
    vertexBytes: await pack.section(toc.vertices), vertexCount: toc.vertexCount, vertexStride: toc.vertexStride,
    ranges: { positionOffset: toc.positionOffset, positionScale: toc.positionScale, uv0Offset: toc.uv0Offset, uv0Scale: toc.uv0Scale },
  };
  const a = poseBounds(skeleton, sampled, [chunk]), b = poseBounds(skeleton, reduced, [chunk]);
  // The sampled clip gives what the pack holds.
  assert.deepEqual([a.bounds[0].min, a.bounds[0].max], [toc.boundsMin, toc.boundsMax]);
  // The reduced clip is the same motion within the compressor's tolerance at the strip's size: a few
  // millimetres at most, and not the very same numbers (it is keyed and quantised differently).
  let apart = 0;
  for (let k = 0; k < 3; k++) apart = Math.max(apart, Math.abs(a.bounds[0].min[k] - b.bounds[0].min[k]), Math.abs(a.bounds[0].max[k] - b.bounds[0].max[k]));
  assert.ok(apart > 0 && apart < 0.02, `the two boxes are ${apart} m apart`);
  assert.ok(b.poses > 100);
});

/** The mesh as the reader gave it before bounds existed: culled by the dequantisation box alone. */
function withoutBounds(m: MeshDesc): MeshDesc {
  const { boundsMin: _min, boundsMax: _max, ...rest } = m;
  return rest;
}

test('an instance stays in the camera cull and in a shadow view while only its swung part is there', async () => {
  const l = await load(crane());
  const device = fakeDevice();
  const old = createMeshArena(fakeDevice(), createMemory(), l.meshes.map(withoutBounds), 1);
  assert.ok(old.cullRadius[0] < 4.5 && l.arena.cullRadius[0] > 20);

  // The camera looks at where the load ends up (x = 19), from 8 m in front of it; the body is 19 m to the side.
  const camera = createCamera();
  lookAt(camera, 19, 1, 8, 19, 1, 0);
  updateCamera(camera, 16 / 9);
  // A spot light straight above the swung load; its cone does not reach the body.
  const lights = createLightList(device, createMemory(), 2);
  writeLight(lights, 0, { kind: 'spot', position: [19, 12, 0], direction: [0, -1, 0], color: [1, 1, 1], intensity: 50, range: 16, layer: 0, innerAngle: 0.4 * 0.8, outerAngle: 0.4, castShadows: true });

  const drawn = (arena: MeshArena<GPUBuffer>): { camera: number; shadow: number } => {
    const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8);
    const slot = spawnDynamic(set, arena, l.materials, 0);
    set.transforms.set([0, 0, 0, 1, 0, 0, 0, 1], slot * 8);
    markDirty(set, slot);
    const sys = createShadowSystem(device, createMemory(), { viewLayout: {}, depth: [], clear: {} } as unknown as ShadowPipelines, TIERS.high, lights, {} as GPUTextureView, undefined, shadowFrame);
    const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array([-30, -5, -30, 30, 15, 30]), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
    bindShadowScene(sys, world, set, arena, l.materials.bindGroups, {} as GPUBindGroupLayout);
    prepareDynamic(set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
    prepareShadows(sys, lights, camera, new Float32Array(8).fill(1), 0, 1 << 20, new Float32Array(FRAME_FLOATS));
    assert.equal(sys.viewCount, 1);
    const instances = (list: { data: Uint32Array; count: number }): number => (list.count === 0 ? 0 : list.data[D_INSTANCE_COUNT]);
    return { camera: instances(set.list), shadow: instances(sys.lists[0]) };
  };
  // With the bind-pose sphere the instance is culled from both although its load is in front of the camera and under the light.
  assert.deepEqual(drawn(old), { camera: 0, shadow: 0 });
  assert.deepEqual(drawn(l.arena), { camera: 1, shadow: 1 });
});

test('without clips nothing changes: no bounds reach the renderer and the pack keeps its tight bind-pose box', async () => {
  // A skinned mesh without clips, the rigid model packed as static scenery, and a plain static model.
  const cases: [string, Uint8Array, BuildOptions | undefined, string][] = [
    ['skinned, no clip', bentStrip(null), undefined, 'skinned'],
    ['node animation off', crane(), { nodeAnimation: false }, 'static'],
    ['static', crane(false), undefined, 'static'],
  ];
  for (const [name, glb, options, layout] of cases) {
    const l = await load(glb, options);
    const toc = l.result.toc.meshes[0];
    assert.equal(toc.layout, layout, name);
    assert.equal(l.result.stats.assets[0].meshes[0].poseBounds, null, name);
    assert.ok(!('boundsMin' in l.meshes[0]) && !('boundsMax' in l.meshes[0]), name);
    for (let k = 0; k < 3; k++) {
      // Tight: inside the dequantisation box (to a rounding error of the box's own arithmetic).
      assert.ok(toc.boundsMin[k] >= toc.positionOffset[k] - 1e-12 && toc.boundsMax[k] <= toc.positionOffset[k] + toc.positionScale[k] + 1e-12, name);
    }
    const old = createMeshArena(fakeDevice(), createMemory(), l.meshes.map(withoutBounds), l.materials.bindGroupOf.length);
    assert.deepEqual([...l.arena.cullRadius], [...old.cullRadius], name);
    assert.doesNotMatch(formatStats(l.result.stats), /bounds over/, name);
  }
  // The same crane with and without its clip: only the mesh bounds in the TOC differ, not a byte of geometry.
  const moving = buildPack([{ file: 'model.glb', bytes: crane() }], { codecs: nodeCodecs }), still = buildPack([{ file: 'model.glb', bytes: crane() }], { nodeAnimation: false, codecs: nodeCodecs });
  assert.deepEqual(moving.toc.models[0].boundsMin, still.toc.models[0].boundsMin);
  assert.deepEqual(moving.toc.meshes[0].positionScale, still.toc.meshes[0].positionScale);
});

test('a game widens the bounds for motion no clip contains; half a box or an inverted one is refused at load', async () => {
  const l = await load(crane());
  const m = l.meshes[0];
  // An arm driven by IK to reach 30 m in every direction: stated once, before the scene is built.
  const wide: MeshDesc = { ...m, boundsMin: [-30, -30, -30], boundsMax: [30, 30, 30] };
  const arena = createMeshArena(fakeDevice(), createMemory(), [wide], 1);
  assert.ok(Math.abs(arena.cullRadius[0] - 30 * Math.sqrt(3)) < 1e-4);
  // The dequantisation of positions does not move with the bounds.
  assert.deepEqual([...arena.meshInfo], [...l.arena.meshInfo]);
  assert.deepEqual([...arena.aabbs], [...l.arena.aabbs]);
  assert.throws(() => createMeshArena(fakeDevice(), createMemory(), [{ ...withoutBounds(m), boundsMin: [0, 0, 0] }], 1), /boundsMin and boundsMax need 3 numbers each/);
  assert.throws(() => createMeshArena(fakeDevice(), createMemory(), [{ ...m, boundsMin: [5, 0, 0], boundsMax: [1, 1, 1] }], 1), /bounds are not a box \(axis 0: 5 to 1\)/);
});
