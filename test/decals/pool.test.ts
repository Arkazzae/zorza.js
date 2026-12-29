// The decal pool and its pictures (src/decals/pool.ts, images.ts), without a GPU: the box a record describes, the order
// and the limit, fades, a parent's pose, the cluster lists against a brute-force search, and what the texture layers
// keep of a flat normal and a low roughness.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import * as mat4 from '../../src/core/math/mat4.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import { CLUSTER_X, CLUSTER_Y, CLUSTER_Z, DECAL_GRID_AT, DECAL_LIST_AT, DECAL_VEC4 } from '../../src/render/decal-layout.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { buildDecalMaterials, type DecalPixels } from '../../src/decals/images.ts';
import { DecalPool, decalLayout, decalRotation, type DecalLook, type ParentPose } from '../../src/decals/pool.ts';
import type { Instance } from '../../src/scene/instance.ts';

const LOOK: DecalLook = {
  color: [1, 1, 1, 1], emissive: [0, 0, 0], roughness: 1, metallic: 1, colorWeight: 1, roughnessWeight: 0, metallicWeight: 0,
  normalScale: 0, colorLayer: -1, surfaceLayer: -1,
};
const NONE: ParentPose = () => -1;
const pool = (max = 8, parent: ParentPose = NONE): DecalPool => new DecalPool(max, [LOOK], new Map([['a', 0]]), 64, parent);

function camera(eye: [number, number, number] = [0, 0, 10]): Camera {
  const view = mat4.lookAt(mat4.create(), eye, [0, 0, 0], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 16 / 9, 0.1);
  return { view, proj, near: 0.1 } as unknown as Camera;
}

/** Row 0 to 2 of record i applied to a world point: the point in the box's [-1, 1] cube. */
function local(p: DecalPool, i: number, point: readonly number[]): number[] {
  const at = (decalLayout(p.max).recordsAt + i * DECAL_VEC4) * 4;
  return [0, 1, 2].map((r) => p.data[at + r * 4] * point[0] + p.data[at + r * 4 + 1] * point[1] + p.data[at + r * 4 + 2] * point[2] + p.data[at + r * 4 + 3]);
}

const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-5): void => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < eps, `${Array.from(a)} is not ${Array.from(b)}`);
};

test('a record maps the box onto the cube: a wall decal of 2 × 1 × 0.5 m', () => {
  const p = pool();
  // A wall facing +X: the decal's right is -Z, its up +Y, and its depth runs along X.
  p.add({ material: 'a', position: [3, 1, 0], normal: [1, 0, 0], size: [2, 1, 0.5] });
  p.prepare(camera(), 0);
  near(local(p, 0, [3, 1, 0]), [0, 0, 0]);
  near(local(p, 0, [3, 1.5, -1]), [1, 1, 0]);
  near(local(p, 0, [3.25, 0.5, 1]), [-1, -1, 1]);
  const at = decalLayout(8).recordsAt * 4;
  near(p.data.slice(at + 12, at + 15), [1, 0, 0]);
  assert.equal(p.data[3], decalLayout(8).recordsAt, 'the header says where the records start');
  assert.equal(p.data[2], 1);
});

test('decalRotation: +Z is the normal, up is the world up on walls and world -Z on a floor; the angle turns about it', () => {
  const axis = (q: Float32Array, i: number): number[] => {
    const [x, y, z, w] = q;
    return i === 0 ? [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)]
      : i === 1 ? [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)]
        : [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)];
  };
  const q = new Float32Array(4);
  for (const n of [[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 0, -1], [3, 0, 4]]) {
    decalRotation(q, n, 0);
    const length = Math.hypot(n[0], n[1], n[2]);
    near(axis(q, 2), n.map((v) => v / length));
    near(axis(q, 1), [0, 1, 0]);
  }
  decalRotation(q, [0, 1, 0], 0);
  near(axis(q, 2), [0, 1, 0]);
  near(axis(q, 1), [0, 0, -1]);
  decalRotation(q, [0, -1, 0], 0);
  near(axis(q, 2), [0, -1, 0]);
  near(axis(q, 1), [0, 0, 1]);
  decalRotation(q, [0, 0, 1], Math.PI / 2);
  near(axis(q, 0), [0, 1, 0]);
  near(axis(q, 1), [-1, 0, 0]);
});

test('a full pool drops its oldest, later decals come later, and a dead handle reaches nothing', () => {
  const p = pool(3);
  const at = (x: number) => p.add({ material: 0, position: [x, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
  const first = at(1), second = at(2), third = at(3);
  const fourth = at(4);
  assert.equal(p.count, 3);
  assert.deepEqual([first.alive, second.alive, third.alive, fourth.alive], [false, true, true, true]);
  // The fourth took the first's entry: the old handle must not move it.
  first.set({ position: [99, 0, 0] });
  first.remove();
  p.prepare(camera(), 0);
  assert.equal(p.count, 3);
  for (const [i, x] of [[0, 2], [1, 3], [2, 4]]) near(local(p, i, [x, 0, 0]), [0, 0, 0]);
  third.remove();
  third.remove();
  p.prepare(camera(), 0);
  near(local(p, 1, [4, 0, 0]), [0, 0, 0]);
  p.clear();
  p.prepare(camera(), 0);
  assert.equal(p.data[2], 0);
  assert.equal(second.alive, false);
});

test('fadeOut follows the scene time from the next frame and removes the decal at the end; visibility and opacity 0 draw nothing', () => {
  const p = pool();
  const d = p.add({ material: 'a', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1], opacity: 0.8 });
  const alpha = (): number => p.data[decalLayout(8).recordsAt * 4 + 19];
  p.prepare(camera(), 5);
  near([alpha()], [0.8]);
  d.fadeOut(2);
  p.prepare(camera(), 6);
  near([alpha()], [0.8]);
  p.prepare(camera(), 7);
  near([alpha()], [0.4]);
  p.prepare(camera(), 8.1);
  assert.equal(d.alive, false);
  assert.equal(p.data[2], 0);

  const hidden = p.add({ material: 'a', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1], visibility: 0b10 });
  p.prepare(camera(), 9, 0b01);
  assert.equal(p.data[2], 0);
  p.prepare(camera(), 9, 0b11);
  assert.equal(p.data[2], 1);
  p.prepare(camera(), 9, 0);
  assert.equal(p.data[2], 0);
  hidden.set({ visibility: 1, opacity: 0 });
  p.prepare(camera(), 9);
  assert.equal(p.data[2], 0);
});

test('every point of every box finds its decal in the cluster of that point', () => {
  let seed = 7;
  const rand = (lo: number, hi: number): number => { seed = (seed * 48271) % 2147483647; return lo + (seed / 2147483647) * (hi - lo); };
  const p = pool(256);
  const boxes: { centre: number[]; size: number[]; normal: number[] }[] = [];
  for (let i = 0; i < 200; i++) {
    const box = { centre: [rand(-8, 8), rand(-4, 4), rand(-20, 6)], size: [rand(0.1, 3), rand(0.1, 3), rand(0.1, 1)], normal: [rand(-1, 1), rand(-1, 1), rand(0.1, 1)] };
    boxes.push(box);
    p.add({ material: 0, position: box.centre, size: box.size, normal: box.normal });
  }
  const cam = camera();
  p.prepare(cam, 0);
  assert.equal(p.overflow, 0);
  const viewProj = mat4.mul(mat4.create(), cam.proj, cam.view);
  const scale = p.data[0], bias = p.data[1];
  let tested = 0;
  boxes.forEach((box, index) => {
    const q = decalRotation(new Float32Array(4), box.normal, 0);
    for (let k = 0; k < 40; k++) {
      const v = [rand(-0.5, 0.5) * box.size[0], rand(-0.5, 0.5) * box.size[1], rand(-0.5, 0.5) * box.size[2]];
      const t = [2 * (q[1] * v[2] - q[2] * v[1]), 2 * (q[2] * v[0] - q[0] * v[2]), 2 * (q[0] * v[1] - q[1] * v[0])];
      const w = [
        box.centre[0] + v[0] + q[3] * t[0] + q[1] * t[2] - q[2] * t[1], box.centre[1] + v[1] + q[3] * t[1] + q[2] * t[0] - q[0] * t[2],
        box.centre[2] + v[2] + q[3] * t[2] + q[0] * t[1] - q[1] * t[0],
      ];
      assert.ok(local(p, index, w).every((c) => Math.abs(c) <= 1.0001), 'the point is in the box');
      const clip = [0, 1, 3].map((r) => viewProj[r] * w[0] + viewProj[4 + r] * w[1] + viewProj[8 + r] * w[2] + viewProj[12 + r]);
      const depth = -(cam.view[2] * w[0] + cam.view[6] * w[1] + cam.view[10] * w[2] + cam.view[14]);
      const nx = clip[0] / clip[2], ny = clip[1] / clip[2];
      if (depth < 0.1 || Math.abs(nx) > 1 || Math.abs(ny) > 1) continue;
      // As the shader finds its cell (shaders/decals.wgsl.ts).
      const slice = Math.min(CLUSTER_Z - 1, Math.max(0, Math.floor(Math.log2(depth) * scale + bias)));
      const tx = Math.min(CLUSTER_X - 1, Math.floor((nx * 0.5 + 0.5) * CLUSTER_X)), ty = Math.min(CLUSTER_Y - 1, Math.floor((0.5 - ny * 0.5) * CLUSTER_Y));
      const cell = (slice * CLUSTER_Y + ty) * CLUSTER_X + tx;
      const first = p.data[DECAL_GRID_AT * 4 + cell * 2], count = p.data[DECAL_GRID_AT * 4 + cell * 2 + 1];
      const list = Array.from(p.data.subarray(DECAL_LIST_AT * 4 + first, DECAL_LIST_AT * 4 + first + count));
      assert.ok(list.includes(index), `decal ${index} is not in the cell of its own point`);
      assert.deepEqual(list, [...list].sort((a, b) => a - b), 'a cell lists its decals oldest first');
      tested++;
    }
  });
  assert.ok(tested > 2000, `${tested} points were on screen`);
});

test('an unchanged pool under an unchanged camera uploads nothing, and a moved decal uploads its record', () => {
  const p = pool();
  const d = p.add({ material: 0, position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
  const cam = camera();
  p.prepare(cam, 0);
  assert.deepEqual([...p.changed], [0, p.data.length], 'the first upload is the whole buffer');
  p.prepare(cam, 1);
  assert.deepEqual([...p.changed], [0, 0]);
  d.set({ opacity: 0.5 });
  p.prepare(cam, 2);
  const at = decalLayout(8).recordsAt * 4;
  assert.ok(p.changed[0] >= at - 4 && p.changed[0] <= at && p.changed[1] === at + DECAL_VEC4 * 4, `${p.changed}`);
});

test('a parented decal rides its parent, hides with it and leaves with it', () => {
  // Position, uniform scale, quaternion, per-axis ratios; state: -1 gone, 0 hidden, 1 drawn.
  const pose = [10, 0, 0, 2, 0, 0, 0, 1, 1, 1, 1];
  let state = 1;
  const parent = {} as Instance;
  const p = pool(8, (of, out) => { assert.equal(of, parent); out.set(pose); return state; });
  const d = p.add({ material: 0, position: [11, 0, 0], normal: [1, 0, 0], size: [1, 1, 1], parent });
  p.prepare(camera(), 0);
  near(local(p, 0, [11, 0, 0]), [0, 0, 0]);
  // The parent turns a quarter about Y and moves: 1 m along its +X becomes 1 m along -Z, and its normal with it.
  pose.splice(0, 8, 0, 5, 0, 2, 0, Math.SQRT1_2, 0, Math.SQRT1_2);
  p.prepare(camera(), 1);
  near(local(p, 0, [0, 5, -1]), [0, 0, 0]);
  const at = decalLayout(8).recordsAt * 4;
  near(p.data.slice(at + 12, at + 15), [0, 0, -1]);
  // Twice the scale: twice as far from its origin, and twice as wide.
  pose[3] = 4;
  p.prepare(camera(), 2);
  near(local(p, 0, [0, 5, -2]), [0, 0, 0]);
  near(local(p, 0, [1, 5, -2]), [-1, 0, 0]);
  state = 0;
  p.prepare(camera(), 3);
  assert.equal(p.data[2], 0);
  state = 1;
  p.prepare(camera(), 4);
  assert.equal(p.data[2], 1);
  state = -1;
  p.prepare(camera(), 5);
  assert.equal(d.alive, false);
  assert.equal(p.count, 0);
  assert.throws(() => p.add({ material: 0, position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1], parent }), /alive/);
});

test('bad input is refused and names the field', () => {
  const p = pool();
  const good = { material: 0, position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] };
  assert.throws(() => p.add({ ...good, material: 'no' }), /no material "no"/);
  assert.throws(() => p.add({ ...good, position: [0, NaN, 0] }), /position/);
  assert.throws(() => p.add({ ...good, size: [1, 0, 1] }), /size/);
  assert.throws(() => p.add({ ...good, normal: [0, 0, 0] }), /normal/);
  assert.throws(() => p.add({ ...good, rotation: [0, 0, 0, 1] }), /not both/);
  assert.throws(() => p.add({ material: 0, position: [0, 0, 0], size: [1, 1, 1] }), /rotation or normal/);
  assert.throws(() => p.add({ ...good, opacity: 2 }), /opacity/);
  assert.throws(() => p.add({ ...good, angleFade: [1, 0.5] }), /angleFade/);
  assert.throws(() => p.add({ ...good, lightMask: 1.5 }), /lightMask/);
  const d = p.add(good);
  assert.throws(() => d.fadeOut(-1), /seconds/);
  assert.throws(() => d.set({ size: [1, 1] }), /size/);
  assert.equal(p.count, 1, 'a refused add leaves nothing behind');
  assert.throws(() => pool(0), /max/);
  assert.throws(() => pool(2000), /max/);
});

const fill = (size: number, texel: readonly number[]): DecalPixels => ({
  width: size, height: size, data: Uint8Array.from({ length: size * size * 4 }, (_, i) => texel[i & 3]),
});

test('a flat normal stays flat and a roughness of 0.05 survives, in every mip level', () => {
  const { looks, textures } = buildDecalMaterials(
    [{ name: 'gloss', normalMap: fill(8, [128, 128, 255, 255]), ormMap: fill(8, [255, Math.round(0.05 * 255), 0, 255]) }], 8,
  );
  const layer = looks[0].surfaceLayer;
  assert.equal(textures.levels.length, 4);
  textures.levels.forEach((bytes, level) => {
    const side = 8 >> level;
    const t = bytes.subarray(layer * side * side * 4, layer * side * side * 4 + 4);
    // The sampler decodes sRGB, the shader encodes it back (decalBytes): the byte again.
    const stored = [0, 1, 2].map((c) => {
      const linear = srgbToLinear(t[c] / 255);
      return linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
    });
    const x = (stored[0] - 128 / 255) * 2, y = (stored[1] - 128 / 255) * 2;
    assert.ok(Math.asin(Math.hypot(x, y)) * 180 / Math.PI < 0.2, `level ${level}: ${x}, ${y}`);
    assert.ok(Math.abs(stored[2] - 0.05) < 0.002, `level ${level}: roughness ${stored[2]}`);
    assert.equal(t[3], 0);
  });
});

test('colour layers are premultiplied by their coverage, so mips keep no halo of what nothing covers', () => {
  // Left half opaque red, right half fully transparent green.
  const data = new Uint8Array(2 * 2 * 4);
  data.set([255, 0, 0, 255, 0, 255, 0, 0, 255, 0, 0, 255, 0, 255, 0, 0]);
  const { textures, looks } = buildDecalMaterials([{ name: 'half', map: { width: 4, height: 4, data: Uint8Array.from({ length: 64 }, (_, i) => data[((i >> 2) % 4 < 2 ? 0 : 4) + (i & 3)]) } }], 4);
  const top = textures.levels[textures.levels.length - 1];
  assert.equal(looks[0].colorLayer, 0);
  // Half the coverage, and half of linear red (sRGB 188), no green.
  assert.deepEqual([...top], [188, 0, 0, 128]);
});

test('materials are checked, and each changes only what it names', () => {
  const map = fill(4, [10, 20, 30, 255]);
  const { looks, textures, names } = buildDecalMaterials([
    { name: 'paint', map },
    { name: 'wet', map, keepColor: true, roughness: 0.1 },
    { name: 'glow', color: [1, 0, 0, 0.5], emissive: [2, 0, 0] },
  ], 4);
  assert.deepEqual(looks.map((l) => [l.colorWeight, l.roughnessWeight, l.metallicWeight, l.normalScale, l.colorLayer, l.surfaceLayer]),
    [[1, 0, 0, 0, 0, -1], [0, 1, 0, 0, 1, -1], [1, 0, 0, 0, -1, -1]]);
  assert.equal(textures.layers, 2);
  assert.equal(names.get('glow'), 2);
  assert.equal(buildDecalMaterials([{ name: 'plain', color: [1, 1, 1, 1] }], 4).textures.layers, 1);
  assert.throws(() => buildDecalMaterials([], 4), /1 to 64/);
  assert.throws(() => buildDecalMaterials([{ name: 'a' }], 5), /power of two/);
  assert.throws(() => buildDecalMaterials([{ name: 'a' }, { name: 'a' }], 4), /twice/);
  assert.throws(() => buildDecalMaterials([{ name: 'a', map: fill(8, [0, 0, 0, 0]) }], 4), /4 × 4 RGBA/);
  assert.throws(() => buildDecalMaterials([{ name: 'a', roughness: 2 }], 4), /roughness/);
  assert.throws(() => buildDecalMaterials([{ name: 'a', normalScale: 1 }], 4), /normalMap/);
});

test('a second fadeOut goes on from the opacity the decal has', () => {
  const p = pool(), alpha = (): number => p.data[decalLayout(8).recordsAt * 4 + 19];
  const d = p.add({ material: 0, position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
  d.fadeOut(1);
  p.prepare(camera(), 0);
  p.prepare(camera(), 0.75);
  near([alpha()], [0.25]);
  d.fadeOut(2);
  p.prepare(camera(), 1);
  near([alpha()], [0.25]);
  p.prepare(camera(), 2);
  near([alpha()], [0.125]);
});

test('a parent scaled to nothing leaves an attached decal its place in the parent', () => {
  const pose = [0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1];
  const parent = {} as Instance;
  const p = pool(8, (_, out) => { out.set(pose); return 1; });
  const d = p.add({ material: 0, position: [0.5, 0, 0], normal: [0, 0, 1], size: [1, 1, 1], parent });
  p.prepare(camera(), 0);
  pose[3] = 0;
  p.prepare(camera(), 1);
  assert.equal(p.data[2], 0, 'a box of no size is not listed');
  d.set({ opacity: 0.5 });
  d.set({ position: [3, 0, 0] });
  p.prepare(camera(), 2);
  assert.equal(p.data[2], 0, 'a change does not draw it at its full size');
  // Attached while the parent is nothing: the pose given is the one at scale 1.
  const late = p.add({ material: 0, position: [0, 2, 0], normal: [0, 0, 1], size: [1, 1, 1], parent });
  p.prepare(camera(), 3);
  pose[3] = 1;
  p.prepare(camera(), 4);
  // What was given while the parent was nothing counts as at scale 1.
  near(local(p, 0, [3, 0, 0]), [0, 0, 0]);
  near(local(p, 1, [0, 2, 0]), [0, 0, 0]);
  near(local(p, 1, [0.5, 2, 0]), [1, 0, 0]);
  assert.equal(late.alive, true);
});

test('what set gives while the parent is at scale 0 holds when it has a scale again, and nothing is drawn meanwhile', () => {
  const pose = [0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  const parent = {} as Instance;
  const p = pool(8, (_, out) => { out.set(pose); return 1; });
  const d = p.add({ material: 0, position: [0, 2, 0], normal: [0, 0, 1], size: [1, 1, 1], parent });
  p.prepare(camera(), 0);
  assert.equal(p.data[2], 0, 'attached to a parent at scale 0');
  d.set({ size: [2, 2, 2] });
  p.prepare(camera(), 1);
  assert.equal(p.data[2], 0);
  pose[3] = 1;
  p.prepare(camera(), 2);
  near(local(p, 0, [0, 2, 0]), [0, 0, 0]);
  near(local(p, 0, [1, 2, 0]), [1, 0, 0]);
});

test('position and size given in one call hold on a parent that is flat on one axis', () => {
  const pose = [0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1];
  const parent = {} as Instance;
  const p = pool(8, (_, out) => { out.set(pose); return 1; });
  const d = p.add({ material: 0, position: [0, 2, 0], normal: [0, 0, 1], size: [1, 1, 1], parent });
  p.prepare(camera(), 0);
  pose[9] = 0;
  p.prepare(camera(), 1);
  d.set({ position: [3, 4, 0], size: [2, 2, 2] });
  p.prepare(camera(), 2);
  // Flat on y, the box lies on the parent's plane.
  near(local(p, 0, [3, 0, 0]), [0, 0, 0]);
  pose[9] = 1;
  p.prepare(camera(), 3);
  near(local(p, 0, [3, 4, 0]), [0, 0, 0]);
  near(local(p, 0, [4, 4, 0]), [1, 0, 0]);
});

for (const to of ['another parent', 'the world'] as const) {
  test(`a decal that leaves a parent at scale 0 for ${to} without a size takes the size it was given`, () => {
    const poses = new Map<object, number[]>();
    const parentAt = (scale: number): Instance => {
      const of = {} as Instance;
      poses.set(of, [0, 0, 0, scale, 0, 0, 0, 1, 1, 1, 1]);
      return of;
    };
    const first = parentAt(1), second = parentAt(2);
    const p = pool(8, (of, out) => { out.set(poses.get(of)!); return 1; });
    const d = p.add({ material: 0, position: [0, 2, 0], normal: [0, 0, 1], size: [2, 2, 2], parent: first });
    p.prepare(camera(), 0);
    poses.get(first)![3] = 0;
    p.prepare(camera(), 1);
    assert.equal(p.data[2], 0);
    d.set({ parent: to === 'the world' ? null : second, position: [0, 2, 0] });
    p.prepare(camera(), 2);
    assert.equal(p.data[2], 1);
    near(local(p, 0, [1, 2, 0]), [1, 0, 0]);
  });
}
