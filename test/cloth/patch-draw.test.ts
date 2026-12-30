import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { clothPatches } from '../../src/cloth/patches.ts';
import { PatchDrawing } from '../../src/cloth/patch-draw.ts';
import { Surface } from '../../src/cloth/surface.ts';
import { EngineError } from '../../src/core/assert.ts';
import { drawn, fakeScene } from './scene.ts';

const columns = 13, rows = 49, count = columns * rows, first = 301;

/** Three patches on an off-centre sheet with its lining 6 cm from the simulated surface. */
function sheet(blend = false) {
  const points = new Float64Array(count * 3);
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    const i = r * columns + c, x = c * 0.1, y = 0.1 * (rows - r);
    points.set([x, y, 0], i * 3);
    positions.push(x, y, 0.06);
    normals.push(0, 0, 1);
    uvs.push(c, r);
    const previous = r > 0 && blend ? 0.4 : 0;
    joints.push(i, r > 0 ? i - columns : 0, 0, 0);
    weights.push(1 - previous, previous, 0, 0);
    if (r < rows - 1 && c < columns - 1) indices.push(i, i + columns, i + 1, i + 1, i + columns, i + columns + 1);
  }
  const submeshes = [{ firstIndex: 0, indexCount: indices.length, material: 0 }];
  const patches = clothPatches({ name: 'lining', positions, normals, uvs, joints, weights, indices, submeshes }, { columns, rows, points });
  return { surface: new Surface(points, columns, rows), points, patches, packed: patches.map(p => buildMesh(p.mesh)) };
}

/** A palette shared by several objects, with room on both sides of the allocation. */
function palette(failAt = -1) {
  const scene = fakeScene(), objects: ReturnType<typeof fakeScene>[] = [];
  const adds: [number | string, number | undefined, number | undefined][] = [], allocations: number[] = [], releases: number[] = [], marks: number[] = [];
  let joints = new Float32Array((first + count + 1) * 12).fill(NaN);
  Object.defineProperty(scene, 'joints', { get: () => joints });
  scene.allocateJoints = n => { allocations.push(n); return first; };
  scene.add = (mesh, options) => {
    if (objects.length === failAt) throw new Error('missing mesh');
    const object = fakeScene();
    objects.push(object);
    adds.push([mesh, options?.jointOffset, options?.visibility]);
    return object.add(mesh, options);
  };
  scene.freeJoints = (i, n) => {
    assert.ok(objects.every(o => o.object.removed), 'all instances gone before the range can be reused');
    releases.push(i, n);
  };
  scene.markJoints = (i, n) => { marks.push(i, n); };
  return { scene, objects, adds, allocations, releases, marks, grow() { joints = new Float32Array(joints.length * 2).fill(NaN); } };
}

test('one range carries three meshes by index and by name, and a scene growing its palette keeps the cloth', () => {
  const { surface, patches, points } = sheet(), rig = palette();
  const drawing = new PatchDrawing(rig.scene, surface, [patches[0], { ...patches[1], id: 8 }, patches[2]], { visibility: 4 });
  assert.deepEqual(rig.allocations, [count]);
  assert.deepEqual(rig.adds, [['lining/0', first, 4], [8, first + 4 * rows, 4], ['lining/2', first + 8 * rows, 4]]);
  const previous = rig.scene.joints;
  rig.grow();
  drawing.write(points);
  assert.deepEqual(rig.marks, [first, count]);
  const after = rig.scene.joints;
  assert.ok(previous.every(Number.isNaN));
  assert.ok(after.subarray(first * 12, (first + count) * 12).every(Number.isFinite));
  assert.ok(after.subarray(0, first * 12).every(Number.isNaN));
  assert.ok(after.subarray((first + count) * 12).every(Number.isNaN));
  drawing.release();
  drawing.release();
  after.fill(42);
  drawing.write(points);
  assert.ok(after.every(x => x === 42));
  assert.deepEqual(rig.marks, [first, count]);
  assert.deepEqual(rig.releases, [first, count]);
});

test('the sphere around each mesh follows the whole pose, including vertices away from the simulated points', () => {
  const { surface, patches, points, packed } = sheet(), rig = palette();
  const drawing = new PatchDrawing(rig.scene, surface, patches);
  for (const stretch of [1, 25, 0.25]) {
    const pose = points.slice();
    for (let v = 0; v < count; v++) {
      pose[v * 3] = 100 + points[v * 3] * stretch;
      pose[v * 3 + 1] = -20 + points[v * 3 + 1] * stretch;
      pose[v * 3 + 2] = 11;
    }
    drawing.write(pose);
    for (let i = 0; i < patches.length; i++) {
      const part = patches[i], mesh = packed[i], object = rig.objects[i].object;
      const scene = { ...rig.scene, object }, { x, y, z } = object.position;
      const centre = [x, y, z].map((p, k) => p + object.scale * Math.fround((mesh.aabbMin[k] + mesh.aabbMax[k]) / 2));
      const radius = object.scale * Math.fround(Math.hypot(...centre.map((_, k) => mesh.aabbMax[k] - mesh.aabbMin[k])) / 2);
      if (stretch === 25) assert.ok(object.scale > 20, `scale ${object.scale}, r ${radius}, centre ${centre}`);
      if (stretch < 1) assert.equal(object.scale, 1);
      const { uvs } = part.mesh;
      for (let v = 0; v < uvs.length / 2; v++) {
        const p = drawn(scene, mesh, v, first + part.firstJoint), j = (uvs[v * 2 + 1] * columns + uvs[v * 2]) * 3;
        assert.ok(Math.hypot(p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]) <= radius, `outside sphere at ${p}`);
        assert.ok(Math.abs(p[0] - pose[j]) < 0.001 && Math.abs(p[1] - pose[j + 1]) < 0.001);
        assert.ok(Math.abs(p[2] - 11.06) < 1e-5, 'lining keeps its offset');
      }
    }
  }
  drawing.release();
});

test('a folded cloth far from zero keeps blended vertices inside the sphere after rounding the object pose', () => {
  const { surface, patches, points, packed } = sheet(true), rig = palette(), direct = fakeScene();
  const drawing = new PatchDrawing(rig.scene, surface, patches);
  const origin = Float64Array.of(1e6, 8e5, -2e6), pose = points.slice();
  direct.object.position.set(origin[0], origin[1], origin[2]);
  for (let i = 0; i < pose.length; i += 3) {
    pose[i] = origin[0] + points[i] * 4;
    pose[i + 1] += origin[1];
    pose[i + 2] = origin[2] + Math.sin(points[i] * 6 + points[i + 1]) * 2;
  }
  surface.write(pose, origin, direct.joints, first * 12);
  drawing.write(pose);
  for (let i = 0; i < patches.length; i++) {
    const mesh = packed[i], offset = first + patches[i].firstJoint, object = rig.objects[i].object;
    const scene = { ...rig.scene, object }, { x, y, z } = object.position;
    const centre = [x, y, z].map((p, k) => p + object.scale * Math.fround((mesh.aabbMin[k] + mesh.aabbMax[k]) / 2));
    const radius = object.scale * Math.fround(Math.hypot(...centre.map((_, k) => mesh.aabbMax[k] - mesh.aabbMin[k])) / 2);
    for (let v = 0; v < mesh.vertices.length / 32; v++) {
      const actual = drawn(scene, mesh, v, offset), expected = drawn(direct, mesh, v, offset);
      assert.ok(Math.hypot(...actual.map((p, k) => p - centre[k])) <= radius);
      assert.ok(Math.hypot(...actual.map((p, k) => p - expected[k])) < 1e-5);
    }
  }
  drawing.release();
});

test('a failed add releases the one range and removes earlier patches', () => {
  const { surface, patches } = sheet();
  for (const failAt of [0, 1, 2]) {
    const rig = palette(failAt);
    assert.throws(() => new PatchDrawing(rig.scene, surface, patches), /missing mesh/);
    assert.equal(rig.objects.length, failAt);
    assert.deepEqual(rig.allocations, [count]);
    assert.deepEqual(rig.releases, [first, count]);
  }
});

test('losing a patch outside the cloth releases the rest on the next write', () => {
  const { surface, patches, points } = sheet(), rig = palette();
  const drawing = new PatchDrawing(rig.scene, surface, patches);
  drawing.objects[1].remove();
  drawing.write(points);
  drawing.release();
  assert.deepEqual(rig.releases, [first, count]);
  assert.equal(rig.marks.length, 0);
});

test('invalid joint ranges and mismatched boxes are refused before owning any resources', () => {
  const { surface, patches } = sheet(), rig = palette();
  const bad = patches[1];
  assert.throws(() => new PatchDrawing(rig.scene, surface, []), EngineError);
  for (const firstJoint of [-1, 0.1, NaN, count, count - 2]) {
    assert.throws(() => new PatchDrawing(rig.scene, surface, [{ ...bad, firstJoint }]), EngineError);
  }
  const ranges = { ...bad.mesh.ranges, aabbMin: [-1, -1, -1] };
  assert.throws(() => new PatchDrawing(rig.scene, surface, [patches[0], { ...bad, mesh: { ...bad.mesh, ranges } }]), /share/);
  assert.equal(rig.allocations.length, 0);
  assert.equal(rig.objects.length, 0);
});
