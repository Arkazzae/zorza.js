// positionStep (asset/position-grid.ts): separate meshes that meet give one point of the step's grid the same float32.
// The decode is computed here as a vertex shader does it in float32, with the multiply and the add rounded apart, and
// again as one fused operation; neither uses the engine's own decode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, type MeshInput } from '../../src/asset/mesh-builder.ts';
import { buildAlignedMesh } from '../../src/asset/aligned-mesh.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { impostorQuadProblem } from '../../src/render/impostor-checks.ts';
import { loadPositionGrid } from '../../src/render/vertex-layout.ts';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { buildMeshArena, MESH_FLOATS, MI_POS_OFFSET, MI_POS_SCALE, validateMesh } from '../../src/render/meshes.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { planGlStatics } from '../../src/render/gl/static-plan.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, simpleGlb } from './fixtures.ts';

// Below createEngine, the code of grid meshes is loaded by hand as createScene loads it.
await loadPositionGrid([], true);

const STEP = 1 / 2048;
const f = Math.fround;

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Every vertex of a static mesh as the shader decodes it, moved by `at`. */
function decoded(m: MeshDesc, at: readonly number[] = [0, 0, 0], fused = false): number[][] {
  const view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  return Array.from({ length: m.vertexCount }, (_, v) => [0, 1, 2].map((c) => {
    const offset = f(m.aabbMin[c]), scale = f(m.aabbMax[c] - m.aabbMin[c]), u = f(view.getUint16(v * 24 + c * 2, true) / 65535);
    // u has 24 bits and the scale 16, so their product is exact in a double and one rounding of the sum is a fused one.
    const local = fused ? f(offset + u * scale) : f(offset + f(u * scale));
    return f(local + f(at[c]));
  }));
}

/** A crooked strip of `n` quads cut along a random jagged edge: the two halves, and the points they share. */
function halves(seed: number, n: number, size: number): { left: MeshInput; right: MeshInput; shared: number[][] } {
  const rnd = random(seed);
  const rows = Array.from({ length: n + 1 }, (_, j) => {
    const z = (j / n - 0.5) * size;
    const y = () => f((rnd() - 0.5) * 0.3);
    return [
      [f(-size * (0.5 + rnd() * 0.4)), y(), f(z)],
      [f((rnd() - 0.5) * size * 0.3 + 0.137), y(), f(z + rnd() * 0.01)],
      [f(size * (0.5 + rnd() * 0.4)), y(), f(z)],
    ];
  });
  const half = (name: string, a: number, b: number): MeshInput => ({
    name,
    positions: rows.flatMap((row) => [...row[a], ...row[b]]),
    indices: Array.from({ length: n }, (_, j) => [2 * j, 2 * j + 2, 2 * j + 1, 2 * j + 1, 2 * j + 2, 2 * j + 3]).flat(),
  });
  return { left: half('left', 0, 1), right: half('right', 1, 2), shared: rows.map((row) => row[1]) };
}

/** For each shared source point, the decoded vertex of a mesh nearest to it. */
const at = (points: number[][], shared: number[][], move: readonly number[] = [0, 0, 0]): number[][] => shared.map((p) => {
  let best = points[0], d = Infinity;
  for (const q of points) {
    const e = Math.hypot(q[0] - p[0] - move[0], q[1] - p[1] - move[1], q[2] - p[2] - move[2]);
    if (e < d) { d = e; best = q; }
  }
  return best;
});

const apart = (a: number[][], b: number[][]): number => Math.max(...a.flatMap((p, i) => p.map((v, c) => Math.abs(v - b[i][c]))));

test('two halves of a surface give their shared edge the same floats with a step, and not without it', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const { left, right, shared } = halves(seed, 24, 7 + seed % 5);
    const plain = [buildMesh(left), buildMesh(right)], grid = [buildAlignedMesh(left, STEP), buildAlignedMesh(right, STEP)];
    assert.ok(apart(at(decoded(plain[0]), shared), at(decoded(plain[1]), shared)) > 0, `seed ${seed}: without a step an edge is rounded twice`);
    assert.equal(apart(at(decoded(grid[0]), shared), at(decoded(grid[1]), shared)), 0, `seed ${seed}`);
    assert.ok(apart(at(decoded(grid[0], undefined, true), shared), at(decoded(grid[1], undefined, true), shared)) <= STEP / 512, `seed ${seed}: fused`);
    // Placements by multiples of half a step keep the sums exact.
    const move = [3.5 * STEP, -41 * STEP, 1000];
    assert.equal(apart(at(decoded(grid[0], move), shared, move), at(decoded(grid[1], move), shared, move)), 0, `seed ${seed}: moved`);
    // Every point is the nearest point of the grid.
    for (const [i, p] of at(decoded(grid[0]), shared).entries()) {
      for (let c = 0; c < 3; c++) {
        assert.ok(Number.isInteger(p[c] / STEP), `seed ${seed}: ${p[c]} is off the grid`);
        assert.ok(Math.abs(p[c] - shared[i][c]) <= STEP / 2, `seed ${seed}: ${p[c]} for ${shared[i][c]}`);
      }
    }
  }
});

test('two models of one pack meet, and the report measures the grid', async () => {
  const { left, right, shared } = halves(7, 16, 12);
  const input = (mesh: MeshInput): PackInput => ({ file: `${mesh.name}.glb`, bytes: simpleGlb({ positions: mesh.positions as number[], indices: mesh.indices as number[], name: mesh.name }) });
  const pack = async (step?: number) => {
    const result = buildPack([left, right].map((m) => ({ ...input(m), ...(step === undefined ? {} : { positionStep: step }) })), { codecs: nodeCodecs });
    return { result, meshes: (await (await openPack(result.bytes)).content()).meshes };
  };
  const plain = await pack(), grid = await pack(STEP);
  assert.ok(apart(at(decoded(plain.meshes[0]), shared), at(decoded(plain.meshes[1]), shared)) > 0);
  assert.equal(apart(at(decoded(grid.meshes[0]), shared), at(decoded(grid.meshes[1]), shared)), 0);
  for (const [i, m] of grid.meshes.entries()) {
    assert.equal(m.positionStep, STEP);
    assert.equal(plain.meshes[i].positionStep, undefined);
    for (let c = 0; c < 3; c++) {
      assert.equal(m.aabbMax[c] - m.aabbMin[c], 65535 * STEP);
      // The culling box is the box of the rounded vertices: within half a step of the box of the unrounded ones.
      const values = decoded(m).map((p) => p[c]);
      assert.equal(m.boundsMin![c], Math.min(...values));
      assert.equal(m.boundsMax![c], Math.max(...values));
      assert.ok(Math.abs(m.boundsMin![c] - plain.meshes[i].aabbMin[c]) <= STEP / 2 && Math.abs(m.boundsMax![c] - plain.meshes[i].aabbMax[c]) <= STEP / 2);
    }
  }
  for (const asset of grid.result.stats.assets) {
    for (const mesh of asset.meshes) assert.ok(mesh.positionStep === STEP && mesh.errors.position > 0 && mesh.errors.position <= STEP / 2 + 1e-9);
  }
});

test('a mesh wider than 65,535 steps takes the step doubled until it fits, on every axis', () => {
  const mesh = buildAlignedMesh({ name: 'long', positions: [-70.001, -1, 0, 70.0005, -1, 0, 0.25 + STEP, 2, -3], indices: [0, 1, 2] }, STEP);
  // 140 m is 286,720 steps of 1/2048: 65,535 steps hold it from 8 times the step.
  assert.equal(mesh.positionStep, STEP * 8);
  for (const p of decoded(mesh)) for (const v of p) assert.ok(Number.isInteger(v / (STEP * 8)) && Number.isInteger(v / STEP));
  assert.equal(mesh.boundsMin![0], -70);
  assert.equal(mesh.boundsMin![2], -3);
});

test('negative coordinates and a mesh of one point keep the grid', () => {
  const point = buildAlignedMesh({ name: 'point', positions: [-5.1, 2.2, -9.3, -5.1, 2.2, -9.3, -5.1, 2.2, -9.3], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 1, 2] }, 0.25);
  assert.deepEqual([point.boundsMin, point.boundsMax], [[-5, 2.25, -9.25], [-5, 2.25, -9.25]]);
  assert.deepEqual(decoded(point)[2], [-5, 2.25, -9.25]);
});

const square: MeshInput = { name: 'square', positions: [0.1, 0, 0, 1.3, 0, 0, 1.3, 1, 0, 0.1, 1, 0], indices: [0, 1, 2, 0, 2, 3] };

test('a step that cannot be one is refused by name', () => {
  assert.match(impostorQuadProblem(buildAlignedMesh(square, STEP))!, /^has a position step/);
  assert.throws(() => buildAlignedMesh(square, 0.001), /mesh 'square': positionStep 0\.001 is not a power of two; the next one below is 0\.0009765625/);
  for (const bad of [0, -0.5, NaN, Infinity, '0.5' as unknown as number]) {
    assert.throws(() => buildAlignedMesh(square, bad), /positionStep must be a positive number of metres/);
  }
  const skinned = { joints: new Array(16).fill(0), weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] };
  assert.throws(() => buildAlignedMesh({ ...square, ...skinned }, 0.5), /not skinned/);
  assert.throws(() => buildAlignedMesh({ ...square, ranges: buildMesh(square) }, 0.5), /65,535 steps of 0\.5 wide/);
  assert.throws(() => buildAlignedMesh({ ...square, positions: [0, 0, NaN, 1, 0, 0, 0, 1, 0, 1, 1, 0] }, 0.5), /positions\[2\]/);
  assert.throws(() => buildPack([{ file: 'a.glb', bytes: simpleGlb({ positions: square.positions as number[] }), positionStep: 3 }], { codecs: nodeCodecs }),
    /a\.glb.*positionStep 3 is not a power of two; the next one below is 2/);
});

test('a mesh with a step builds again from its own ranges, byte for byte', () => {
  const mesh = buildAlignedMesh(square, STEP);
  const again = buildAlignedMesh({ ...square, ranges: mesh }, STEP);
  assert.deepEqual(again.vertices, mesh.vertices);
  assert.deepEqual([again.positionStep, again.aabbMin, again.aabbMax, again.boundsMin, again.boundsMax], [STEP, mesh.aabbMin, mesh.aabbMax, mesh.boundsMin, mesh.boundsMax]);
});

test('the arena culls a mesh with a step by its own box, and decodes it with the grid box', () => {
  const plain = buildMesh(square), grid = buildAlignedMesh(square, STEP);
  const { tables } = buildMeshArena([plain, grid], 1);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(tables.aabbs[6 + c] - tables.aabbs[c]) <= STEP / 2 && Math.abs(tables.aabbs[9 + c] - tables.aabbs[3 + c]) <= STEP / 2, `axis ${c}`);
    assert.equal(tables.meshInfo[MESH_FLOATS + MI_POS_SCALE + c], 65535 * STEP);
    // A mesh near the origin decodes from the box that every such mesh shares.
    assert.equal(tables.meshInfo[MESH_FLOATS + MI_POS_OFFSET + c], -32768 * STEP);
  }
  assert.ok(Math.abs(tables.cullRadius[1] - tables.cullRadius[0]) <= STEP);
  assert.ok(Math.abs(tables.bounds[7] - tables.bounds[3]) <= STEP);
});

test('a mesh with a step moved by aabbMin and aabbMax alone is refused', () => {
  const mesh = buildAlignedMesh(square, STEP);
  // The check is that the mesh lies inside its decode box, which catches a move in one direction of an axis: here up.
  const move = (v: ArrayLike<number>) => [v[0] + 40, v[1], v[2]];
  validateMesh({ ...mesh, aabbMin: move(mesh.aabbMin), aabbMax: move(mesh.aabbMax), boundsMin: move(mesh.boundsMin!), boundsMax: move(mesh.boundsMax!) }, 0, 1);
  assert.throws(() => validateMesh({ ...mesh, aabbMin: move(mesh.aabbMin), aabbMax: move(mesh.aabbMax) }, 0, 1), /bounds outside aabbMin\/aabbMax/);
});

test('merged statics keep the grid, so chunks of different materials still meet', () => {
  const statics = (position: [number, number, number]): ResolvedStatic[] => [0, 1].map((mesh) => ({ mesh, position, rotation: [0, 0, 0, 1], scale: 1 }) as unknown as ResolvedStatic);
  for (let seed = 1; seed <= 20; seed++) {
    const { left, right, shared } = halves(seed, 12, 9);
    const place: [number, number, number] = [137 * STEP, -5 * STEP, 40.25];
    const merge = (step?: number) => mergeStatics({
      meshes: [left, right].map((m, material) => (step ? buildAlignedMesh({ ...m, material }, step) : buildMesh({ ...m, material }))),
      statics: statics(place), mergeableMaterial: () => true,
    }).meshes;
    const plain = merge(), grid = merge(STEP);
    assert.equal(grid.length, plain.length, 'the same draws');
    assert.equal(grid.length, 2);
    assert.ok(apart(at(decoded(plain[0]), shared, place), at(decoded(plain[1]), shared, place)) > 0, `seed ${seed}`);
    assert.equal(apart(at(decoded(grid[0]), shared, place), at(decoded(grid[1]), shared, place)), 0, `seed ${seed}`);
    for (const m of grid) {
      assert.equal(m.positionStep, STEP);
      validateMesh(m, 0, 2);
      for (let c = 0; c < 3; c++) assert.equal(m.boundsMax![c], Math.max(...decoded(m).map((p) => p[c])));
    }
  }
});

test('merging rounds a mesh without a step to the step of the meshes it merges with, by half a step at most', () => {
  const wall: MeshInput = { name: 'wall', positions: [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 };
  const loose: MeshInput = { ...wall, name: 'loose', positions: (wall.positions as number[]).map((v, i) => v * 0.0317 + i * 0.0000731) };
  const statics = [0, 1].map((mesh) => ({ mesh, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }) as unknown as ResolvedStatic);
  const [merged] = mergeStatics({ meshes: [buildAlignedMesh(wall, STEP), buildMesh(loose)], statics, mergeableMaterial: () => true }).meshes;
  assert.equal(merged.positionStep, STEP);
  const points = decoded(merged);
  assert.equal(apart(points.slice(0, 4), decoded(buildAlignedMesh(wall, STEP))), 0, 'the wall keeps its corners');
  const own = decoded(buildMesh(loose));
  assert.ok(apart(points.slice(4), own) > 0, 'the other mesh is rounded');
  for (const [i, p] of points.slice(4).entries()) {
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(p[c] - own[i][c]) <= STEP / 2 + 1e-5, `vertex ${i}, axis ${c}: ${p[c]} for ${own[i][c]}`);
  }
});

test('WebGL 2 centres a merged mesh on half the grid, and the edge stays one', () => {
  const { left, right, shared } = halves(3, 12, 9);
  const meshes = [left, right].map((m, material) => buildAlignedMesh({ ...m, material }, STEP));
  const statics = [0, 1].map((mesh) => ({ mesh, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }) as unknown as ResolvedStatic);
  const plain = Uint8Array.of(0, 0);
  const plan = planGlStatics({ meshes, statics, materials: [{}, {}] } as never, { alphaOf: plain, featuresOf: plain, hookOf: plain, noCastOf: plain } as never, [], 16, true, false, plain);
  const merged = plan.meshes.slice(2);
  assert.equal(merged.length, 2);
  const [a, b] = merged.map((m, k) => {
    const centre = [...plan.mergedAt.subarray(k * 3, k * 3 + 3)];
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isInteger(centre[c] / (STEP / 2)), `${centre[c]} is off half the grid`);
      // The ball the culls test is round the mesh, not round its decode box.
      assert.ok(Math.abs(m.boundsMin![c] + m.boundsMax![c]) < 1e-9);
    }
    return at(decoded(m, centre), shared);
  });
  assert.equal(apart(a, b), 0);
});

test('a morphed mesh on a grid keeps the reach of its targets in the box it is culled by', async () => {
  const g = new GltfBuilder();
  const positions = [0.1, 0, 0, 1.3, 0, 0, 1.3, 1.2, 0];
  // One target carries a corner 40 m out, past the decode box of 32 m, and another down and back.
  const deltas = [[0, 0, 0, 40.0003, 0, 0, 0, 0, 0], [0, -0.7001, 0, 0, 0, 0, 0, 0, -0.30007]];
  const primitive = {
    attributes: { POSITION: g.accessor(positions, 'VEC3', { minMax: true }) },
    targets: deltas.map((d) => ({ POSITION: g.accessor(d, 'VEC3', { minMax: true }) })),
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [primitive], weights: [0, 0] }), name: 'flap' })]);
  const pack = buildPack([{ file: 'flap.glb', bytes: g.glb(), positionStep: STEP }], { codecs: nodeCodecs });
  const [m] = (await (await openPack(pack.bytes)).content()).meshes;
  assert.equal(m.positionStep, STEP);
  assert.ok(m.morph);
  validateMesh(m, 0, 1);
  // Every corner under each target at weight 1, and under both.
  const shapes = [deltas[0], deltas[1], deltas[0].map((v, i) => v + deltas[1][i])].map((d) => positions.map((v, i) => v + d[i]));
  const { tables } = buildMeshArena([m], 1);
  const [x, y, z, r] = tables.bounds;
  for (const shape of shapes) {
    for (let v = 0; v < 3; v++) {
      const p = [shape[v * 3], shape[v * 3 + 1], shape[v * 3 + 2]];
      for (let c = 0; c < 3; c++) {
        assert.ok(p[c] >= tables.aabbs[c] - STEP / 2 && p[c] <= tables.aabbs[3 + c] + STEP / 2, `${p[c]} leaves the box on axis ${c}`);
        assert.ok(Number.isInteger(m.boundsMin![c] / STEP) && Number.isInteger(m.boundsMax![c] / STEP));
      }
      assert.ok(Math.hypot(p[0] - x, p[1] - y, p[2] - z) <= r + STEP, 'outside the ball');
    }
  }
  assert.ok(m.boundsMax![0] > m.aabbMax[0], 'the case reaches past the decode box');
});

test('meshes near the origin decode one point alike even where the GPU fuses the multiply and the add', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const { left, right, shared } = halves(seed, 24, 7 + seed % 5);
    const grid = [buildAlignedMesh(left, STEP), buildAlignedMesh(right, STEP)];
    assert.equal(apart(at(decoded(grid[0], undefined, true), shared), at(decoded(grid[1], undefined, true), shared)), 0, `seed ${seed}: built`);
    const merged = mergeStatics({
      meshes: grid.map((m, material) => ({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material })) })),
      statics: [0, 1].map((mesh) => ({ mesh, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }) as unknown as ResolvedStatic), mergeableMaterial: () => true,
    }).meshes;
    assert.equal(apart(at(decoded(merged[0], undefined, true), shared), at(decoded(merged[1], undefined, true), shared)), 0, `seed ${seed}: merged`);
  }
});

test('every mesh within 32,768 steps of the origin shares one box, off centre or not', () => {
  for (const x of [-15.9, -9, 0, 9, 14.9]) {
    assert.equal(buildAlignedMesh({ name: 'a', positions: [x, 0, 0, x + 1, 0, 0, x + 1, 1, 0], indices: [0, 1, 2] }, STEP).aabbMin[0], -16, `at ${x}`);
  }
});

test('a mesh far from the origin decodes from the box of its tile, and a wide one from its own corner', () => {
  const at100 = buildAlignedMesh({ name: 'far', positions: [100, 0, 0, 101, 0, 0, 101, 1, 0], indices: [0, 1, 2] }, STEP);
  // 100.5 m is 205,824 steps: the tile of 6 × 32,768, whose box starts 32,768 steps below it.
  assert.equal(at100.aabbMin[0], (6 * 32768 - 32768) * STEP);
  const wide = buildAlignedMesh({ name: 'wide', positions: [-1, 0, 0, 30, 0, 0, 30, 1, 0], indices: [0, 1, 2] }, STEP);
  assert.equal(wide.aabbMin[0], -1);
});
