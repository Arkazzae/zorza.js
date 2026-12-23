// Rectangle selection (zorzajs/editing) against brute force: the surfaces of the objects are sampled densely, the
// samples projected from the camera's own numbers (editing-rig.ts), and a rectangle must take an object when a sample
// lies inside it and must not when none lies near it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRectSelection, selectRect, type RectQuery, type RectSelection } from '../../src/scene/editing.ts';
import { addMany } from '../../src/scene/many.ts';
import { createAnimWorld, loadModelAnimations, nodeJoint } from '../../src/anim/index.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { EngineError } from '../../src/core/assert.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, applyPoint, type Trs } from '../pack/fixtures.ts';
import type { Instance } from '../../src/scene/instance.ts';
import {
  add, axisAngle, basis, dot, editingRig, ORTHOGRAPHIC, PERSPECTIVE, project, rotate, sub, WHOLE,
  type Area, type CameraSpec, type EditingRig, type V,
} from './editing-rig.ts';

type Ctx = { after(fn: () => void): void };
async function open(t: Ctx, content: { statics?: unknown[] } = {}): Promise<EditingRig> {
  const rig = await editingRig({ keepMergedSources: true }, content);
  t.after(rig.close);
  return rig;
}

/** Points on the triangle abc, n steps a side. */
function sampleTriangle(out: V[], a: V, b: V, c: V, n: number): void {
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
    const u = i / n, v = j / n;
    out.push([0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * u + (c[k] - a[k]) * v) as V);
  }
}

/** The surface of the 2 m box of pick-box.ts. */
function cubeSurface(n = 90): V[] {
  const out: V[] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
    const at = (a: number, b: number): V => { const p: V = [0, 0, 0]; p[axis] = side; p[(axis + 1) % 3] = a; p[(axis + 2) % 3] = b; return p; };
    sampleTriangle(out, at(-1, -1), at(1, -1), at(1, 1), n);
    sampleTriangle(out, at(-1, -1), at(1, 1), at(-1, 1), n);
  }
  return out;
}

interface Placed { position: V; quaternion?: number[]; scale?: V }
const place = (p: Placed) => (v: V): V => {
  const s = p.scale ?? [1, 1, 1];
  return add(p.position, rotate(p.quaternion ?? [0, 0, 0, 1], [v[0] * s[0], v[1] * s[1], v[2] * s[2]]));
};

/** The screen points of the samples a camera sees (in front of its near plane). */
function screenPoints(spec: CameraSpec, area: Area, points: readonly V[]): [number, number][] {
  const { f } = basis(spec);
  return points.filter((p) => dot(sub(p, spec.eye), f) > 0.06).map((p) => project(spec, area, p))
    .filter(([x, y]) => x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height);
}

const inside = (points: readonly [number, number][], x0: number, y0: number, x1: number, y1: number): boolean =>
  points.some(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);

/** A seeded generator (mulberry32), so a failure repeats. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Case { spec: CameraSpec; area: Area; view?: { x: number; y: number; width: number; height: number } }
const CASES: Readonly<Record<string, Case>> = {
  perspective: { spec: PERSPECTIVE, area: WHOLE },
  orthographic: { spec: { ...ORTHOGRAPHIC, height: 9 }, area: WHOLE },
  'split view': { spec: PERSPECTIVE, area: { x: 400, y: 0, width: 400, height: 600 }, view: { x: 800, y: 0, width: 800, height: 1200 } },
  'inside the scene': { spec: { eye: [0.2, 0.4, 0.5], target: [-1, 0, -2], projection: 'perspective', fovY: 1.2, height: 0 }, area: WHOLE },
};

/** What the case's rectangles must agree with: a named sample cloud per expected result. */
function compare(rig: EditingRig, c: Case, clouds: { has(s: RectSelection): boolean; points: [number, number][]; name: string }[], count = 250): void {
  const camera = rig.camera(c.spec), next = random(7), out = createRectSelection();
  let taken = 0, left = 0;
  for (let n = 0; n < count; n++) {
    const small = next() < 0.5;
    const w = small ? 2 + next() * 40 : next() * c.area.width, h = small ? 2 + next() * 40 : next() * c.area.height;
    const x = c.area.x + next() * (c.area.width - w), y = c.area.y + next() * (c.area.height - h);
    // Any corner may be the one the drag began at.
    const rect = next() < 0.5 ? { x, y, width: w, height: h } : { x: x + w, y: y + h, width: -w, height: -h };
    selectRect(rig.scene, { camera, canvas: rig.canvas, view: c.view, rect }, out);
    for (const cloud of clouds) {
      const slack = 3;
      if (inside(cloud.points, x + slack, y + slack, x + w - slack, y + h - slack)) {
        assert.ok(cloud.has(out), `${cloud.name} is in ${JSON.stringify(rect)}`);
        taken++;
      } else if (!inside(cloud.points, x - slack, y - slack, x + w + slack, y + h + slack)) {
        assert.ok(!cloud.has(out), `${cloud.name} is not in ${JSON.stringify(rect)}`);
        left++;
      }
    }
  }
  assert.ok(taken > 20 && left > 20, `both answers occurred: ${taken} in, ${left} out`);
}

for (const [name, c] of Object.entries(CASES)) {
  test(`against brute-force projection: objects, a mirrored parent, blocks and statics (${name})`, async (t) => {
    const rest: Placed = { position: [1.6, -1.4, -1], quaternion: axisAngle([1, 1, 0], 0.8), scale: [0.4, 0.4, 0.4] };
    const rig = await open(t, { statics: [{ mesh: 0, position: rest.position, rotation: rest.quaternion, scale: 0.4 }] });
    const one: Placed = { position: [-1.7, 0.4, -0.5], quaternion: axisAngle([1, 2, 3], 0.9), scale: [0.5, 0.5, 0.5] };
    const object = rig.scene.add('box', { position: one.position, quaternion: one.quaternion as unknown as [number, number, number, number], scale: 0.5 });
    const parentAt: Placed = { position: [1.2, 0.8, 0], quaternion: axisAngle([0, 1, 1], 0.7), scale: [-0.5, 0.8, 0.3] };
    const childAt: Placed = { position: [0.9, 0.2, -2], quaternion: [0, 0, 0, 1], scale: [0.6, 0.6, 0.6] };
    const parent = rig.scene.add('sbox', { position: parentAt.position, quaternion: parentAt.quaternion as unknown as [number, number, number, number], scale: parentAt.scale });
    const child = rig.scene.add('sbox', { parent, position: childAt.position, scale: 0.6 });
    const block = addMany(rig.scene, 'plain', 3);
    const at: V[] = [[-0.4, -1.6, 0.8], [0.2, 1.9, -1], [2.6, 0, -1.4]];
    at.forEach((p, i) => block.transforms.set([...p, 0.25, 0, 0, 0, 1], i * 8));
    block.changed();
    rig.frame();
    const cube = cubeSurface();
    const cloud = (name: string, has: (s: RectSelection) => boolean, f: (v: V) => V) => ({ name, has, points: screenPoints(c.spec, c.area, cube.map(f)) });
    compare(rig, c, [
      cloud('the object', (s) => s.objects.includes(object), place(one)),
      cloud('the mirrored parent', (s) => s.objects.includes(parent), place(parentAt)),
      cloud('its child', (s) => s.objects.includes(child), (v) => place(parentAt)(place(childAt)(v))),
      cloud('the static', (s) => s.statics.includes(0), place(rest)),
      ...at.map((p, i) => cloud(`block member ${i}`, (s) => s.members.some((m) => m.block === block && m.index === i), place({ position: p, scale: [0.25, 0.25, 0.25] }))),
    ]);
  });
}

test('triangles that hold no vertex of the rectangle\'s size: covering it, crossing its edge, and behind the eye', async (t) => {
  const rig = await open(t);
  const spec: CameraSpec = { eye: [0, 0, 5], target: [0, 0, 0], projection: 'perspective', fovY: 1, height: 0 };
  const camera = rig.camera(spec);
  const tri = rig.scene.add('tri', { scale: 20 });
  rig.frame();
  const take = (rect: RectQuery['rect'], precision?: RectQuery['precision']) => selectRect(rig.scene, { camera, canvas: rig.canvas, rect, precision }).objects;
  assert.deepEqual(take({ x: 390, y: 290, width: 20, height: 20 }), [tri], 'covers the rectangle');
  tri.scale = 1;
  rig.frame();
  // The left edge runs from (-1, -1, 0) to (0, 1, 0): a small rectangle over its middle, no corner inside.
  const [x, y] = project(spec, WHOLE, [-0.5, 0, 0]);
  assert.deepEqual(take({ x: x - 8, y: y - 2, width: 16, height: 4 }), [tri], 'the edge crosses it');
  // The corner of the box of the triangle above its slanted edge holds no triangle.
  const [bx, by] = project(spec, WHOLE, [-0.85, 0.85, 0]);
  const corner = { x: bx - 4, y: by - 4, width: 8, height: 8 };
  assert.deepEqual(take(corner), [], 'geometry: empty');
  assert.deepEqual(take(corner, 'bounds'), [tri], 'bounds: inside the box');
  tri.position.z = 8;
  rig.frame();
  assert.deepEqual(take({ x: 0, y: 0, width: 800, height: 600 }), [], 'behind the camera');
});

test('the eye inside a box: bounds takes it, its walls are met too; an orthographic volume wholly inside takes only bounds', async (t) => {
  const rig = await open(t);
  const box = rig.scene.add('box', { scale: 50 });
  rig.frame();
  const rect = { x: 390, y: 290, width: 20, height: 20 };
  const persp = rig.camera({ eye: [0, 0, 5], target: [0, 0, 0], projection: 'perspective', fovY: 1, height: 0 });
  assert.deepEqual(selectRect(rig.scene, { camera: persp, canvas: rig.canvas, rect }).objects, [box], 'the far wall');
  const ortho = rig.camera({ eye: [0, 0, 5], target: [0, 0, 0], projection: 'orthographic', fovY: 0, height: 2 });
  ortho.far = 20;
  assert.deepEqual(selectRect(rig.scene, { camera: ortho, canvas: rig.canvas, rect }).objects, [], 'no surface in the volume');
  assert.deepEqual(selectRect(rig.scene, { camera: ortho, canvas: rig.canvas, rect, precision: 'bounds' }).objects, [box], 'inside the box');
});

test('masks, hidden objects, removed ones, block counts and groups', async (t) => {
  const rig = await open(t, { statics: [{ mesh: 0, position: [0, 0, 0], visibility: 4 }] });
  const all = { x: 0, y: 0, width: 800, height: 600 };
  const camera = rig.camera(PERSPECTIVE);
  const a = rig.scene.add('box', { visibility: 1 }), b = rig.scene.add('box', { visibility: 2 });
  const block = addMany(rig.scene, 'box', 3);
  const house = rig.scene.createGroup({ name: 'house' }), room = rig.scene.createGroup({ name: 'room', parent: house });
  const other = rig.scene.createGroup({ name: 'other' });
  room.add(a); house.add(b);
  const kid = rig.scene.add('box', { parent: a }), loose = rig.scene.add('box', { position: [100, 0, 0] });
  other.add(loose);
  rig.frame();
  const query = (more: Partial<RectQuery> = {}) => selectRect(rig.scene, { camera, canvas: rig.canvas, rect: all, ...more });
  let s = query();
  assert.deepEqual(new Set(s.objects), new Set([a, b, kid]));
  assert.deepEqual(s.statics, [0]);
  assert.deepEqual(s.members.map((m) => m.index).sort(), [0, 1, 2]);
  assert.deepEqual(s.groups.map((g) => g.name).sort(), ['house', 'room'], 'every group above, each once; not the one off screen');
  s = query({ mask: 2 });
  assert.deepEqual(s.objects, [b]);
  assert.deepEqual([s.statics, s.members.length, s.groups.map((g) => g.name)], [[], 0, ['house']]);
  s = query({ mask: 4 });
  assert.deepEqual([s.objects, s.statics], [[], [0]]);
  house.visible = false;
  block.count = 1;
  rig.frame();
  s = query();
  assert.deepEqual(s.objects.includes(a) || s.objects.includes(b), false, 'hidden by the group');
  assert.deepEqual(s.members.map((m) => m.index), [0]);
  house.visible = true;
  b.remove();
  block.remove();
  rig.frame();
  s = query();
  assert.ok(!s.objects.includes(b));
  assert.equal(s.members.length, 0);
  // The result is the caller's object, cleared and filled again.
  const out = createRectSelection();
  assert.equal(selectRect(rig.scene, { camera, canvas: rig.canvas, rect: all }, out), out);
  selectRect(rig.scene, { camera, canvas: rig.canvas, rect: { x: 790, y: 590, width: 5, height: 5 } }, out);
  assert.deepEqual([out.objects.length, out.statics.length, out.groups.length], [0, 0, 0]);
});

test('the rectangle is clipped to its view, and a resize is read at each call', async (t) => {
  const rig = await open(t);
  const box = rig.scene.add('box');
  rig.frame();
  const camera = rig.camera(PERSPECTIVE);
  const view = { x: 800, y: 0, width: 800, height: 1200 };
  const take = (rect: RectQuery['rect']) => selectRect(rig.scene, { camera, canvas: rig.canvas, view, rect }).objects;
  assert.deepEqual(take({ x: 0, y: 0, width: 399, height: 600 }), [], 'left of the view');
  assert.deepEqual(take({ x: 0, y: 0, width: 800, height: 600 }), [box]);
  const [cx, cy] = project(PERSPECTIVE, { x: 400, y: 0, width: 400, height: 600 }, [0, 0, 0]);
  assert.deepEqual(take({ x: cx, y: cy, width: 0, height: 0 }), [box], 'a click');
  rig.canvas.width = 400; rig.canvas.height = 300; rig.canvas.clientWidth = 400; rig.canvas.clientHeight = 300;
  const [x, y] = project(PERSPECTIVE, { x: 0, y: 0, width: 400, height: 300 }, [0, 0, 0]);
  assert.deepEqual(selectRect(rig.scene, { camera, canvas: rig.canvas, rect: { x: x - 2, y: y - 2, width: 4, height: 4 } }).objects, [box]);
});

test('rigid parts are taken where their joints put them', async (t) => {
  const g = new GltfBuilder();
  // A thin leaf from its hinge at x = 0 to x = 2.
  const corners = [0, -0.5, 0, 2, -0.5, 0, 2, 0.5, 0, 0, 0.5, 0];
  const mesh = g.mesh({ name: 'leaf', primitives: [{
    attributes: { POSITION: g.accessor(corners, 'VEC3', { minMax: true }) },
    indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5125 }),
  }] });
  g.scene([g.node({ name: 'leaf', mesh })]);
  const pack = await openPack(buildPack([{ file: 'leaf.glb', bytes: g.glb(), nodes: ['leaf'] }], { codecs: nodeCodecs }).bytes);
  const content = await pack.content();
  const { skeleton, nodes } = await loadModelAnimations(pack, 'leaf');
  const rig = await open(t);
  const scene = await rig.engine.createScene({
    meshes: content.meshes.map((m) => ({ ...m, pick: true })), materials: content.materials, textures: content.textures,
  });
  const anim = createAnimWorld();
  const inst = anim.add(skeleton, { sink: scene });
  const placed: Trs = { t: [0.5, 0, 0], r: [0, 0, 0, 1] };
  const leaf = scene.add(0, { position: placed.t, jointOffset: inst.jointOffset });
  const spec: CameraSpec = { eye: [0, 0, 8], target: [0, 0, 0], projection: 'perspective', fovY: 0.9, height: 0 };
  const camera = rig.camera(spec);
  const at = (p: V): RectQuery['rect'] => { const [x, y] = project(spec, WHOLE, p); return { x: x - 3, y: y - 3, width: 6, height: 6 }; };
  const take = (p: V): Instance[] => selectRect(scene, { camera, canvas: rig.canvas, rect: at(p) }).objects;
  const draw = () => { anim.update(1 / 60); rig.engine.frame(scene, rig.engine.createCamera(), 16); };
  draw();
  const end: V = [1.8, 0, 0];
  assert.deepEqual(take(applyPoint(placed, end) as V), [leaf], 'shut');
  const turn: [number, number, number, number] = [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)];
  inst.input.r.set(turn, nodeJoint(nodes, 'leaf') * 4);
  inst.dirty = true;
  draw();
  assert.deepEqual(take(applyPoint(placed, end) as V), [], 'no longer where it was shut');
  assert.deepEqual(take([0.5, 1.8, 0]), [leaf], 'where the quarter turn put it');
});

test('bad queries and destroyed scenes are refused', async (t) => {
  const rig = await open(t);
  const camera = rig.camera(PERSPECTIVE);
  const rect = { x: 0, y: 0, width: 1, height: 1 };
  const refuses = (query: unknown, re: RegExp, scene: object = rig.scene) =>
    assert.throws(() => selectRect(scene, query as RectQuery), (e: unknown) => e instanceof EngineError && re.test(e.message));
  refuses({ camera, canvas: rig.canvas, rect: { ...rect, width: Number.NaN } }, /rect/);
  refuses({ camera, canvas: rig.canvas, rect, precision: 'exact' }, /precision/);
  refuses({ camera: {}, canvas: rig.canvas, rect }, /camera/);
  refuses({ camera, canvas: null, rect }, /canvas/);
  refuses({ camera, canvas: rig.canvas, rect }, /createScene/, {});
  rig.scene.destroy();
  refuses({ camera, canvas: rig.canvas, rect }, /destroyed/);
});

// A click is a rectangle of no size: its opposite clip planes coincide, and rounding used to drop the sliver.
for (const spec of [PERSPECTIVE, ORTHOGRAPHIC]) for (const precision of ['geometry', 'bounds'] as const) {
  test(`a rectangle of no width or height takes what it lies on: ${spec.projection}, ${precision}`, async (t) => {
    const rig = await open(t);
    rig.scene.add('box');
    rig.frame();
    const camera = rig.camera(spec), out = createRectSelection(), next = random(11);
    const takes = (x: number, y: number, width: number, height: number): boolean =>
      selectRect(rig.scene, { camera, canvas: rig.canvas, precision, rect: { x, y, width, height } }, out).objects.length === 1;
    let clicks = 0, lines = 0, rows = 0;
    for (let n = 0; n < 3000; n++) {
      const x = 250 + next() * 300, y = 150 + next() * 300;
      // What a square of 0.002 px around the point takes, the point takes.
      if (takes(x - 0.001, y - 0.001, 0.002, 0.002)) { clicks++; assert.ok(takes(x, y, 0, 0), `click at ${x}, ${y}`); }
      if (takes(x - 0.001, y, 0.002, 40)) { lines++; assert.ok(takes(x, y, 0, 40), `line down from ${x}, ${y}`); }
      if (takes(x, y - 0.001, 40, 0.002)) { rows++; assert.ok(takes(x, y, 40, 0), `line across from ${x}, ${y}`); }
    }
    assert.ok(clicks > 300 && lines > 300 && rows > 300, `${clicks} ${lines} ${rows}`);
    assert.ok(!takes(5, 5, 0, 0), 'a click beside everything');
  });
}
