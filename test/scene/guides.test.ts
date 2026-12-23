// Visual guides (Scene.createGuides) and the two line set options they use, mask and onTop, on the fake devices of both
// backends. Expected corners and rims are worked out here from the camera's and light's own numbers, not by the
// guides' code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { createEngine, lookAt, updateCamera, type Engine, type SceneContent } from '../../src/engine.ts';
import { createCamera as createCameraOf } from '../../src/scene-contract/camera.ts';
import { createPrimitiveHit } from '../../src/scene/primitive-picking.ts';
import {
  boxCorners, frustumCorners, gridSegments, gridVertexCount, normalSegments, spotSegments, vertexNormals,
} from '../../src/scene/guides.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { runProbe } from '../support/probe-process.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({
  meshes: [{ ...panel, pick: true }],
  materials: [{ name: 'grey', unlit: true }, { name: 'veil', unlit: true, alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 }],
  statics: [{ mesh: 0, position: [0, 0, -3], materials: [1] }, { mesh: 0, position: [0, 0, -3], materials: [1], visibility: 2 }],
  lights: [{ kind: 'spot', position: [1, 2, 3], direction: [0, -2, 0], color: [1, 1, 1], intensity: 1, range: 4, innerAngle: 0.2, outerAngle: 0.5 },
    { kind: 'point', position: [0, 1, 0], color: [1, 1, 1], intensity: 1, range: 2 },
    { kind: 'directional', direction: [0, 0, -1], color: [1, 1, 1], intensity: 1 }],
});

/** The segments of a set as vertices [x, y, z]. */
function points(desc: { positions: ArrayLike<number>; count?: number }): number[][] {
  const n = desc.count ?? desc.positions.length / 3;
  return Array.from({ length: n }, (_, i) => [desc.positions[i * 3], desc.positions[i * 3 + 1], desc.positions[i * 3 + 2]]);
}
const close = (a: number, b: number, what: string, eps = 1e-4): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not ${b}`);
/** Every point of `want` is among `got`. */
function includes(got: number[][], want: number[][], what: string): void {
  for (const w of want) assert.ok(got.some((g) => Math.hypot(g[0] - w[0], g[1] - w[1], g[2] - w[2]) < 1e-3), `${what}: ${w.map((v) => v.toFixed(3))} is missing`);
}
const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: number[]) => { const n = Math.hypot(...a); return a.map((v) => v / n); };

/** The frustum corners of a camera from its own numbers: eye + forward × depth ± right × half width ± up × half height. */
function expectedCorners(eye: number[], target: number[], aspect: number, depths: number[], halfHeight: (d: number) => number): number[][] {
  const f = unit(sub(target, eye)), r = unit(cross(f, [0, 1, 0])), u = cross(r, f);
  const out: number[][] = [];
  for (const d of depths) {
    const h = halfHeight(d);
    for (const sy of [-1, 1]) for (const sx of [-1, 1]) out.push([0, 1, 2].map((k) => eye[k] + f[k] * d + r[k] * sx * h * aspect + u[k] * sy * h));
  }
  return out;
}

async function webgpu() {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  return { fake, engine };
}

test('pure builders: grid lines, box corners under a rotated, mirrored pose, frustum corners, spot cone rims', () => {
  assert.equal(gridVertexCount(1, 2), 20, 'five lines each way');
  const out = new Float32Array(60), colors = new Float32Array(80);
  assert.equal(gridSegments(out, colors, [0, 0, 0], 1, 2, 2, [1, 0, 0, 1], [0, 1, 0, 1]), 20);
  // Lines at k = -2..2; major ones are -2, 0 and 2.
  assert.deepEqual([...colors.filter((_, i) => i % 16 === 0)].map((v) => v === 0), [true, false, true, false, true]);
  // 90 degrees about +Y turns +X into -Z; scale 2 times ratios (-1, 1, 3) mirrors X.
  const s = Math.SQRT1_2, pose = [10, 0, 0, 2, 0, s, 0, s, -1, 1, 3];
  const corners = new Float64Array(24);
  boxCorners(corners, pose, [0, 0, 0], [1, 1, 1]);
  close(corners[3], 10, 'corner x1: x');
  close(corners[5], 2, 'corner x1: z (mirrored -x, turned)');
  close(corners[12], 16, 'corner z1: x');
  const cam = { eye: [3, 2, 5], target: [0, 0.5, 0] };
  for (const projection of ['perspective', 'orthographic'] as const) {
    const camera = { ...cam, projection };
    const length = 12, near = 0.5, far = 20, fovY = 1.1, height = 6, aspect = 1.6;
    const made = makeCamera(camera.projection, camera.eye, camera.target, { near, far, fovY, height, aspect });
    const got = new Float64Array(24);
    frustumCorners(got, made.invViewProj, 1, projection === 'perspective' ? near / length : (far - length) / (far - near));
    const want = expectedCorners(cam.eye, cam.target, aspect, [near, length], (d) => projection === 'perspective' ? d * Math.tan(fovY / 2) : height / 2);
    includes(Array.from({ length: 8 }, (_, i) => [got[i * 3], got[i * 3 + 1], got[i * 3 + 2]]), want, projection);
  }
  const rim = new Float32Array(600);
  const position = [1, 2, 3], direction = [1, -1, 0], range = 5, inner = 0.3, outer = 0.7;
  const n = spotSegments(rim, position, direction, [range, inner, outer]);
  const axis = unit(direction);
  const byAngle = new Map<string, number>();
  for (const p of points({ positions: rim, count: n })) {
    const d = sub(p, position), l = Math.hypot(...d);
    if (l < 1e-4) continue;
    close(l, range, 'on the range sphere', 1e-3);
    const angle = Math.acos(d[0] * axis[0] / l + d[1] * axis[1] / l + d[2] * axis[2] / l);
    const key = Math.abs(angle - outer) < 1e-3 ? 'outer' : Math.abs(angle - inner) < 1e-3 ? 'inner' : `other ${angle}`;
    byAngle.set(key, (byAngle.get(key) ?? 0) + 1);
  }
  assert.deepEqual([...byAngle.keys()].sort(), ['inner', 'outer']);
  assert.equal(byAngle.get('inner'), 64);
});

function makeCamera(projection: 'perspective' | 'orthographic', eye: number[], target: number[], o: { near: number; far: number; fovY: number; height: number; aspect: number }) {
  const camera = createCameraOf({ projection, near: o.near, far: o.far, fovY: o.fovY, height: o.height });
  lookAt(camera, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
  updateCamera(camera, o.aspect);
  return camera;
}
test('normals: a stretched and mirrored pose keeps them perpendicular to the surface', () => {
  const positions = [0, 0, 0, 1, 0, 1, 0, 1, 0], indices = [0, 1, 2];
  const normals = vertexNormals(positions, indices);
  const out = new Float32Array(18);
  const pose = [0, 0, 0, 1, 0, 0, 0, 1, -2, 1, 1];
  assert.equal(normalSegments(out, positions, normals, pose, 0.5), 6);
  const p = points({ positions: out });
  const n = unit(sub(p[1], p[0]));
  for (const tip of [2, 4]) {
    const edge = sub(p[tip], p[0]);
    close(n[0] * edge[0] + n[1] * edge[1] + n[2] * edge[2], 0, 'normal . edge');
  }
  close(Math.hypot(...sub(p[1], p[0])), 0.5, 'length');
});

test('guides in a scene: frusta, lights, bounds, normals, and what each refuses', async () => {
  const { fake, engine } = await webgpu();
  try {
    const bare = await engine.createScene(content());
    assert.throws(() => bare.createGuides(), /createGuides: the scene was created without SceneOptions\.lines/);
    bare.destroy();
    const scene = await engine.createScene(content(), { lines: true });
    await assert.rejects(scene.createGuides({ mask: 0 }), /createGuides: visibility 0/);
    const guides = await scene.createGuides();
    const sets = () => scene.internal.lines!.sets;
    const last = () => sets()[sets().length - 1];

    const camera = makeCamera('perspective', [3, 2, 5], [0, 0.5, 0], { near: 0.5, far: 20, fovY: 1, height: 4, aspect: 1.5 });
    const frustum = guides.frustum(camera, { length: 8 });
    includes(points(last().desc), expectedCorners([3, 2, 5], [0, 0.5, 0], 1.5, [0.5, 8], (d) => d * Math.tan(0.5)), 'frustum guide');
    lookAt(camera, 0, 0, 9, 0, 0, 0);
    updateCamera(camera, 1.5);
    frustum.update();
    includes(points(last().desc), expectedCorners([0, 0, 9], [0, 0, 0], 1.5, [0.5, 8], (d) => d * Math.tan(0.5)), 'moved frustum');
    assert.throws(() => guides.frustum(camera, { length: 0.1 }), /beyond the camera's near plane/);

    const spot = scene.lights[0];
    const cone = guides.light(spot);
    includes(points(last().desc), [[1, 2, 3]], 'apex');
    for (const p of points(last().desc)) {
      if (Math.hypot(...sub(p, [1, 2, 3])) < 1e-4) continue;
      close(Math.hypot(...sub(p, [1, 2, 3])), 4, 'rim distance', 1e-3);
      const c = (2 - p[1]) / 4;
      assert.ok(Math.abs(c - Math.cos(0.5)) < 1e-4 || Math.abs(c - Math.cos(0.2)) < 1e-4, `rim angle cos ${c}`);
    }
    spot.position.y = 5;
    cone.update();
    assert.ok(points(last().desc).some((p) => Math.abs(p[1] - 5) < 1e-4), 'the apex follows');
    spot.set({ kind: 'point', position: [0, 0, 0], range: 3 });
    cone.update();
    for (const p of points(last().desc)) close(Math.hypot(...p), 3, 'point range', 1e-3);
    guides.light(scene.lights[2], { position: [0, 4, 0], length: 2 });
    includes(points(last().desc), [[0, 4, 0], [0, 4, -2]], 'directional arrow');

    const object = scene.add('panel', { position: [5, 0, 0], rotation: [0, 0, Math.PI / 2], scale: 2 });
    const oriented = guides.bounds(object, { oriented: true });
    includes(points(last().desc), [[3, -2, 0], [7, 2, 0]], 'oriented bounds');
    const aligned = guides.bounds(object);
    object.rotation.set(0, 0, Math.PI / 4);
    aligned.update();
    const r = 2 * Math.SQRT2;
    includes(points(last().desc), [[5 - r, -r, 0], [5 + r, r, 0]], 'axis aligned bounds');
    oriented.update();

    object.position.set(0, 0, 0);
    object.rotation.set(0, 0, 0);
    guides.normals(object, { length: 0.5 });
    includes(points(last().desc), [[2, 2, 0], [2, 2, 0.5]], 'computed normals');
    guides.normals(object, { length: 0.5, mesh: panel });
    includes(points(last().desc), [[-2, -2, 0.5]], 'stored normals');
    assert.throws(() => guides.skeleton(object), /not a model instance with a skeleton/);
    object.remove();
    assert.throws(() => aligned.update(), /removed/);
    assert.throws(() => guides.bounds(object), /expected a live object/);
    assert.throws(() => guides.grid({ spacing: 0 }), /grid spacing must be a positive/);
    scene.destroy();
    assert.ok(!frustum.alive);
    frustum.remove();
    guides.remove();
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

const memory = (e: Engine): number[] => [e.stats.bufferBytes, e.stats.textureBytes, e.stats.targetBytes];

test('removing guides frees every buffer, twice is harmless, and guides are never picked', async () => {
  const { fake, engine } = await webgpu();
  try {
    const scene = await engine.createScene(content(), { lines: true });
    const object = scene.add('panel');
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const before = memory(engine);
    const guides = await scene.createGuides();
    const all = [guides.grid(), guides.axes({ object }), guides.bounds(object), guides.frustum(camera), guides.light(scene.lights[1]), guides.normals(object)];
    engine.frame(scene, camera, 16);
    assert.ok(memory(engine)[0] > before[0]);
    const hit = createPrimitiveHit();
    for (let x = 0; x < 64; x += 4) assert.equal(scene.pickLines(camera, { x: 0, y: 0, width: 64, height: 48 }, x, 24, hit, 4), false);
    all[0].visible = false;
    assert.equal(all[0].visible, false);
    all[0].remove();
    all[0].remove();
    assert.ok(!all[0].alive);
    assert.throws(() => all[0].update(), /was removed/);
    guides.remove();
    guides.remove();
    engine.frame(scene, camera, 32);
    assert.deepEqual(memory(engine), before);
    assert.equal(scene.internal.lines!.sets.length, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

/** The fake WebGPU device's render passes, each as its pipeline, draw and viewport calls. */
function recordPasses(): string[][] {
  const passes: string[][] = [];
  type Device = Record<string, unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createEncoder = device.createCommandEncoder as () => Record<string, unknown>;
      device.createCommandEncoder = () => {
        const encoder = createEncoder();
        const begin = encoder.beginRenderPass as (p: GPURenderPassDescriptor) => Record<string, (...a: unknown[]) => unknown>;
        encoder.beginRenderPass = (p: GPURenderPassDescriptor) => {
          const ops: string[] = [];
          passes.push(ops);
          const pass = begin(p);
          const wrap = (name: string, show: (...a: unknown[]) => string) => {
            const f = pass[name];
            pass[name] = (...a: unknown[]) => { ops.push(show(...a)); return f(...a); };
          };
          wrap('setPipeline', (pl) => `pipeline ${(pl as { label: string }).label}`);
          wrap('draw', (v, n) => `draw ${v} × ${n}`);
          wrap('executeBundles', () => 'bundles');
          wrap('setViewport', (...a) => `depth ${a[4]} ${a[5]}`);
          return pass;
        };
        return encoder;
      };
      return device;
    };
    return adapter;
  };
  return passes;
}

const lineDraws = (passes: string[][]): number[] => passes.filter((p) => p.some((o) => o.startsWith('bundles') || o.startsWith('pipeline lines.')))
  .map((p) => p.filter((o) => o.startsWith('draw 4 ×')).length);

test('webgpu: a mask keeps sets to the views that overlap it, in perspective and orthographic views', async () => {
  const fake = installFakeWebGpu();
  const passes = recordPasses();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { lines: true });
    const a = engine.createCamera(), b = engine.createCamera({ projection: 'orthographic', height: 6 });
    lookAt(a, 0, 0, 5, 0, 0, 0);
    lookAt(b, 0, 0, 5, 0, 0, 0);
    const views = await engine.prepareViews(scene, [
      { camera: a, mask: 1, rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera: b, mask: 2, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    const guides = await scene.createGuides({ mask: 2 });
    guides.axes();
    const drawn = () => { passes.length = 0; engine.frameViews(scene, views, performance.now()); return lineDraws(passes); };
    assert.deepEqual(drawn(), [0, 1]);
    guides.mask = 1;
    assert.deepEqual(drawn(), [1, 0]);
    guides.mask = 4;
    assert.deepEqual(drawn(), [0, 0]);
    guides.mask = undefined;
    assert.deepEqual(drawn(), [1, 1]);
    const plain = scene.createLines({ kind: 'segments', positions: [0, 0, 0, 1, 0, 0] });
    assert.equal(plain.mask, 0xffffffff);
    assert.throws(() => { plain.mask = 0; }, /visibility 0/);
    assert.throws(() => scene.createLines({ kind: 'points', positions: [0, 0, 0] }, { mask: 1.5 }), /visibility 1.5/);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

test('webgpu: on-top sets draw last, at a depth that passes every test, with the pipelines the scene already has', async () => {
  const fake = installFakeWebGpu();
  const passes = recordPasses();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { lines: true });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    scene.createLines({ kind: 'segments', positions: [0, 0, 0, 1, 0, 0] });
    engine.frame(scene, camera, 0);
    const top = scene.createLines({ kind: 'segments', positions: [0, 0, 0, 0, 1, 0] }, { onTop: true });
    passes.length = 0;
    engine.frame(scene, camera, 16);
    const main = passes.find((p) => p.some((o) => o.startsWith('pipeline lines.')))!;
    const from = main.indexOf('depth 1 1');
    assert.ok(from > main.lastIndexOf('bundles'), `after the blended surfaces: ${main.join(', ')}`);
    assert.deepEqual(main.slice(from + 1), ['pipeline lines.segment.blend.rg11b10ufloat.x4', 'draw 4 × 1', 'depth 0 1']);
    assert.equal(engine.stats.lateCompiles, 0);
    top.onTop = false;
    passes.length = 0;
    engine.frame(scene, camera, 32);
    assert.ok(!passes.some((p) => p.includes('depth 1 1')));
  } finally { engine.destroy(); fake.restore(); }
});

test('webgl2: masks and on-top sets, released with their guides', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { lines: true });
    const a = engine.createCamera(), b = engine.createCamera({ projection: 'orthographic', height: 6 });
    lookAt(a, 0, 0, 5, 0, 0, 0);
    lookAt(b, 0, 0, 5, 0, 0, 0);
    const views = await engine.prepareViews(scene, [
      { camera: a, mask: 1, rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera: b, mask: 2, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    for (let i = 0; i < 3; i++) engine.frameViews(scene, views, i);
    const before = memory(engine);
    const guides = await scene.createGuides({ mask: 2, onTop: true });
    guides.axes();
    fake.calls.length = 0;
    engine.frameViews(scene, views, 16);
    const gl = fake.gl;
    const ops = fake.calls
      .filter((c) => c[0] === 'drawArraysInstanced' || ((c[0] === 'disable' || c[0] === 'enable') && c[1] === gl.DEPTH_TEST))
      .map((c) => c[0] === 'drawArraysInstanced' ? `line ${c[4]}` : `${c[0]} depth`);
    assert.equal(ops.filter((o) => o.startsWith('line')).length, 1, 'one view draws it');
    const at = ops.indexOf('line 3');
    assert.equal(ops[at - 1], 'disable depth');
    assert.equal(ops[at + 1], 'enable depth');
    guides.remove();
    engine.frameViews(scene, views, 32);
    assert.deepEqual(memory(engine), before);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); }
});

/** A strip of two joints (2 m apart) whose clip 'bend' lifts the outer one. */
function strip(): Uint8Array {
  const g = new GltfBuilder();
  const positions: number[] = [], normals: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let i = 0; i <= 4; i++) {
    for (const z of [-0.5, 0.5]) { positions.push(i, 0, z); normals.push(0, 1, 0); joints.push(0, 1, 0, 0); weights.push(1 - i / 4, i / 4, 0, 0); }
    if (i < 4) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  }
  const mesh = g.mesh({ primitives: [{
    attributes: { POSITION: g.accessor(positions, 'VEC3'), NORMAL: g.accessor(normals, 'VEC3'), JOINTS_0: g.accessor(joints, 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor(weights, 'VEC4') },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  }] });
  const outer = g.node({ name: 'outer', translation: [2, 0, 0] });
  const root = g.node({ name: 'root', children: [outer] });
  const inverseBind = g.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1], 'MAT4');
  const body = g.node({ name: 'strip', mesh, skin: g.skin({ name: 'rig', joints: [root, outer], inverseBindMatrices: inverseBind }) });
  const times = g.accessor([0, 1, 2], 'SCALAR', { minMax: true });
  g.animation({ name: 'bend', samplers: [{ input: times, output: g.accessor([2, 0, 0, 2, 1, 0, 2, 3, 0], 'VEC3') }], channels: [{ sampler: 0, target: { node: outer, path: 'translation' } }] });
  g.json.asset.extras = { name: 'strip' };
  g.scene([root, body]);
  return g.glb();
}

test('a skeleton guide follows the joints of a playing model, where joint() puts them', async () => {
  const { fake, engine } = await webgpu();
  try {
    const pack = await openPack(buildPack([{ file: 'strip.glb', bytes: strip() }], { codecs: nodeCodecs }).bytes);
    const scene = await engine.createScene({ models: { hero: { pack, name: 'strip', events: [], warnings: [] } } }, { lines: true });
    const actor = scene.add('hero', { position: [3, 0, 0], scale: 2 });
    const camera = engine.createCamera();
    const guides = await scene.createGuides();
    engine.frame(scene, camera, 0);
    const guide = guides.skeleton(actor);
    const [bones, joints] = scene.internal.lines!.sets;
    includes(points(joints.desc), [[3, 0, 0], [7, 0, 0]], 'rest joints');
    actor.play('bend', { fade: 0 });
    for (let i = 1; i <= 40; i++) engine.frame(scene, camera, i * 16);
    guide.update();
    const hand = actor.joint('outer').worldPosition;
    assert.ok(hand.y > 0.3);
    includes(points(joints.desc), [[hand.x, hand.y, hand.z]], 'the joint');
    includes(points(bones.desc), [[3, 0, 0], [hand.x, hand.y, hand.z]], 'the bone');
    assert.equal(bones.segmentCount, 1);
    guides.bounds(actor);
    guide.remove();
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

test('updating moving guides allocates nothing', async (t) => {
  const result = await runProbe([fileURLToPath(new URL('./guides-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

// An edit gives a mesh an arena index of its own, which is not its content index; the picking copies go by the arena's.
test('normals of an editable scene are read from the object\'s own mesh after edits moved the indices', async () => {
  const { engine } = await webgpu();
  try {
    const quads = (name: string, n: number) => {
      const positions: number[] = [], indices: number[] = [];
      for (let z = 0; z < n; z++) {
        positions.push(-1, -1, z, 1, -1, z, 1, 1, z, -1, 1, z);
        indices.push(z * 4, z * 4 + 1, z * 4 + 2, z * 4, z * 4 + 2, z * 4 + 3);
      }
      return { ...buildMesh({ name, positions, indices }), pick: true };
    };
    const scene = await engine.createScene({ meshes: [quads('a', 1), quads('b', 2)], materials: [{ name: 'm', unlit: true }] }, { editable: true, lines: true });
    const camera = engine.createCamera();
    let now = 0;
    const frame = (): void => { engine.frame(scene, camera, now += 16); };
    const run = async (edit: ReturnType<typeof scene.edit>): Promise<void> => {
      const done = edit.commit();
      for (let k = 0; k < 100 && edit.state !== 'published'; k++) { await new Promise(setImmediate); frame(); }
      await done;
    };
    const release = async (mesh: number): Promise<void> => {
      const edit = scene.edit();
      edit.release({ meshes: [mesh] });
      await run(edit);
      for (let k = 0; k < 12; k++) { await new Promise((r) => setTimeout(r, 5)); frame(); }
    };
    // addMeshes returns the content index of the first.
    const add = async (...meshes: ReturnType<typeof quads>[]): Promise<number[]> => {
      const edit = scene.edit(), first = edit.addMeshes(meshes);
      await run(edit);
      return meshes.map((_, i) => first + i);
    };
    const guides = await scene.createGuides();
    await release(0);
    const [x] = await add(quads('x', 5));
    await release(x);
    const [c, d] = await add(quads('c', 3), quads('d', 4));
    // The set-up is pointless unless some mesh's two indices differ.
    const map = (scene.internal as { meshArena?: readonly number[] }).meshArena!;
    assert.ok([c, d].some((i) => map[i] !== i), `arena ${map}`);
    for (const [mesh, n, name] of [[c, 3, 'c'], [d, 4, 'd'], [1, 2, 'b']] as const) {
      const object = scene.add(mesh);
      guides.normals(object, { mesh: quads(name, n) }).remove();
      assert.throws(() => guides.normals(object, { mesh: quads(name, n + 1) }), /vertices/);
    }
  } finally {
    engine.destroy();
  }
});
