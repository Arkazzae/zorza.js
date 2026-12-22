// Route finding for one agent on a navigation mesh (nav-mesh.ts), in two stages. A* (Hart, Nilsson, Raphael 1968)
// over the graph whose nodes are the midpoints of the portals and whose edges join the portals of one polygon, with
// the straight line to the goal as its heuristic, gives the corridor of polygons. String pulling with the funnel
// algorithm (Chazelle 1982; Lee, Preparata 1984) then gives the shortest path inside that corridor. The route is
// optimal on the portal graph and then inside its corridor, which is not always the shortest path over the mesh.
//
// Deterministic: + − × ÷ and Math.sqrt only, and every tie goes to the lower index. After construction, find()
// allocates nothing; it returns the same Route object and rewrites it.

import { fail } from '../../src/core/assert.ts';
import type { NavMesh } from './nav-mesh.ts';

/** What `new RouteFinder(mesh, options)` takes. */
export interface RouteFinderOptions {
  /**
   * How far the route keeps from wall vertices, m: a portal end on a wall moves this far along the portal, and a
   * portal too short for that is not used. 0 for a mesh whose walls were already moved in by the agent's radius.
   * @default 0
   */
  readonly radius?: number;
}

/** The answer of {@link RouteFinder.find}. */
export interface Route {
  /** 'unreachable': closed doors or the mesh's shape cut the goal off, and the route ends at the reachable point closest to it. */
  status: 'found' | 'unreachable';
  /** x, y, z of the waypoints, the start first. `count` of them are the route. */
  readonly waypoints: Float64Array;
  count: number;
  /** The corridor, from the start's polygon to the last one. */
  readonly polygons: Int32Array;
  polygonCount: number;
  /** Length of the path over the portal midpoints, which A* minimised, m. */
  cost: number;
  /** Length of the waypoint path, m. */
  length: number;
  /** How far the start and the goal were from the point used for them, m: above 0 for a point off the mesh or too near a wall. */
  startMoved: number;
  goalMoved: number;
  /** Portals A* took from its queue. */
  expanded: number;
}

/** Finds routes on one mesh. Its arrays are sized for the mesh when it is made. */
export class RouteFinder {
  readonly mesh: NavMesh;
  readonly radius: number;
  readonly route: Route;
  /** Bytes of the finder's arrays, the route included. */
  readonly bytes: number;
  // Per portal: midpoint, the two ends moved in from walls, and whether the radius fits through.
  readonly #mid: Float64Array;
  readonly #ends: Float64Array;
  readonly #fits: Uint8Array;
  readonly #box: Float64Array;
  // A* by node: the portals, then the goal. A stamp equal to the query's generation replaces clearing.
  readonly #g: Float64Array;
  readonly #parent: Int32Array;
  readonly #entered: Int32Array;
  readonly #seen: Int32Array;
  readonly #done: Int32Array;
  readonly #reached: Int32Array;
  readonly #heapNode: Int32Array;
  readonly #heapKey: Float64Array;
  #heapSize = 0;
  #generation = 0;
  readonly #chain: Int32Array;
  /** Left and right point of each portal of the corridor, for the funnel. */
  readonly #sides: Float64Array;
  /** Polygon being clipped, x y z per corner, two buffers. */
  readonly #clip: [Float64Array, Float64Array];
  // Scratch: the requested start and goal, a query point, the closest point found and its squared distance, the points
  // used for start and goal. Numbers cross calls through these arrays so that no call boxes a fraction.
  readonly #start = new Float64Array(3);
  readonly #goal = new Float64Array(3);
  readonly #query = new Float64Array(3);
  readonly #closest = new Float64Array(4);
  readonly #from = new Float64Array(3);
  readonly #to = new Float64Array(3);
  readonly #key = new Float64Array(1);
  /** The last length measure() took. */
  readonly #length = new Float64Array(1);

  constructor(mesh: NavMesh, options: RouteFinderOptions = {}) {
    const radius = options.radius ?? 0;
    if (!(radius >= 0 && radius < Infinity)) fail(`route finder: radius must be 0 or more, not ${radius}`);
    this.mesh = mesh;
    this.radius = radius;
    const E = mesh.portalCount, P = mesh.polygonCount, pos = mesh.positions;
    this.#mid = new Float64Array(E * 3);
    this.#ends = new Float64Array(E * 6);
    this.#fits = new Uint8Array(E);
    for (let e = 0; e < E; e++) {
      const a = mesh.portalVertices[e * 2], b = mesh.portalVertices[e * 2 + 1];
      const dx = pos[b * 3] - pos[a * 3], dy = pos[b * 3 + 1] - pos[a * 3 + 1], dz = pos[b * 3 + 2] - pos[a * 3 + 2];
      const length = Math.sqrt(dx * dx + dz * dz);
      const ia = mesh.onWall[a] === 1 ? radius : 0, ib = mesh.onWall[b] === 1 ? radius : 0;
      this.#fits[e] = length >= ia + ib ? 1 : 0;
      for (let k = 0; k < 3; k++) {
        const d = k === 0 ? dx : k === 1 ? dy : dz;
        this.#mid[e * 3 + k] = pos[a * 3 + k] + d * 0.5;
        this.#ends[e * 6 + k] = pos[a * 3 + k] + d * (ia / length);
        this.#ends[e * 6 + 3 + k] = pos[b * 3 + k] - d * (ib / length);
      }
    }
    this.#box = new Float64Array(P * 4);
    let pushes = P, widest = 0;
    for (let p = 0; p < P; p++) {
      const from = mesh.polygonStart[p], to = mesh.polygonStart[p + 1];
      pushes += (to - from) * (to - from);
      if (to - from > widest) widest = to - from;
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let k = from; k < to; k++) {
        const v = mesh.polygonVertices[k] * 3;
        x0 = Math.min(x0, pos[v]); x1 = Math.max(x1, pos[v]);
        z0 = Math.min(z0, pos[v + 2]); z1 = Math.max(z1, pos[v + 2]);
      }
      this.#box.set([x0, z0, x1, z1], p * 4);
    }
    this.#g = new Float64Array(E + 1);
    this.#parent = new Int32Array(E + 1);
    this.#entered = new Int32Array(E);
    this.#seen = new Int32Array(E + 1);
    this.#done = new Int32Array(E + 1);
    this.#reached = new Int32Array(P);
    this.#heapNode = new Int32Array(pushes);
    this.#heapKey = new Float64Array(pushes);
    this.#chain = new Int32Array(E);
    this.#sides = new Float64Array((E + 1) * 6);
    this.#clip = [new Float64Array(widest * 2 * 3), new Float64Array(widest * 2 * 3)];
    this.route = {
      status: 'found', waypoints: new Float64Array((E + 2) * 3), count: 0, polygons: new Int32Array(E + 1), polygonCount: 0,
      cost: 0, length: 0, startMoved: 0, goalMoved: 0, expanded: 0,
    };
    this.bytes = [this.#mid, this.#ends, this.#fits, this.#box, this.#g, this.#parent, this.#entered, this.#seen, this.#done,
      this.#reached, this.#heapNode, this.#heapKey, this.#chain, this.#sides, this.#clip[0], this.#clip[1], this.route.waypoints, this.route.polygons]
      .reduce((sum, a) => sum + a.byteLength, 0);
  }

  /** The route from `start` to `goal` (x, y, z each). The returned object is reused by the next call. */
  find(start: ArrayLike<number>, goal: ArrayLike<number>): Route {
    for (let k = 0; k < 3; k++) {
      this.#start[k] = start[k]; this.#goal[k] = goal[k];
      if (!Number.isFinite(this.#start[k]) || !Number.isFinite(this.#goal[k])) fail('route finder: start and goal must be three finite numbers');
    }
    const route = this.route, mesh = this.mesh;
    const startPolygon = this.#locate(this.#start, this.#from);
    const goalPolygon = this.#locate(this.#goal, this.#to);
    const d = this.#length;
    measure(d, this.#start, 0, this.#from, 0);
    route.startMoved = d[0];
    measure(d, this.#goal, 0, this.#to, 0);
    route.goalMoved = d[0];
    route.status = 'found';
    route.expanded = 0;
    if (++this.#generation === 0x7fffffff) { this.#seen.fill(0); this.#done.fill(0); this.#reached.fill(0); this.#generation = 1; }
    this.#reached[startPolygon] = this.#generation;
    if (startPolygon === goalPolygon) return this.#finish(startPolygon, -1);
    const last = this.#search(startPolygon, goalPolygon);
    if (last >= 0) return this.#finish(startPolygon, last);
    // The search ran out: everything reachable is closed. Aim at the reachable point closest to the goal.
    route.status = 'unreachable';
    this.#query.set(this.#goal);
    let best = Infinity, bestPolygon = startPolygon;
    for (let p = 0; p < mesh.polygonCount; p++) {
      if (this.#reached[p] !== this.#generation) continue;
      this.#closestOn(p);
      this.#clampToRadius(p);
      if (this.#closest[3] < best) { best = this.#closest[3]; bestPolygon = p; for (let k = 0; k < 3; k++) this.#to[k] = this.#closest[k]; }
    }
    measure(d, this.#goal, 0, this.#to, 0);
    route.goalMoved = d[0];
    if (bestPolygon === startPolygon) return this.#finish(startPolygon, -1);
    let entry = -1, cost = Infinity;
    for (let k = mesh.polygonStart[bestPolygon]; k < mesh.polygonStart[bestPolygon + 1]; k++) {
      const e = mesh.polygonPortals[k];
      if (e < 0 || this.#done[e] !== this.#generation || this.#entered[e] !== bestPolygon) continue;
      measure(d, this.#mid, e * 3, this.#to, 0);
      const total = this.#g[e] + d[0];
      if (total < cost) { cost = total; entry = e; }
    }
    return this.#finish(startPolygon, entry);
  }

  /** A* from the start's polygon; the portal by which the goal is reached best, or −1. */
  #search(startPolygon: number, goalPolygon: number): number {
    const mesh = this.mesh, mid = this.#mid, g = this.#g, parent = this.#parent, entered = this.#entered;
    const seen = this.#seen, done = this.#done, generation = this.#generation, goal = mesh.portalCount, d = this.#length;
    this.#heapSize = 0;
    for (let k = mesh.polygonStart[startPolygon]; k < mesh.polygonStart[startPolygon + 1]; k++) {
      const e = mesh.polygonPortals[k];
      if (e < 0 || mesh.closed[e] === 1 || this.#fits[e] === 0) continue;
      measure(d, this.#from, 0, mid, e * 3);
      g[e] = d[0];
      parent[e] = -1;
      entered[e] = mesh.portalPolygons[e * 2] + mesh.portalPolygons[e * 2 + 1] - startPolygon;
      seen[e] = generation;
      measure(d, mid, e * 3, this.#to, 0);
      this.#key[0] = g[e] + d[0];
      this.#push(e);
    }
    while (this.#heapSize > 0) {
      const node = this.#pop();
      if (done[node] === generation) continue;
      done[node] = generation;
      if (node === goal) return parent[goal];
      this.route.expanded++;
      const into = entered[node];
      this.#reached[into] = generation;
      if (into === goalPolygon) {
        measure(d, mid, node * 3, this.#to, 0);
        const total = g[node] + d[0];
        if (seen[goal] !== generation || total < g[goal]) {
          g[goal] = total; parent[goal] = node; seen[goal] = generation;
          this.#key[0] = total;
          this.#push(goal);
        }
      }
      for (let k = mesh.polygonStart[into]; k < mesh.polygonStart[into + 1]; k++) {
        const e = mesh.polygonPortals[k];
        if (e < 0 || e === node || mesh.closed[e] === 1 || this.#fits[e] === 0 || done[e] === generation) continue;
        measure(d, mid, node * 3, mid, e * 3);
        const total = g[node] + d[0];
        if (seen[e] === generation && total >= g[e]) continue;
        g[e] = total; parent[e] = node; seen[e] = generation;
        entered[e] = mesh.portalPolygons[e * 2] + mesh.portalPolygons[e * 2 + 1] - into;
        measure(d, mid, e * 3, this.#to, 0);
        this.#key[0] = total + d[0];
        this.#push(e);
      }
    }
    return -1;
  }

  /** Inserts a node with the key in #key[0]; equal keys leave the queue in node order. */
  #push(node: number): void {
    const nodes = this.#heapNode, keys = this.#heapKey, key = this.#key[0];
    let i = this.#heapSize++;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (keys[up] < key || (keys[up] === key && nodes[up] < node)) break;
      nodes[i] = nodes[up]; keys[i] = keys[up]; i = up;
    }
    nodes[i] = node; keys[i] = key;
  }

  #pop(): number {
    const nodes = this.#heapNode, keys = this.#heapKey, top = nodes[0], size = --this.#heapSize;
    if (size > 0) {
      const node = nodes[size], key = keys[size];
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= size) break;
        const other = child + 1;
        if (other < size && (keys[other] < keys[child] || (keys[other] === keys[child] && nodes[other] < nodes[child]))) child = other;
        if (key < keys[child] || (key === keys[child] && node < nodes[child])) break;
        nodes[i] = nodes[child]; keys[i] = keys[child]; i = child;
      }
      nodes[i] = node; keys[i] = key;
    }
    return top;
  }

  /** Writes the corridor that ends through portal `last` (−1: the start's polygon alone) and pulls the string. */
  #finish(startPolygon: number, last: number): Route {
    const route = this.route, mesh = this.mesh, chain = this.#chain, sides = this.#sides, ends = this.#ends;
    let n = 0;
    for (let e = last; e >= 0; e = this.#parent[e]) chain[n++] = e;
    for (let i = 0, j = n - 1; i < j; i++, j--) { const t = chain[i]; chain[i] = chain[j]; chain[j] = t; }
    route.polygons[0] = startPolygon;
    const d = this.#length;
    let cost = 0;
    for (let i = 0; i < n; i++) {
      const e = chain[i], into = this.#entered[e];
      route.polygons[i + 1] = into;
      // The first polygon winds the portal from its vertex a to b with its inside on the left, so leaving it, b is
      // on the traveller's left.
      const fromFirst = mesh.portalPolygons[e * 2] !== into;
      for (let k = 0; k < 3; k++) {
        sides[i * 6 + k] = ends[e * 6 + (fromFirst ? 3 : 0) + k];
        sides[i * 6 + 3 + k] = ends[e * 6 + (fromFirst ? 0 : 3) + k];
      }
      if (i === 0) measure(d, this.#from, 0, this.#mid, e * 3);
      else measure(d, this.#mid, chain[i - 1] * 3, this.#mid, e * 3);
      cost += d[0];
    }
    if (n === 0) measure(d, this.#from, 0, this.#to, 0);
    else measure(d, this.#mid, chain[n - 1] * 3, this.#to, 0);
    cost += d[0];
    route.cost = cost;
    route.polygonCount = n + 1;
    for (let k = 0; k < 3; k++) sides[n * 6 + k] = sides[n * 6 + 3 + k] = this.#to[k];
    this.#funnel(n + 1);
    const points = route.waypoints;
    let length = 0;
    for (let i = 1; i < route.count; i++) {
      measure(d, points, i * 3 - 3, points, i * 3);
      length += d[0];
    }
    route.length = length;
    return route;
  }

  /**
   * The funnel: from an apex, a left and a right ray to portal ends bound what is seen straight ahead. Each portal
   * narrows the funnel; an end that crosses the other ray makes that ray's point a corner of the path and the new
   * apex, and the scan goes back to the portal after it. The turn of o → a → b is positive when b is left of o → a.
   */
  #funnel(portals: number): void {
    const s = this.#sides, out = this.route.waypoints;
    for (let k = 0; k < 3; k++) out[k] = this.#from[k];
    let count = 1;
    let apex = 0, left = 0, right = 0;
    // Offsets: apex in `out`, left and right in `s`; −1 while a side is the apex itself.
    let leftAt = -1, rightAt = -1;
    for (let i = 0; i < portals; i++) {
      const l = i * 6, r = l + 3;
      const ax = out[apex], az = out[apex + 2];
      const rx = s[r] - ax, rz = s[r + 2] - az;
      const rightX = rightAt < 0 ? 0 : s[right] - ax, rightZ = rightAt < 0 ? 0 : s[right + 2] - az;
      let corner = -1;
      if (rightX * rz - rightZ * rx >= 0) {
        const leftX = leftAt < 0 ? 0 : s[left] - ax, leftZ = leftAt < 0 ? 0 : s[left + 2] - az;
        if ((rightX === 0 && rightZ === 0) || (leftX === 0 && leftZ === 0) || leftX * rz - leftZ * rx < 0) { right = r; rightAt = i; }
        else { corner = left; i = leftAt; }
      }
      if (corner < 0) {
        const lx = s[l] - ax, lz = s[l + 2] - az;
        const leftX = leftAt < 0 ? 0 : s[left] - ax, leftZ = leftAt < 0 ? 0 : s[left + 2] - az;
        if (leftX * lz - leftZ * lx <= 0) {
          const sideX = rightAt < 0 ? 0 : s[right] - ax, sideZ = rightAt < 0 ? 0 : s[right + 2] - az;
          if ((leftX === 0 && leftZ === 0) || (sideX === 0 && sideZ === 0) || sideX * lz - sideZ * lx > 0) { left = l; leftAt = i; }
          else { corner = right; i = rightAt; }
        }
      }
      if (corner >= 0) {
        apex = count * 3;
        for (let k = 0; k < 3; k++) out[apex + k] = s[corner + k];
        count++;
        leftAt = rightAt = -1;
      }
    }
    const end = (portals - 1) * 6, at = count * 3 - 3;
    if (out[at] !== s[end] || out[at + 1] !== s[end + 1] || out[at + 2] !== s[end + 2]) {
      for (let k = 0; k < 3; k++) out[at + 3 + k] = s[end + k];
      count++;
    }
    this.route.count = count;
  }

  /** The polygon nearest to `point` (the one under or over it, when there is one), and in `out` the point to use. */
  #locate(point: Float64Array, out: Float64Array): number {
    const box = this.#box, closest = this.#closest;
    this.#query.set(point);
    let best = Infinity, polygon = 0;
    for (let p = 0; p < this.mesh.polygonCount; p++) {
      const x = point[0], z = point[2], b = p * 4;
      const dx = x < box[b] ? box[b] - x : x > box[b + 2] ? x - box[b + 2] : 0;
      const dz = z < box[b + 1] ? box[b + 1] - z : z > box[b + 3] ? z - box[b + 3] : 0;
      if (dx * dx + dz * dz >= best) continue;
      this.#closestOn(p);
      if (closest[3] < best) { best = closest[3]; polygon = p; }
    }
    this.#closestOn(polygon);
    this.#clampToRadius(polygon);
    for (let k = 0; k < 3; k++) out[k] = closest[k];
    return polygon;
  }

  /** #closest = the point of polygon p closest to #query in XZ, with the polygon's height there. */
  #closestOn(p: number): void {
    const mesh = this.mesh, pos = mesh.positions, verts = mesh.polygonVertices, q = this.#query, out = this.#closest;
    const from = mesh.polygonStart[p], to = mesh.polygonStart[p + 1];
    const x = q[0], z = q[2];
    let inside = true;
    out[3] = Infinity;
    for (let k = from; k < to; k++) {
      const a = verts[k] * 3, b = verts[k + 1 === to ? from : k + 1] * 3;
      const ex = pos[b] - pos[a], ez = pos[b + 2] - pos[a + 2], wx = x - pos[a], wz = z - pos[a + 2];
      if (ex * wz - ez * wx < 0) inside = false;
      let t = (wx * ex + wz * ez) / (ex * ex + ez * ez);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = wx - ex * t, dz = wz - ez * t;
      if (dx * dx + dz * dz < out[3]) {
        out[0] = pos[a] + ex * t; out[1] = pos[a + 1] + (pos[b + 1] - pos[a + 1]) * t; out[2] = pos[a + 2] + ez * t;
        out[3] = dx * dx + dz * dz;
      }
    }
    if (inside) {
      out[0] = x; out[2] = z; out[3] = 0;
      // Height from the fan triangle that holds the point.
      const a = verts[from] * 3;
      for (let k = from + 1; k + 1 < to; k++) {
        const b = verts[k] * 3, c = verts[k + 1] * 3;
        const ux = pos[b] - pos[a], uz = pos[b + 2] - pos[a + 2], vx = pos[c] - pos[a], vz = pos[c + 2] - pos[a + 2];
        const wx = x - pos[a], wz = z - pos[a + 2], area = ux * vz - uz * vx;
        const s = (wx * vz - wz * vx) / area, t = (ux * wz - uz * wx) / area;
        if (area > 0 && s >= -1e-9 && t >= -1e-9 && s + t <= 1 + 1e-9) {
          out[1] = pos[a + 1] + s * (pos[b + 1] - pos[a + 1]) + t * (pos[c + 1] - pos[a + 1]);
          break;
        }
      }
    }
    const dy = out[1] - q[1];
    out[3] += dy * dy;
  }

  /**
   * Moves #closest to the point of polygon p closest to #query that is `radius` inside the polygon's wall edges:
   * the polygon is clipped by each wall's line moved inwards (Sutherland, Hodgman 1974). A polygon with nothing left
   * keeps the unclamped point.
   */
  #clampToRadius(p: number): void {
    const radius = this.radius;
    if (radius === 0) return;
    const mesh = this.mesh, pos = mesh.positions, verts = mesh.polygonVertices;
    const from = mesh.polygonStart[p], to = mesh.polygonStart[p + 1];
    let a = this.#clip[0], b = this.#clip[1];
    let n = to - from;
    for (let i = 0; i < n; i++) {
      const v = verts[from + i] * 3;
      a[i * 3] = pos[v]; a[i * 3 + 1] = pos[v + 1]; a[i * 3 + 2] = pos[v + 2];
    }
    for (let k = from; k < to && n > 0; k++) {
      if (mesh.polygonPortals[k] !== -1) continue;
      const u = verts[k] * 3, v = verts[k + 1 === to ? from : k + 1] * 3;
      const ex = pos[v] - pos[u], ez = pos[v + 2] - pos[u + 2], length = Math.sqrt(ex * ex + ez * ez);
      let m = 0;
      for (let i = 0; i < n; i++) {
        const c = i * 3, d = (i + 1 === n ? 0 : i + 1) * 3;
        const sc = (ex * (a[c + 2] - pos[u + 2]) - ez * (a[c] - pos[u])) / length - radius;
        const sd = (ex * (a[d + 2] - pos[u + 2]) - ez * (a[d] - pos[u])) / length - radius;
        if (sc >= 0) { b[m] = a[c]; b[m + 1] = a[c + 1]; b[m + 2] = a[c + 2]; m += 3; }
        if ((sc < 0) !== (sd < 0)) {
          const t = sc / (sc - sd);
          b[m] = a[c] + (a[d] - a[c]) * t; b[m + 1] = a[c + 1] + (a[d + 1] - a[c + 1]) * t; b[m + 2] = a[c + 2] + (a[d + 2] - a[c + 2]) * t; m += 3;
        }
      }
      const swap = a; a = b; b = swap;
      n = m / 3;
    }
    if (n === 0) return;
    const q = this.#query, out = this.#closest;
    const x = q[0], z = q[2];
    let inside = true;
    let best = Infinity, bx = 0, by = 0, bz = 0;
    for (let i = 0; i < n; i++) {
      const c = i * 3, d = (i + 1 === n ? 0 : i + 1) * 3;
      const ex = a[d] - a[c], ez = a[d + 2] - a[c + 2], wx = x - a[c], wz = z - a[c + 2], square = ex * ex + ez * ez;
      if (ex * wz - ez * wx < 0) inside = false;
      let t = square > 0 ? (wx * ex + wz * ez) / square : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = wx - ex * t, dz = wz - ez * t;
      if (dx * dx + dz * dz < best) { best = dx * dx + dz * dz; bx = a[c] + ex * t; by = a[c + 1] + (a[d + 1] - a[c + 1]) * t; bz = a[c + 2] + ez * t; }
    }
    if (!inside || n < 3) { out[0] = bx; out[1] = by; out[2] = bz; }
    const dx = out[0] - x, dy = out[1] - q[1], dz = out[2] - z;
    out[3] = dx * dx + dy * dy + dz * dz;
  }
}

/** out[0] = the distance between the points at a[i] and b[j]. It returns nothing: a returned fraction is boxed wherever the call is not inlined. */
function measure(out: Float64Array, a: Float64Array, i: number, b: Float64Array, j: number): void {
  const x = a[i] - b[j], y = a[i + 1] - b[j + 1], z = a[i + 2] - b[j + 2];
  out[0] = Math.sqrt(x * x + y * y + z * z);
}
