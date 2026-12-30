import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { clothPatches, type HungMesh, type NetShape } from '../../src/cloth/patches.ts';
import { netFrames, Surface } from '../../src/cloth/surface.ts';
import { EngineError } from '../../src/core/assert.ts';
import { drawn, fakeScene } from './scene.ts';

function net(columns: number, rows: number): NetShape {
  const points = new Float64Array(columns * rows * 3);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) points.set([c * 0.1, -r * 0.1, 0], (r * columns + c) * 3);
  return { columns, rows, points };
}

/** A flat mesh with one vertex on every point of a net, and a second material on its lower half. */
function hung(columns: number, rows: number): HungMesh {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    const i = r * columns + c;
    positions.push(c * 0.1, -r * 0.1, 0); normals.push(0, 0, 1); uvs.push(c, r); joints.push(i, 0, 0, 0); weights.push(1, 0, 0, 0);
    if (r < rows - 1 && c < columns - 1) indices.push(i, i + columns, i + 1, i + 1, i + columns, i + columns + 1);
  }
  const half = Math.floor((rows - 1) / 2) * (columns - 1) * 6;
  return { name: 'net', positions, normals, uvs, joints, weights, indices, submeshes: [{ firstIndex: 0, indexCount: half, material: 4 }, { firstIndex: half, indexCount: indices.length - half, material: 1 }] };
}

test('a net above 256 points becomes patches that hold every triangle once', () => {
  const columns = 51, rows = 40, mesh = hung(columns, rows), patches = clothPatches(mesh, net(columns, rows)), seen = new Map<string, number>();
  // Six columns of 40 are 240 joints, which is five columns of cells, and there are 50 of these.
  assert.equal(patches.length, 10);
  for (const { mesh: part, firstJoint } of patches) {
    const { positions, joints, submeshes } = part, indices = part.indices;
    assert.ok(Math.max(...Array.from(joints)) < 256);
    for (const { firstIndex, indexCount, material } of submeshes) for (let i = firstIndex; i < firstIndex + indexCount; i += 3) {
      const corners = [0, 1, 2].map((k) => {
        const v = indices[i + k], joint = firstJoint + joints[v * 4], point = joint % rows * columns + Math.floor(joint / rows);
        // The joint is the point of the net on which the vertex lies.
        for (const [k, want] of [point % columns * 0.1, -Math.floor(point / columns) * 0.1].entries()) assert.ok(Math.abs(positions[v * 3 + k] - want) < 1e-12);
        return point;
      });
      const key = `${corners.join()} ${material}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  const wanted = mesh.submeshes.flatMap(({ firstIndex, indexCount, material }) => Array.from({ length: indexCount / 3 }, (_, t) => `${[0, 1, 2].map((k) => mesh.indices[firstIndex + t * 3 + k]).join()} ${material}`));
  assert.deepEqual([...seen.keys()].sort(), wanted.sort());
  assert.ok([...seen.values()].every((n) => n === 1));
});

test('all patches count their places in one box, so a shared column is the same number in both', () => {
  const patches = clothPatches(hung(33, 33), net(33, 33));
  assert.ok(patches.length > 1);
  for (const { mesh } of patches) assert.deepEqual(mesh.ranges, patches[0].mesh.ranges);
});

test('a small net stays one mesh, and one that no object can hold is refused', () => {
  const [only, ...others] = clothPatches(hung(25, 9), net(25, 9));
  assert.deepEqual([only.mesh.name, only.firstJoint, others.length], ['net', 0, 0]);
  assert.throws(() => clothPatches(hung(3, 129), net(3, 129)), /cloth: 'net': 129 rows/);
  const wide = hung(12, 51);
  assert.throws(() => clothPatches({ ...wide, indices: [0, 12, 9], submeshes: [{ firstIndex: 0, indexCount: 3, material: 0 }] }, net(12, 51)), /goes over 10 columns/);
});

test('triangles are drawn column by column, or a thin curtain shows a rung for every row', () => {
  const columns = 11, rows = 7, mesh = hung(columns, rows), whole = { ...mesh, submeshes: [{ firstIndex: 0, indexCount: mesh.indices.length, material: 0 }] };
  const { positions, indices } = clothPatches(whole, net(columns, rows))[0].mesh, list = indices, drawn: number[] = [];
  for (let i = 0; i < list.length; i += 3) drawn.push(Math.round(Math.min(...[0, 1, 2].map((k) => positions[list[i + k] * 3])) * 10));
  // Twelve triangles in each of the ten columns of cells.
  assert.deepEqual(drawn, Array.from({ length: 120 }, (_, i) => Math.floor(i / 12)));
});

test('two objects draw a shared column at exactly the same places after packing and skinning', () => {
  const columns = 9, rows = 49, mesh = hung(columns, rows);
  const colors = Uint8Array.from({ length: columns * rows * 4 }, (_, i) => i % 256);
  const patches = clothPatches({ ...mesh, colors }, net(columns, rows));
  assert.equal(patches.length, 2);
  // A different translation for each point exposes a wrong joint index even on an otherwise flat sheet.
  const scene = fakeScene();
  for (let i = 0; i < columns * rows; i++) {
    scene.joints.set([1, 0, 0, i / 1024, 0, 1, 0, 0, 0, 0, 1, i / 64], 12 * i);
  }
  const seam = patches.map(({ mesh: part, firstJoint }) => {
    const packed = buildMesh(part), byRow = new Map<number, number[]>();
    for (let i = 0; i < part.uvs.length; i += 2) {
      if (part.uvs[i] !== 4) continue;
      const row = part.uvs[i + 1], v = i / 2, original = row * columns + 4;
      const place = drawn(scene, packed, v, firstJoint);
      assert.equal(place[2], (4 * rows + row) / 64);
      assert.deepEqual(packed.vertices.slice(v * 32 + 20, v * 32 + 24), colors.slice(original * 4, original * 4 + 4));
      byRow.set(row, place);
    }
    assert.equal(byRow.size, rows);
    return byRow;
  });
  assert.deepEqual(seam[0], seam[1]);
});

test('each point carries half the offset along the fabric and the full height above it', () => {
  const shape = net(3, 3), surface = new Surface(shape.points, 3, 3);
  const mesh = hung(3, 3), positions = Array.from(mesh.positions), joints = Array.from(mesh.joints), weights = Array.from(mesh.weights);
  positions.splice(0, 3, 0.02, -0.07, 0.03);
  joints.splice(0, 4, 0, 1, 3, 4);
  weights.splice(0, 4, 3, 2, 1, 2);
  const part = clothPatches({ ...mesh, positions, joints, weights }, shape)[0].mesh;
  const v = Array.from(part.uvs).findIndex((u, i) => i % 2 === 0 && u === 0 && part.uvs[i + 1] === 0) / 2;
  // The four points have their centre at (0.05, -0.0375, 0). The mesh starts twice as far from it in the plane.
  for (const [k, x] of [-0.01, -0.1025, 0.03].entries()) assert.ok(Math.abs(part.positions[v * 3 + k] - x) < 1e-12);
  assert.deepEqual(Array.from(part.weights).slice(v * 4, v * 4 + 4), [3 / 8, 2 / 8, 1 / 8, 2 / 8]);
  for (const [k, x] of [2.5, 0, 0, 0, -2.5, 0, 0, 0, -1].entries()) assert.ok(Math.abs(surface.shares[36 + k] - x) < 1e-12);
});

test('a folded net carries a lining off its surface without changing the original position or normal at rest', () => {
  const points = new Float64Array([0, 0, 0, 1, 0, 0.1, 0.1, -1, 0, 0.8, -1, 0.6]);
  const surface = new Surface(points, 2, 2), weights = [0.2, 0.4, 0.1, 0.3];
  const position = [0.7, -0.4, 0.32], normal = [0.5, 0, -1], place = position.slice(), facing = normal.slice();
  surface.hang(place, facing, [0, 1, 2, 3], weights, 0);
  const result = [0, 0, 0], direction = [0, 0, 0];
  for (let i = 0; i < 4; i++) {
    // Apply each joint's local frame to the shares of the vertex, then blend the four results.
    for (let k = 0; k < 3; k++) {
      result[k] += weights[i] * points[i * 3 + k];
      for (let axis = 0; axis < 3; axis++) for (let j = 0; j < 3; j++) {
        const m = weights[i] * surface.frames[i * 9 + axis * 3 + k] * surface.shares[i * 9 + axis * 3 + j];
        result[k] += m * (place[j] - points[i * 3 + j]);
        direction[k] += m * facing[j];
      }
    }
  }
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(result[k] - position[k]) < 1e-12);
    assert.ok(Math.abs(direction[k] * 2 - normal[k]) < 1e-12);
  }
});

test('an edge-on fold keeps its last normal until the points separate', () => {
  const shape = net(3, 3), frames = new Float64Array(9 * 9);
  netFrames(shape.points, 3, 3, frames);
  const before = frames.slice(42, 45);
  assert.equal(before[2], -1);
  shape.points.fill(0);
  netFrames(shape.points, 3, 3, frames);
  assert.deepEqual(frames.slice(42, 45), before);
});

test('bad input fails while loading, before grouping triangles', () => {
  const mesh = hung(3, 3), shape = net(3, 3);
  const refuse = (patch: Partial<HungMesh>, why: RegExp, net: NetShape = shape) => {
    assert.throws(() => clothPatches({ ...mesh, ...patch }, net), (e) => {
      assert.ok(e instanceof EngineError);
      assert.match(e.message, /^cloth: 'net'/);
      assert.match(e.message, why);
      return true;
    });
  };
  refuse({}, /columns and rows/, { ...shape, columns: 0 });
  refuse({}, /points has/, { ...shape, points: new Float64Array(26) });
  refuse({}, /neighbours/, { ...shape, points: new Float64Array(27) });
  refuse({}, /finite/, { ...shape, points: new Float64Array(27).fill(NaN) });
  refuse({ weights: new Float32Array(36) }, /weights of vertex 0/);
  refuse({ weights: new Float32Array(36).fill(-1) }, /weights.*expected 0 or more/);
  refuse({ joints: new Float32Array(36).fill(9) }, /joints.*point from 0 to 8/);
  refuse({ indices: [1, 2, 0.5] }, /indices.*vertex/);
  refuse({ indices: [1, 2] }, /multiple of 3/);
  refuse({ normals: new Float32Array(27) }, /zero length/);
  refuse({ uvs: [0] }, /uvs has/);
  refuse({ colors: new Uint8Array(4) }, /colors has/);
  refuse({ submeshes: [mesh.submeshes[0], mesh.submeshes[0]] }, /overlap/);
  refuse({ submeshes: [{ firstIndex: 1, indexCount: 3, material: 2 }] }, /whole triangles/);
  refuse({ submeshes: [{ firstIndex: 0, indexCount: 3, material: -1 }] }, /material/);
  refuse({ submeshes: [] }, /submesh/);
});
