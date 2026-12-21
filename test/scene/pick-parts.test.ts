// What a pick names beyond the object: the posed triangles of rigid parts stored as joints (a door on its hinge, a
// clip part way), the block and index of addMany, and the source node and instance of imported
// EXT_mesh_gpu_instancing copies, through the engine on the fake WebGPU of test/render/fakes.ts. Every expected point
// is worked out here from the glTF node transforms, with the point-by-point helpers of test/pack/fixtures.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { buildPack } from '../../src/pack/build.ts';
import { openPack, type PackContent } from '../../src/asset/pack-reader.ts';
import { validateBaseToc } from '../../src/asset/pack-toc-check.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createAnimWorld, loadModelAnimations, nodeJoint, sampleClip, createCursors } from '../../src/anim/index.ts';
import { addMany, createEngine, createMeshHit, type Engine, type MeshDesc, type MeshHit, type Scene, type SceneContent } from '../../src/index.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createMeshPicker } from '../../src/scene/mesh-picking.ts';
import { pickBox } from './pick-box.ts';
import { GltfBuilder, applyPoint, grid, type Trs, type V3 } from '../pack/fixtures.ts';

const EXT = 'EXT_mesh_gpu_instancing';

/** A box from lo to hi as 12 triangles, each face with vertices of its own, counter-clockwise from outside. */
function boxPrimitive(g: GltfBuilder, lo: number[], hi: number[]): Record<string, unknown> {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [0, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3, at = positions.length / 3;
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
        const p = [0, 0, 0];
        p[axis] = side ? hi[axis] : lo[axis];
        p[u] = a ? hi[u] : lo[u];
        p[v] = b ? hi[v] : lo[v];
        positions.push(...p);
        const n = [0, 0, 0];
        n[axis] = side ? 1 : -1;
        normals.push(...n);
        uvs.push(a, b);
      }
      indices.push(...(side ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => at + i));
    }
  }
  return {
    attributes: { POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3'), TEXCOORD_0: g.accessor(uvs, 'VEC2') },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5125 }),
  };
}

type Quat = [number, number, number, number];
const turn = (axis: number, angle: number): Quat => {
  const q: Quat = [0, 0, 0, Math.cos(angle / 2)];
  q[axis] = Math.sin(angle / 2);
  return q;
};
const sub = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** `v` through the chain of transforms, the innermost first. */
const chain = (v: number[], ...trs: Trs[]): number[] => trs.reduce<number[]>((p, t) => applyPoint(t, p), v);

/** What createScene takes of a pack's content, with every mesh pickable. */
const pickable = ({ meshes, materials, textures }: PackContent): SceneContent => ({ meshes: meshes.map((m) => ({ ...m, pick: true })), materials, textures });

/**
 * Checked by the type checker, never run. createScene takes the lists of pack.content(), not the whole record: its
 * `models` is a table of indices, while SceneInput.models holds loaded models.
 */
export async function packContentTypes(engine: Engine, content: PackContent): Promise<void> {
  await engine.createScene(pickable(content));
  // @ts-expect-error PackContent.models is not SceneInput.models
  await engine.createScene(content);
}

/** A ray that meets `point` from 3 units along the unit normal. */
function aim(point: number[], normal: number[]): Float32Array {
  return new Float32Array([0, 1, 2].map((k) => point[k] + 3 * normal[k]).concat([0, 1, 2].map((k) => -normal[k])));
}
const near = (a: ArrayLike<number>, b: ArrayLike<number>, what: string, tolerance = 3e-3): void => {
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= tolerance, `${what}: ${Array.from(a)} is not ${Array.from(b)}`);
};

async function engineWith(
  run: (engine: Awaited<ReturnType<typeof createEngine>>, frame: (scene: Scene) => void) => Promise<void>, backend: 'webgpu' | 'webgl2' = 'webgpu',
): Promise<void> {
  const fake = installFakeWebGpu();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(backend === 'webgl2' ? new FakeCanvas(gl.gl, 640, 360).canvas : fake.canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = engine.createCamera();
    let t = 0;
    await run(engine, (scene) => engine.frame(scene, camera, (t += 16)));
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
}

// ---- rigid parts ----------------------------------------------------------------------------------------------------

const FRAME: Trs = { t: [-1, 0, 2] };
const HINGE: Trs = { t: [0.5, 0, 0] };
const HANDLE: Trs = { t: [0.8, 1, 0.1] };

function doorGlb(): Uint8Array {
  const g = new GltfBuilder();
  const leaf = g.mesh({ name: 'leaf', primitives: [boxPrimitive(g, [0, 0, -0.05], [1, 2, 0.05])] });
  const knob = g.mesh({ name: 'knob', primitives: [boxPrimitive(g, [-0.05, -0.05, 0], [0.25, 0.05, 0.1])] });
  const handle = g.node({ name: 'handle', mesh: knob, translation: HANDLE.t });
  const hinge = g.node({ name: 'hinge', mesh: leaf, translation: HINGE.t, children: [handle] });
  g.scene([g.node({ name: 'frame', translation: FRAME.t, children: [hinge] })]);
  return g.glb();
}

for (const backend of ['webgpu', 'webgl2'] as const) test(`a --node door is picked where it is drawn: at rest, and after its hinge and its handle turn (${backend})`, async () => {
  const bytes = buildPack([{ file: 'door.glb', bytes: doorGlb(), nodes: ['hinge', 'handle'] }], { codecs: nodeCodecs }).bytes;
  const pack = await openPack(bytes);
  const content = await pack.content();
  assert.ok(content.meshes.every((m) => m.layout === 'skinned' && m.instanceSources === undefined));
  const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
  const hinge = nodeJoint(nodes, 'hinge'), handle = nodeJoint(nodes, 'handle');
  await engineWith(async (engine, frame) => {
    const scene = await engine.createScene(pickable(content));
    const anim = createAnimWorld();
    const inst = anim.add(skeleton, { sink: scene });
    const placed: Trs = { t: [3, 1, -2], r: turn(1, 0.7), s: [1.5, 1.5, 1.5] };
    const door = scene.add(0, { position: placed.t, quaternion: placed.r, scale: 1.5, jointOffset: inst.jointOffset });
    const hit = createMeshHit();
    /** The pick of the point `local` of the leaf or the knob, its face turned to +Z of its part. */
    const check = (chainOf: Trs[], local: number[], what: string): void => {
      const want = chain(local, ...chainOf, placed);
      const normal = sub(chain([local[0], local[1], local[2] + 1], ...chainOf, placed), want).map((v) => v / 1.5);
      assert.ok(scene.pick(aim(want, normal), hit), `${what}: missed`);
      assert.ok(hit.object === door, what);
      near(hit.point, want, what);
      near(hit.normal, normal, `${what} normal`);
      assert.deepEqual([hit.sourceNode, hit.sourceInstance, hit.blockIndex, hit.block], [-1, -1, -1, null], what);
    };
    const leafPoint = [0.6, 0.5, 0.05], knobPoint = [0.2, 0.01, 0.1];
    let hingeTurn = 0, handleTurn = 0;
    const hingeChain = (): Trs[] => [{ t: HINGE.t, r: turn(1, hingeTurn) }, FRAME];
    const handleChain = (): Trs[] => [{ t: HANDLE.t, r: turn(2, handleTurn) }, ...hingeChain()];
    anim.update(1 / 60);
    frame(scene);
    check(hingeChain(), leafPoint, 'leaf at rest');
    check(handleChain(), knobPoint, 'knob at rest');
    const rest = chain(leafPoint, ...hingeChain(), placed), restNormal = sub(chain([0.6, 0.5, 1.05], ...hingeChain(), placed), rest);
    for (const [h, k] of [[1.2, 0], [1.2, -0.9], [-2.2, 0.5]]) {
      hingeTurn = h; handleTurn = k;
      inst.input.r.set(turn(1, h), hinge * 4);
      inst.input.r.set(turn(2, k), handle * 4);
      inst.dirty = true;
      anim.update(1 / 60);
      frame(scene);
      check(hingeChain(), leafPoint, `leaf, hinge ${h}`);
      check(handleChain(), knobPoint, `knob, hinge ${h} handle ${k}`);
      // The place where the shut leaf stood is empty once it has swung away.
      assert.equal(scene.pick(aim(rest, restNormal.map((v) => v / 1.5)), hit) && Math.abs(hit.t - 3) < 0.01, false, `hinge ${h}: nothing where the shut door was`);
    }
    // Hidden, then removed, then its slot given to a second door at rest.
    door.visible = false;
    assert.equal(scene.pick(aim(chain(leafPoint, ...hingeChain(), placed), [0, 0, 1]), hit) && hit.object === door, false);
    door.visible = true;
    const slot = door.slot;
    door.remove();
    frame(scene);
    const again = scene.add(0, { position: [20, 0, 0] });
    assert.equal(again.slot, slot);
    const want = chain(leafPoint, HINGE, FRAME, { t: [20, 0, 0] });
    assert.ok(scene.pick(aim(want, [0, 0, 1]), hit));
    assert.ok(hit.object === again);
    near(hit.point, want, 'the reused slot, at rest');
    // Reparented under another instance that stands elsewhere: the part moves with it.
    const parent = scene.add(0, { position: [-30, 0, 0] });
    again.parent = parent;
    again.position.set(1, 0, 4);
    frame(scene);
    const under = chain(leafPoint, HINGE, FRAME, { t: [1, 0, 4] }, { t: [-30, 0, 0] });
    assert.ok(scene.pick(aim(under, [0, 0, 1]), hit));
    assert.ok(hit.object === again);
    near(hit.point, under, 'attached');
  }, backend);
});

test('a rigid clip at 40%: the pick meets the posed triangles', async () => {
  const g = new GltfBuilder();
  const mesh = g.mesh({ name: 'lid', primitives: [boxPrimitive(g, [-1, -0.2, -0.5], [1, 0.2, 0.5])] });
  const lid = g.node({ name: 'lid', mesh, translation: [0, 1, 0] });
  g.scene([lid]);
  g.json.animations = [{
    name: 'open',
    channels: [{ sampler: 0, target: { node: lid, path: 'rotation' } }, { sampler: 1, target: { node: lid, path: 'translation' } }],
    samplers: [
      { input: g.accessor([0, 2], 'SCALAR', { minMax: true }), output: g.accessor([...turn(2, 0), ...turn(2, 2)], 'VEC4') },
      { input: g.accessor([0, 2], 'SCALAR', { minMax: true }), output: g.accessor([0, 1, 0, 4, 3, 0], 'VEC3') },
    ],
  }];
  const pack = await openPack(buildPack([{ file: 'lid.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const { skeleton, clips } = await loadModelAnimations(pack, 'lid');
  await engineWith(async (engine, frame) => {
    const scene = await engine.createScene(pickable(content));
    const anim = createAnimWorld();
    const inst = anim.add(skeleton, { sink: scene });
    scene.add(0, { jointOffset: inst.jointOffset });
    sampleClip(clips[0], createCursors(clips[0]), 0.8, inst.input, null);
    inst.dirty = true;
    anim.update(1 / 60);
    frame(scene);
    // 40% of 2 s: the node is turned 0.8 rad about Z and stands at (0, 1, 0) + 0.4 · ((4, 3, 0) − (0, 1, 0)).
    const posed: Trs = { t: [1.6, 1.8, 0], r: turn(2, 0.8) };
    const hit = createMeshHit();
    for (const [local, direction] of [[[0.7, 0.2, 0.3], [0, 1, 0]], [[-0.9, -0.2, -0.4], [0, -1, 0]], [[1, 0.1, 0.2], [1, 0, 0]]]) {
      const want = chain(local, posed);
      const normal = sub(chain(local.map((v, k) => v + direction[k]), posed), want);
      assert.ok(scene.pick(aim(want, normal), hit), `${local}: missed`);
      near(hit.point, want, `${local}`);
      near(hit.normal, normal, `${local} normal`);
    }
  });
});

const BOX_ANIMATED = new URL('../../bench/.models/BoxAnimated/BoxAnimated.glb', import.meta.url);

test('BoxAnimated at 40% of its first clip: every pick matches its posed triangles', { skip: !existsSync(BOX_ANIMATED) && 'bench/fetch-models.sh' }, async () => {
  const bytes = new Uint8Array(readFileSync(BOX_ANIMATED));
  // The reference, from the file alone: its accessors, and its channels (all LINEAR or STEP) at 40% of the clip.
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
  const bin = 28 + length;
  const read = (index: number): number[][] => {
    const a = json.accessors[index], bv = json.bufferViews[a.bufferView];
    const n = ({ SCALAR: 1, VEC3: 3, VEC4: 4 } as Record<string, number>)[a.type];
    const size = a.componentType === 5126 || a.componentType === 5125 ? 4 : 2;
    const at = bin + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0), stride = bv.byteStride ?? n * size;
    return Array.from({ length: a.count }, (_, i) => Array.from({ length: n }, (_, k) => {
      const o = at + i * stride + k * size;
      return a.componentType === 5126 ? view.getFloat32(o, true) : size === 4 ? view.getUint32(o, true) : view.getUint16(o, true);
    }));
  };
  const clip = json.animations[0];
  const duration = Math.max(...clip.samplers.map((s: any) => read(s.input).at(-1)![0]));
  const time = 0.4 * duration;
  const pose = new Map<number, Trs>();
  json.nodes.forEach((n: any, i: number) => pose.set(i, { t: n.translation, r: n.rotation, s: n.scale }));
  for (const ch of clip.channels) {
    const s = clip.samplers[ch.sampler], times = read(s.input).map((v) => v[0]), values = read(s.output);
    let k = 0;
    while (k < times.length - 2 && times[k + 1] <= time) k++;
    const f = s.interpolation === 'STEP' ? (time >= times[k + 1] ? 1 : 0) : Math.min(1, Math.max(0, (time - times[k]) / (times[k + 1] - times[k])));
    let a = values[k], b = values[k + 1];
    let value: number[];
    if (ch.target.path === 'rotation') {
      let dot = a.reduce((x, v, i) => x + v * b[i], 0);
      if (dot < 0) { b = b.map((v) => -v); dot = -dot; }
      const theta = Math.acos(Math.min(1, dot)), sin = Math.sin(theta);
      value = a.map((v, i) => (sin < 1e-6 ? v + f * (b[i] - v) : (Math.sin((1 - f) * theta) * v + Math.sin(f * theta) * b[i]) / sin));
    } else value = a.map((v, i) => v + f * (b[i] - v));
    pose.get(ch.target.node)![ch.target.path === 'translation' ? 't' : ch.target.path === 'rotation' ? 'r' : 's'] = value;
  }
  const triangles: V3[][] = [];
  const walk = (i: number, above: Trs[]): void => {
    const own = [pose.get(i)!, ...above], n = json.nodes[i];
    for (const p of n.mesh === undefined ? [] : json.meshes[n.mesh].primitives) {
      const positions = read(p.attributes.POSITION), indices = read(p.indices).map((v) => v[0]);
      for (let t = 0; t < indices.length; t += 3) triangles.push([0, 1, 2].map((c) => chain(positions[indices[t + c]], ...own) as V3));
    }
    for (const child of n.children ?? []) walk(child, own);
  };
  for (const root of json.scenes[json.scene ?? 0].nodes) walk(root, []);

  const pack = await openPack(buildPack([{ file: 'BoxAnimated.glb', bytes }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const { skeleton, clips } = await loadModelAnimations(pack, 'BoxAnimated');
  await engineWith(async (engine, frame) => {
    const scene = await engine.createScene(pickable(content));
    const anim = createAnimWorld();
    const inst = anim.add(skeleton, { sink: scene });
    for (let m = 0; m < content.meshes.length; m++) scene.add(m, { jointOffset: inst.jointOffset });
    sampleClip(clips[0], createCursors(clips[0]), time, inst.input, null);
    inst.dirty = true;
    anim.update(1 / 60);
    frame(scene);
    const hit = createMeshHit();
    let compared = 0;
    for (const [k, tri] of triangles.entries()) {
      // Slivers of the rounded edges are passed over: a ray at one may slip past it by the 16-bit grid of the pack.
      const [p, q1, q2] = tri, u = sub(q1, p), v = sub(q2, p);
      const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
      if (area / Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(...sub(q2, q1))) < 0.01) continue;
      const centre = [0, 1, 2].map((c) => tri[0][c] * 0.5 + tri[1][c] * 0.3 + tri[2][c] * 0.2);
      const origin = [4 * Math.cos(k), 3 * Math.sin(k * 2.3) + centre[1], 4 * Math.sin(k)];
      const d = sub(centre, origin), len = Math.hypot(...d);
      const ray = new Float32Array([...origin, ...d.map((v) => v / len)]);
      // The nearest of all the reference triangles along the ray (Möller–Trumbore).
      let best = Infinity;
      for (const [a, b, c] of triangles) {
        const e1 = sub(b, a), e2 = sub(c, a), dir = [ray[3], ray[4], ray[5]];
        const cross = (u: number[], v: number[]): number[] => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const dot = (u: number[], v: number[]): number => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
        const p = cross(dir, e2), det = dot(e1, p);
        if (Math.abs(det) < 1e-12) continue;
        const s = sub(origin, a), u = dot(s, p) / det, q = cross(s, e1), v = dot(dir, q) / det, t = dot(e2, q) / det;
        if (u >= 0 && v >= 0 && u + v <= 1 && t >= 0) best = Math.min(best, t);
      }
      assert.ok(scene.pick(ray, hit), `triangle ${k}: missed`);
      assert.ok(Math.abs(hit.t - best) < 2e-3, `triangle ${k}: t ${hit.t}, the reference ${best}`);
      compared++;
    }
    assert.ok(compared >= 60, `${compared} of ${triangles.length} triangles`);
  });
});

// ---- imported copies ------------------------------------------------------------------------------------------------

/** The centre of copy k of the 5 × 5 × 5 grid of unit cubes, 2 apart. */
const centreOf = (k: number): number[] => [(k % 5) * 2, (Math.floor(k / 5) % 5) * 2, Math.floor(k / 25) * 2];

function copiesGlb(): Uint8Array {
  const g = new GltfBuilder();
  const mesh = g.mesh({ name: 'cube', primitives: [boxPrimitive(g, [-0.5, -0.5, -0.5], [0.5, 0.5, 0.5])] });
  const translation = Array.from({ length: 125 }, (_, k) => centreOf(k)).flat();
  g.scene([g.node({ name: 'empty' }), g.node({ name: 'cubes', mesh, extensions: { [EXT]: { attributes: { TRANSLATION: g.accessor(translation, 'VEC3') } } } })]);
  g.json.extensionsUsed = [EXT];
  return g.glb();
}

/** `mesh` with the triangles inside each source range reversed, and the ranges themselves in reverse order. */
function reordered(mesh: MeshDesc): MeshDesc {
  assert.equal(mesh.indexFormat, 'uint16');
  const src = new Uint16Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 2);
  const out = new Uint16Array(src);
  let at = 0;
  const sources = [...mesh.instanceSources!].reverse().map((r) => {
    for (let t = 0; t < r.indexCount / 3; t++) out.set(src.subarray(r.firstIndex + r.indexCount - 3 - t * 3, r.firstIndex + r.indexCount - t * 3), at + t * 3);
    const moved = { ...r, firstIndex: at };
    at += r.indexCount;
    return moved;
  });
  assert.equal(at, mesh.submeshes[0].indexCount);
  return { ...mesh, indices: new Uint8Array(out.buffer), instanceSources: sources };
}

/** Aims at the +Z face of copy k (the front copies are the ones with no other before them along +Z). */
function pickCopy(scene: Scene, k: number, hit: MeshHit, offset: number[] = [0, 0, 0]): boolean {
  const c = centreOf(k);
  return scene.pick(new Float32Array([c[0] + offset[0] + 0.2, c[1] + offset[1] + 0.1, c[2] + offset[2] + 0.9, 0, 0, -1]), hit);
}

test('imported copies: copy 62 of 125 is index 62, as packed, reordered, attached, hidden and in a reused slot', async () => {
  const content = await (await openPack(buildPack([{ file: 'cubes.glb', bytes: copiesGlb() }], { codecs: nodeCodecs }).bytes)).content();
  assert.equal(content.meshes.length, 1);
  assert.equal(content.meshes[0].instanceSources!.length, 125);
  for (const mesh of [content.meshes[0], reordered(content.meshes[0])]) {
    await engineWith(async (engine, frame) => {
      const scene = await engine.createScene(pickable({ ...content, meshes: [mesh] }));
      const object = scene.add(0);
      const hit = createMeshHit();
      for (const k of [62, 0, 124, 37]) {
        assert.ok(pickCopy(scene, k, hit), `copy ${k}`);
        assert.deepEqual([hit.sourceNode, hit.sourceInstance], [1, k]);
        near(hit.point, [centreOf(k)[0] + 0.2, centreOf(k)[1] + 0.1, centreOf(k)[2] + 0.5], `copy ${k}`);
      }
      const parent = scene.add(0, { position: [100, 0, 0] });
      object.parent = parent;
      object.position.set(0, 50, 0);
      frame(scene);
      assert.ok(pickCopy(scene, 62, hit, [100, 50, 0]));
      assert.ok(hit.object === object);
      assert.equal(hit.sourceInstance, 62);
      object.visible = false;
      assert.equal(pickCopy(scene, 62, hit, [100, 50, 0]), false);
      assert.deepEqual([hit.sourceNode, hit.sourceInstance], [-1, -1]);
      const slot = object.slot;
      object.visible = true;
      object.remove();
      frame(scene);
      const again = scene.add(0, { position: [0, -40, 0] });
      assert.equal(again.slot, slot);
      assert.ok(pickCopy(scene, 62, hit, [0, -40, 0]));
      assert.ok(hit.object === again);
      assert.equal(hit.sourceInstance, 62);
    });
  }
});

const SIMPLE_INSTANCING = new URL('../../bench/.models/SimpleInstancing/SimpleInstancing.glb', import.meta.url);

test('SimpleInstancing: a ray at a face of copy k answers k', { skip: !existsSync(SIMPLE_INSTANCING) && 'bench/fetch-models.sh' }, async () => {
  const bytes = new Uint8Array(readFileSync(SIMPLE_INSTANCING));
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
  const floats = (index: number, n: number, k: number): number[] => {
    const a = json.accessors[index], bv = json.bufferViews[a.bufferView];
    assert.equal(a.componentType, 5126);
    const at = 28 + length + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0) + k * (bv.byteStride ?? n * 4);
    return Array.from({ length: n }, (_, c) => view.getFloat32(at + c * 4, true));
  };
  const node = json.nodes.findIndex((n: any) => n.extensions?.[EXT]);
  const { TRANSLATION, ROTATION, SCALE } = json.nodes[node].extensions[EXT].attributes;
  const content = await (await openPack(buildPack([{ file: 'SimpleInstancing.glb', bytes }], { codecs: nodeCodecs }).bytes)).content();
  await engineWith(async (engine) => {
    const scene = await engine.createScene(pickable(content));
    for (let i = 0; i < content.meshes.length; i++) scene.add(i);
    const hit = createMeshHit();
    assert.equal(json.accessors[TRANSLATION].count, 125);
    for (let k = 0; k < 125; k++) {
      // The centre of the box's +X face (its positions reach the accessor's max), just outside of it.
      const max = json.accessors[json.meshes[json.nodes[node].mesh].primitives[0].attributes.POSITION].max;
      const trs: Trs = { t: floats(TRANSLATION, 3, k), r: floats(ROTATION, 4, k), s: floats(SCALE, 3, k) };
      const want = chain([max[0], max[1] * 0.3, max[2] * 0.2], trs, json.nodes[node]);
      const out = sub(chain([max[0] + 1, max[1] * 0.3, max[2] * 0.2], trs, json.nodes[node]), want);
      const unit = out.map((v) => v / Math.hypot(...out));
      const ray = new Float32Array([...want.map((v, c) => v + unit[c] * 0.01), ...unit.map((v) => -v)]);
      assert.ok(scene.pick(ray, hit), `copy ${k}`);
      assert.deepEqual([hit.sourceNode, hit.sourceInstance], [node, k]);
    }
  });
});

test('a model over 65 535 vertices keeps each mesh\'s own source ranges', async () => {
  // A 48 × 48 grid: 2 401 vertices, 40 copies side by side along x, 96 040 vertices in all.
  const g = new GltfBuilder();
  const m = grid(48);
  const mesh = g.mesh({
    name: 'tile',
    primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(m.normals, 'VEC3') }, indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }) }],
  });
  const translation = Array.from({ length: 40 }, (_, k) => [k * 2, 0, 0]).flat();
  g.scene([g.node({ name: 'tiles', mesh, extensions: { [EXT]: { attributes: { TRANSLATION: g.accessor(translation, 'VEC3') } } } })]);
  g.json.extensionsUsed = [EXT];
  const content = await (await openPack(buildPack([{ file: 'tiles.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes)).content();
  assert.ok(content.meshes.length > 1);
  assert.equal(content.meshes.reduce((n, x) => n + x.instanceSources!.length, 0), 40);
  await engineWith(async (engine) => {
    const scene = await engine.createScene({ ...pickable(content), statics: content.meshes.map((_, i) => ({ mesh: i })) });
    const hit = createMeshHit();
    const meshes = new Set<number>();
    for (let k = 0; k < 40; k++) {
      assert.ok(scene.pick(new Float32Array([k * 2 + 0.1, 3, 0.2, 0, -1, 0]), hit), `tile ${k}`);
      assert.deepEqual([hit.sourceNode, hit.sourceInstance], [0, k]);
      meshes.add(hit.mesh);
    }
    assert.equal(meshes.size, content.meshes.length);
  });
});

test('only models with EXT_mesh_gpu_instancing say sources; other packs keep their parts as before', () => {
  const plain = new GltfBuilder();
  const mesh = plain.mesh({ name: 'b', primitives: [boxPrimitive(plain, [0, 0, 0], [1, 1, 1])] });
  plain.scene([plain.node({ name: 'a', mesh }), plain.node({ name: 'b', mesh, translation: [3, 0, 0] })]);
  for (const input of [{ bytes: plain.glb() }, { bytes: doorGlb() }, { bytes: doorGlb(), nodes: ['hinge'] }]) {
    const { toc } = buildPack([{ file: 'x.glb', ...input }], { codecs: nodeCodecs });
    for (const m of toc.meshes) for (const part of m.parts) assert.deepEqual(Object.keys(part), ['name', 'submesh', 'firstIndex', 'indexCount']);
  }
  const { toc } = buildPack([{ file: 'cubes.glb', bytes: copiesGlb() }], { codecs: nodeCodecs });
  assert.deepEqual(toc.meshes[0].parts.map((p) => [p.node, p.instance]), Array.from({ length: 125 }, (_, k) => [1, k]));
});

test('a part that names a node without an instance is refused', () => {
  const { toc } = buildPack([{ file: 'cubes.glb', bytes: copiesGlb() }], { codecs: nodeCodecs });
  validateBaseToc(structuredClone(toc), 0);
  const bad = structuredClone(toc);
  delete bad.meshes[0].parts[3].instance;
  assert.throws(() => validateBaseToc(bad, 0), /parts\[3\]\.instance/);
});

// ---- addMany --------------------------------------------------------------------------------------------------------

for (const backend of ['webgpu', 'webgl2'] as const) test(`addMany: a pick names the block and the index among its drawn instances (${backend})`, async () => {
  await engineWith(async (engine, frame) => {
    const scene = await engine.createScene({ meshes: [{ ...pickBox('crate'), pick: true }], materials: [{ name: 'm' }] });
    const single = scene.add('crate', { position: [-10, 0, 0] });
    const place = (block: ReturnType<typeof addMany>, z: number): void => {
      for (let i = 0; i < block.capacity; i++) block.transforms.set([i * 4, 0, z, 1, 0, 0, 0, 1], i * 8);
      block.changed();
    };
    const first = addMany(scene, 'crate', 8), second = addMany(scene, 'crate', 5);
    place(first, 0);
    place(second, 10);
    const hit = createMeshHit();
    const at = (x: number, z: number): boolean => scene.pick(new Float32Array([x, 5, z + 0.3, 0, -1, 0]), hit);
    for (const [block, i, z] of [[first, 0, 0], [first, 7, 0], [second, 0, 10], [second, 4, 10], [first, 3, 0]] as const) {
      assert.ok(at(i * 4, z));
      assert.ok(hit.block === block);
      assert.equal(hit.blockIndex, i);
      assert.equal(hit.object, null);
    }
    // A single object between the blocks is an object, not part of one.
    assert.ok(at(-10, 0));
    assert.ok(hit.object === single);
    assert.deepEqual([hit.block, hit.blockIndex], [null, -1]);
    // Past the drawn count nothing is hit; inside it the index stands.
    first.count = 3;
    assert.equal(at(12, 0), false);
    assert.deepEqual([hit.block, hit.blockIndex], [null, -1]);
    assert.ok(at(8, 0));
    assert.deepEqual([hit.block === first, hit.blockIndex], [true, 2]);
    // Removed: its slots go to new objects, which are not taken for the block's.
    assert.ok(first.remove());
    assert.equal(at(8, 0), false);
    frame(scene);
    const reused = Array.from({ length: 8 }, (_, i) => scene.add('crate', { position: [i * 4, 0, 20] }));
    assert.ok(reused.some((o) => o.slot === second._first - 1), 'the removed block\'s slots are reused');
    for (const [i, o] of reused.entries()) {
      assert.ok(at(i * 4, 20));
      assert.ok(hit.object === o);
      assert.deepEqual([hit.block, hit.blockIndex], [null, -1]);
    }
    assert.ok(at(4, 10));
    assert.deepEqual([hit.block === second, hit.blockIndex], [true, 1]);
  }, backend);
});

// ---- meshes an edit adds and releases --------------------------------------------------------------------------------

for (const backend of ['webgpu', 'webgl2'] as const) test(`meshes added by scene edits (streamed levels) are picked, and released ones are not (${backend})`, async () => {
  const content = await (await openPack(buildPack([{ file: 'cubes.glb', bytes: copiesGlb() }], { codecs: nodeCodecs }).bytes)).content();
  await engineWith(async (engine, frame) => {
    const scene = await engine.createScene({ meshes: [{ ...pickBox('crate'), pick: true }], materials: [{ name: 'm' }] }, { editable: true });
    const publish = async (done: Promise<unknown>): Promise<void> => {
      let settled = false;
      void done.finally(() => { settled = true; });
      for (let f = 0; f < 100 && !settled; f++) { frame(scene); await new Promise((r) => setImmediate(r)); }
      await done;
    };
    const cubes: MeshDesc = { ...content.meshes[0], pick: true, submeshes: content.meshes[0].submeshes.map((s) => ({ ...s, material: 0 })) };
    const hit = createMeshHit();
    const load = async (desc: MeshDesc): Promise<number> => {
      const edit = scene.edit!();
      const index = edit.addMeshes([desc]);
      await publish(edit.commit());
      return index;
    };
    const unload = async (index: number): Promise<void> => {
      const edit = scene.edit!();
      edit.release({ meshes: [index] });
      await publish(edit.commit());
    };
    for (let round = 0; round < 2; round++) {
      const level = await load({ ...cubes, name: `level${round}` });
      const object = scene.add(level);
      assert.ok(pickCopy(scene, 62, hit), `round ${round}`);
      assert.deepEqual([hit.mesh, hit.sourceNode, hit.sourceInstance], [level, 1, 62]);
      assert.ok(hit.object === object);
      object.remove();
      frame(scene);
      await unload(level);
      assert.equal(pickCopy(scene, 62, hit), false, 'released');
    }
    // The released mesh's place goes to a plain box: it answers as itself.
    const box = await load({ ...pickBox('box'), pick: true });
    scene.add(box, { position: centreOf(62) });
    assert.ok(pickCopy(scene, 62, hit));
    assert.deepEqual([hit.mesh, hit.sourceNode, hit.sourceInstance], [box, -1, -1]);
  }, backend);
});

// ---- refusals -------------------------------------------------------------------------------------------------------

test('a mesh that bends or morphs is refused, by name', () => {
  // The box as a skinned mesh: 32 bytes a vertex, joints and weights after the static 24.
  const box = pickBox('arm');
  const skinned = (bind: (v: number) => [number[], number[]]): MeshDesc => {
    const vertices = new Uint8Array(box.vertexCount * 32);
    for (let v = 0; v < box.vertexCount; v++) {
      vertices.set(box.vertices.subarray(v * 24, v * 24 + 24), v * 32);
      const [joints, weights] = bind(v);
      vertices.set(joints, v * 32 + 24);
      vertices.set(weights, v * 32 + 28);
    }
    return { ...box, layout: 'skinned', vertices };
  };
  const open = (m: MeshDesc) => createMeshPicker({ meshes: [m] }, { meshes: [0] });
  const rigid = skinned(() => [[5, 0, 0, 0], [255, 0, 0, 0]]);
  assert.equal(open(rigid).meshes[0]!.trees[0].joint, 5);
  assert.throws(() => open(skinned((v) => [[1, 2, 0, 0], v === 4 ? [128, 127, 0, 0] : [255, 0, 0, 0]])),
    (e: unknown) => e instanceof EngineError && /mesh 0 \(arm\) deforms \(vertex 4 follows several joints\)/.test(e.message));
  assert.throws(() => open(skinned((v) => [[v === 1 ? 2 : 1, 0, 0, 0], [255, 0, 0, 0]])), /deforms \(triangle \d+ spans joints\)/);
  assert.throws(() => open({ ...rigid, morph: {} as MeshDesc['morph'] }), /morph targets/);
});
