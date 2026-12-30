import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { cross } from '../../src/cloth/crossing.ts';
import { fabrics } from '../../src/cloth/fabric.ts';
import { Grid, Pairs } from '../../src/cloth/layers.ts';
import { clothGridPatches, clothPatches } from '../../src/cloth/patches.ts';
import { createClothWorld } from '../../src/cloth/simulation.ts';
import { Net } from '../../src/cloth/solve.ts';
import { drawn, fakeScene } from './scene.ts';

const fabric = { ...fabrics.cotton, crease: 1, inner: 4 };
const dt = 1 / 60;

function tube(columns: number, rows: number) {
  const points = new Float64Array(columns * rows * 3);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    const angle = 2 * Math.PI * c / columns;
    points.set([0.25 * Math.cos(angle), -0.1 * r, 0.25 * Math.sin(angle)], (r * columns + c) * 3);
  }
  return { columns, rows, points, wrap: true, fabric };
}

function near(value: number, wanted: number): void {
  assert.ok(Math.abs(value - wanted) < 1e-10, `${value} instead of ${wanted}`);
}

test('the closing cell contributes its area, diagonals, folds and path to a pin', () => {
  for (const columns of [3, 4, 7, 8]) {
    const world = createClothWorld({ gravity: [0, 0, 0] });
    const cloth = world.add({ ...tube(columns, 5), maxStretch: 1, pins: [0], detail: 'coarse' });
    const { fine } = cloth, { made } = fine, chord = 0.5 * Math.sin(Math.PI / columns), diagonal = Math.hypot(chord, 0.1);
    assert.ok(cloth.wrap);
    assert.equal(cloth.detail, 'fine');
    assert.equal(cloth.coarse, null);
    near(made.spacingAcross, chord);
    near(made.area, columns * chord * 0.4);
    near(made.left[columns], diagonal);
    near(made.right[columns * 2 - 1], diagonal);
    near(made.acrossFold[0], 0.25 * (Math.cos(2 * Math.PI / columns) - 1));
    near(made.acrossFold[columns - 1], made.acrossFold[0]);
    near(fine.reach[columns - 1], chord);
    cloth.unpin(0);
    cloth.pin(columns - 1);
    near(fine.reach[0], chord);
    for (let i = 0; i < 60; i++) world.step(dt);
    for (let o = 0; o < fine.positions.length; o++) near(fine.positions[o], fine.rest[o]);
    near(fine.normals[0], 1);
    near(fine.normals[2], 0);
  }
});

test('stretch, both alternating diagonals, bending and internal friction reach across the seam', () => {
  for (const columns of [5, 6]) {
    const net = new Net(tube(columns, 3), fabric, 0), { positions: p, weight, velocity } = net;
    net.setStep(dt / 12, 4);
    // Hold all but one point. Move its neighbour across the seam, leaving the interior threads at rest.
    const last = columns - 1;
    for (const [free, moved] of [[0, last], [columns + last, 0], [2 * columns, columns + last]]) {
      net.reset();
      weight.fill(0); weight[free] = 1;
      p[moved * 3] -= 0.05;
      net.pull(0, false);
      assert.ok(Math.abs(p[free * 3] - net.rest[free * 3]) > 1e-5, `${free} should follow ${moved}`);
    }
    for (const [free, moved] of [[0, last], [last, 0]]) {
      net.reset();
      weight.fill(0); weight[free] = 1;
      p[moved * 3] -= 0.05;
      net.bend(0);
      assert.ok(Math.abs(p[free * 3] - net.rest[free * 3]) > 1e-10);
      velocity[moved * 3] = 1;
      net.calm(dt);
      near(velocity[free * 3], fabric.inner * dt / 4);
    }
  }
});

test('self contact ignores adjacent points across the seam, including the diagonals', () => {
  const net = new Net(tube(8, 3), fabric, 0), pairs = new Pairs(), grid = new Grid();
  net.keepOff(0.05);
  for (const other of [7, 15, 23]) {
    net.reset();
    net.positions.set([0.25, 0, -0.005], other * 3);
    net.previous.set(net.positions);
    pairs.drop();
    pairs.within(grid, [net], dt);
    pairs.push([net], 0.1, dt);
    if (other === 23) assert.ok(net.positions[2] > 0, 'a point two rows down is a different layer');
    else near(net.positions[2], 0);
  }
});

test('initial crossings include the closing cell and the thread joining the ends of each row', () => {
  const shape = { columns: 4, rows: 2, points: [1, 0, -1, -1, 0, -1, -1, 0, 1, 1, 0, 1, 1, -1, -1, -1, -1, -1, -1, -1, 1, 1, -1, 1] };
  const open = new Net(shape, fabric, 0), closed = new Net({ ...shape, wrap: true }, fabric, 1);
  // A short strip puts a thread through the cell. A long one can only be pierced by a closing thread.
  for (const [top, bottom] of [[-0.4, -0.6], [1, -2]]) {
    const strip = new Net({ columns: 2, rows: 2, points: [0.9, top, 0, 1.1, top, 0, 0.9, bottom, 0, 1.1, bottom, 0] }, fabric, 2);
    assert.equal(cross(open, strip), false);
    assert.equal(cross(closed, strip), true);
  }
});

test('one packed patch keeps both sides of the UV seam together in motion', () => {
  const shape = tube(7, 5), sub = 4;
  const [patch, ...more] = clothGridPatches(shape, { name: 'sleeve', subdivide: sub, uvRepeat: [2, 1] });
  assert.equal(more.length, 0);
  assert.equal(patch.firstJoint, 0);
  const { mesh } = patch;
  assert.equal(mesh.indices.length, shape.columns * (shape.rows - 1) * sub * sub * 6);
  const world = createClothWorld(), cloth = world.add(shape), scene = fakeScene(), packed = buildMesh(mesh);
  cloth.movePin(0, 0.27, 0, 0.02);
  cloth.wind.set([1, 0, 0.2]);
  for (let i = 0; i < 15; i++) world.step(dt);
  cloth.write(scene.joints, 0);
  const edges = [new Map<number, number[]>(), new Map<number, number[]>()];
  for (let i = 0; i < mesh.uvs.length; i += 2) {
    const u = mesh.uvs[i], v = mesh.uvs[i + 1];
    if (u !== 0 && u !== 2) continue;
    const o = i / 2 * 3;
    near(mesh.normals[o], -1);
    near(mesh.normals[o + 2], 0);
    edges[u / 2].set(v, drawn(scene, packed, i / 2, 0));
  }
  assert.equal(edges[0].size, (shape.rows - 1) * sub + 1);
  assert.deepEqual(edges[0], edges[1]);
  assert.ok(Math.abs(edges[0].get(0)![0] - 0.27) < 0.00002);
});

test('rings require points, at least three columns and at most one patch', () => {
  const world = createClothWorld(), grid = { name: 'ring', subdivide: 1 };
  const big = tube(17, 16), full = tube(16, 16);
  assert.equal(world.add(full).fine.count, 256);
  const [patch] = clothGridPatches(full, grid);
  assert.equal(Math.max(...Array.from(patch.mesh.joints)), 255);
  for (const invalid of [tube(2, 3), big, { ...tube(3, 2), width: 1 }, { columns: 5, rows: 5, width: 1, height: 1, wrap: true, fabric }]) {
    assert.throws(() => world.add(invalid), /wrap needs/);
    assert.throws(() => clothGridPatches(invalid, grid), /wrap needs/);
  }
  assert.throws(() => clothPatches({ ...patch.mesh, colors: undefined }, big), /256 points, got 272/);
  const repeated = tube(5, 2);
  repeated.points.copyWithin(12, 0, 3);
  assert.throws(() => world.add(repeated), /neighbour/);
});
