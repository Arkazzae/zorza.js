// The experiment's meshes and placements, the same on every run: a lumpy torus dense enough for a deep hierarchy, a
// second one that is cut out by its texture, and rows of both running into the distance.

import { buildClusterMesh, type ClusterMesh } from '../../src/cluster-lod/index.ts';
import type { MeshletInstance } from './meshlets.ts';

/** A torus of `around` × `tube` quads with bumps, its seams doubled so that uv runs 0 to 1 once. */
export function lumpyTorus(around: number, tube: number, seed: number): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array } {
  const count = (around + 1) * (tube + 1);
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
  const indices = new Uint32Array(around * tube * 6);
  const at = (u: number, v: number): [number, number, number] => {
    const a = u * 2 * Math.PI, b = v * 2 * Math.PI;
    const r = 0.38 * (1 + 0.16 * Math.sin(7 * a + seed) * Math.sin(5 * b) + 0.05 * Math.sin(23 * a) * Math.sin(17 * b + seed));
    return [(1 + r * Math.cos(b)) * Math.cos(a), r * Math.sin(b), (1 + r * Math.cos(b)) * Math.sin(a)];
  };
  for (let j = 0; j <= tube; j++) {
    for (let i = 0; i <= around; i++) {
      const k = j * (around + 1) + i, u = i / around, v = j / tube;
      // The seam's twin takes the same numbers, so that the surface closes exactly.
      const p = at(i % around / around, j % tube / tube);
      positions.set(p, k * 3);
      const e = 1e-4, du = at(u + e, v).map((x, c) => x - at(u - e, v)[c]), dv = at(u, v + e).map((x, c) => x - at(u, v - e)[c]);
      const n = [dv[1] * du[2] - dv[2] * du[1], dv[2] * du[0] - dv[0] * du[2], dv[0] * du[1] - dv[1] * du[0]], l = Math.hypot(n[0], n[1], n[2]);
      normals.set([n[0] / l, n[1] / l, n[2] / l], k * 3);
      uvs.set([u, v], k * 2);
    }
  }
  let o = 0;
  for (let j = 0; j < tube; j++) {
    for (let i = 0; i < around; i++) {
      const a = j * (around + 1) + i, b = a + 1, c = a + around + 1, d = c + 1;
      indices.set([a, c, b, b, c, d], o);
      o += 6;
    }
  }
  return { positions, normals, uvs, indices };
}

export function clusterTorus(name: string, around: number, tube: number, seed: number): ClusterMesh {
  return buildClusterMesh({ name, ...lumpyTorus(around, tube, seed), material: 0 });
}

/** `rows` × `columns` instances running away from the origin along −z; every third one takes mesh 1. */
export function field(rows: number, columns: number): MeshletInstance[] {
  const out: MeshletInstance[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      const i = r * columns + c, tilt = ((i * 0.618) % 1) * 1.4 - 0.2, turn = ((i * 0.381) % 1) * 2 * Math.PI;
      const st = Math.sin(tilt / 2), ct = Math.cos(tilt / 2), sy = Math.sin(turn / 2), cy = Math.cos(turn / 2);
      out.push({
        mesh: i % 3 === 2 ? 1 : 0,
        position: [(c - (columns - 1) / 2) * 3.2, 0.8, -r * 3.2],
        scale: 0.8 + 0.4 * ((i * 0.237) % 1),
        quaternion: [cy * st, sy * ct, -sy * st, cy * ct],
      });
    }
  }
  return out;
}
