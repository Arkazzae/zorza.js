import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { clothPatches, type ClothPatch, type HungMesh } from '../../src/cloth/patches.ts';
import { Surface } from '../../src/cloth/surface.ts';
import { EngineError } from '../../src/core/assert.ts';
import { drawn, fakeScene } from './scene.ts';

type Place = readonly [number, number, number];
type Shape = (u: number, v: number) => Place;
const columns = 13, rows = 25, step = 0.04, floats = columns * rows * 12;
const flat: Shape = (u, v) => [u * step, -v * step, 0];

function net(at: Shape): Float64Array {
  const points = new Float64Array(columns * rows * 3);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) points.set(at(c, r), 3 * (r * columns + c));
  return points;
}

/** A fine mesh subdividing every cell, with its vertices lifted off the surface along its normals. */
function hung(at: Shape, sub: number, off = 0): HungMesh {
  const wide = (columns - 1) * sub + 1, high = (rows - 1) * sub + 1;
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let j = 0; j < high; j++) for (let i = 0; i < wide; i++) {
    const u = i / sub, v = j / sub, c = Math.min(columns - 2, Math.floor(u)), r = Math.min(rows - 2, Math.floor(v));
    const s = u - c, t = v - r, k = r * columns + c;
    const e = 1e-4, p = at(u, v), left = at(u - e, v), above = at(u, v - e);
    const a = at(u + e, v).map((x, n) => x - left[n]), b = at(u, v + e).map((x, n) => x - above[n]);
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], long = Math.hypot(...n);
    positions.push(...p.map((x, m) => x + n[m] / long * off));
    normals.push(...n.map((x) => x / long));
    uvs.push(u, v);
    joints.push(k, k + 1, k + columns, k + columns + 1);
    weights.push((1 - s) * (1 - t), s * (1 - t), (1 - s) * t, s * t);
    if (i < wide - 1 && j < high - 1) {
      const q = j * wide + i;
      indices.push(q, q + wide, q + 1, q + 1, q + wide, q + wide + 1);
    }
  }
  return { name: 'hung', positions, normals, uvs, joints, weights, indices, submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }] };
}

interface Vertex { place: number[]; normal: number[] }

/** Blend the four joint transforms before mesh quantisation, to isolate errors in the surface. */
function skin(points: Float64Array, pose: Float64Array, patches: ClothPatch[]): Map<string, Vertex> {
  const block = new Float32Array(floats), found = new Map<string, Vertex>();
  new Surface(points, columns, rows).write(pose, new Float64Array(3), block, 0);
  for (const { mesh, firstJoint } of patches) for (let v = 0; v < mesh.positions.length / 3; v++) {
    const place = [0, 0, 0], normal = [0, 0, 0];
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const share = mesh.weights[k], joint = firstJoint + mesh.joints[k];
      for (let x = 0; x < 3; x++) {
        const m = joint * 12 + x * 4;
        place[x] += share * block[m + 3];
        for (let y = 0; y < 3; y++) {
          place[x] += share * block[m + y] * mesh.positions[v * 3 + y];
          normal[x] += share * block[m + y] * mesh.normals[v * 3 + y];
        }
      }
    }
    const length = Math.hypot(...normal);
    found.set(`${mesh.uvs[v * 2]} ${mesh.uvs[v * 2 + 1]}`, { place, normal: normal.map((x) => x / length) });
  }
  return found;
}

test('the rest pose preserves pleats and a lining 3 cm behind them', () => {
  const pleats: Shape = (u, v) => [u * 0.03 + v * 0.004, -v * step, 0.04 * Math.sin(u * 1.1 + v * 0.2)];
  const points = net(pleats);
  for (const off of [0, -0.03]) {
    const mesh = hung(pleats, 3, off), found = skin(points, points, clothPatches(mesh, { columns, rows, points }));
    assert.equal(found.size, mesh.positions.length / 3);
    for (let v = 0; v < found.size; v++) {
      const { place, normal } = found.get(`${mesh.uvs[v * 2]} ${mesh.uvs[v * 2 + 1]}`)!;
      for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(place[k] - mesh.positions[v * 3 + k]) < 1e-6, `vertex ${v} at ${place}`);
        assert.ok(Math.abs(normal[k] - mesh.normals[v * 3 + k]) < 1e-6, `vertex ${v} faces ${normal}`);
      }
    }
  }
});

test('a sheet curved around a 10 cm pole bends smoothly between net points', () => {
  // A straight chord of length 4 cm would fall 2 mm short at its midpoint, with a corner of 0.4 radians.
  const radius = 0.1, sub = 8, points = net(flat);
  const wrapped = net((u, v) => {
    const a = (u - 6) * step / radius;
    return [radius * Math.sin(a), -v * step, radius * Math.cos(a)];
  });
  const found = skin(points, wrapped, clothPatches(hung(flat, sub), { columns, rows, points }));
  const at = (i: number): Vertex => found.get(`${i / sub} 4`)!;
  let off = 0, edge = 0, turned = 0;
  for (let i = 2 * sub; i <= (columns - 3) * sub; i++) {
    const { place: [x, , z], normal } = at(i), [bx, , bz] = at(i - 1).place, [cx, , cz] = at(i + 1).place;
    off = Math.max(off, Math.abs(Math.hypot(x, z) - radius));
    const cross = (x - bx) * (cz - z) - (z - bz) * (cx - x);
    edge = Math.max(edge, Math.abs(Math.asin(cross / (Math.hypot(x - bx, z - bz) * Math.hypot(cx - x, cz - z)))));
    turned = Math.max(turned, Math.abs(Math.asin((normal[0] * z - normal[2] * x) / Math.hypot(x, z))));
  }
  assert.ok(off < 0.0002, `${off} m off the pole`);
  assert.ok(edge < 1.5 * 0.4 / sub, `a corner of ${edge} radians`);
  assert.ok(turned < 0.02, `a normal off by ${turned} radians`);
});

test('both packed patches follow the same animated seam using joint offsets in a larger buffer', () => {
  const points = net(flat), surface = new Surface(points, columns, rows), scene = fakeScene();
  const sub = 4, seam = 9, firstJoint = 37;
  const patches = clothPatches(hung(flat, sub), { columns, rows, points }).map(({ mesh, firstJoint }) => ({
    packed: buildMesh(mesh), uvs: mesh.uvs, firstJoint,
  }));
  assert.deepEqual(patches.map(p => p.firstJoint), [0, seam * rows]);
  const origin = Float64Array.of(299, 10, -406);
  scene.object.position.set(origin[0], origin[1], origin[2]);
  scene.joints.fill(NaN);
  for (const angle of [0, 0.81, -1.2]) {
    const pose = net((u, v) => [origin[0] + u * step, origin[1] - v * step, origin[2] + 0.1 * Math.sin(u + angle + v * 0.2)]);
    surface.write(pose, origin, scene.joints, firstJoint * 12);
    const sides = patches.map(patch => {
      const byRow = new Map<number, number[]>();
      for (let i = 0; i < patch.uvs.length; i += 2) {
        if (patch.uvs[i] !== seam) continue;
        const row = patch.uvs[i + 1], place = drawn(scene, patch.packed, i / 2, firstJoint + patch.firstJoint);
        byRow.set(row, place);
        if (Number.isInteger(row)) for (let j = 0; j < 3; j++) {
          assert.ok(Math.abs(place[j] - pose[(row * columns + seam) * 3 + j]) < 2e-5, `row ${row} at ${place}`);
        }
      }
      assert.equal(byRow.size, sub * (rows - 1) + 1);
      return byRow;
    });
    assert.deepEqual(sides[0], sides[1]);
  }
  assert.ok(scene.joints.subarray(0, firstJoint * 12).every(Number.isNaN));
  assert.ok(scene.joints.subarray(firstJoint * 12, firstJoint * 12 + floats).every(Number.isFinite));
  assert.ok(scene.joints.subarray(firstJoint * 12 + floats).every(Number.isNaN));
});

test('collapsed cloth keeps its last facing and can return to rest', () => {
  const points = net(flat), surface = new Surface(points, columns, rows), origin = new Float64Array(3);
  const out = new Float32Array(floats), first = [0.08, -0.02, -0.04], facing = [0, 0, 1];
  surface.write(points, origin, out, 0);
  const rest = out.slice();
  surface.write(net((u, v) => [0, -v * step, u * step]), origin, out, 0);
  surface.write(net(() => [1, 2, 3]), origin, out, 0);
  assert.ok(out.every(Number.isFinite));
  // The mesh's original +Z now points along -X. Only that normal survives the collapse.
  for (let j = 0; j < floats; j += 12) {
    assert.equal(out[j + 2], -1);
    assert.deepEqual([out[j + 3], out[j + 7], out[j + 11]], [1, 2, 3]);
  }
  surface.hang(first, facing, [0, 1, columns, columns + 1], [1, 0, 0, 0], 0);
  assert.deepEqual(first, [0.16, -0.04, -0.04]);
  surface.write(points, origin, out, 0);
  assert.deepEqual(out, rest);
});

test('invalid input lengths and float offsets fail before any joint is written', () => {
  const points = net(flat), surface = new Surface(points, columns, rows), origin = new Float64Array(3);
  const out = new Float32Array(floats).fill(17);
  for (const offset of [-1, 0.5, 1, NaN, Infinity]) assert.throws(() => surface.write(points, origin, out, offset), EngineError);
  assert.throws(() => surface.write(points, origin, out.subarray(1), 0), EngineError);
  assert.throws(() => surface.write(points.subarray(1), origin, out, 0), EngineError);
  assert.throws(() => surface.write(points, origin.subarray(1), out, 0), EngineError);
  assert.ok(out.every(x => x === 17));
});
