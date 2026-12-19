// A bound on the two-sided (Hausdorff) distance between two triangle sets that share one coordinate array.
//
// The distance from a point to a surface is 1-Lipschitz, which bounds the surface between samples, but that bound is
// as large as the sample spacing. The bound used here is tighter: the distance to one triangle is a convex function of
// the point, so over a convex part of a triangle it peaks at one of the part's corners. Each triangle of one set is
// cut into convex parts by the planes that halve the angles between neighbouring triangles of the other set, each part
// is given the triangle whose planes all face it, and the largest corner distance over all parts bounds the triangle.
// Near the surface each part's triangle is its nearest one, so the bound is close to the true largest distance.
// Triangles whose bound is still above a set factor of the largest exact distance found so far are split into four
// and bounded again. The result brackets the true distance: lower is a distance actually reached, upper bounds every
// point.

/** Squared distance from a point to the triangle with corners a, b and c of px. */
export function pointTriangle(px: Float64Array, a: number, b: number, c: number, x: number, y: number, z: number): number {
  const ax = px[3 * a], ay = px[3 * a + 1], az = px[3 * a + 2];
  const abx = px[3 * b] - ax, aby = px[3 * b + 1] - ay, abz = px[3 * b + 2] - az;
  const acx = px[3 * c] - ax, acy = px[3 * c + 1] - ay, acz = px[3 * c + 2] - az;
  const apx = x - ax, apy = y - ay, apz = z - az;
  // Regions of the plane around the triangle: the corner, edge or face that holds the nearest point.
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
  const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;
  let u: number, v: number;
  const vc = d1 * d4 - d3 * d2;
  const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  const vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { u = d1 / (d1 - d3); v = 0; }
  else if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;
  else if (vb <= 0 && d2 >= 0 && d6 <= 0) { u = 0; v = d2 / (d2 - d6); }
  else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { v = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 1 - v; }
  else {
    const sum = va + vb + vc;
    if (!(sum > 0)) return Math.min(segment(apx, apy, apz, abx, aby, abz), segment(apx, apy, apz, acx, acy, acz), segment(bpx, bpy, bpz, acx - abx, acy - aby, acz - abz));
    u = vb / sum; v = vc / sum;
  }
  const dx = apx - u * abx - v * acx, dy = apy - u * aby - v * acy, dz = apz - u * abz - v * acz;
  return dx * dx + dy * dy + dz * dz;
}

/** Squared distance from the origin offset p to the segment from 0 to e. */
function segment(px: number, py: number, pz: number, ex: number, ey: number, ez: number): number {
  const l = ex * ex + ey * ey + ez * ez, t = l > 0 ? Math.max(0, Math.min(1, (px * ex + py * ey + pz * ez) / l)) : 0;
  const dx = px - t * ex, dy = py - t * ey, dz = pz - t * ez;
  return dx * dx + dy * dy + dz * dz;
}

/** Doubles per triangle frame: corner a, edges ab and ac, unit normal, ab·ab, ab·ac, ac·ac, and 1 when not flat. */
const FRAME = 16;

/** Corner, edges, unit normal and edge products of each triangle, so that a distance needs two dot products. */
function frames(px: Float64Array, set: Int32Array): Float64Array {
  const count = set.length / 3, out = new Float64Array(FRAME * count);
  for (let t = 0; t < count; t++) {
    const a = 3 * set[3 * t], b = 3 * set[3 * t + 1], c = 3 * set[3 * t + 2], o = FRAME * t;
    const ux = px[b] - px[a], uy = px[b + 1] - px[a + 1], uz = px[b + 2] - px[a + 2];
    const wx = px[c] - px[a], wy = px[c + 1] - px[a + 1], wz = px[c + 2] - px[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, l = Math.hypot(nx, ny, nz);
    out[o] = px[a]; out[o + 1] = px[a + 1]; out[o + 2] = px[a + 2];
    out[o + 3] = ux; out[o + 4] = uy; out[o + 5] = uz;
    out[o + 6] = wx; out[o + 7] = wy; out[o + 8] = wz;
    if (l > 0) { out[o + 9] = nx / l; out[o + 10] = ny / l; out[o + 11] = nz / l; out[o + 15] = 1; }
    out[o + 12] = ux * ux + uy * uy + uz * uz;
    out[o + 13] = ux * wx + uy * wy + uz * wz;
    out[o + 14] = wx * wx + wy * wy + wz * wz;
  }
  return out;
}

/**
 * Squared distance from a point to the triangle at frame offset o. The same regions as pointTriangle, with the dot
 * products against b and c derived from those against a; inside the face the distance is the height over the plane.
 */
function pointFrame(f: Float64Array, o: number, x: number, y: number, z: number): number {
  const apx = x - f[o], apy = y - f[o + 1], apz = z - f[o + 2];
  const abx = f[o + 3], aby = f[o + 4], abz = f[o + 5], acx = f[o + 6], acy = f[o + 7], acz = f[o + 8];
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
  const bb = f[o + 12], bc = f[o + 13], cc = f[o + 14];
  const d3 = d1 - bb, d4 = d2 - bc;
  if (d3 >= 0 && d4 <= d3) { const x1 = apx - abx, y1 = apy - aby, z1 = apz - abz; return x1 * x1 + y1 * y1 + z1 * z1; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const u = d1 / (d1 - d3), x1 = apx - u * abx, y1 = apy - u * aby, z1 = apz - u * abz;
    return x1 * x1 + y1 * y1 + z1 * z1;
  }
  const d5 = d1 - bc, d6 = d2 - cc;
  if (d6 >= 0 && d5 <= d6) { const x1 = apx - acx, y1 = apy - acy, z1 = apz - acz; return x1 * x1 + y1 * y1 + z1 * z1; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const v = d2 / (d2 - d6), x1 = apx - v * acx, y1 = apy - v * acy, z1 = apz - v * acz;
    return x1 * x1 + y1 * y1 + z1 * z1;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const x1 = apx - abx - w * (acx - abx), y1 = apy - aby - w * (acy - aby), z1 = apz - abz - w * (acz - abz);
    return x1 * x1 + y1 * y1 + z1 * z1;
  }
  if (f[o + 15] > 0) { const h = apx * f[o + 9] + apy * f[o + 10] + apz * f[o + 11]; return h * h; }
  return Math.min(segment(apx, apy, apz, abx, aby, abz), segment(apx, apy, apz, acx, acy, acz), segment(apx - abx, apy - aby, apz - abz, acx - abx, acy - aby, acz - abz));
}

const LEAF = 4;

/** Bounding-volume hierarchy over triangles, split at the middle of the widest centroid extent. */
export class TriangleTree {
  private readonly boxes: Float64Array;
  /** Inner node: first child, the second follows its subtree at `skip`. Leaf: -1 - first item. */
  private readonly first: Int32Array;
  private readonly skip: Int32Array;
  private readonly order: Int32Array;
  private readonly stack = new Int32Array(128);
  private nodes = 0;
  private readonly px: Float64Array;
  private readonly tris: Int32Array;
  private readonly frames: Float64Array;

  constructor(px: Float64Array, tris: Int32Array, count: number, prepared?: Float64Array) {
    this.px = px;
    this.tris = tris;
    this.frames = prepared ?? frames(px, tris.subarray(0, 3 * count));
    this.order = new Int32Array(count);
    for (let t = 0; t < count; t++) this.order[t] = t;
    // A midpoint split may isolate a single triangle. Each internal node has two children.
    const capacity = Math.max(1, 2 * count - 1);
    this.boxes = new Float64Array(6 * capacity);
    this.first = new Int32Array(capacity);
    this.skip = new Int32Array(capacity);
    const centre = new Float64Array(3 * count);
    for (let t = 0; t < count; t++) {
      for (let k = 0; k < 3; k++) {
        const v = 3 * tris[3 * t + k];
        centre[3 * t] += px[v]; centre[3 * t + 1] += px[v + 1]; centre[3 * t + 2] += px[v + 2];
      }
    }
    if (count > 0) this.build(0, count, centre);
  }

  private build(start: number, end: number, centre: Float64Array, depth = 0): number {
    const node = this.nodes++, { px, tris, order, boxes } = this;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < end; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const v = 3 * tris[3 * t + k], x = px[v], y = px[v + 1], z = px[v + 2];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      const cx = centre[3 * t], cy = centre[3 * t + 1], cz = centre[3 * t + 2];
      if (cx < cx0) cx0 = cx; if (cx > cx1) cx1 = cx;
      if (cy < cy0) cy0 = cy; if (cy > cy1) cy1 = cy;
      if (cz < cz0) cz0 = cz; if (cz > cz1) cz1 = cz;
    }
    const o = 6 * node;
    boxes[o] = x0; boxes[o + 1] = y0; boxes[o + 2] = z0; boxes[o + 3] = x1; boxes[o + 4] = y1; boxes[o + 5] = z1;
    if (end - start <= LEAF) { this.first[node] = -1 - start; this.skip[node] = end - start; return node; }
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2, split = axis === 0 ? (cx0 + cx1) / 2 : axis === 1 ? (cy0 + cy1) / 2 : (cz0 + cz1) / 2;
    let mid = start;
    for (let i = start; i < end; i++) {
      const t = order[i];
      if (centre[3 * t + axis] < split) { order[i] = order[mid]; order[mid++] = t; }
    }
    // Reserve enough stack for balanced splits of any remaining Int32-sized range.
    if (mid === start || mid === end || depth >= this.stack.length - 32) mid = (start + end) >>> 1;
    this.first[node] = this.build(start, mid, centre, depth + 1);
    this.skip[node] = this.build(mid, end, centre, depth + 1);
    return node;
  }

  /**
   * Nearest triangle to a point, starting from a known triangle when hint is not negative. Writes the squared
   * distance to result[0] and returns the triangle.
   */
  nearest(x: number, y: number, z: number, hint: number, result: Float64Array): number {
    const { frames, boxes, first, skip, order, stack } = this;
    let best = Infinity, found = -1;
    if (hint >= 0) { best = pointFrame(frames, FRAME * hint, x, y, z); found = hint; }
    if (this.nodes === 0) { result[0] = best; return found; }
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top];
      if (boxDistance(boxes, 6 * node, x, y, z) >= best) continue;
      const f = first[node];
      if (f < 0) {
        for (let i = -1 - f, end = i + skip[node]; i < end; i++) {
          const t = order[i];
          if (t === hint) continue;
          const d = pointFrame(frames, FRAME * t, x, y, z);
          if (d < best) { best = d; found = t; }
        }
        continue;
      }
      // Visit the nearer child first: push it last.
      const a = f, b = skip[node];
      const da = boxDistance(boxes, 6 * a, x, y, z), db = boxDistance(boxes, 6 * b, x, y, z);
      if (top + 2 > stack.length) throw new Error('Cluster LOD: triangle tree too deep');
      if (da <= db) { stack[top++] = b; stack[top++] = a; } else { stack[top++] = a; stack[top++] = b; }
    }
    result[0] = best;
    return found;
  }
}

function boxDistance(boxes: Float64Array, o: number, x: number, y: number, z: number): number {
  const dx = x < boxes[o] ? boxes[o] - x : x > boxes[o + 3] ? x - boxes[o + 3] : 0;
  const dy = y < boxes[o + 1] ? boxes[o + 1] - y : y > boxes[o + 4] ? y - boxes[o + 4] : 0;
  const dz = z < boxes[o + 2] ? boxes[o + 2] - z : z > boxes[o + 5] ? z - boxes[o + 5] : 0;
  return dx * dx + dy * dy + dz * dz;
}

export interface DistanceBound {
  /** At least the two-sided distance between the surfaces. */
  readonly upper: number;
  /** A distance from a point of one surface to the other, so at most the two-sided distance. */
  readonly lower: number;
  /** Exact nearest-triangle queries made. */
  readonly queries: number;
  /** Pieces split in four, and pieces accepted at the depth limit with a bound above the threshold. */
  readonly splits: number;
  readonly capped: number;
}

export interface DistanceOptions {
  /** Pieces are split until their bound is at most (1 + slack) times the largest distance found. Default 1. */
  readonly slack?: number;
  /** Bounds at or below this distance are not refined. Default 0. */
  readonly floor?: number;
  /** Maximum number of times a source triangle is split in four. Default 6. */
  readonly depth?: number;
}

/** Doubles per piece on the refinement stack: corners, corner distances, corner triangles, depth. */
const PIECE = 16;
/** Most corners of a part of a piece; a part that would grow past it is not cut again. */
const POLY = 40;
/** Most nested cuts in one walk. */
const LEVELS = 24;
/** Most edges one walk crosses; past it every part stays with the triangle it has reached. */
const STEPS = 96;
/** Most edges a point crosses on its way to its triangle before an exact search takes over. */
const LOCATE_STEPS = 256;

/**
 * One triangle set prepared for distances to it. For each edge it keeps the triangle across it and a plane through
 * the edge between the two, holding the sum of their unit normals, so that the plane halves the angle between them.
 * Points on a triangle's side of all three of its planes form the triangle's prism; near the surface the prisms tile
 * space and each holds the points nearest its triangle.
 */
class Surface {
  readonly frames: Float64Array;
  readonly across: Int32Array;
  readonly planes: Float64Array;
  /** One triangle at each vertex, or -1 for a vertex the set does not use. */
  readonly some: Int32Array;
  private readonly start: Int32Array;
  private readonly list: Int32Array;
  private tree: TriangleTree | undefined;
  private readonly px: Float64Array;
  private readonly set: Int32Array;

  constructor(px: Float64Array, set: Int32Array, vertices: number, margin: number) {
    this.px = px;
    this.set = set;
    const count = set.length / 3;
    const start = this.start = new Int32Array(vertices + 1), list = this.list = new Int32Array(set.length);
    for (let i = 0; i < set.length; i++) start[set[i] + 1]++;
    for (let v = 0; v < vertices; v++) start[v + 1] += start[v];
    const fill = start.slice(0, vertices);
    for (let i = 0; i < set.length; i++) list[fill[set[i]]++] = (i / 3) | 0;
    this.some = new Int32Array(vertices).fill(-1);
    for (let v = 0; v < vertices; v++) if (start[v + 1] > start[v]) this.some[v] = list[start[v]];
    const f = this.frames = frames(px, set);
    const across = this.across = new Int32Array(3 * count).fill(-1);
    const planes = this.planes = new Float64Array(12 * count);
    const seen = new Uint8Array(3 * count);
    for (let t = 0; t < count; t++) {
      if (!(f[FRAME * t + 15] > 0)) continue;
      for (let k = 0; k < 3; k++) {
        if (seen[3 * t + k]) continue;
        const a = set[3 * t + k], b = set[3 * t + (k + 1) % 3], apex = set[3 * t + (k + 2) % 3];
        // The one triangle with the edge the other way round; an edge used more often is not crossed.
        let twin = -1, edge = -1, uses = 0;
        for (let i = start[a]; i < start[a + 1]; i++) {
          const u = list[i];
          if (u === t) continue;
          let j = 0;
          while (j < 3 && set[3 * u + j] !== a) j++;
          if (j === 3) continue;
          if (set[3 * u + (j + 2) % 3] === b) { twin = u; edge = (j + 2) % 3; uses++; }
          if (set[3 * u + (j + 1) % 3] === b) uses += 2;
        }
        if (uses !== 1 || !(f[FRAME * twin + 15] > 0)) continue;
        seen[3 * twin + edge] = 1;
        const other = set[3 * twin + (edge + 2) % 3];
        const ex = px[3 * b] - px[3 * a], ey = px[3 * b + 1] - px[3 * a + 1], ez = px[3 * b + 2] - px[3 * a + 2];
        const nt = FRAME * t + 9, nu = FRAME * twin + 9;
        const sx = f[nt] + f[nu], sy = f[nt + 1] + f[nu + 1], sz = f[nt + 2] + f[nu + 2];
        let mx = ey * sz - ez * sy, my = ez * sx - ex * sz, mz = ex * sy - ey * sx;
        const ml = Math.hypot(mx, my, mz);
        if (!(ml > 0)) continue;
        mx /= ml; my /= ml; mz /= ml;
        let off = mx * px[3 * a] + my * px[3 * a + 1] + mz * px[3 * a + 2];
        let own = mx * px[3 * apex] + my * px[3 * apex + 1] + mz * px[3 * apex + 2] - off;
        let far = mx * px[3 * other] + my * px[3 * other + 1] + mz * px[3 * other + 2] - off;
        if (own < 0) { mx = -mx; my = -my; mz = -mz; off = -off; own = -own; far = -far; }
        // A fold puts both triangles on one side of the plane; that edge is not crossed.
        if (!(own > 0) || !(far < 0)) continue;
        // Each side keeps points up to `margin` past the plane, so a point cut onto the plane stays where it is
        // whichever way rounding puts it, instead of bouncing between the two triangles.
        across[3 * t + k] = twin;
        across[3 * twin + edge] = t;
        let q = 12 * t + 4 * k;
        planes[q] = mx; planes[q + 1] = my; planes[q + 2] = mz; planes[q + 3] = off - margin;
        q = 12 * twin + 4 * edge;
        planes[q] = -mx; planes[q + 1] = -my; planes[q + 2] = -mz; planes[q + 3] = -off - margin;
      }
    }
  }

  /** Squared distance from a point to triangle t. */
  distance(t: number, x: number, y: number, z: number): number {
    return pointFrame(this.frames, FRAME * t, x, y, z);
  }

  /** The triangle whose prism holds the point, walking from triangle t, or -1 when the walk runs too long. */
  locate(x: number, y: number, z: number, t: number): number {
    const { across, planes } = this;
    for (let step = 0, k = 0; k < 3; k++) {
      const u = across[3 * t + k], q = 12 * t + 4 * k;
      if (u < 0 || planes[q] * x + planes[q + 1] * y + planes[q + 2] * z - planes[q + 3] >= 0) continue;
      if (++step > LOCATE_STEPS) return -1;
      t = u;
      k = -1;
    }
    return t;
  }

  /** The exact nearest triangle, as nearest() of TriangleTree. */
  nearest(x: number, y: number, z: number, hint: number, result: Float64Array): number {
    this.tree ??= new TriangleTree(this.px, this.set, this.set.length / 3, this.frames);
    return this.tree.nearest(x, y, z, hint, result);
  }

  /** Whether the set holds the triangle with corners a, b and c in this winding. */
  holds(a: number, b: number, c: number): boolean {
    const { set, start, list } = this;
    for (let i = start[a]; i < start[a + 1]; i++) {
      const u = 3 * list[i];
      for (let j = 0; j < 3; j++) {
        if (set[u + j] === a && set[u + (j + 1) % 3] === b && set[u + (j + 2) % 3] === c) return true;
      }
    }
    return false;
  }
}

/**
 * Brackets the two-sided distance between triangle sets a and b (vertex number triples into px, three lanes per
 * vertex). With slack s and no piece reaching the depth limit, upper ≤ max((1 + s) · lower, floor).
 */
export function twoSidedDistance(px: Float64Array, a: Int32Array, b: Int32Array, options: DistanceOptions = {}): DistanceBound {
  const slack = options.slack ?? 1, floor = options.floor ?? 0, maxDepth = options.depth ?? 6;
  const vertices = px.length / 3, result = new Float64Array(1);
  const sets = [a, b];
  let reach = 0;
  for (let i = 0; i < px.length; i++) reach = Math.max(reach, Math.abs(px[i]));
  const margin = 1e-9 * reach;
  // Side 0 measures from a to b, side 1 from b to a, each to the surface of the other set.
  const surfaces = [new Surface(px, b, vertices, margin), new Surface(px, a, vertices, margin)];
  let lower = 0, upper = 0, queries = 0, splits = 0, capped = 0;

  // Every vertex gets the triangle whose prism holds it and its distance to that triangle, which is at least its
  // exact distance. A vertex of both sets is at distance zero. Exact searches then run from the farthest vertex down
  // until no vertex left can raise the largest exact distance, which sets the refinement threshold.
  const nearestTri = [new Int32Array(vertices).fill(-1), new Int32Array(vertices).fill(-1)];
  const nearestDist = [new Float64Array(vertices), new Float64Array(vertices)];
  for (let side = 0; side < 2; side++) {
    const from = sets[side], tri = nearestTri[side], dist = nearestDist[side], surface = surfaces[side];
    const some = surface.some, far: number[] = [];
    let hint = -1;
    for (let i = 0; i < from.length; i++) {
      const v = from[i];
      if (tri[v] >= 0) { hint = tri[v]; continue; }
      if (some[v] >= 0) { hint = tri[v] = some[v]; continue; }
      const x = px[3 * v], y = px[3 * v + 1], z = px[3 * v + 2];
      let t = hint >= 0 ? surface.locate(x, y, z, hint) : -1;
      if (t < 0) { t = surface.nearest(x, y, z, hint, result); queries++; }
      hint = tri[v] = t;
      dist[v] = Math.sqrt(surface.distance(t, x, y, z));
      far.push(v);
    }
    far.sort((p, q) => dist[q] - dist[p]);
    for (const v of far) {
      if (dist[v] <= lower) break;
      tri[v] = surface.nearest(px[3 * v], px[3 * v + 1], px[3 * v + 2], tri[v], result);
      queries++;
      dist[v] = Math.sqrt(result[0]);
      if (dist[v] > lower) lower = dist[v];
    }
  }

  let stack = new Float64Array(PIECE * 64), top = 0;
  const piece = new Float64Array(PIECE);
  const polys = new Float64Array(3 * POLY * LEVELS), kept = new Float64Array(3 * POLY), signs = new Float64Array(POLY);
  let steps = 0;
  for (let side = 0; side < 2; side++) {
    const from = sets[side], surface = surfaces[side], { across, planes, frames: f } = surface;
    const tri = nearestTri[side], dist = nearestDist[side];
    /**
     * Largest distance from the part of a piece at `level` of polys (n corners) to the triangles it is walked to,
     * starting at triangle t, or Infinity once it passes the threshold. Points past one of t's edge planes walk on
     * to the triangle across that edge; the rest of the part stays with t. Each point thus follows one path and ends
     * with one triangle, the parts are convex, and the distance to one triangle peaks at a corner of a convex part,
     * so the largest corner distance bounds the whole piece.
     */
    const walk = (level: number, n: number, t: number, threshold: number): number => {
      const base = 3 * POLY * level;
      let worst = 0;
      for (let k = 0; k < 3; k++) {
        const u = across[3 * t + k];
        if (u < 0 || steps >= STEPS) continue;
        const q = 12 * t + 4 * k, mx = planes[q], my = planes[q + 1], mz = planes[q + 2], off = planes[q + 3];
        let inside = 0;
        for (let i = 0; i < n; i++) {
          const h = mx * polys[base + 3 * i] + my * polys[base + 3 * i + 1] + mz * polys[base + 3 * i + 2] - off;
          signs[i] = h;
          if (h >= 0) inside++;
        }
        if (inside === n) continue;
        steps++;
        if (inside === 0) { t = u; k = -1; continue; }
        if (level + 1 === LEVELS || n >= POLY) continue;
        // Cut the part in two along the plane: the near side stays, the far side walks on one level down.
        const next = base + 3 * POLY;
        let near = 0, beyond = 0;
        for (let i = 0; i < n; i++) {
          const j = i + 1 === n ? 0 : i + 1, hi = signs[i], hj = signs[j], pi = base + 3 * i;
          if (hi >= 0) { kept[3 * near] = polys[pi]; kept[3 * near + 1] = polys[pi + 1]; kept[3 * near + 2] = polys[pi + 2]; near++; }
          else { polys[next + 3 * beyond] = polys[pi]; polys[next + 3 * beyond + 1] = polys[pi + 1]; polys[next + 3 * beyond + 2] = polys[pi + 2]; beyond++; }
          if ((hi >= 0) !== (hj >= 0)) {
            const s = hi / (hi - hj), pj = base + 3 * j;
            const x = polys[pi] + s * (polys[pj] - polys[pi]), y = polys[pi + 1] + s * (polys[pj + 1] - polys[pi + 1]);
            const z = polys[pi + 2] + s * (polys[pj + 2] - polys[pi + 2]);
            kept[3 * near] = x; kept[3 * near + 1] = y; kept[3 * near + 2] = z; near++;
            polys[next + 3 * beyond] = x; polys[next + 3 * beyond + 1] = y; polys[next + 3 * beyond + 2] = z; beyond++;
          }
        }
        for (let i = 0; i < 3 * near; i++) polys[base + i] = kept[i];
        n = near;
        const below = walk(level + 1, beyond, u, threshold);
        if (below > worst) { worst = below; if (worst > threshold) return Infinity; }
      }
      const o = FRAME * t;
      let farthest = 0;
      for (let i = 0; i < n; i++) {
        const d = pointFrame(f, o, polys[base + 3 * i], polys[base + 3 * i + 1], polys[base + 3 * i + 2]);
        if (d > farthest) farthest = d;
      }
      farthest = Math.sqrt(farthest);
      if (farthest > worst) worst = farthest;
      return worst > threshold ? Infinity : worst;
    };
    /**
     * Bound over a piece: the smallest of the single-triangle bounds of its corners' triangles and of the walks that
     * start at them, stopping once one is at most the threshold unless the bound must be complete. A walk can start
     * badly where the surface has a border: the planes of the start triangle reach past the border's turns.
     */
    const bound = (s: Float64Array, o: number, threshold: number, complete: boolean): number => {
      const t0 = s[o + 12];
      // Corners that share their triangle bound the piece by convexity alone.
      if (t0 === s[o + 13] && t0 === s[o + 14]) return Math.max(s[o + 9], s[o + 10], s[o + 11]);
      let best = Infinity;
      for (let k = 0; k < 3; k++) {
        const t = s[o + 12 + k];
        if ((k > 0 && t === s[o + 12]) || (k > 1 && t === s[o + 13])) continue;
        let worst = 0;
        for (let c = 0; c < 3 && worst < best; c++) {
          const d = s[o + 12 + c] === t ? s[o + 9 + c] : Math.sqrt(pointFrame(f, FRAME * t, s[o + 3 * c], s[o + 3 * c + 1], s[o + 3 * c + 2]));
          if (d > worst) worst = d;
        }
        if (worst < best) best = worst;
        if (best <= threshold && !complete) return best;
      }
      for (let k = 0; k < 3; k++) {
        const t = s[o + 12 + k];
        if ((k > 0 && t === s[o + 12]) || (k > 1 && t === s[o + 13])) continue;
        for (let i = 0; i < 9; i++) polys[i] = s[o + i];
        steps = 0;
        const walked = walk(0, 3, t, Math.min(threshold, best));
        if (walked < best) best = walked;
        if (best <= threshold && !complete) return best;
      }
      return best;
    };
    const settle = (s: Float64Array, o: number): boolean => {
      const threshold = Math.max((1 + slack) * lower, floor), last = s[o + 15] >= maxDepth;
      // At the depth limit the bound is kept whatever it is, so it is made as tight as the bounds here allow.
      const b = bound(s, o, last ? Infinity : threshold, last);
      if (b <= threshold || last) {
        if (b > threshold) capped++;
        if (b > upper) upper = b;
        return true;
      }
      return false;
    };
    const push = (s: Float64Array, o: number) => {
      if (top + PIECE > stack.length) { const grown = new Float64Array(stack.length * 2); grown.set(stack); stack = grown; }
      for (let i = 0; i < PIECE; i++) stack[top + i] = s[o + i];
      top += PIECE;
    };
    for (let t = 0; t < from.length / 3; t++) {
      // A triangle of both sets is at distance zero.
      if (surface.holds(from[3 * t], from[3 * t + 1], from[3 * t + 2])) continue;
      for (let k = 0; k < 3; k++) {
        const v = from[3 * t + k];
        piece[3 * k] = px[3 * v]; piece[3 * k + 1] = px[3 * v + 1]; piece[3 * k + 2] = px[3 * v + 2];
        piece[9 + k] = dist[v];
        piece[12 + k] = tri[v];
      }
      piece[15] = 0;
      if (!settle(piece, 0)) push(piece, 0);
    }
    const child = new Float64Array(PIECE * 4), mid = new Float64Array(15);
    while (top > 0) {
      top -= PIECE;
      const o = top;
      splits++;
      // Midpoints of edges 01, 12 and 20, each with a triangle and its distance; an exact search runs only where
      // the midpoint could raise the largest exact distance.
      for (let e = 0; e < 3; e++) {
        const p = o + 3 * e, q = o + 3 * ((e + 1) % 3);
        const x = (stack[p] + stack[q]) / 2, y = (stack[p + 1] + stack[q + 1]) / 2, z = (stack[p + 2] + stack[q + 2]) / 2;
        let t = surface.locate(x, y, z, stack[o + 12 + e]), d = t < 0 ? Infinity : Math.sqrt(surface.distance(t, x, y, z));
        if (d > lower) {
          t = surface.nearest(x, y, z, t < 0 ? stack[o + 12 + e] : t, result);
          queries++;
          d = Math.sqrt(result[0]);
          if (d > lower) lower = d;
        }
        mid[5 * e] = x; mid[5 * e + 1] = y; mid[5 * e + 2] = z; mid[5 * e + 3] = d; mid[5 * e + 4] = t;
      }
      const depth = stack[o + 15] + 1;
      // Corner k of child c is corner `corners[c][k]`: 0 to 2 are the piece's corners, 3 to 5 the midpoints.
      for (let c = 0; c < 4; c++) {
        const co = PIECE * c;
        for (let k = 0; k < 3; k++) {
          const from3 = CHILD_CORNERS[3 * c + k];
          if (from3 < 3) {
            child[co + 3 * k] = stack[o + 3 * from3]; child[co + 3 * k + 1] = stack[o + 3 * from3 + 1]; child[co + 3 * k + 2] = stack[o + 3 * from3 + 2];
            child[co + 9 + k] = stack[o + 9 + from3]; child[co + 12 + k] = stack[o + 12 + from3];
          } else {
            const m = 5 * (from3 - 3);
            child[co + 3 * k] = mid[m]; child[co + 3 * k + 1] = mid[m + 1]; child[co + 3 * k + 2] = mid[m + 2];
            child[co + 9 + k] = mid[m + 3]; child[co + 12 + k] = mid[m + 4];
          }
        }
        child[co + 15] = depth;
      }
      for (let c = 0; c < 4; c++) if (!settle(child, PIECE * c)) push(child, PIECE * c);
    }
  }
  return { upper: Math.max(upper, lower), lower, queries, splits, capped };
}

/** Children of a piece split at its edge midpoints (3: edge 01, 4: edge 12, 5: edge 20), keeping the winding. */
const CHILD_CORNERS = Int8Array.of(0, 3, 5, 3, 1, 4, 5, 4, 2, 3, 4, 5);
