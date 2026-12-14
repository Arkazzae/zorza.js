// An independent measure of how far two triangle surfaces are apart, for the simplifier tests. It shares no code
// with bench/cluster-lod/dag/distance.ts: it samples both surfaces densely and finds the exact nearest point of the
// other surface for every sample through the engine's triangle hierarchy.
//
// Every triangle is cut into k² equal sub-triangles, k = ceil(longest edge / spacing), and sampled at their
// centroids and at its corners. Distances at samples are exact, so the maximum is a distance the surfaces really
// reach: it never exceeds the true two-sided distance, and falls short of it by at most the spacing.
import { buildTriangleBvh, type TriangleBvh } from '../../src/core/triangle-bvh.ts';

export interface SurfaceMesh {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly normals?: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
}

export interface SurfaceGap {
  /** Largest sampled distance, both ways. */
  readonly max: number;
  /** Root mean square distance over the area of both surfaces. */
  readonly rms: number;
  /** At samples of the simplified surface, the angle in degrees to the shading normal at the nearest source point. */
  readonly normalMean: number;
  readonly normalMax: number;
  /** The UV distance likewise, seam sides matched as described below; zero when either mesh has no UVs. */
  readonly uvMean: number;
  readonly uvMax: number;
}

class Nearest {
  readonly V: Float64Array;
  readonly I: Int32Array;
  readonly bvh: TriangleBvh;
  private readonly stack = new Int32Array(256);
  /** Result of the last query: squared distance, triangle and the barycentric weights of corners 1 and 2. */
  distance = 0;
  triangle = -1;
  beta = 0;
  gamma = 0;

  constructor(mesh: SurfaceMesh) {
    this.V = Float64Array.from(mesh.positions);
    this.I = Int32Array.from(mesh.indices);
    this.bvh = buildTriangleBvh(this.V, this.I, 4);
  }

  /** Squared distance to triangle t with the weights of its nearest point; writes into `out`. */
  closest(t: number, x: number, y: number, z: number, out: number[]): void {
    const V = this.V, a = 3 * this.I[3 * t], b = 3 * this.I[3 * t + 1], c = 3 * this.I[3 * t + 2];
    const abx = V[b] - V[a], aby = V[b + 1] - V[a + 1], abz = V[b + 2] - V[a + 2];
    const acx = V[c] - V[a], acy = V[c + 1] - V[a + 1], acz = V[c + 2] - V[a + 2];
    const apx = x - V[a], apy = y - V[a + 1], apz = z - V[a + 2];
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    let v = 0, w = 0;
    const bpx = x - V[b], bpy = y - V[b + 1], bpz = z - V[b + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = x - V[c], cpy = y - V[c + 1], cpz = z - V[c + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d1 <= 0 && d2 <= 0) { v = 0; w = 0; }
    else if (d3 >= 0 && d4 <= d3) { v = 1; w = 0; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { v = d1 / (d1 - d3); w = 0; }
    else if (d6 >= 0 && d5 <= d6) { v = 0; w = 1; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { v = 0; w = d2 / (d2 - d6); }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); v = 1 - w; }
    else { const sum = va + vb + vc; v = vb / sum; w = vc / sum; }
    const dx = apx - v * abx - w * acx, dy = apy - v * aby - w * acy, dz = apz - v * abz - w * acz;
    out[0] = dx * dx + dy * dy + dz * dz; out[1] = v; out[2] = w;
  }

  /** Squared distance from a point to a node's box. */
  private box(node: number, x: number, y: number, z: number): number {
    const b = this.bvh.nodeBox, o = 6 * node;
    const dx = Math.max(b[o] - x, 0, x - b[o + 3]), dy = Math.max(b[o + 1] - y, 0, y - b[o + 4]), dz = Math.max(b[o + 2] - z, 0, z - b[o + 5]);
    return dx * dx + dy * dy + dz * dz;
  }

  /** Nearest point of the surface; with `ties`, every triangle within `tie` of the nearest distance as well. */
  query(x: number, y: number, z: number, ties?: number[][], tie = 0): void {
    const { nodeA, nodeB } = this.bvh, order = this.bvh.triOrder, stack = this.stack, hit = [0, 0, 0];
    for (let pass = 0; pass < (ties ? 2 : 1); pass++) {
      const reach = pass === 0 ? Infinity : (Math.sqrt(this.distance) + tie) ** 2;
      let best = reach, top = 0;
      // Samples come in order across each triangle, so the last answer is a close first guess.
      if (pass === 0 && this.triangle >= 0) {
        this.closest(this.triangle, x, y, z, hit);
        best = this.distance = hit[0]; this.beta = hit[1]; this.gamma = hit[2];
      }
      stack[top++] = 0;
      while (top > 0) {
        const node = stack[--top];
        if (this.box(node, x, y, z) > best) continue;
        if (nodeA[node] < 0) {
          for (let i = -1 - nodeA[node], end = i + nodeB[node]; i < end; i++) {
            const t = order[i];
            this.closest(t, x, y, z, hit);
            if (pass === 1) { if (hit[0] <= reach) ties!.push([t, hit[1], hit[2]]); continue; }
            if (hit[0] < best) { best = hit[0]; this.distance = hit[0]; this.triangle = t; this.beta = hit[1]; this.gamma = hit[2]; }
          }
          continue;
        }
        // The nearer child goes on top, so that it tightens `best` before the other is tested.
        const near = this.box(nodeA[node], x, y, z) <= this.box(nodeB[node], x, y, z);
        stack[top++] = near ? nodeB[node] : nodeA[node];
        stack[top++] = near ? nodeA[node] : nodeB[node];
      }
    }
  }
}

interface Samples { readonly points: number[]; readonly weights: number[]; readonly triangle: number[]; readonly bary: number[] }

function sample(mesh: SurfaceMesh, spacing: number): Samples {
  const P = mesh.positions, I = mesh.indices, points: number[] = [], weights: number[] = [], triangle: number[] = [], bary: number[] = [];
  const add = (t: number, beta: number, gamma: number, weight: number) => {
    const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2], alpha = 1 - beta - gamma;
    for (let k = 0; k < 3; k++) points.push(alpha * P[a + k] + beta * P[b + k] + gamma * P[c + k]);
    weights.push(weight); triangle.push(t); bary.push(beta, gamma);
  };
  for (let t = 0; t < I.length / 3; t++) {
    const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
    const e = (p: number, q: number) => Math.hypot(P[q] - P[p], P[q + 1] - P[p + 1], P[q + 2] - P[p + 2]);
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    const k = Math.max(1, Math.ceil(Math.max(e(a, b), e(b, c), e(c, a)) / spacing)), weight = area / (k * k);
    for (let i = 0; i < k; i++) {
      for (let j = 0; i + j < k; j++) {
        add(t, (i + 1 / 3) / k, (j + 1 / 3) / k, weight);
        if (i + j + 1 < k) add(t, (i + 2 / 3) / k, (j + 2 / 3) / k, weight);
      }
    }
    add(t, 0, 0, 0); add(t, 1, 0, 0); add(t, 0, 1, 0);
  }
  return { points, weights, triangle, bary };
}

function attribute(mesh: SurfaceMesh, lanes: number, data: ArrayLike<number>, t: number, beta: number, gamma: number, out: number[]): void {
  const I = mesh.indices, alpha = 1 - beta - gamma;
  for (let k = 0; k < lanes; k++) out[k] = alpha * data[lanes * I[3 * t] + k] + beta * data[lanes * I[3 * t + 1] + k] + gamma * data[lanes * I[3 * t + 2] + k];
}

/**
 * Two-sided distance between `source` and `simplified`, and the normal and UV deviation of `simplified` from the
 * source at the nearest source point. The UV deviation is the smallest among the source points within the
 * source-to-simplified distance of the nearest one, so that a seam vertex that moved a little along the surface is
 * compared with its own side of the seam.
 */
export function surfaceGap(source: SurfaceMesh, simplified: SurfaceMesh, spacing: number): SurfaceGap {
  const near = [new Nearest(simplified), new Nearest(source)], meshes = [source, simplified];
  let max = 0, squares = 0, area = 0, normalSum = 0, normalMax = 0, uvSum = 0, uvMax = 0, attributeArea = 0;
  const mine = [0, 0, 0], theirs = [0, 0, 0], ties: number[][] = [];
  for (let side = 0; side < 2; side++) {
    const from = meshes[side], to = meshes[1 - side], tree = near[side], s = sample(from, spacing);
    const attributes = side === 1 && !!from.normals && !!to.normals, uvs = attributes && !!from.uvs && !!to.uvs;
    // Source points within the gap measured so far of the nearest one may hold the matching side of a UV seam.
    const window = max + 1e-6 * spacing;
    for (let i = 0; i < s.weights.length; i++) {
      const x = s.points[3 * i], y = s.points[3 * i + 1], z = s.points[3 * i + 2];
      ties.length = 0;
      tree.query(x, y, z, uvs ? ties : undefined, window);
      const d = Math.sqrt(tree.distance), w = s.weights[i];
      max = Math.max(max, d);
      squares += w * d * d;
      area += w;
      if (!attributes) continue;
      attribute(from, 3, from.normals!, s.triangle[i], s.bary[2 * i], s.bary[2 * i + 1], mine);
      attribute(to, 3, to.normals!, tree.triangle, tree.beta, tree.gamma, theirs);
      const cosine = (mine[0] * theirs[0] + mine[1] * theirs[1] + mine[2] * theirs[2])
        / ((Math.hypot(mine[0], mine[1], mine[2]) * Math.hypot(theirs[0], theirs[1], theirs[2])) || 1);
      const angle = Math.acos(Math.min(1, Math.max(-1, cosine))) * 180 / Math.PI;
      let gap = 0;
      if (uvs) {
        attribute(from, 2, from.uvs!, s.triangle[i], s.bary[2 * i], s.bary[2 * i + 1], mine);
        const mu = mine[0], mv = mine[1];
        gap = Infinity;
        for (const [t, beta, gamma] of ties) {
          attribute(to, 2, to.uvs!, t, beta, gamma, theirs);
          gap = Math.min(gap, Math.hypot(mu - theirs[0], mv - theirs[1]));
        }
      }
      normalSum += w * angle; normalMax = Math.max(normalMax, angle);
      uvSum += w * gap; uvMax = Math.max(uvMax, gap);
      attributeArea += w;
    }
  }
  return {
    max, rms: Math.sqrt(squares / area),
    normalMean: attributeArea ? normalSum / attributeArea : 0, normalMax,
    uvMean: attributeArea ? uvSum / attributeArea : 0, uvMax,
  };
}
