// The meshlet experiment without a GPU: the per-cluster rule of the compute shader, run on the CPU, must select what
// the engine's traversal (render/cluster-draws.ts) selects, on real hierarchies and many views. That is what "matched
// error" rests on; the page then holds the shader to it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCpuCut } from '../../examples/meshlet-experiment/cpu-cut.ts';
import { cut, errorFactor, fittingLevel, meshletMesh, CLUSTER_WORDS, VERTEX_FLOATS, type MeshletMesh } from '../../examples/meshlet-experiment/meshlets.ts';
import { clusterTorus, field, lumpyTorus } from '../../examples/meshlet-experiment/shapes.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

const sources = [clusterTorus('solid', 96, 64, 1), clusterTorus('cut', 64, 48, 2)];
const meshes = sources.map((m, i) => meshletMesh(m, i === 1));
const instances = [...field(5, 3)].sort((a, b) => a.mesh - b.mesh);

/** The triangles of ranges of one instance's mesh, each from its lowest corner. */
function triangles(out: Set<string>, mesh: MeshletMesh, instance: number, first: number, count: number): void {
  for (let i = first; i < first + count; i += 3) {
    const [a, b, c] = mesh.indices.subarray(i, i + 3);
    out.add(a < b && a < c ? `${instance}:${a},${b},${c}` : b < c ? `${instance}:${b},${c},${a}` : `${instance}:${c},${a},${b}`);
  }
}

test('the torus closes: its seam vertices are equal numbers', () => {
  const { positions } = lumpyTorus(8, 6, 1);
  for (let j = 0; j <= 6; j++) assert.deepEqual(positions.slice(j * 9 * 3, j * 9 * 3 + 3), positions.slice((j * 9 + 8) * 3, (j * 9 + 8) * 3 + 3));
  for (let i = 0; i <= 8; i++) assert.deepEqual(positions.slice(i * 3, i * 3 + 3), positions.slice((6 * 9 + i) * 3, (6 * 9 + i) * 3 + 3));
});

test('a meshlet mesh holds the hierarchy: vertices in the box, every cluster within its sphere', () => {
  const mesh = meshes[0], f = new Float32Array(mesh.clusters), u = new Uint32Array(mesh.clusters);
  assert.ok(mesh.clusterCount > 100, `${mesh.clusterCount} clusters`);
  let sourceTriangles = 0;
  for (let k = 0; k < mesh.clusterCount; k++) {
    const o = k * CLUSTER_WORDS, first = u[o + 14], count = u[o + 15];
    assert.ok(count > 0 && count <= 384 && first + count <= mesh.indices.length);
    if (f[o + 12] < 0) sourceTriangles += count / 3;
    for (let i = first; i < first + count; i++) {
      const v = mesh.indices[i] * VERTEX_FLOATS;
      assert.ok(Math.hypot(mesh.vertices[v] - f[o + 8], mesh.vertices[v + 1] - f[o + 9], mesh.vertices[v + 2] - f[o + 10]) <= f[o + 11]);
    }
    // Errors grow up the hierarchy, which is what lets a cluster be decided alone.
    if (f[o + 12] >= 0 && f[o + 13] >= 0) assert.ok(f[o + 12] <= f[o + 13]);
  }
  assert.equal(sourceTriangles, 96 * 64 * 2);
});

test('the per-cluster rule selects the triangles the engine\'s traversal selects', () => {
  const base = [0, meshes[0].indices.length];
  const camera = createCamera({ near: 0.05 });
  const views: [number, number, number, number, number, number, number, number][] = [];
  for (const distance of [2, 6, 20, 80]) for (const angle of [0, 1.3, 2.9]) views.push([Math.sin(angle) * distance, 1 + distance / 4, Math.cos(angle) * distance, 0, 0.8, -3, 640, 400]);
  views.push([instances[0].position[0], 0.9, instances[0].position[2] + 0.9, ...instances[0].position, 1920, 1080]);
  for (const error of [0.5, 2]) {
    const engine = createCpuCut(sources, meshes, instances, base, error);
    const sizes = new Set<number>();
    for (const [ex, ey, ez, tx, ty, tz, width, height] of views) {
      lookAt(camera, ex, ey, ez, tx, ty, tz);
      updateCamera(camera, width, height);
      const theirs = new Set<string>(), ours = new Set<string>();
      for (const d of engine.select(camera, width, height, instances.map((_, i) => i))) triangles(theirs, meshes[instances[d.instance].mesh], d.instance, d.first - base[instances[d.instance].mesh], d.count);
      const view = { eye: camera.position, view: camera.view, near: camera.near, factor: errorFactor(width, height, camera.fovY) };
      instances.forEach((instance, h) => {
        const mesh = meshes[instance.mesh], records = new Uint32Array(mesh.clusters);
        for (const k of cut(mesh, instance, view, error)) triangles(ours, mesh, h, records[k * CLUSTER_WORDS + 14], records[k * CLUSTER_WORDS + 15]);
      });
      // Counts first: a diff of two sets of thousands helps nobody.
      let differ = 0;
      for (const t of theirs) if (!ours.has(t)) differ++;
      for (const t of ours) if (!theirs.has(t)) differ++;
      assert.equal(differ, 0, `error ${error}, eye ${ex.toFixed(1)} ${ey} ${ez.toFixed(1)}: ${theirs.size} and ${ours.size} triangles`);
      sizes.add(ours.size);
    }
    assert.ok(sizes.size > 6, `the views cut at many levels: ${[...sizes]}`);
  }
});

test('the overflow rule takes the finest level that fits', () => {
  assert.equal(fittingLevel([900, 500, 300, 200], 1000), 0);
  assert.equal(fittingLevel([900, 500, 300, 200], 500), 1);
  assert.equal(fittingLevel([900, 500, 300, 200], 100), 3);
});
