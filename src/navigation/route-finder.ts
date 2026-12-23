// Shortest routes on a navigation mesh (nav-mesh.ts). A shortest path on a polygonal floor is a chain of straight
// segments that turns only at corners the walls stick into (T. Lozano-Pérez and M. A. Wesley, "An algorithm for
// planning collision-free paths among polyhedral obstacles", CACM 1979). A* (Hart, Nilsson, Raphael 1968) runs over
// those turning nodes, and the neighbours of a node are found when it is expanded, by pushing the cone of directions
// seen from it through the portals of the mesh, the triangular expansion of F. Bungiu, M. Hemmer, J. Hershberger,
// K. Huang and A. Kröller, "Efficient computation of visibility polygons" (2014), over convex polygons here. Only the
// directions that keep the path taut are pushed. The route is the shortest on the mesh, measured over XZ.
//
// Every query first searches no further than a little over the straight distance and doubles that bound until the
// goal is within it, so a short route stays cheap on a large mesh. All arrays are sized when the finder is made: the
// queue holds each node once, and the stack of cones holds no more than the mesh has corners, because a branch of it
// follows a straight ray, which enters a polygon once.
//
// Deterministic: + − × ÷ and Math.sqrt only, and every tie goes to the lower index. find() allocates nothing and
// returns the same Route object, rewritten.

import { fail } from '../core/assert.ts';
import { NavMeshArrays, REACH, type NavMesh } from './nav-mesh.ts';

/** Sine of the angle under which two directions count as one. */
const EPS = 1e-10;
/** A point further than this from a polygon, in any direction, is not on it, m. */
const ON = 1e-6;
/** How far a route's end moves into its polygon when it lies where floor on both sides of a closed door meets, m. */
const PULL = 1e-3;

/** The answer of {@link RouteFinder.find}. @experimental */
export interface Route {
  /** 'unreachable': closed doors or the mesh's shape cut the goal off, and the route ends at the reachable point closest to it. */
  status: 'found' | 'unreachable';
  /** x, y, z of the waypoints, the start first: the turns, and where the floor changes slope. `count` of them are the route. */
  readonly waypoints: Float64Array;
  count: number;
  /** The portals the route crosses, in order: `portalCount` of them. */
  readonly portals: Int32Array;
  portalCount: number;
  /** Length of the waypoint path, m. */
  length: number;
  /** How far the start and the goal were from the point used for them, m: above 0 for a point off the mesh. */
  startMoved: number;
  goalMoved: number;
  /** Polygons the search looked through, repeats included: what the query cost. */
  searched: number;
}

/** Finds routes on one mesh, for agents whose radius the mesh was prepared for. @experimental */
export class RouteFinder {
  readonly mesh: NavMesh;
  readonly route: Route;
  /** Bytes of the finder's arrays, the route included. */
  readonly bytes: number;
  readonly #mesh: NavMeshArrays;
  // A* by node: the turning nodes, then the goal. A stamp equal to the search's generation replaces clearing.
  readonly #g: Float64Array;
  readonly #f: Float64Array;
  readonly #parent: Int32Array;
  readonly #seen: Int32Array;
  readonly #done: Int32Array;
  readonly #heap: Int32Array;
  readonly #place: Int32Array;
  #heapSize = 0;
  #generation = 0;
  // The polygons around one point, a stamp by polygon, and the goal as asked for.
  readonly #holders: Int32Array;
  readonly #held: Int32Array;
  #stamp = 0;
  readonly #asked = new Float64Array(3);
  // Polygons that hold the goal, stamped, and those that hold the start.
  readonly #atGoal: Int32Array;
  readonly #atStart: Int32Array;
  #starts = 0;
  #query = 0;
  /** Four numbers per cone: the corner whose portal it goes through, its two sides (vertices, −1 or −2 for the wedge's) and its depth. */
  readonly #stack: Int32Array;
  #top = 0;
  readonly #trail: Int32Array;
  readonly #chain: Int32Array;
  // The cone being worked on: right side, left side; then the wedge a turn is kept in; then three directions in hand.
  readonly #v = new Float64Array(14);
  #sideRight = 0;
  #sideLeft = 0;
  // Scratch kept in arrays, so that no call boxes a fraction: the apex and the path length to it; the goal; the
  // search bound; a point to locate; the closest point found and its squared distance; the points used.
  readonly #apex = new Float64Array(3);
  readonly #goal = new Float64Array(3);
  readonly #bound = new Float64Array(1);
  readonly #point = new Float64Array(3);
  readonly #closest = new Float64Array(4);
  readonly #from = new Float64Array(3);
  readonly #length = new Float64Array(1);
  readonly #query2 = new Float64Array(2);
  #cut = false;
  /** While tracing, the polygon in which the target was seen. */
  #found = -1;
  /** The node searched for by a trace (the goal's number for the goal), or −1 while searching. */
  #target = -1;
  #apexNode = -1;
  #depth = -1;

  constructor(mesh: NavMesh) {
    if (!(mesh instanceof NavMeshArrays)) fail('route finder: the mesh must come from createNavMesh');
    this.mesh = this.#mesh = mesh;
    const nodes = mesh.maxNodes + 1, P = mesh.polygonCount;
    this.#g = new Float64Array(nodes);
    this.#f = new Float64Array(nodes);
    this.#parent = new Int32Array(nodes);
    this.#seen = new Int32Array(nodes);
    this.#done = new Int32Array(nodes);
    this.#heap = new Int32Array(nodes);
    this.#place = new Int32Array(nodes);
    this.#holders = new Int32Array(P);
    this.#held = new Int32Array(P);
    this.#atGoal = new Int32Array(P);
    this.#atStart = new Int32Array(P);
    this.#stack = new Int32Array(mesh.vertex.length * 4);
    this.#trail = new Int32Array(P);
    this.#chain = new Int32Array(nodes);
    this.route = {
      status: 'found', waypoints: new Float64Array((nodes + 1 + mesh.creaseCount) * 3), count: 0,
      portals: new Int32Array(mesh.portalCount), portalCount: 0, length: 0, startMoved: 0, goalMoved: 0, searched: 0,
    };
    let bytes = 0;
    for (const a of [this.#g, this.#f, this.#parent, this.#seen, this.#done, this.#heap, this.#place, this.#holders, this.#held,
      this.#atGoal, this.#atStart,
      this.#stack, this.#trail, this.#chain, this.route.waypoints, this.route.portals]) bytes += a.byteLength;
    this.bytes = bytes;
  }

  /**
   * The shortest route from `start` to `goal` (x, y, z each, on or near the floor; the height picks among floors).
   * The returned object is reused by the next call.
   *
   * A route never ends where floor on the two sides of a closed door meets, or two parts of the floor touch at a
   * point: its end lies 1 mm inside the side it arrives on, so that a query from there starts on that side. A start
   * given on such a line or point is taken to be on the side of the polygon listed first.
   */
  find(start: ArrayLike<number>, goal: ArrayLike<number>): Route {
    const route = this.route, mesh = this.#mesh, point = this.#point, closest = this.#closest, from = this.#from, to = this.#goal;
    for (let k = 0; k < 3; k++) {
      from[k] = start[k]; to[k] = goal[k];
      if (!(Math.abs(from[k]) <= REACH && Math.abs(to[k]) <= REACH)) fail(`route finder: start and goal must be three numbers within ${REACH} m`);
    }
    route.status = 'found';
    route.searched = 0;
    route.portalCount = 0;
    point.set(from);
    const startPolygon = this.#nearest(-1);
    this.#measure(from, closest);
    route.startMoved = this.#length[0];
    for (let k = 0; k < 3; k++) from[k] = closest[k];
    this.#asked.set(to);
    point.set(to);
    let goalPolygon = this.#nearest(-1);
    if (mesh.component[goalPolygon] !== mesh.component[startPolygon]) {
      const off = Math.sqrt(closest[3]);
      goalPolygon = this.#nearest(mesh.component[startPolygon]);
      // A goal on a closed door's line belongs to both sides, and the start's side reaches it.
      if (!(Math.sqrt(closest[3]) <= off + ON)) route.status = 'unreachable';
    }
    this.#measure(to, closest);
    route.goalMoved = this.#length[0];
    for (let k = 0; k < 3; k++) to[k] = closest[k];

    if (++this.#query === 0x7fffffff) { this.#atGoal.fill(0); this.#query = 1; }
    this.#starts = 0;
    this.#holding(to, goalPolygon, false);
    this.#holding(from, startPolygon, true);
    for (let k = 0; k < 3; k++) route.waypoints[k] = from[k];
    route.count = 1;
    route.length = 0;
    if (!this.#search()) {
      route.status = 'unreachable';
      return route;
    }
    this.#rebuild();
    return route;
  }

  /** A* from the start to the goal within a growing bound; false when the goal cannot be seen at all. */
  #search(): boolean {
    const mesh = this.#mesh, goal = mesh.maxNodes, from = this.#from, to = this.#goal;
    const dx = to[0] - from[0], dz = to[2] - from[2];
    this.#target = -1;
    for (this.#bound[0] = Math.sqrt(dx * dx + dz * dz) * 1.25 + 2 * mesh.cellSize; ; this.#bound[0] *= 2) {
      if (++this.#generation === 0x7fffffff) { this.#seen.fill(0); this.#done.fill(0); this.#generation = 1; }
      this.#heapSize = 0;
      this.#cut = false;
      this.#look(-1);
      while (this.#heapSize > 0) {
        const node = this.#pop();
        if (node === goal) return true;
        this.#done[node] = this.#generation;
        this.#look(node);
      }
      if (!this.#cut) return false;
    }
  }

  /**
   * Looks from the start (−1) or from a turning node into the mesh. While searching it offers every node and the goal
   * it sees; while tracing it follows the one direction of the target and keeps the portals crossed.
   */
  #look(node: number): void {
    const mesh = this.#mesh, apex = this.#apex;
    this.#apexNode = node;
    if (node < 0) {
      apex[0] = this.#from[0]; apex[1] = this.#from[2]; apex[2] = 0;
      for (let i = 0; i < this.#starts && this.#depth < 0; i++) this.#seed(this.#atStart[i], false);
    } else {
      const at = mesh.nodeVertex[node] * 3;
      apex[0] = mesh.positions[at]; apex[1] = mesh.positions[at + 2];
      apex[2] = this.#g[node];
      if (this.#target >= 0) this.#fan(node, false);
      else this.#turn(node);
    }
    this.#walk();
  }

  /** The directions that stay taut after turning at `node`: between straight on and the wall the path bends around. */
  #turn(node: number): void {
    const mesh = this.#mesh, pos = mesh.positions, v = this.#v, apex = this.#apex;
    const parent = this.#parent[node], p = parent < 0 ? -1 : mesh.nodeVertex[parent] * 3;
    const a = mesh.nodeFrom[node] * 3, b = mesh.nodeTo[node] * 3;
    const bx = (p < 0 ? this.#from[0] : pos[p]) - apex[0], bz = (p < 0 ? this.#from[2] : pos[p + 2]) - apex[1];
    const ax = pos[a] - apex[0], az = pos[a + 2] - apex[1], cx = pos[b] - apex[0], cz = pos[b + 2] - apex[1];
    // A wall that juts into open floor has the same edge on both sides of its sector.
    const slit = Math.abs(ax * cz - az * cx) <= EPS * (ax * ax + az * az + cx * cx + cz * cz) && ax * cx + az * cz > 0;
    for (let side = 0; side < 2; side++) {
      const wx = side === 0 ? cx : ax, wz = side === 0 ? cz : az;
      // More than 180° from the way back to this wall, in the sense that leads to it.
      const cross = side === 0 ? bx * wz - bz * wx : wx * bz - wz * bx;
      const tolerance = EPS * (bx * bx + bz * bz + wx * wx + wz * wz);
      if (!(cross < -tolerance || (slit && cross <= tolerance))) continue;
      v[4] = side === 0 ? -bx : wx; v[5] = side === 0 ? -bz : wz;
      v[6] = side === 0 ? wx : -bx; v[7] = side === 0 ? wz : -bz;
      this.#fan(node, true);
      // The cones name the wedge's sides, so they are done with before the next wedge takes its place.
      this.#walk();
    }
  }

  /** Seeds every polygon of a node's sector. */
  #fan(node: number, wedged: boolean): void {
    const mesh = this.#mesh;
    for (let c = mesh.nodeCorner[node]; this.#depth < 0; c = mesh.twin[mesh.previous[c]]) {
      this.#seed(mesh.polygon[c], wedged);
      if (!mesh.open(mesh.previous[c])) break;
    }
  }

  /** A polygon that holds the apex: all of it is seen, within the wedge when there is one. */
  #seed(p: number, wedged: boolean): void {
    const mesh = this.#mesh, pos = mesh.positions, v = this.#v, apex = this.#apex;
    this.#see(p, -1, wedged, 0);
    for (let k = mesh.polygonStart[p]; k < mesh.polygonStart[p + 1] && this.#depth < 0; k++) {
      if (!mesh.open(k)) continue;
      const a = mesh.vertex[k], b = mesh.vertex[mesh.next[k]];
      const rx = pos[a * 3] - apex[0], rz = pos[a * 3 + 2] - apex[1], lx = pos[b * 3] - apex[0], lz = pos[b * 3 + 2] - apex[1];
      if (!(rx * lz - rz * lx > EPS * (rx * rx + rz * rz + lx * lx + lz * lz))) continue;
      if (wedged) {
        v[0] = v[4]; v[1] = v[5]; v[2] = v[6]; v[3] = v[7];
        this.#sideRight = -1; this.#sideLeft = -2;
        if (!this.#narrow(a, b)) continue;
      } else {
        v[0] = rx; v[1] = rz; v[2] = lx; v[3] = lz;
        this.#sideRight = a; this.#sideLeft = b;
      }
      this.#push(k, 0);
    }
  }

  /** Takes cones off the stack until none is left or the trace's target is seen. */
  #walk(): void {
    const mesh = this.#mesh, stack = this.#stack;
    while (this.#top > 0 && this.#depth < 0) {
      const t = --this.#top * 4;
      const entry = stack[t], right = stack[t + 1], left = stack[t + 2], depth = stack[t + 3];
      const back = mesh.twin[entry], p = mesh.polygon[back];
      this.#trail[depth] = entry;
      this.#side(right, 0);
      this.#side(left, 2);
      this.#see(p, back, true, depth + 1);
      for (let k = mesh.next[back]; k !== back && this.#depth < 0; k = mesh.next[k]) {
        if (!mesh.open(k)) continue;
        this.#side(right, 0);
        this.#side(left, 2);
        this.#sideRight = right; this.#sideLeft = left;
        const a = mesh.vertex[k], b = mesh.vertex[mesh.next[k]];
        if (this.#narrow(a, b)) this.#push(k, depth + 1);
      }
    }
    this.#top = 0;
  }

  /** The direction of a cone's side into v[o], v[o + 1]. */
  #side(ref: number, o: number): void {
    const v = this.#v;
    if (ref >= 0) {
      const pos = this.#mesh.positions;
      v[o] = pos[ref * 3] - this.#apex[0]; v[o + 1] = pos[ref * 3 + 2] - this.#apex[1];
    } else {
      const s = ref === -1 ? 4 : 6;
      v[o] = v[s]; v[o + 1] = v[s + 1];
    }
  }

  /** Whether direction v[d] lies from v[r] to v[l] in the positive sense, the sides included. */
  #within(r: number, l: number, d: number): boolean {
    const v = this.#v, x = v[d], z = v[d + 1], size = x * x + z * z;
    return v[r] * z - v[r + 1] * x >= -EPS * (v[r] * v[r] + v[r + 1] * v[r + 1] + size)
      && x * v[l + 1] - z * v[l] >= -EPS * (v[l] * v[l] + v[l + 1] * v[l + 1] + size);
  }

  /** Narrows the cone v[0…3] to the edge a → b seen from the apex. False when nothing of the edge is in it. */
  #narrow(a: number, b: number): boolean {
    const pos = this.#mesh.positions, v = this.#v, apex = this.#apex;
    v[8] = pos[a * 3] - apex[0]; v[9] = pos[a * 3 + 2] - apex[1];
    v[10] = pos[b * 3] - apex[0]; v[11] = pos[b * 3 + 2] - apex[1];
    if (!(v[8] * v[11] - v[9] * v[10] > EPS * (v[8] * v[8] + v[9] * v[9] + v[10] * v[10] + v[11] * v[11]))) return false;
    const fromEdge = this.#within(0, 2, 8), toEdge = this.#within(0, 2, 10);
    if (!fromEdge && !this.#within(8, 10, 0)) return false;
    if (!toEdge && !this.#within(8, 10, 2)) return false;
    if (fromEdge) { v[0] = v[8]; v[1] = v[9]; this.#sideRight = a; }
    if (toEdge) { v[2] = v[10]; v[3] = v[11]; this.#sideLeft = b; }
    return v[0] * v[3] - v[1] * v[2] > EPS * (v[0] * v[0] + v[1] * v[1] + v[2] * v[2] + v[3] * v[3]);
  }

  /** Stacks the narrowed cone through the edge of corner k, unless no path that way can beat the bound. */
  #push(k: number, depth: number): void {
    const mesh = this.#mesh;
    if (this.#target >= 0) {
      this.#aim();
      if (!this.#within(0, 2, 12)) return;
    } else {
      const a = mesh.vertex[k], b = mesh.vertex[mesh.next[k]], apex = this.#apex;
      // Any path on has to pass the edge: to it from the apex, then from it to the goal.
      this.#length[0] = apex[2];
      this.#query2[0] = apex[0]; this.#query2[1] = apex[1];
      this.#toEdge(a, b);
      this.#query2[0] = this.#goal[0]; this.#query2[1] = this.#goal[2];
      this.#toEdge(a, b);
      const least = this.#length[0];
      if (least > this.#bound[0]) { this.#cut = true; return; }
      if (this.#seen[mesh.maxNodes] === this.#generation && least >= this.#g[mesh.maxNodes]) return;
    }
    const t = this.#top++ * 4, stack = this.#stack;
    stack[t] = k; stack[t + 1] = this.#sideRight; stack[t + 2] = this.#sideLeft; stack[t + 3] = depth;
  }

  /** Adds to #length[0] the distance over XZ from #query2 to the segment between two vertices. */
  #toEdge(a: number, b: number): void {
    const pos = this.#mesh.positions, x = this.#query2[0], z = this.#query2[1];
    const ax = pos[a * 3], az = pos[a * 3 + 2], ex = pos[b * 3] - ax, ez = pos[b * 3 + 2] - az;
    let t = ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = x - ax - ex * t, dz = z - az - ez * t;
    this.#length[0] += Math.sqrt(dx * dx + dz * dz);
  }

  /** The direction of the trace's target into v[12]. */
  #aim(): void {
    const mesh = this.#mesh, v = this.#v;
    if (this.#target === mesh.maxNodes) { v[12] = this.#goal[0] - this.#apex[0]; v[13] = this.#goal[2] - this.#apex[1]; }
    else this.#side(mesh.nodeVertex[this.#target], 12);
  }

  /**
   * What polygon p shows in the cone: its turning nodes (but for those on the edge `back`, shown by the polygon
   * before) and the goal. A polygon that holds the apex shows everything, or what is in the wedge.
   */
  #see(p: number, back: number, narrowed: boolean, depth: number): void {
    const mesh = this.#mesh, pos = mesh.positions, v = this.#v, apex = this.#apex, goal = mesh.maxNodes;
    const r = back < 0 ? 4 : 0, l = r + 2, target = this.#target;
    this.route.searched++;
    for (let k = mesh.polygonStart[p]; k < mesh.polygonStart[p + 1]; k++) {
      const node = mesh.cornerNode[k];
      if (node < 0 || node === this.#apexNode || (back >= 0 && (k === back || k === mesh.next[back]))) continue;
      if (target >= 0 && node !== target) continue;
      const at = mesh.nodeVertex[node] * 3;
      v[12] = pos[at] - apex[0]; v[13] = pos[at + 2] - apex[1];
      if (narrowed && !this.#within(r, l, 12)) continue;
      if (target >= 0) { this.#depth = depth; this.#found = p; }
      else this.#offer(node);
    }
    if (this.#depth >= 0 || this.#atGoal[p] !== this.#query || (target >= 0 && target !== goal)) return;
    v[12] = this.#goal[0] - apex[0]; v[13] = this.#goal[2] - apex[1];
    if (narrowed && !this.#within(r, l, 12)) return;
    if (target >= 0) { this.#depth = depth; this.#found = p; }
    else this.#offer(goal);
  }

  /**
   * A node or the goal is seen from the apex, v[12], v[13] away: keep the path if it is the shortest to it so far.
   * The direction is passed in the array, since a fraction passed to a call can be boxed.
   */
  #offer(node: number): void {
    const generation = this.#generation, apex = this.#apex, goal = this.#goal;
    if (this.#done[node] === generation) return;
    const dx = this.#v[12], dz = this.#v[13], g = apex[2] + Math.sqrt(dx * dx + dz * dz);
    const hx = goal[0] - apex[0] - dx, hz = goal[2] - apex[1] - dz, f = g + Math.sqrt(hx * hx + hz * hz);
    // The rounding of two sums must not push a straight line over the bound.
    if (f > this.#bound[0] * (1 + EPS)) { this.#cut = true; return; }
    const known = this.#seen[node] === generation;
    if (known && g >= this.#g[node]) return;
    this.#seen[node] = generation;
    this.#g[node] = g;
    this.#f[node] = f;
    this.#parent[node] = this.#apexNode;
    // Up the heap, from the node's place or from a new one.
    const heap = this.#heap, place = this.#place, keys = this.#f;
    let i = known ? place[node] : this.#heapSize++;
    while (i > 0) {
      const up = (i - 1) >> 1, other = heap[up];
      if (keys[other] < f || (keys[other] === f && other < node)) break;
      heap[i] = other; place[other] = i; i = up;
    }
    heap[i] = node; place[node] = i;
  }

  #pop(): number {
    const heap = this.#heap, place = this.#place, keys = this.#f, top = heap[0], size = --this.#heapSize;
    if (size > 0) {
      const node = heap[size], key = keys[node];
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= size) break;
        const second = child + 1;
        if (second < size && (keys[heap[second]] < keys[heap[child]] || (keys[heap[second]] === keys[heap[child]] && heap[second] < heap[child]))) child = second;
        const other = heap[child];
        if (key < keys[other] || (key === keys[other] && node < other)) break;
        heap[i] = other; place[other] = i; i = child;
      }
      heap[i] = node; place[node] = i;
    }
    return top;
  }

  /** Walks the found path again, leg by leg, for the portals it crosses and the floor's height at changes of slope. */
  #rebuild(): void {
    const mesh = this.#mesh, pos = mesh.positions, chain = this.#chain, goal = mesh.maxNodes;
    let n = 0;
    for (let node = goal; node >= 0; node = this.#parent[node]) chain[n++] = node;
    let at = -1, arrived = -1;
    for (let i = n - 1; i >= 0; i--) {
      const node = chain[i];
      this.#target = node;
      this.#depth = -1;
      this.#look(at);
      const depth = this.#depth;
      if (node === goal) this.#point.set(this.#goal);
      else {
        const v = mesh.nodeVertex[node] * 3;
        this.#point[0] = pos[v]; this.#point[1] = pos[v + 1]; this.#point[2] = pos[v + 2];
      }
      const px = this.#apex[0], pz = this.#apex[1], dx = this.#point[0] - px, dz = this.#point[2] - pz;
      // The turn itself goes round a vertex, from the polygon the last leg came in by to the one this leg leaves by.
      if (at >= 0 && depth >= 0) this.#around(at, arrived, depth > 0 ? mesh.polygon[this.#trail[0]] : this.#found);
      for (let k = 0; k < depth; k++) {
        const c = this.#trail[k], e = mesh.portal[c];
        this.#cross(e);
        if (mesh.crease[e] === 0) continue;
        const a = mesh.vertex[c] * 3, b = mesh.vertex[mesh.next[c]] * 3;
        const sa = dx * (pos[a + 2] - pz) - dz * (pos[a] - px), sb = dx * (pos[b + 2] - pz) - dz * (pos[b] - px);
        let t = sa === sb ? 0 : sa / (sa - sb);
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        for (let j = 0; j < 3; j++) this.#closest[j] = pos[a + j] + (pos[b + j] - pos[a + j]) * t;
        this.#waypoint(this.#closest);
      }
      this.#waypoint(this.#point);
      at = node;
      arrived = this.#found;
    }
    this.#depth = -1;
    if (this.route.count > 1 && this.#split(arrived)) this.#pull(arrived);
  }

  /** Whether the route's end is also on floor that no open edge there joins to polygon `p`, which it arrived in. */
  #split(p: number): boolean {
    this.#point.set(this.#goal);
    const count = this.#collect(-1, false);
    return this.#join(p) < count;
  }

  /**
   * Of the polygons #collect found, negates the stamp of those that open edges join to `p`, one of them, `p` included;
   * returns their number.
   */
  #join(p: number): number {
    const mesh = this.#mesh, held = this.#held, joined = this.#trail, stamp = this.#stamp;
    joined[0] = p;
    held[p] = -stamp;
    let n = 1;
    for (let i = 0; i < n; i++) {
      for (let k = mesh.polygonStart[joined[i]]; k < mesh.polygonStart[joined[i] + 1]; k++) {
        if (!mesh.open(k)) continue;
        const q = mesh.polygon[mesh.twin[k]];
        if (held[q] === stamp) { held[q] = -stamp; joined[n++] = q; }
      }
    }
    return n;
  }

  /** Moves the route's last waypoint from the edge or corner of polygon `p` a little towards its middle. */
  #pull(p: number): void {
    const mesh = this.#mesh, pos = mesh.positions, route = this.route, out = route.waypoints, to = this.#goal, point = this.#point;
    const from = mesh.polygonStart[p], end = mesh.polygonStart[p + 1];
    let x = 0, z = 0;
    for (let k = from; k < end; k++) { x += pos[mesh.vertex[k] * 3]; z += pos[mesh.vertex[k] * 3 + 2]; }
    const dx = x / (end - from) - to[0], dz = z / (end - from) - to[2], t = Math.min(0.5, PULL / Math.sqrt(dx * dx + dz * dz));
    point[0] = to[0] + dx * t; point[1] = to[1]; point[2] = to[2] + dz * t;
    this.#closestOn(p);
    const last = route.count * 3 - 3, before = last - 3;
    let ex = out[last] - out[before], ey = out[last + 1] - out[before + 1], ez = out[last + 2] - out[before + 2];
    route.length -= Math.sqrt(ex * ex + ey * ey + ez * ez);
    for (let k = 0; k < 3; k++) to[k] = out[last + k] = this.#closest[k];
    ex = out[last] - out[before]; ey = out[last + 1] - out[before + 1]; ez = out[last + 2] - out[before + 2];
    route.length += Math.sqrt(ex * ex + ey * ey + ez * ez);
    this.#measure(this.#asked, to);
    route.goalMoved = this.#length[0];
  }

  /** The portals between two polygons of a node's sector, in the order a path from `a` to `b` crosses them. */
  #around(node: number, a: number, b: number): void {
    const mesh = this.#mesh, route = this.route, first = route.portalCount;
    let between = false, backwards = false;
    for (let c = mesh.nodeCorner[node]; a !== b; c = mesh.twin[mesh.previous[c]]) {
      const p = mesh.polygon[c];
      if (p === a || p === b) {
        if (between) break;
        between = true;
        backwards = p === b;
      }
      if (!mesh.open(mesh.previous[c])) break;
      if (between) this.#cross(mesh.portal[mesh.previous[c]]);
    }
    // The sector is read one way round, whichever way the path turns.
    if (!backwards) return;
    for (let i = first, j = route.portalCount - 1; i < j; i++, j--) {
      const portal = route.portals[i];
      route.portals[i] = route.portals[j];
      route.portals[j] = portal;
    }
  }

  #cross(portal: number): void {
    const route = this.route;
    if (route.portalCount < route.portals.length) route.portals[route.portalCount++] = portal;
  }

  #waypoint(p: Float64Array): void {
    const route = this.route, out = route.waypoints, last = route.count * 3 - 3;
    const dx = p[0] - out[last], dy = p[1] - out[last + 1], dz = p[2] - out[last + 2];
    const step = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (step <= 1e-9 || last + 6 > out.length) return;
    out[last + 3] = p[0]; out[last + 4] = p[1]; out[last + 5] = p[2];
    route.count++;
    route.length += step;
  }

  /** #length[0] = the distance between two points. A returned fraction would be boxed where the call is not inlined. */
  #measure(a: Float64Array, b: Float64Array): void {
    const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2];
    this.#length[0] = Math.sqrt(x * x + y * y + z * z);
  }

  /**
   * The polygon nearest to #point (of one connected part, or of any for −1), and in #closest the point to use. The
   * grid is read in rings around the point's cell until no further cell can hold anything nearer.
   */
  #nearest(part: number): number {
    const mesh = this.#mesh, point = this.#point, closest = this.#closest;
    const { columns, rows, cellSize } = mesh;
    const i0 = Math.max(0, Math.min(columns - 1, Math.floor((point[0] - mesh.originX) / cellSize)));
    const j0 = Math.max(0, Math.min(rows - 1, Math.floor((point[2] - mesh.originZ) / cellSize)));
    let best = Infinity, polygon = -1;
    for (let ring = 0; ring < columns || ring < rows; ring++) {
      const near = (ring - 1) * cellSize;
      if (ring > 1 && near * near > best) break;
      for (let j = Math.max(0, j0 - ring); j <= Math.min(rows - 1, j0 + ring); j++) {
        const edge = j === j0 - ring || j === j0 + ring;
        for (let i = i0 - ring; i <= i0 + ring; i += edge || ring === 0 ? 1 : 2 * ring) {
          if (i < 0 || i >= columns) continue;
          const cell = j * columns + i;
          for (let k = mesh.cellStart[cell]; k < mesh.cellStart[cell + 1]; k++) {
            const p = mesh.cellPolygons[k];
            if (p === polygon || (part >= 0 && mesh.component[p] !== part)) continue;
            this.#closestOn(p);
            // On the mesh counts as on it: rounding must not decide which side of a shared edge a point is on.
            const d = closest[3] <= mesh.same * mesh.same ? 0 : closest[3];
            if (d < best || (d === best && p < polygon)) { best = d; polygon = p; }
          }
        }
      }
    }
    this.#closestOn(polygon);
    return polygon;
  }

  /**
   * Stamps the polygons that hold a point of the mesh, `known` among them: for a point on a shared edge, several.
   * The start is only on those that open edges join to `known`: across a closed door, or across a point where two
   * floors touch, is another place, and a route must not set out from both.
   */
  #holding(point: Float64Array, known: number, start: boolean): void {
    const mesh = this.#mesh;
    this.#point.set(point);
    if (start) this.#atStart[this.#starts++] = known;
    else this.#atGoal[known] = this.#query;
    const count = this.#collect(mesh.component[known], true);
    if (start) this.#join(known);
    for (let i = 0; i < count; i++) {
      const p = this.#holders[i];
      if (p === known) continue;
      if (!start) this.#atGoal[p] = this.#query;
      else if (this.#held[p] !== this.#stamp) this.#atStart[this.#starts++] = p;
    }
  }

  /**
   * The polygons of one connected part, or of any for −1, within ON of #point, or only those it lies on (mesh.same), into #holders;
   * returns their number. Every grid cell within ON is read: a point a rounding error short of a cell's side has a
   * neighbour listed only past it.
   */
  #collect(part: number, on: boolean): number {
    const mesh = this.#mesh, held = this.#held, x = this.#point[0] - mesh.originX, z = this.#point[2] - mesh.originZ;
    const size = mesh.cellSize, right = mesh.columns - 1, far = mesh.rows - 1;
    if (++this.#stamp === 0x7fffffff) { held.fill(0); this.#stamp = 1; }
    let count = 0;
    for (let j = Math.max(0, Math.min(far, Math.floor((z - ON) / size))); j <= Math.min(far, Math.floor((z + ON) / size)); j++) {
      for (let i = Math.max(0, Math.min(right, Math.floor((x - ON) / size))); i <= Math.min(right, Math.floor((x + ON) / size)); i++) {
        const cell = j * mesh.columns + i;
        for (let k = mesh.cellStart[cell]; k < mesh.cellStart[cell + 1]; k++) {
          const p = mesh.cellPolygons[k];
          if (held[p] === this.#stamp || (part >= 0 && mesh.component[p] !== part)) continue;
          this.#closestOn(p);
          if (!(this.#closest[3] <= (on ? mesh.same * mesh.same : ON * ON))) continue;
          held[p] = this.#stamp;
          this.#holders[count++] = p;
        }
      }
    }
    return count;
  }

  /** #closest = the point of polygon p closest to #point in XZ, with the polygon's height there, and the squared distance. */
  #closestOn(p: number): void {
    const mesh = this.#mesh, pos = mesh.positions, verts = mesh.vertex, q = this.#point, out = this.#closest;
    const from = mesh.polygonStart[p], to = mesh.polygonStart[p + 1];
    const x = q[0], z = q[2];
    let inside = true;
    out[3] = Infinity;
    for (let k = from; k < to; k++) {
      const a = verts[k] * 3, b = verts[mesh.next[k]] * 3;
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
}
