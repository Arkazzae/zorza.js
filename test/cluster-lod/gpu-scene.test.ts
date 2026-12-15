import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import { BASELINE_MAGIC, readBaseline, writeBaseline } from '../../bench/cluster-lod/gpu/baseline.ts';
import { seeded } from '../../bench/cluster-lod/gpu/cameras.ts';
import { fixedErrorCuts } from '../../bench/cluster-lod/gpu/cuts.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { writeClusterLodPool } from '../../bench/cluster-lod/gpu/pool.ts';
import { basis, frustumPlanes, projectsWithin, viewProjection, type Camera } from '../../bench/cluster-lod/gpu/scene.ts';
import { createClusterLodSelector, type ClusterLodHierarchy } from '../../bench/cluster-lod/selector.ts';

function randomCamera(random: () => number): Camera {
  const r = (a: number, b: number) => a + (b - a) * random();
  return { eye: [r(-5, 5), r(-5, 5), r(-5, 5)], target: [r(-1, 1), r(-1, 1), r(-1, 1)], fovY: r(0.3, 1.8), near: r(0.001, 0.5), width: Math.round(r(64, 2560)), height: Math.round(r(64, 1440)) };
}

function clip(m: Float64Array, p: readonly number[]): number[] {
  return [0, 1, 2, 3].map(row => m[row] * p[0] + m[4 + row] * p[1] + m[8 + row] * p[2] + m[12 + row]);
}

test('Cluster LOD GPU scene: the frustum planes lie on the clip boundaries of the reverse-Z projection', () => {
  const random = seeded(0x5ce4e);
  for (let n = 0; n < 200; n++) {
    const camera = randomCamera(random), m = viewProjection(camera), planes = frustumPlanes(camera);
    const { forward: f, right, up } = basis(camera), e = camera.eye;
    const depth = camera.near * (1 + 50 * random()), ty = Math.tan(camera.fovY / 2), tx = ty * camera.width / camera.height;
    const at = (sx: number, sy: number) => [0, 1, 2].map(a => e[a] + depth * (f[a] + sx * tx * right[a] + sy * ty * up[a]));
    // A point on each side plane and on the near plane: the plane passes through it and the clip coordinate
    // sits on the matching boundary.
    const cases: [number[], number, (c: number[]) => number][] = [
      [at(1, 2 * random() - 1), 0, c => c[0] / c[3] - 1], [at(-1, 2 * random() - 1), 1, c => c[0] / c[3] + 1],
      [at(2 * random() - 1, 1), 2, c => c[1] / c[3] - 1], [at(2 * random() - 1, -1), 3, c => c[1] / c[3] + 1],
    ];
    for (const [p, k, boundary] of cases) {
      const distance = planes[4 * k] * p[0] + planes[4 * k + 1] * p[1] + planes[4 * k + 2] * p[2] + planes[4 * k + 3];
      assert.ok(Math.abs(distance) < 1e-9 * (1 + depth), `camera ${n}, plane ${k}: ${distance}`);
      assert.ok(Math.abs(boundary(clip(m, p))) < 1e-9, `camera ${n}, plane ${k}: clip boundary`);
    }
    const near = [0, 1, 2].map(a => e[a] + camera.near * f[a]), c = clip(m, near);
    assert.ok(Math.abs(c[2] / c[3] - 1) < 1e-9, `camera ${n}: the near plane maps to depth 1`);
    assert.ok(Math.abs(planes[16] * near[0] + planes[17] * near[1] + planes[18] * near[2] + planes[19]) < 1e-9, `camera ${n}: near plane`);
    const far = [0, 1, 2].map(a => e[a] + 1e9 * f[a]), d = clip(m, far);
    assert.ok(d[2] / d[3] > 0 && d[2] / d[3] < 1e-6, `camera ${n}: far points tend to depth 0`);
    for (let k = 0; k < 5; k++) assert.ok(planes[4 * k] * far[0] + planes[4 * k + 1] * far[1] + planes[4 * k + 2] * far[2] + planes[4 * k + 3] > 0, `camera ${n}: plane ${k} faces in`);
  }
});

test('Cluster LOD GPU scene: the discrete-level choice makes the decision accepts() makes', () => {
  const random = seeded(0xacce97);
  let accepted = 0, refused = 0;
  for (let n = 0; n < 2000; n++) {
    const camera = randomCamera(random), r = (a: number, b: number) => a + (b - a) * random();
    const centre = [r(-3, 3), r(-3, 3), r(-3, 3)], radius = r(0.01, 2), error = Math.exp(r(Math.log(1e-4), Math.log(1))), tau = Math.exp(r(Math.log(0.1), Math.log(64)));
    // accepts() reached through the stock selector: a root that never accepts over one node with this sphere
    // and error; the node is in the result exactly when its error projects to at most τ.
    const bounds = { center: centre as [number, number, number], radius };
    const probe: ClusterLodHierarchy = {
      nodes: [{ bounds, error: Infinity, children: [1], indexCount: 0 }, { bounds, error, children: [2], indexCount: 0 }, { bounds, error: 0, children: [], indexCount: 0 }],
      root: 0, originalIndices: { length: 0 }, fallbackReason: null,
    };
    const view = { position: camera.eye, forward: basis(camera).forward, outputWidth: camera.width, outputHeight: camera.height, near: camera.near, projection: 'perspective' as const, fovY: camera.fovY };
    const selection = createClusterLodSelector(probe).select(view, undefined, tau, 'cluster');
    const want = Array.from(selection.nodes.subarray(0, selection.count)).includes(1);
    assert.equal(projectsWithin(camera, centre, radius, error, tau), want, `case ${n}`);
    if (want) accepted++; else refused++;
  }
  assert.ok(accepted > 200 && refused > 200, `both outcomes are exercised: ${accepted} accepted, ${refused} refused`);
});

test('Cluster LOD baseline: level 0 is the source, then the fixed-error cuts, over the pool\'s vertex records', () => {
  for (const name of ['ridge', 'sphere', 'torus']) {
    const dag = buildClusterLodDag(fixtures[name]()), pool = writeClusterLodPool(dag), words = writeBaseline(dag, pool);
    const baseline = readBaseline(words), cuts = fixedErrorCuts(dag);
    assert.equal(baseline.vertexCount, dag.positions.length / 3, name);
    assert.deepEqual(Array.from(baseline.records), Array.from(pool.records), `${name}: records`);
    assert.equal(baseline.levels.length, cuts.length, name);
    const level = (k: number) => baseline.indices.subarray(baseline.levels[k].indexWord, baseline.levels[k].indexWord + baseline.levels[k].indexCount);
    assert.deepEqual(Array.from(level(0)), Array.from(dag.originalIndices), `${name}: level 0 is the source`);
    for (let k = 1; k < cuts.length; k++) {
      assert.deepEqual(Array.from(level(k)), Array.from(cuts[k].indices), `${name}: level ${k}`);
      assert.equal(baseline.levels[k].error, Math.fround(cuts[k].error), `${name}: level ${k} error`);
      assert.ok(baseline.levels[k].error > baseline.levels[k - 1].error, `${name}: errors rise`);
      assert.ok(baseline.levels[k].indexCount < baseline.levels[k - 1].indexCount, `${name}: triangles fall`);
    }
    assert.throws(() => readBaseline(Uint32Array.from(words, (w, i) => i === 0 ? BASELINE_MAGIC ^ 1 : w)), /magic/);
    const damaged = words.slice();
    damaged[damaged.length - 1] = baseline.vertexCount;
    assert.throws(() => readBaseline(damaged), /past the vertices/);
    const short = words.slice(0, words.length - 1);
    assert.throws(() => readBaseline(short), /out of range/);
  }
});

test('Cluster LOD terrain: a million triangles facing up, on the height the camera walks above', async () => {
  const { terrainCamera, terrainHeight, terrainMesh, TERRAIN_SIDE } = await import('../../bench/cluster-lod/gpu/terrain.ts');
  const mesh = terrainMesh(), p = mesh.positions, ix = mesh.indices;
  assert.equal(ix.length / 3, 2 * (TERRAIN_SIDE - 1) ** 2);
  assert.ok(ix.length / 3 >= 999_000, 'about a million triangles');
  for (let t = 0; t < ix.length; t += 3) {
    const [a, b, c] = [ix[t], ix[t + 1], ix[t + 2]];
    const ux = p[3 * b] - p[3 * a], uz = p[3 * b + 2] - p[3 * a + 2], vx = p[3 * c] - p[3 * a], vz = p[3 * c + 2] - p[3 * a + 2];
    // The y component of (b − a) × (c − a): positive when the triangle runs counter-clockwise seen from above.
    if (!(uz * vx - ux * vz > 0)) assert.fail(`triangle ${t / 3} does not face up`);
  }
  for (let v = 0; v < p.length / 3; v += 997) {
    assert.ok(Math.abs(p[3 * v + 1] - Math.fround(terrainHeight(p[3 * v], p[3 * v + 2]))) < 1e-4, `vertex ${v} height`);
    assert.ok(mesh.normals[3 * v + 1] > 0.5, `vertex ${v} normal points up`);
  }
  for (const t of [0, 60, 119]) {
    const camera = terrainCamera(t, 1920, 1080);
    assert.ok(Math.abs(camera.eye[1] - terrainHeight(camera.eye[0], camera.eye[2]) - 3) < 1e-9, `frame ${t}: eye 3 m above the ground`);
  }
});
