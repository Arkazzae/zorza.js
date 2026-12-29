import assert from 'node:assert/strict';
import test from 'node:test';
import { probeCellWalkGlsl } from '../../shaders/gl/probe-cells.glsl.ts';
import { probeCellWalkWgsl } from '../../shaders/probe-cells.wgsl.ts';
import { createProbeCells, PROBE_BOX_BASE, PROBE_BOX_VEC4, PROBE_CELL_BOXES, PROBE_CELLS, probeCellsVec4, type ProbeCellBox } from '../../src/render/probe-cells.ts';

type Vec = [number, number, number];

/** q v q*, written here apart from the module's rows. */
function turn(q: ArrayLike<number>, v: Vec): Vec {
  const [x, y, z, w] = Array.from(q);
  const t: Vec = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  return [v[0] + w * t[0] + y * t[2] - z * t[1], v[1] + w * t[1] + z * t[0] - x * t[2], v[2] + w * t[2] + x * t[1] - y * t[0]];
}

function box(position: Vec, half: Vec, rotation: number[] = [0, 0, 0, 1], payload = 1): ProbeCellBox {
  return { position: Float64Array.from(position), rotation: Float64Array.from(rotation), half: Float64Array.from(half),
    volume: 8 * half[0] * half[1] * half[2], fade: 0.5, weight: 1, payload, cells: new Int32Array(6) };
}

/** The boxes the table lists for a point, as slots in list order. */
function listed(data: Float32Array, p: Vec, cellSize: number): number[] {
  const [nx, ny, nz] = PROBE_CELLS;
  const [x, y, z] = p.map((v, i) => ((Math.floor(v / cellSize) % PROBE_CELLS[i]) + PROBE_CELLS[i]) % PROBE_CELLS[i]);
  const base = 4 + (x + nx * (y + ny * z)) * PROBE_CELL_BOXES;
  assert.ok(base + PROBE_CELL_BOXES <= 4 * (1 + nx * ny * nz * PROBE_CELL_BOXES / 4));
  const slots: number[] = [];
  for (let i = 0; i < PROBE_CELL_BOXES && data[base + i] !== 0; i++) slots.push((data[base + i] - PROBE_BOX_BASE) / PROBE_BOX_VEC4);
  return slots;
}

function random(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

test('the shader halves hold the module’s table size', () => {
  const [x, y, z] = PROBE_CELLS;
  const mask = `${x - 1}, ${y - 1}, ${z - 1}`;
  for (const text of [probeCellWalkWgsl(i => `b[${i}]`, ''), probeCellWalkGlsl(i => `f(${i})`, '')]) {
    assert.ok(text.includes(mask));
    assert.ok(text.includes(`${x}`) && text.includes(`cell.y + ${y}`));
    assert.match(text, new RegExp(`i < ${PROBE_CELL_BOXES}u? && `));
  }
});

test('every point inside a turned box finds it in its cell, smallest first, also far from the origin', () => {
  const rand = random(7), count = 12, cellSize = 3;
  const data = new Float32Array(probeCellsVec4(count) * 4);
  const cells = createProbeCells(data, count, cellSize, () => {});
  const boxes: ProbeCellBox[] = [];
  for (let slot = 0; slot < count; slot++) {
    const yaw = rand() * Math.PI, pitch = rand() - 0.5;
    const q = [Math.cos(yaw / 2) * Math.sin(pitch / 2), Math.sin(yaw / 2) * Math.cos(pitch / 2),
      -Math.sin(yaw / 2) * Math.sin(pitch / 2), Math.cos(yaw / 2) * Math.cos(pitch / 2)];
    const b = box([rand() * 60 - 130, rand() * 6 - 3, rand() * 60], [1 + rand() * 6, 1 + rand() * 2, 1 + rand() * 6], q, slot + 1);
    boxes.push(b);
    cells.put(slot, b);
  }
  cells.relist();
  assert.equal(cells.crowded, 0);
  for (const [slot, b] of boxes.entries()) {
    for (let k = 0; k < 40; k++) {
      const local: Vec = [(rand() * 2 - 1) * b.half[0] * 0.999, (rand() * 2 - 1) * b.half[1] * 0.999, (rand() * 2 - 1) * b.half[2] * 0.999];
      const world = turn(b.rotation, local).map((v, i) => v + b.position[i]) as Vec;
      const found = listed(data, world, cellSize);
      assert.ok(found.includes(slot), `slot ${slot} at ${world}`);
      const volumes = found.map(s => boxes[s].volume);
      assert.deepEqual(volumes, [...volumes].sort((a, c) => a - c));
    }
    // The record's rows bring a world point back into the box.
    const at = (PROBE_BOX_BASE + slot * PROBE_BOX_VEC4) * 4;
    const local: Vec = [0.3, -0.7, 1.1];
    const world = turn(b.rotation, local).map((v, i) => v + b.position[i]) as Vec;
    for (let axis = 0; axis < 3; axis++) {
      const row = data.subarray(at + axis * 4, at + axis * 4 + 4);
      assert.ok(Math.abs(row[0] * world[0] + row[1] * world[1] + row[2] * world[2] + row[3] - local[axis]) < 1e-4);
    }
    assert.deepEqual([...data.subarray(at + 12, at + 18)], [...b.half, 0.5, 1, slot + 1].map(Math.fround));
  }
});

test('the ranges it names are all that a change writes, and removal brings crowded boxes back', () => {
  const count = 12, data = new Float32Array(probeCellsVec4(count) * 4), mirror = data.slice();
  const cells = createProbeCells(data, count, 4, (first, end) => mirror.set(data.subarray(first, end), first));
  mirror[0] = data[0];
  const sync = (): void => { cells.relist(); assert.deepEqual(Buffer.from(mirror.buffer), Buffer.from(data.buffer)); };
  // Ten nested boxes around one point, slot 0 the largest: the two largest do not fit its cell.
  for (let slot = 0; slot < 10; slot++) cells.put(slot, box([1, 1, 1], [20 - slot, 2, 2]));
  sync();
  assert.deepEqual(listed(data, [1, 1, 1], 4), [9, 8, 7, 6, 5, 4, 3, 2]);
  assert.ok(cells.crowded > 0);
  cells.put(9, undefined);
  cells.put(8, undefined);
  sync();
  assert.deepEqual(listed(data, [1, 1, 1], 4), [7, 6, 5, 4, 3, 2, 1, 0]);
  assert.equal(cells.crowded, 0);
  // A moved box leaves its old cells.
  cells.slots[0]!.position.set([101, 1, 1]);
  cells.moved(0);
  sync();
  assert.deepEqual(listed(data, [1, 1, 1], 4), [7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual(listed(data, [101, 1, 1], 4), [0]);
  cells.weigh(0, 0.25);
  sync();
});

test('a box larger than the table is listed in every cell once', () => {
  const data = new Float32Array(probeCellsVec4(1) * 4);
  const cells = createProbeCells(data, 1, 1, () => {});
  cells.put(0, box([0, 0, 0], [500, 500, 500]));
  cells.relist();
  for (const p of [[0, 0, 0], [-31, 7, 29], [400, -400, 123]] as Vec[]) assert.deepEqual(listed(data, p, 1), [0]);
});
