import { twoSidedDistance } from './distance.ts';
import { addPlane, addQuadric, addReduced, ATTR, bestLanes, evaluate, evaluateAttributes, faceAttributes, GEO, LANES, minimise } from './quadric.ts';

// Edge collapse ordered by quadric error (Garland and Heckbert 1997) with per-wedge attribute quadrics (Hoppe 1999).
//
// Topology is kept on positions: vertices that share a position are wedges of one position, so a UV or normal seam is
// interior to the link condition, and a collapse moves every wedge of both ends at once. Both sides of a seam
// therefore move together and no crack can open along it. Each wedge keeps its own attribute quadric, and the wedges
// that face each other across the collapsed edge merge into one wedge per side.
//
// A position is one of:
// - interior: no special edge (an open edge, or a seam edge whose two triangles disagree on a wedge);
// - chain: exactly two special edges, a stretch of open border or of seam; it moves only along them;
// - corner: one or more than two special edges, where a seam ends or meets an open border; it never moves;
// - locked: named by the caller (the group's outer border); it never moves and its vertices never change.
// A collapse of two movable ends places the result where the merged quadric is smallest, at the best point of the
// edge when that minimum is ill-determined or far away, or on the better end. A collapse with one fixed end places
// the result on that end.

/** The builder's vertex arrays. Only the first `count` vertices are in use. */
export interface VertexPool {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly count: number;
}

export interface GroupInput {
  readonly pool: VertexPool;
  /** Maps every pool vertex to the lowest pool vertex with an equal position. */
  readonly weld: Uint32Array;
  /** Triangles to simplify, as pool vertex triples. */
  readonly triangles: Uint32Array;
  /** Pool vertices whose positions never move. Every vertex at a locked position stays unchanged. */
  readonly locked: ReadonlySet<number>;
  /** Triangle count to reach. The simplifier stops earlier when no collapse is allowed. */
  readonly target: number;
}

export type Guard = 'link' | 'flip' | 'uv' | 'chord';

export interface SimplifyOptions {
  /** Weight of the planes that hold open borders and seams in shape, per squared edge length. Default 4. */
  readonly borderWeight?: number;
  /** Normal deviation is charged as distance in units of the group's mean edge length times this. Default 1. */
  readonly normalWeight?: number;
  /** UV deviation is charged as the distance it slides the texture, times this. Default 1. */
  readonly uvWeight?: number;
  /** Allow placements away from the ends. Default true. */
  readonly place?: boolean;
  /** Measure the error bound. Default true. */
  readonly measure?: boolean;
  /** For tests only: guards to skip, to show what each one prevents. */
  readonly skipGuards?: readonly Guard[];
}

export interface SimplifiedGroup {
  /** Pool vertex triples. Vertices from pool.count on are the new ones below, in order. */
  readonly indices: Uint32Array;
  /** For each output triangle, the input triangle it is: corners may have moved, their order has not. */
  readonly faces: Uint32Array;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  /** For each new vertex, the pool number of the first new vertex at its position. */
  readonly weld: Uint32Array;
  /**
   * At least the two-sided distance between the input and output triangles, in object units: every point of either
   * surface lies within this distance of the other. At most 1.1 times `lowerError`, or a millionth of the group's
   * extent when that is larger, unless refinement reached its depth limit.
   */
  readonly error: number;
  /** A distance actually reached between the two surfaces. */
  readonly lowerError: number;
  readonly collapses: number;
  /** Collapses placed at the quadric's minimum, at the best point of the edge, and on an existing end. */
  readonly placements: readonly [number, number, number];
  readonly measureMilliseconds: number;
}

const INTERIOR = 0, CHAIN = 1, CORNER = 2, LOCKED = 3;
const FREE = 0, KEEP_A = 1, KEEP_B = 2;
/** Placement kinds, counted in SimplifiedGroup.placements. */
const OPTIMAL = 0, ON_EDGE = 1, ON_END = 2;
/** Most wedge classes a collapse may merge: one per side of a seam, with room to spare. */
const MAX_CLASSES = 4;
/** Relative tolerance for a re-evaluated cost to count as unchanged. */
const SAME_COST = 1e-9;

class Growable {
  data: Int32Array;
  length = 0;
  constructor(capacity: number) { this.data = new Int32Array(capacity); }
  push(value: number): void {
    if (this.length === this.data.length) { const grown = new Int32Array(this.data.length * 2); grown.set(this.data); this.data = grown; }
    this.data[this.length++] = value;
  }
}

export function simplifyGroup(input: GroupInput, options: SimplifyOptions = {}): SimplifiedGroup {
  const { pool, weld, triangles, locked, target } = input;
  const skip = new Set(options.skipGuards ?? []);
  const checkLink = !skip.has('link'), checkFlip = !skip.has('flip'), checkUv = !skip.has('uv'), checkChord = !skip.has('chord');
  const place = options.place ?? true;
  const faces = triangles.length / 3;

  // Local wedges (one per pool vertex) and positions (one per welded position).
  const wedgeOfPool = new Map<number, number>(), positionOfWeld = new Map<number, number>();
  const faceW = new Int32Array(3 * faces);
  const firstPool: number[] = [], firstPos: number[] = [], positionWeld: number[] = [];
  for (let i = 0; i < 3 * faces; i++) {
    const v = triangles[i];
    let w = wedgeOfPool.get(v);
    if (w === undefined) {
      wedgeOfPool.set(v, w = firstPool.length);
      firstPool.push(v);
      let p = positionOfWeld.get(weld[v]);
      if (p === undefined) { positionOfWeld.set(weld[v], p = positionWeld.length); positionWeld.push(weld[v]); }
      firstPos.push(p);
    }
    faceW[i] = w;
  }
  const P0 = positionWeld.length, W0 = firstPool.length;
  // Each collapse adds at most one position and MAX_CLASSES wedges, and removes at least one position.
  const pCap = 2 * P0 + 8, wCap = W0 + MAX_CLASSES * P0 + 8;

  // Coordinates relative to a power of two near the group, so that x − origin and back are exact for Float32 x and
  // the quadrics do not lose precision to a far-away origin.
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let p = 0; p < P0; p++) {
    for (let a = 0; a < 3; a++) {
      const x = pool.positions[3 * positionWeld[p] + a];
      if (x < low[a]) low[a] = x;
      if (x > high[a]) high[a] = x;
    }
  }
  const extent = Math.max(high[0] - low[0], high[1] - low[1], high[2] - low[2], 1e-30);
  const unit = 2 ** Math.floor(Math.log2(extent));
  const origin = [0, 1, 2].map(a => Math.round((low[a] + high[a]) / 2 / unit) * unit);

  const px = new Float64Array(3 * pCap), geo = new Float64Array(GEO * pCap);
  const head = new Int32Array(pCap).fill(-1), next = new Int32Array(3 * faces);
  const posLocked = new Uint8Array(pCap), posAlive = new Uint8Array(pCap), qv = new Int32Array(pCap), fv = new Int32Array(pCap);
  const kindOf = new Int8Array(pCap), kindAt = new Int32Array(pCap).fill(-1), boundaryOf = new Uint8Array(pCap), singleOf = new Int32Array(pCap);
  const wedgePos = new Int32Array(wCap), wedgePool = new Int32Array(wCap).fill(-1);
  const lanes = new Float64Array(LANES * wCap), attr = new Float64Array(ATTR * wCap);
  const faceAlive = new Uint8Array(faces).fill(1);
  // Each triangle's unit normal in the input: a triangle may turn a little with every collapse, never past these.
  const faceNormal = new Float64Array(3 * faces);
  let positions = P0, wedges = W0, aliveFaces = faces;

  for (let p = 0; p < P0; p++) {
    for (let a = 0; a < 3; a++) px[3 * p + a] = pool.positions[3 * positionWeld[p] + a] - origin[a];
    posAlive[p] = 1;
  }

  // Attribute scales: normals in units of the mean edge length, UVs in the distance they move the texture.
  let edgeSum = 0, uvSum = 0;
  for (let f = 0; f < faces; f++) {
    for (let k = 0; k < 3; k++) {
      const u = firstPool[faceW[3 * f + k]], v = firstPool[faceW[3 * f + (k + 1) % 3]];
      edgeSum += Math.hypot(pool.positions[3 * u] - pool.positions[3 * v], pool.positions[3 * u + 1] - pool.positions[3 * v + 1],
        pool.positions[3 * u + 2] - pool.positions[3 * v + 2]);
      uvSum += Math.hypot(pool.uvs[2 * u] - pool.uvs[2 * v], pool.uvs[2 * u + 1] - pool.uvs[2 * v + 1]);
    }
  }
  const meanEdge = edgeSum / Math.max(1, 3 * faces);
  const normalScale = (options.normalWeight ?? 1) * meanEdge || 1, uvScale = (options.uvWeight ?? 1) * (uvSum > 0 ? edgeSum / uvSum : 1) || 1;
  const borderWeight = options.borderWeight ?? 4;

  for (let w = 0; w < W0; w++) {
    const v = firstPool[w];
    wedgePos[w] = firstPos[w];
    wedgePool[w] = v;
    if (locked.has(v)) posLocked[firstPos[w]] = 1;
    const o = LANES * w;
    lanes[o] = pool.normals[3 * v] * normalScale;
    lanes[o + 1] = pool.normals[3 * v + 1] * normalScale;
    lanes[o + 2] = pool.normals[3 * v + 2] * normalScale;
    lanes[o + 3] = pool.uvs[2 * v] * uvScale;
    lanes[o + 4] = pool.uvs[2 * v + 1] * uvScale;
  }
  for (let c = 3 * faces - 1; c >= 0; c--) {
    const p = wedgePos[faceW[c]];
    next[c] = head[p];
    head[p] = c;
  }

  // Face quadrics, then planes along open borders and seams.
  const corner = new Float64Array(9), cornerLanes = new Float64Array(3 * LANES), face = new Float64Array(ATTR);
  for (let f = 0; f < faces; f++) {
    for (let k = 0; k < 3; k++) {
      const w = faceW[3 * f + k], p = wedgePos[w];
      corner[3 * k] = px[3 * p]; corner[3 * k + 1] = px[3 * p + 1]; corner[3 * k + 2] = px[3 * p + 2];
      for (let j = 0; j < LANES; j++) cornerLanes[LANES * k + j] = lanes[LANES * w + j];
    }
    const nx = (corner[4] - corner[1]) * (corner[8] - corner[2]) - (corner[5] - corner[2]) * (corner[7] - corner[1]);
    const ny = (corner[5] - corner[2]) * (corner[6] - corner[0]) - (corner[3] - corner[0]) * (corner[8] - corner[2]);
    const nz = (corner[3] - corner[0]) * (corner[7] - corner[1]) - (corner[4] - corner[1]) * (corner[6] - corner[0]);
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0)) continue;
    const area = length / 2, ux = nx / length, uy = ny / length, uz = nz / length;
    faceNormal[3 * f] = ux; faceNormal[3 * f + 1] = uy; faceNormal[3 * f + 2] = uz;
    const d = -(ux * corner[0] + uy * corner[1] + uz * corner[2]);
    for (let k = 0; k < 3; k++) addPlane(geo, GEO * wedgePos[faceW[3 * f + k]], ux, uy, uz, d, area);
    if (faceAttributes(corner, cornerLanes, area, face, 0)) {
      for (let k = 0; k < 3; k++) addQuadric(attr, ATTR * faceW[3 * f + k], face, 0, ATTR);
    }
  }
  for (let f = 0; f < faces; f++) {
    for (let k = 0; k < 3; k++) {
      const c = 3 * f + k, d = 3 * f + (k + 1) % 3, p = wedgePos[faceW[c]], q = wedgePos[faceW[d]];
      if (posLocked[p] && posLocked[q]) continue;
      // The twin corner holds q and the next corner of its triangle holds p; the edge is plain when both
      // triangles agree on its wedges.
      let plain = false;
      for (let t = head[q]; t >= 0; t = next[t]) {
        const twinNext = t - t % 3 + (t % 3 + 1) % 3;
        if (wedgePos[faceW[twinNext]] !== p) continue;
        plain = faceW[t] === faceW[d] && faceW[twinNext] === faceW[c];
        break;
      }
      if (!plain) addEdgePlane(f, p, q);
    }
  }

  function addEdgePlane(f: number, p: number, q: number): void {
    const a = 3 * wedgePos[faceW[3 * f]], b = 3 * wedgePos[faceW[3 * f + 1]], c = 3 * wedgePos[faceW[3 * f + 2]];
    const nx = (px[b + 1] - px[a + 1]) * (px[c + 2] - px[a + 2]) - (px[b + 2] - px[a + 2]) * (px[c + 1] - px[a + 1]);
    const ny = (px[b + 2] - px[a + 2]) * (px[c] - px[a]) - (px[b] - px[a]) * (px[c + 2] - px[a + 2]);
    const nz = (px[b] - px[a]) * (px[c + 1] - px[a + 1]) - (px[b + 1] - px[a + 1]) * (px[c] - px[a]);
    const ex = px[3 * q] - px[3 * p], ey = px[3 * q + 1] - px[3 * p + 1], ez = px[3 * q + 2] - px[3 * p + 2];
    // The plane through the edge, perpendicular to its triangle.
    const mx = ey * nz - ez * ny, my = ez * nx - ex * nz, mz = ex * ny - ey * nx, m = Math.hypot(mx, my, mz);
    if (!(m > 0)) return;
    const ux = mx / m, uy = my / m, uz = mz / m, d = -(ux * px[3 * p] + uy * px[3 * p + 1] + uz * px[3 * p + 2]);
    const weight = borderWeight * (ex * ex + ey * ey + ez * ez);
    addPlane(geo, GEO * p, ux, uy, uz, d, weight);
    addPlane(geo, GEO * q, ux, uy, uz, d, weight);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Fans and kinds

  const fanA = new Growable(64), fanB = new Growable(64);
  function gather(p: number, out: Growable): void {
    out.length = 0;
    for (let c = head[p]; c >= 0; c = next[c]) if (faceAlive[(c / 3) | 0]) out.push(c);
  }
  // Neighbours of one position with the triangle count and the wedges seen across each edge, found through a stamp
  // per position rather than a search.
  const nbPos = new Growable(32), nbCount = new Growable(32), nbWp = new Growable(32), nbWr = new Growable(32), nbOdd = new Growable(32);
  const nbStamp = new Int32Array(pCap), nbIndex = new Int32Array(pCap);
  let nbMark = 0;
  function record(r: number, wp: number, wr: number): void {
    if (nbStamp[r] === nbMark) {
      const i = nbIndex[r];
      nbCount.data[i]++;
      if (nbWp.data[i] !== wp || nbWr.data[i] !== wr) nbOdd.data[i] = 1;
      return;
    }
    nbStamp[r] = nbMark;
    nbIndex[r] = nbPos.length;
    nbPos.push(r); nbCount.push(1); nbWp.push(wp); nbWr.push(wr); nbOdd.push(0);
  }
  /** The kind of p; also sets boundaryOf[p], and singleOf[p] to p's wedge when all its corners share one, else −1. */
  function kind(p: number): number {
    if (kindAt[p] === fv[p]) return kindOf[p];
    nbPos.length = nbCount.length = nbWp.length = nbWr.length = nbOdd.length = 0;
    nbMark++;
    let single = -2;
    for (let c = head[p]; c >= 0; c = next[c]) {
      const f = (c / 3) | 0;
      if (!faceAlive[f]) continue;
      const k = c - 3 * f, c1 = 3 * f + (k + 1) % 3, c2 = 3 * f + (k + 2) % 3, w = faceW[c];
      single = single === -2 || single === w ? w : -1;
      record(wedgePos[faceW[c1]], w, faceW[c1]);
      record(wedgePos[faceW[c2]], w, faceW[c2]);
    }
    let special = 0, open = 0, broken = false;
    for (let i = 0; i < nbPos.length; i++) {
      const count = nbCount.data[i];
      if (count === 1) { special++; open++; } else if (count > 2) broken = true; else if (nbOdd.data[i]) special++;
    }
    const k = posLocked[p] ? LOCKED : broken ? CORNER : special === 0 ? INTERIOR : special === 2 ? CHAIN : CORNER;
    kindOf[p] = k;
    boundaryOf[p] = open > 0 ? 1 : 0;
    singleOf[p] = single < 0 ? -1 : single;
    kindAt[p] = fv[p];
    return k;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Evaluating one collapse

  // The plan of the last evaluation.
  const plan = { mode: FREE, placement: OPTIMAL, cost: 0, x: new Float64Array(3), classes: 0, shared: 0 };
  // Distinct wedges of both ends: the end they belong to (0 for a, 1 for b), a union-find parent, and the class
  // they merge into (−1 for a wedge whose sector does not touch the edge).
  const wList = new Growable(16), wSide = new Growable(16), wParent = new Growable(16), wLabel = new Growable(16);
  const sharedFace = new Int32Array(2), sharedOpposite = new Int32Array(2), sharedWa = new Int32Array(2), sharedWb = new Int32Array(2);
  const classRoot = new Int32Array(MAX_CLASSES), keptA = new Int32Array(MAX_CLASSES), keptB = new Int32Array(MAX_CLASSES);
  const keptWedge = new Int32Array(MAX_CLASSES), newWedge = new Int32Array(MAX_CLASSES);
  const classLanes = new Float64Array(MAX_CLASSES * LANES), classAttr = new Float64Array(MAX_CLASSES * ATTR);
  const merged = new Float64Array(GEO), solved = new Float64Array(3);
  const optionMode = new Int32Array(4), optionPlacement = new Int32Array(4), optionCost = new Float64Array(4), optionPoint = new Float64Array(12);
  const stamp = new Int32Array(pCap);
  let mark = 0;

  function addWedge(w: number, side: number): void {
    for (let i = 0; i < wList.length; i++) if (wList.data[i] === w) return;
    wList.push(w); wSide.push(side); wParent.push(wList.length - 1); wLabel.push(-1);
  }
  function indexOfWedge(w: number): number {
    for (let i = 0; i < wList.length; i++) if (wList.data[i] === w) return i;
    return -1;
  }
  function root(i: number): number {
    while (wParent.data[i] !== i) i = wParent.data[i] = wParent.data[wParent.data[i]];
    return i;
  }

  /** Cost of keeping end `keep` (0 for a, 1 for b) with its wedge in each class, or Infinity when a class lacks one. */
  function keepCost(a: number, b: number, keep: number): number {
    const at = keep === 0 ? a : b, x = px[3 * at], y = px[3 * at + 1], z = px[3 * at + 2], kept = keep === 0 ? keptA : keptB;
    kept.fill(-1);
    for (let i = 0; i < wList.length; i++) {
      const c = wLabel.data[i];
      if (c < 0 || wSide.data[i] !== keep) continue;
      if (kept[c] >= 0) return Infinity;
      kept[c] = wList.data[i];
    }
    let cost = evaluate(geo, GEO * a, x, y, z) + evaluate(geo, GEO * b, x, y, z);
    for (let i = 0; i < wList.length; i++) {
      const c = wLabel.data[i];
      if (c < 0) continue;
      if (kept[c] < 0) return Infinity;
      cost += evaluateAttributes(attr, ATTR * wList.data[i], x, y, z, lanes, LANES * kept[c]);
    }
    return Math.max(0, cost);
  }

  /**
   * Evaluates the collapse of edge (a, b) into `plan`. With `check`, also applies the guards and falls back through
   * the placements until one passes. Returns the cost, or Infinity when no placement is allowed.
   */
  function evaluateEdge(a: number, b: number, check: boolean): number {
    if (!posAlive[a] || !posAlive[b] || a === b) return Infinity;
    const ka = kind(a), kb = kind(b);
    if (ka >= CORNER && kb >= CORNER) return Infinity;
    gather(a, fanA);
    let shared = 0;
    for (let i = 0; i < fanA.length; i++) {
      const c = fanA.data[i], f = (c / 3) | 0, k = c - 3 * f;
      for (let j = 1; j < 3; j++) {
        const d = 3 * f + (k + j) % 3;
        if (wedgePos[faceW[d]] !== b) continue;
        if (shared === 2) return Infinity;
        sharedFace[shared] = f;
        sharedWa[shared] = faceW[c];
        sharedWb[shared] = faceW[d];
        sharedOpposite[shared] = wedgePos[faceW[3 * f + (k + 3 - j) % 3]];
        shared++;
      }
    }
    if (shared === 0) return Infinity;
    plan.shared = shared;
    const special = shared === 1 || sharedWa[0] !== sharedWa[1] || sharedWb[0] !== sharedWb[1];
    // A chain end moves only along its chain.
    const moveA = ka === INTERIOR || (ka === CHAIN && special), moveB = kb === INTERIOR || (kb === CHAIN && special);
    if (!moveA && !moveB) return Infinity;
    // The fan of b serves the guards and the collapse; an estimate between two single-wedge ends does not need it.
    const simple = singleOf[a] >= 0 && singleOf[b] >= 0;
    if (check || !simple) gather(b, fanB);

    // Wedge classes: the wedges of a and b that face each other across the edge merge.
    wList.length = wSide.length = wParent.length = wLabel.length = 0;
    let classes = 0, outsideA = false, outsideB = false;
    if (simple) {
      // One wedge at each end: they form the one class.
      wList.push(singleOf[a]); wSide.push(0); wParent.push(0); wLabel.push(0);
      wList.push(singleOf[b]); wSide.push(1); wParent.push(0); wLabel.push(0);
      classes = 1;
    } else {
      for (let i = 0; i < fanA.length; i++) addWedge(faceW[fanA.data[i]], 0);
      for (let i = 0; i < fanB.length; i++) addWedge(faceW[fanB.data[i]], 1);
      for (let s = 0; s < shared; s++) {
        const x = root(indexOfWedge(sharedWa[s])), y = root(indexOfWedge(sharedWb[s]));
        if (x !== y) wParent.data[Math.max(x, y)] = Math.min(x, y);
      }
      for (let s = 0; s < shared; s++) {
        const r = root(indexOfWedge(sharedWa[s]));
        let seen = false;
        for (let c = 0; c < classes; c++) if (classRoot[c] === r) seen = true;
        if (!seen) classRoot[classes++] = r;
      }
      for (let i = 0; i < wList.length; i++) {
        const r = root(i);
        let label = -1;
        for (let c = 0; c < classes; c++) if (classRoot[c] === r) label = c;
        wLabel.data[i] = label;
        if (label < 0) { if (wSide.data[i] === 0) outsideA = true; else outsideB = true; }
      }
    }
    plan.classes = classes;
    // A moving end must have every wedge facing the edge; a kept end may keep others.
    const keepA = moveB && !outsideB, keepB = moveA && !outsideA;
    let free = place && moveA && moveB && ka === kb && !outsideA && !outsideB;
    if (free) {
      // Each class must join one wedge of each end, or a seam would close at the new position.
      for (let c = 0; c < classes && free; c++) {
        let fromA = 0, fromB = 0;
        for (let i = 0; i < wList.length; i++) if (wLabel.data[i] === c) { if (wSide.data[i] === 0) fromA++; else fromB++; }
        if (fromA !== 1 || fromB !== 1) free = false;
      }
    }

    // Placements in order of preference.
    let options = 0;
    if (free) {
      for (let i = 0, oa = GEO * a, ob = GEO * b; i < GEO; i++) merged[i] = geo[oa + i] + geo[ob + i];
      if (simple) {
        for (let i = 0, oa = ATTR * wList.data[0], ob = ATTR * wList.data[1]; i < ATTR; i++) classAttr[i] = attr[oa + i] + attr[ob + i];
      } else {
        classAttr.fill(0, 0, ATTR * classes);
        for (let i = 0; i < wList.length; i++) addQuadric(classAttr, ATTR * wLabel.data[i], attr, ATTR * wList.data[i], ATTR);
      }
      for (let c = 0; c < classes; c++) addReduced(merged, 0, classAttr, ATTR * c);
      const ax = px[3 * a], ay = px[3 * a + 1], az = px[3 * a + 2];
      const dx = px[3 * b] - ax, dy = px[3 * b + 1] - ay, dz = px[3 * b + 2] - az, length2 = dx * dx + dy * dy + dz * dz;
      if (minimise(merged, 0, solved)) {
        const mx = solved[0] - ax - dx / 2, my = solved[1] - ay - dy / 2, mz = solved[2] - az - dz / 2;
        // The minimum counts only near the edge: within one edge length of its midpoint.
        if (mx * mx + my * my + mz * mz <= length2) {
          const cost = Math.max(0, evaluate(merged, 0, solved[0], solved[1], solved[2]));
          // No other placement costs less, and the heap needs only the cost; guards look at the rest.
          if (!check) return cost;
          optionMode[options] = FREE;
          optionPlacement[options] = OPTIMAL;
          optionPoint[3 * options] = solved[0]; optionPoint[3 * options + 1] = solved[1]; optionPoint[3 * options + 2] = solved[2];
          optionCost[options++] = cost;
        }
      }
      // Best point of the edge: E(a + t d) is a parabola in t.
      const q = merged;
      const adx = q[0] * dx + q[1] * dy + q[2] * dz, ady = q[1] * dx + q[3] * dy + q[4] * dz, adz = q[2] * dx + q[4] * dy + q[5] * dz;
      const curvature = adx * dx + ady * dy + adz * dz, slope = adx * ax + ady * ay + adz * az + q[6] * dx + q[7] * dy + q[8] * dz;
      if (curvature > 1e-9 * (q[0] + q[3] + q[5]) * length2) {
        const t = -slope / curvature;
        if (t > 1e-3 && t < 1 - 1e-3) {
          const x = ax + t * dx, y = ay + t * dy, z = az + t * dz;
          optionMode[options] = FREE;
          optionPlacement[options] = ON_EDGE;
          optionPoint[3 * options] = x; optionPoint[3 * options + 1] = y; optionPoint[3 * options + 2] = z;
          optionCost[options++] = Math.max(0, evaluate(merged, 0, x, y, z));
        }
      }
    }
    // Kept ends, the cheaper first.
    const costA = keepA ? keepCost(a, b, 0) : Infinity, costB = keepB ? keepCost(a, b, 1) : Infinity;
    for (let k = 0; k < 2; k++) {
      const mode = (k === 0) === (costA <= costB) ? KEEP_A : KEEP_B, cost = mode === KEEP_A ? costA : costB;
      if (cost === Infinity) continue;
      optionMode[options] = mode;
      optionPlacement[options] = ON_END;
      optionCost[options++] = cost;
    }
    if (!check) return options > 0 ? Math.min(optionCost[0], optionCost[options - 1]) : Infinity;
    for (let o = 0; o < options; o++) {
      plan.mode = optionMode[o];
      plan.placement = optionPlacement[o];
      plan.cost = optionCost[o];
      if (plan.mode === FREE) { plan.x[0] = optionPoint[3 * o]; plan.x[1] = optionPoint[3 * o + 1]; plan.x[2] = optionPoint[3 * o + 2]; }
      if (prepare(a, b) && guards(a, b)) return plan.cost;
    }
    return Infinity;
  }

  /**
   * Fills the placement's final position, rounded to Float32 in object space, and the lanes of every class: from the
   * merged attribute quadric at that position for a free placement, the kept wedge's lanes otherwise.
   */
  function prepare(a: number, b: number): boolean {
    if (plan.mode === FREE) {
      for (let k = 0; k < 3; k++) plan.x[k] = Math.fround(origin[k] + plan.x[k]) - origin[k];
      const x = plan.x[0], y = plan.x[1], z = plan.x[2];
      for (let c = 0; c < plan.classes; c++) {
        const o = LANES * c;
        bestLanes(classAttr, ATTR * c, x, y, z, classLanes, o);
        const nx = classLanes[o] / normalScale, ny = classLanes[o + 1] / normalScale, nz = classLanes[o + 2] / normalScale;
        const l = Math.hypot(nx, ny, nz);
        if (!(l > 0)) return false;
        classLanes[o] = Math.fround(nx / l) * normalScale;
        classLanes[o + 1] = Math.fround(ny / l) * normalScale;
        classLanes[o + 2] = Math.fround(nz / l) * normalScale;
        classLanes[o + 3] = Math.fround(classLanes[o + 3] / uvScale) * uvScale;
        classLanes[o + 4] = Math.fround(classLanes[o + 4] / uvScale) * uvScale;
      }
      return true;
    }
    const at = plan.mode === KEEP_A ? a : b;
    plan.x[0] = px[3 * at]; plan.x[1] = px[3 * at + 1]; plan.x[2] = px[3 * at + 2];
    keptWedge.set(plan.mode === KEEP_A ? keptA : keptB);
    for (let c = 0; c < plan.classes; c++) {
      if (keptWedge[c] < 0) return false;
      for (let j = 0; j < LANES; j++) classLanes[LANES * c + j] = lanes[LANES * keptWedge[c] + j];
    }
    return true;
  }

  /** UV signed area of a corner triple after the planned collapse; corners of the ends take their class's lanes. */
  function uvAfter(w0: number, w1: number, w2: number): number {
    let u0 = 0, v0 = 0, u1 = 0, v1 = 0, u2 = 0, v2 = 0;
    for (let k = 0; k < 3; k++) {
      const w = k === 0 ? w0 : k === 1 ? w1 : w2, i = indexOfWedge(w), c = i < 0 ? -1 : wLabel.data[i];
      const source = c < 0 ? lanes : classLanes, o = c < 0 ? LANES * w : LANES * c;
      if (k === 0) { u0 = source[o + 3]; v0 = source[o + 4]; } else if (k === 1) { u1 = source[o + 3]; v1 = source[o + 4]; } else { u2 = source[o + 3]; v2 = source[o + 4]; }
    }
    return (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
  }

  function guards(a: number, b: number): boolean {
    const keepA = plan.mode === KEEP_A, keepB = plan.mode === KEEP_B;
    if (checkLink || checkChord) {
      // Link condition: the common neighbours of a and b are exactly the third corners of the edge's triangles.
      const markA = ++mark;
      let union = 0;
      for (let i = 0; i < fanA.length; i++) {
        const f = (fanA.data[i] / 3) | 0;
        for (let k = 0; k < 3; k++) {
          const r = wedgePos[faceW[3 * f + k]];
          if (r !== a && r !== b && stamp[r] !== markA) { stamp[r] = markA; union++; }
        }
      }
      const markB = ++mark;
      for (let i = 0; i < fanB.length; i++) {
        const f = (fanB.data[i] / 3) | 0;
        for (let k = 0; k < 3; k++) {
          const r = wedgePos[faceW[3 * f + k]];
          if (r === a || r === b || stamp[r] === markB) continue;
          if (stamp[r] === markA) {
            if (checkLink && r !== sharedOpposite[0] && (plan.shared < 2 || r !== sharedOpposite[1])) return false;
          } else {
            union++;
            // A neighbour of b alone becomes a neighbour of a's position too: when a is the locked end that is kept,
            // it must not be locked as well, or two locked positions would join without an edge.
            if (checkChord && keepA && posLocked[a] && posLocked[r]) return false;
          }
          stamp[r] = markB;
        }
      }
      if (checkChord && keepB && posLocked[b]) {
        // The neighbours of a alone, those stamped markA and never reached from b.
        for (let i = 0; i < fanA.length; i++) {
          const f = (fanA.data[i] / 3) | 0;
          for (let k = 0; k < 3; k++) {
            const r = wedgePos[faceW[3 * f + k]];
            if (r !== a && r !== b && stamp[r] === markA && posLocked[r]) return false;
          }
        }
      }
      if (checkLink) {
        // An inner edge between two open borders would pinch the surface; a closed pocket would fold flat.
        if (plan.shared === 2 && boundaryOf[a] && boundaryOf[b]) return false;
        if (union < (plan.shared === 1 ? 2 : 3)) return false;
      }
    }
    if (!checkFlip && !checkUv) return true;
    const x = plan.x[0], y = plan.x[1], z = plan.x[2];
    for (let side = 0; side < 2; side++) {
      // A kept end's own triangles keep their corners and wedges.
      if ((side === 0 && keepA) || (side === 1 && keepB)) continue;
      const fan = side === 0 ? fanA : fanB, moved = side === 0 ? a : b;
      for (let i = 0; i < fan.length; i++) {
        const c = fan.data[i], f = (c / 3) | 0;
        if (f === sharedFace[0] || (plan.shared === 2 && f === sharedFace[1])) continue;
        const k = c - 3 * f, c1 = 3 * f + (k + 1) % 3, c2 = 3 * f + (k + 2) % 3;
        if (checkFlip) {
          const p0 = 3 * moved, p1 = 3 * wedgePos[faceW[c1]], p2 = 3 * wedgePos[faceW[c2]];
          const e1x = px[p1] - px[p0], e1y = px[p1 + 1] - px[p0 + 1], e1z = px[p1 + 2] - px[p0 + 2];
          const e2x = px[p2] - px[p0], e2y = px[p2 + 1] - px[p0 + 1], e2z = px[p2 + 2] - px[p0 + 2];
          const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
          const f1x = px[p1] - x, f1y = px[p1 + 1] - y, f1z = px[p1 + 2] - z, f2x = px[p2] - x, f2y = px[p2 + 1] - y, f2z = px[p2 + 2] - z;
          const mx = f1y * f2z - f1z * f2y, my = f1z * f2x - f1x * f2z, mz = f1x * f2y - f1y * f2x;
          const longest = Math.max(f1x * f1x + f1y * f1y + f1z * f1z, f2x * f2x + f2y * f2y + f2z * f2z,
            (px[p2] - px[p1]) ** 2 + (px[p2 + 1] - px[p1 + 1]) ** 2 + (px[p2 + 2] - px[p1 + 2]) ** 2);
          // The new normal must keep the old one's side, and the triangle some area.
          if (!(nx * mx + ny * my + nz * mz > 0) || !(mx * mx + my * my + mz * mz > 1e-14 * longest * longest)) return false;
          // Turns that each pass the test above can add up to a fold, so the input normal must hold as well.
          if (!(faceNormal[3 * f] * mx + faceNormal[3 * f + 1] * my + faceNormal[3 * f + 2] * mz > 0)) return false;
        }
        if (checkUv) {
          // A triangle without UV area has no orientation to keep.
          const before = uvArea(lanes, LANES * faceW[c], LANES * faceW[c1], LANES * faceW[c2]);
          if (before !== 0 && !(before * uvAfter(faceW[c], faceW[c1], faceW[c2]) > 0)) return false;
        }
      }
    }
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Applying a collapse

  const placements: [number, number, number] = [0, 0, 0];
  function apply(a: number, b: number): number {
    let v: number;
    if (plan.mode === FREE) {
      if (positions === pCap || wedges + plan.classes > wCap) throw new Error('Cluster LOD: simplifier capacity exceeded');
      v = positions++;
      px[3 * v] = plan.x[0]; px[3 * v + 1] = plan.x[1]; px[3 * v + 2] = plan.x[2];
      geo.fill(0, GEO * v, GEO * (v + 1));
      addQuadric(geo, GEO * v, geo, GEO * a, GEO);
      addQuadric(geo, GEO * v, geo, GEO * b, GEO);
      posAlive[v] = 1;
      for (let c = 0; c < plan.classes; c++) {
        const w = newWedge[c] = wedges++;
        wedgePos[w] = v;
        for (let j = 0; j < LANES; j++) lanes[LANES * w + j] = classLanes[LANES * c + j];
        for (let j = 0; j < ATTR; j++) attr[ATTR * w + j] = classAttr[ATTR * c + j];
      }
      posAlive[a] = posAlive[b] = 0;
      head[a] = head[b] = -1;
    } else {
      const keep = plan.mode === KEEP_A ? 0 : 1, gone = keep === 0 ? b : a;
      v = keep === 0 ? a : b;
      addQuadric(geo, GEO * v, geo, GEO * gone, GEO);
      newWedge.set(keptWedge);
      for (let i = 0; i < wList.length; i++) {
        const c = wLabel.data[i];
        if (c >= 0 && wSide.data[i] !== keep) addQuadric(attr, ATTR * keptWedge[c], attr, ATTR * wList.data[i], ATTR);
      }
      posAlive[gone] = 0;
      head[gone] = -1;
    }
    placements[plan.placement]++;
    qv[a]++; qv[b]++; qv[v]++;
    for (let s = 0; s < plan.shared; s++) faceAlive[sharedFace[s]] = 0;
    aliveFaces -= plan.shared;
    // Relink the live corners of both ends to v, each wedge replaced by its class's wedge.
    let list = -1;
    for (let side = 0; side < 2; side++) {
      const fan = side === 0 ? fanA : fanB;
      for (let i = 0; i < fan.length; i++) {
        const c = fan.data[i];
        if (!faceAlive[(c / 3) | 0]) continue;
        const label = wLabel.data[indexOfWedge(faceW[c])];
        if (label >= 0) faceW[c] = newWedge[label];
        next[c] = list;
        list = c;
      }
    }
    head[v] = list;
    // Positions whose fans changed: v and its neighbours.
    for (let c = head[v]; c >= 0; c = next[c]) {
      const f = (c / 3) | 0;
      for (let k = 0; k < 3; k++) fv[wedgePos[faceW[3 * f + k]]]++;
    }
    return v;
  }

  // ---------------------------------------------------------------------------------------------------------
  // The heap: an entry holds the quadric versions of both ends and is stale once either end changes.

  let hCost = new Float64Array(1024), hA = new Int32Array(1024), hB = new Int32Array(1024), hVa = new Int32Array(1024), hVb = new Int32Array(1024);
  let hSize = 0;
  const before = (i: number, cost: number, a: number, b: number) =>
    hCost[i] < cost || (hCost[i] === cost && (hA[i] < a || (hA[i] === a && hB[i] < b)));
  function hPush(cost: number, a: number, b: number): void {
    if (hSize === hCost.length) {
      const n = 2 * hSize;
      const f = new Float64Array(n); f.set(hCost); hCost = f;
      for (const name of ['a', 'b', 'va', 'vb'] as const) {
        const old = name === 'a' ? hA : name === 'b' ? hB : name === 'va' ? hVa : hVb, grown = new Int32Array(n);
        grown.set(old);
        if (name === 'a') hA = grown; else if (name === 'b') hB = grown; else if (name === 'va') hVa = grown; else hVb = grown;
      }
    }
    let i = hSize++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (before(parent, cost, a, b)) break;
      hCost[i] = hCost[parent]; hA[i] = hA[parent]; hB[i] = hB[parent]; hVa[i] = hVa[parent]; hVb[i] = hVb[parent];
      i = parent;
    }
    hCost[i] = cost; hA[i] = a; hB[i] = b; hVa[i] = qv[a]; hVb[i] = qv[b];
  }
  const top = { cost: 0, a: 0, b: 0, va: 0, vb: 0 };
  function hPop(): void {
    top.cost = hCost[0]; top.a = hA[0]; top.b = hB[0]; top.va = hVa[0]; top.vb = hVb[0];
    hSize--;
    const cost = hCost[hSize], a = hA[hSize], b = hB[hSize], va = hVa[hSize], vb = hVb[hSize];
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= hSize) break;
      if (child + 1 < hSize && before(child + 1, hCost[child], hA[child], hB[child])) child++;
      if (!before(child, cost, a, b)) break;
      hCost[i] = hCost[child]; hA[i] = hA[child]; hB[i] = hB[child]; hVa[i] = hVa[child]; hVb[i] = hVb[child];
      i = child;
    }
    hCost[i] = cost; hA[i] = a; hB[i] = b; hVa[i] = va; hVb[i] = vb;
  }

  /** Pushes every edge of p, or with `lower` only those to a higher position number, so that a full pass pushes each once. */
  function pushEdges(p: number, lower: boolean): void {
    const m = ++mark;
    for (let c = head[p]; c >= 0; c = next[c]) {
      const f = (c / 3) | 0;
      if (!faceAlive[f]) continue;
      for (let k = 0; k < 3; k++) {
        const r = wedgePos[faceW[3 * f + k]];
        if (r === p || stamp[r] === m || (lower && r < p)) continue;
        stamp[r] = m;
        const cost = evaluateEdge(Math.min(p, r), Math.max(p, r), false);
        if (cost < Infinity) hPush(cost, Math.min(p, r), Math.max(p, r));
      }
    }
  }

  let collapses = 0, sinceScan = -1;
  for (let p = 0; p < positions; p++) pushEdges(p, true);
  while (aliveFaces > target) {
    if (hSize === 0) {
      // An edge refused by a guard returns to the heap only when one of its own ends changes, so after some collapse
      // look at every edge once more.
      if (sinceScan === 0) break;
      sinceScan = 0;
      for (let p = 0; p < positions; p++) if (posAlive[p]) pushEdges(p, true);
      continue;
    }
    hPop();
    const { a, b } = top;
    if (!posAlive[a] || !posAlive[b] || qv[a] !== top.va || qv[b] !== top.vb) continue;
    const cost = evaluateEdge(a, b, true);
    if (cost === Infinity) continue;
    if (cost > top.cost * (1 + SAME_COST)) { hPush(cost, a, b); continue; }
    const v = apply(a, b);
    collapses++;
    if (sinceScan >= 0) sinceScan++;
    pushEdges(v, false);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Output

  const poolOf = new Int32Array(wedges).fill(-1), weldOfPosition = new Int32Array(positions).fill(-1);
  const indices = new Uint32Array(3 * aliveFaces), sourceFace = new Uint32Array(aliveFaces), added: number[] = [];
  let at = 0, fresh = pool.count;
  for (let f = 0; f < faces; f++) {
    if (!faceAlive[f]) continue;
    sourceFace[at / 3] = f;
    for (let k = 0; k < 3; k++) {
      const w = faceW[3 * f + k];
      if (wedgePool[w] >= 0) { indices[at++] = wedgePool[w]; continue; }
      if (poolOf[w] < 0) {
        poolOf[w] = fresh++;
        added.push(w);
        if (weldOfPosition[wedgePos[w]] < 0) weldOfPosition[wedgePos[w]] = poolOf[w];
      }
      indices[at++] = poolOf[w];
    }
  }
  const positionsOut = new Float32Array(3 * added.length), normalsOut = new Float32Array(3 * added.length);
  const uvsOut = new Float32Array(2 * added.length), weldOut = new Uint32Array(added.length);
  added.forEach((w, i) => {
    const p = wedgePos[w], o = LANES * w;
    for (let k = 0; k < 3; k++) positionsOut[3 * i + k] = origin[k] + px[3 * p + k];
    normalsOut[3 * i] = lanes[o] / normalScale;
    normalsOut[3 * i + 1] = lanes[o + 1] / normalScale;
    normalsOut[3 * i + 2] = lanes[o + 2] / normalScale;
    uvsOut[2 * i] = lanes[o + 3] / uvScale;
    uvsOut[2 * i + 1] = lanes[o + 4] / uvScale;
    weldOut[i] = weldOfPosition[p];
  });

  let error = 0, lowerError = 0, measureMilliseconds = 0;
  if (options.measure ?? true) {
    const started = performance.now();
    const source = new Int32Array(3 * faces), result = new Int32Array(3 * aliveFaces);
    for (let i = 0; i < 3 * faces; i++) source[i] = firstPos[wedgeOfPool.get(triangles[i])!];
    for (let f = 0, o = 0; f < faces; f++) {
      if (!faceAlive[f]) continue;
      for (let k = 0; k < 3; k++) result[o++] = wedgePos[faceW[3 * f + k]];
    }
    // Refinement stops within a tenth of the largest distance found, or at a millionth of the group's size.
    const bound = twoSidedDistance(px.subarray(0, 3 * positions), source, result, { slack: 0.1, floor: 1e-6 * extent });
    // Rounding in the distance arithmetic stays far below these margins, relative and absolute.
    error = bound.upper * (1 + 1e-9) + 1e-12 * extent;
    lowerError = bound.lower;
    measureMilliseconds = performance.now() - started;
  }
  return { indices, faces: sourceFace, positions: positionsOut, normals: normalsOut, uvs: uvsOut, weld: weldOut, error, lowerError, collapses, placements, measureMilliseconds };
}

function uvArea(lanes: Float64Array, a: number, b: number, c: number): number {
  return (lanes[b + 3] - lanes[a + 3]) * (lanes[c + 4] - lanes[a + 4]) - (lanes[b + 4] - lanes[a + 4]) * (lanes[c + 3] - lanes[a + 3]);
}

export interface SimplifiedMesh {
  readonly indices: Uint32Array;
  /** For each output triangle, the input triangle it is. */
  readonly faces: Uint32Array;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  /** With `measure`: at least the two-sided distance between the input and output surfaces, as in SimplifiedGroup. */
  readonly error?: number;
  readonly lowerError?: number;
}

/**
 * Simplifies a whole indexed mesh to `targetTriangles`, keeping the vertices of `locked` and every vertex at their
 * positions unchanged. Returns the new triangles over the input vertices followed by the new ones; the inputs are not
 * modified. This is the entry point for comparing the simplifier on its own, without the cluster DAG around it. The
 * error bound is measured only when the options ask for it.
 */
export function simplifyMesh(positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array,
  locked: ReadonlySet<number>, targetTriangles: number, options: SimplifyOptions = {}): SimplifiedMesh {
  const count = positions.length / 3, weld = new Uint32Array(count);
  // Equal positions by their bits, in an open-addressing table of vertex numbers.
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, 3 * count);
  const size = 2 ** Math.ceil(Math.log2(2 * count + 2)), table = new Int32Array(size).fill(-1);
  for (let v = 0; v < count; v++) {
    const x = bits[3 * v], y = bits[3 * v + 1], z = bits[3 * v + 2];
    let slot = (Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d)) & (size - 1);
    for (;;) {
      const u = table[slot];
      if (u < 0) { table[slot] = v; weld[v] = v; break; }
      if (bits[3 * u] === x && bits[3 * u + 1] === y && bits[3 * u + 2] === z) { weld[v] = u; break; }
      slot = (slot + 1) & (size - 1);
    }
  }
  const reduced = simplifyGroup({ pool: { positions, normals, uvs, count }, weld, triangles: indices, locked, target: targetTriangles },
    { ...options, measure: options.measure ?? false });
  const added = reduced.weld.length, all = count + added;
  const outPositions = new Float32Array(3 * all), outNormals = new Float32Array(3 * all), outUvs = new Float32Array(2 * all);
  outPositions.set(positions); outPositions.set(reduced.positions, 3 * count);
  outNormals.set(normals); outNormals.set(reduced.normals, 3 * count);
  outUvs.set(uvs); outUvs.set(reduced.uvs, 2 * count);
  const measured = options.measure ? { error: reduced.error, lowerError: reduced.lowerError } : {};
  return { indices: reduced.indices, faces: reduced.faces, positions: outPositions, normals: outNormals, uvs: outUvs, ...measured };
}
