// A small room as scene content with authored UV2: two floor tiles side by side whose triangles have charts of their
// own, a back wall, and a box standing on the floor. The split charts and the two tiles give seams with known edges.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { SceneContent } from '../../src/scene-contract/content-types.ts';

type Vec3 = [number, number, number];

interface Part { positions: number[]; normals: number[]; indices: number[]; lightmapUvs: number[] }

const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

function triangle(part: Part, points: Vec3[], uvs: number[]): void {
  const [a, b, c] = points, u = add(b, a, -1), v = add(c, a, -1);
  const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const length = Math.hypot(...n), base = part.positions.length / 3;
  for (const p of points) {
    part.positions.push(...p);
    part.normals.push(n[0] / length, n[1] / length, n[2] / length);
  }
  part.indices.push(base, base + 1, base + 2);
  part.lightmapUvs.push(...uvs);
}

/** The quad corner, corner + u, corner + u + v, corner + v in the chart [x, y, w, h], front facing u × v. */
function quad(part: Part, corner: Vec3, u: Vec3, v: Vec3, [x, y, w, h]: number[], split = false): void {
  const a = corner, b = add(corner, u), c = add(add(corner, u), v), d = add(corner, v);
  if (!split) {
    triangle(part, [a, b, c], [x, y, x + w, y, x + w, y + h]);
    triangle(part, [a, c, d], [x, y, x + w, y + h, x, y + h]);
    return;
  }
  // Each triangle a chart of its own, so the diagonal is a seam.
  triangle(part, [a, b, c], [x, y, x + w, y, x + w, y + h * 0.42]);
  triangle(part, [a, c, d], [x, y + h * 0.58, x + w, y + h, x, y + h]);
}

const empty = (): Part => ({ positions: [], normals: [], indices: [], lightmapUvs: [] });

export function room(): SceneContent {
  const floor = empty(), wall = empty(), box = empty();
  quad(floor, [0, 0, 2], [2, 0, 0], [0, 0, -4], [0, 0, 1, 1], true);
  quad(wall, [-2, 0, -2], [4, 0, 0], [0, 2, 0], [0, 0, 1, 0.5]);
  const lo: Vec3 = [-1.2, 0, -0.9], hi: Vec3 = [-0.4, 0.8, -0.1];
  const sx: Vec3 = [hi[0] - lo[0], 0, 0], sy: Vec3 = [0, hi[1] - lo[1], 0], sz: Vec3 = [0, 0, hi[2] - lo[2]];
  const chart = (i: number): number[] => [(i % 3) * 0.35, Math.floor(i / 3) * 0.55, 0.28, 0.4];
  quad(box, add(lo, sz), sx, sy, chart(0));
  quad(box, add(lo, sx), [-sx[0], 0, 0], sy, chart(1));
  quad(box, lo, sz, sy, chart(2));
  quad(box, add(add(lo, sx), sz), [0, 0, -sz[2]], sy, chart(3));
  quad(box, add(add(lo, sy), sz), sx, [0, 0, -sz[2]], chart(4));
  quad(box, lo, sx, sz, chart(5));
  return {
    meshes: [buildMesh({ name: 'floor', ...floor }), buildMesh({ name: 'wall', ...wall, material: 1 }),
      buildMesh({ name: 'box', ...box, material: 2 })],
    materials: [{ color: [0.7, 0.7, 0.7], roughness: 1, metallic: 0 }, { color: [0.7, 0.2, 0.1], roughness: 1, metallic: 0 },
      { color: [0.2, 0.3, 0.7], roughness: 1, metallic: 0 }],
    statics: [{ mesh: 0, position: [-2, 0, 0] }, { mesh: 0 }, { mesh: 1 }, { mesh: 2 }],
  };
}

/** A floor lit only by a glowing wall beside it and the sky, for the comparison with the camera. */
export function glow(): SceneContent {
  const floor = empty(), wall = empty();
  quad(floor, [-2, 0, 2], [4, 0, 0], [0, 0, -4], [0, 0, 1, 1]);
  quad(wall, [-1.6, 0, 1.5], [0, 0, -3], [0, 1.5, 0], [0, 0, 1, 1]);
  return {
    meshes: [buildMesh({ name: 'floor', ...floor }), buildMesh({ name: 'wall', ...wall, material: 1 })],
    materials: [{ color: [0.6, 0.6, 0.6] }, { color: [0, 0, 0], emissive: [2, 1.5, 1], doubleSided: true }],
    statics: [{ mesh: 0 }, { mesh: 1 }],
  };
}

/** A floor inside a closed double-sided box: nothing from outside may reach it. */
export function sealed(): SceneContent {
  const floor = empty(), shell = empty();
  quad(floor, [-1.5, 0, 1.5], [3, 0, 0], [0, 0, -3], [0, 0, 1, 1]);
  const all = [0, 0, 1, 1], lo: Vec3 = [-1.5, -0.2, -1.5], w: Vec3 = [3, 0, 0], h: Vec3 = [0, 2.2, 0], d: Vec3 = [0, 0, 3];
  quad(shell, lo, w, d, all);
  quad(shell, add(lo, h), d, w, all);
  quad(shell, lo, h, w, all);
  quad(shell, add(lo, d), w, h, all);
  quad(shell, lo, d, h, all);
  quad(shell, add(lo, w), h, d, all);
  return {
    meshes: [buildMesh({ name: 'floor', ...floor }), buildMesh({ name: 'shell', ...shell, material: 1 })],
    materials: [{ color: [0.8, 0.8, 0.8] }, { color: [0.8, 0.8, 0.8], doubleSided: true }],
    statics: [{ mesh: 0 }, { mesh: 1 }],
  };
}
