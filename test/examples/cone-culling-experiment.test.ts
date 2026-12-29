// The cone test of examples/cone-culling-experiment against the facing of every triangle, worked out in world space.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clusterCones, facesAlong, facesAway, objectView } from '../../examples/cone-culling-experiment/cones.ts';
import { buildClusterMesh } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { seeded, sphereMesh } from '../cluster-lod/meshes.ts';

const mesh = buildClusterMesh({ ...sphereMesh(4, 3), name: 'rock' }, { clusterTriangles: 32, groupClusters: 8 });
const cones = clusterCones(mesh), clusters = mesh.clusterLod!.clusters, pool = meshIndices(mesh);
const packed = new Uint16Array(mesh.vertices.buffer, mesh.vertices.byteOffset);

/** World positions of the pool's vertices for a rotation (unit quaternion), axis scales and a translation. */
function world(q: number[], scale: number[], t: number[]): (v: number) => number[] {
  const [x, y, z, w] = q;
  const m = [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
  return v => {
    const p = [0, 1, 2].map(a => scale[a] * (mesh.aabbMin[a] + packed[12 * v + a] / 65535 * (mesh.aabbMax[a] - mesh.aabbMin[a])));
    return [0, 1, 2].map(r => m[3 * r] * p[0] + m[3 * r + 1] * p[1] + m[3 * r + 2] * p[2] + t[r]);
  };
}

/**
 * Whether cluster k has a triangle the renderer would draw from `eye` (or along `direction`). A mirrored instance
 * draws with the winding reversed, so its front stays the object's front.
 */
function drawn(at: (v: number) => number[], mirrored: boolean, k: number, eye: number[], direction?: number[]): boolean {
  for (let t = clusters[4 * k + 2], end = t + clusters[4 * k + 3]; t < end; t += 3) {
    const [a, b, c] = [at(pool[t]), at(pool[t + 1]), at(pool[t + 2])];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const view = direction ?? [a[0] - eye[0], a[1] - eye[1], a[2] - eye[2]];
    const facing = (mirrored ? -1 : 1) * (n[0] * view[0] + n[1] * view[1] + n[2] * view[2]);
    if (facing < 0) return true;
  }
  return false;
}

for (const [name, scale] of [['uniform', [1.5, 1.5, 1.5]], ['stretched', [2, 0.5, 1]], ['mirrored', [-1, 1, 1]],
  ['mirrored and stretched', [1.5, -0.4, -1]], ['point mirrored', [-1, -1, -1]]] as const) {
  test(`no cluster with a front face is culled, ${name}`, () => {
    const random = seeded(17), camera = createCamera();
    const largest = Math.max(...scale.map(Math.abs));
    let hidden = 0, tested = 0;
    for (let pose = 0; pose < 24; pose++) {
      const q = [random() - 0.5, random() - 0.5, random() - 0.5, random() - 0.5], l = Math.hypot(...q);
      for (let i = 0; i < 4; i++) q[i] /= l;
      const t = [random() * 4 - 2, random() * 4 - 2, random() * 4 - 2];
      const eye = [t[0] + 8 * (random() - 0.5), t[1] + 8 * (random() - 0.5), t[2] + 1 + 4 * random()];
      camera.projection = pose % 3 === 0 ? 'orthographic' : 'perspective';
      lookAt(camera, eye[0], eye[1], eye[2], t[0], t[1], t[2]);
      updateCamera(camera, 640, 360);
      const d = [t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]], dl = Math.hypot(...d);
      const direction = camera.projection === 'orthographic' ? d.map(v => v / dl) : undefined;
      // The set stores the largest axis scale and each axis as a ratio of it.
      const set = { transforms: Float32Array.of(...t, largest, ...q),
        st: { capable: [1], ratios: Float32Array.from(scale, v => v / largest) } } as unknown as Parameters<typeof objectView>[0];
      const view = objectView(set, 0, camera), at = world(q, [...scale], t);
      const mirrored = scale[0] * scale[1] * scale[2] < 0;
      for (let k = 0; k < clusters.length / 4; k++) {
        tested++;
        if (!(direction ? facesAlong(cones, k, view) : facesAway(cones, k, view))) continue;
        hidden++;
        assert.equal(drawn(at, mirrored, k, eye, direction), false, `pose ${pose}, cluster ${k}`);
      }
    }
    assert.ok(hidden > tested / 20, `${hidden} of ${tested} culled`);
  });
}

test('a cluster whose normals turn past a half space is never culled', () => {
  let never = 0;
  for (let k = 0; k < clusters.length / 4; k++) {
    if (cones[9 * k + 7] > 0) continue;
    never++;
    for (const eye of [[10, 0, 0], [-10, 0, 0], [0, 0, 10]]) assert.equal(facesAway(cones, k, eye), false);
  }
  // The coarsest cluster of a closed sphere wraps most of it.
  assert.ok(never > 0);
});
