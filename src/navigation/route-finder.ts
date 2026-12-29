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
// Links and costs add nodes of a second sort, points (nav-points.ts): a path may stop at a link's start, goes to its
// end at the link's cost and looks all round from there. With area weights it may also bend on a border between areas,
// at its vertices and at the points along it, it looks all round from every node, and the length of each straight
// piece is weighed by the floor it crosses. That gives the cheapest path among those that bend at these nodes.
// Weights and link costs are never below the distance, so the straight line to the goal stays a lower bound.
//
// Deterministic: + − × ÷ and Math.sqrt only, and every tie goes to the lower index. find() allocates nothing and
// returns the same Route object, rewritten.

import { fail } from '../core/assert.ts';
import { NavMeshArrays, REACH, TAUT, type NavMesh } from './nav-mesh.ts';

/** Sine of the angle under which two directions count as one. */
const EPS = 1e-10;
/** A point further than this from a polygon, in any direction, is not on it, m. */
const ON = 1e-6;
/** How far a route's end moves into its polygon when it lies where floor on both sides of a closed door meets, m. */
const PULL = 1e-3;

/** How one search weighs the floor and the links, so that walkers choose their ways differently. @experimental */
export interface RouteCosts {
  /**
   * By area number, what a metre of walking there costs, 1 or more. An area past the end costs 1. A cost below 1 is
   * refused: the search's estimate of the way left is the straight distance.
   */
  readonly areas?: ArrayLike<number>;
  /**
   * By link kind, what the link's cost is multiplied by, 1 or more. `Infinity` keeps this walker off such links. A
   * `Map`, since reading fractions from an object by name can allocate.
   */
  readonly links?: ReadonlyMap<string, number>;
}

/** The answer of {@link RouteFinder.find}. @experimental */
export interface Route {
  /** 'unreachable': closed doors or the mesh's shape cut the goal off, and the route ends at the reachable point closest to it. */
  status: 'found' | 'unreachable';
  /** x, y, z of the waypoints, the start first: the turns, and where the floor changes slope. `count` of them are the route. */
  waypoints: Float64Array;
  count: number;
  /** The portals the route crosses, in order: `portalCount` of them. */
  portals: Int32Array;
  portalCount: number;
  /**
   * Per waypoint, the link to take from it to the next one, as a place in {@link NavMesh.links}, or −1 to walk. A
   * longer route than any before may replace this array and `waypoints` and `portals` with larger ones.
   */
  links: Int32Array;
  /** Length of the waypoint path, links as straight lines, m. */
  length: number;
  /** What the search minimised: metres over XZ weighed by area, plus the weighed link costs. */
  cost: number;
  /** How far the start and the goal were from the point used for them, m: above 0 for a point off the mesh. */
  startMoved: number;
  goalMoved: number;
  /** Polygons the search looked through, repeats included: what the query cost. */
  searched: number;
}

function grown<T extends Int32Array | Float64Array>(from: T, to: T): T {
  to.set(from);
  return to;
}

/** Finds routes on one mesh, for agents whose radius the mesh was prepared for. @experimental */
export class RouteFinder {
  readonly mesh: NavMesh;
  readonly route: Route;
  /** Bytes of the finder's arrays as made, the route included. */
  readonly bytes: number;
  readonly #mesh: NavMeshArrays;
  // A* by node: the turning nodes, the goal, then the points. A stamp equal to the search's generation replaces clearing.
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
  /** The least a way past the bound can cost: the next bound is at least that. */
  readonly #least = new Float64Array(1);
  readonly #point = new Float64Array(3);
  readonly #closest = new Float64Array(4);
  readonly #from = new Float64Array(3);
  readonly #from2 = new Float64Array(2);
  readonly #length = new Float64Array(1);
  readonly #query2 = new Float64Array(2);
  #cut = false;
  /** Per link, its weight in this query (Infinity: not taken); per connected part, the query that can reach it. */
  readonly #linkWeight: Float64Array;
  readonly #reach: Int32Array;
  /** For the flood over links: per part its first link out, per link the next of the same part, and the parts to do. */
  readonly #firstOut: Int32Array;
  readonly #nextOut: Int32Array;
  readonly #toSpread: Int32Array;
  #areaCosts: ArrayLike<number> | null = null;
  /** Whether this query's area weights can bend a route. */
  #weighted = false;
  /** While tracing, the polygon in which the target was seen. */
  #found = -1;
  /** The node searched for by a trace (the goal's number for the goal), or −1 while searching. */
  #target = -1;
  /** Whether the trace takes every cone in the bound, as the search did, in place of those that point at the target. */
  #wide = false;
  #apexNode = -1;
  #depth = -1;

  constructor(mesh: NavMesh) {
    if (!(mesh instanceof NavMeshArrays)) fail('route finder: the mesh must come from createNavMesh');
    this.mesh = this.#mesh = mesh;
    const nodes = mesh.maxNodes + 1 + mesh.points.count, P = mesh.polygonCount;
    this.#linkWeight = new Float64Array(mesh.links.length);
    this.#reach = new Int32Array(P);
    this.#firstOut = new Int32Array(P);
    this.#nextOut = new Int32Array(mesh.links.length);
    this.#toSpread = new Int32Array(P);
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
      portals: new Int32Array(mesh.portalCount), portalCount: 0, links: new Int32Array(nodes + 1 + mesh.creaseCount), length: 0,
      cost: 0, startMoved: 0, goalMoved: 0, searched: 0,
    };
    let bytes = 0;
    for (const a of [this.#g, this.#f, this.#parent, this.#seen, this.#done, this.#heap, this.#place, this.#holders, this.#held,
      this.#atGoal, this.#atStart,
      this.#stack, this.#trail, this.#chain, this.#linkWeight, this.#reach, this.#firstOut, this.#nextOut, this.#toSpread, this.route.waypoints, this.route.portals,
      this.route.links]) bytes += a.byteLength;
    this.bytes = bytes;
  }

  /**
   * The shortest route from `start` to `goal` (x, y, z each, on or near the floor; the height picks among floors).
   * `costs` weighs areas and link kinds for this query only. The returned object is reused by the next call.
   *
   * A route never ends where floor on the two sides of a closed door meets, or two parts of the floor touch at a
   * point: its end lies 1 mm inside the side it arrives on, so that a query from there starts on that side. A start
   * given on such a line or point is taken to be on the side of the polygon listed first.
   */
  find(start: ArrayLike<number>, goal: ArrayLike<number>, costs?: RouteCosts): Route {
    const route = this.route, mesh = this.#mesh, point = this.#point, closest = this.#closest, from = this.#from, to = this.#goal;
    for (let k = 0; k < 3; k++) {
      from[k] = start[k]; to[k] = goal[k];
      if (!(Math.abs(from[k]) <= REACH && Math.abs(to[k]) <= REACH)) fail(`route finder: start and goal must be three numbers within ${REACH} m`);
    }
    this.#weigh(costs);
    route.status = 'found';
    route.cost = 0;
    route.searched = 0;
    route.portalCount = 0;
    point.set(from);
    const startPolygon = this.#nearest(-1);
    this.#measure(from, closest);
    route.startMoved = this.#length[0];
    if (++this.#query === 0x7fffffff) { this.#atGoal.fill(0); this.#reach.fill(0); this.#query = 1; }
    this.#spread(mesh.component[startPolygon]);
    for (let k = 0; k < 3; k++) from[k] = closest[k];
    this.#asked.set(to);
    point.set(to);
    let goalPolygon = this.#nearest(-1);
    if (this.#reach[mesh.component[goalPolygon]] !== this.#query) {
      const off = Math.sqrt(closest[3]);
      goalPolygon = this.#nearest(-2);
      // A goal on a closed door's line belongs to both sides, and the start's side reaches it.
      if (!(Math.sqrt(closest[3]) <= off + ON)) route.status = 'unreachable';
    }
    this.#measure(to, closest);
    route.goalMoved = this.#length[0];
    for (let k = 0; k < 3; k++) to[k] = closest[k];

    this.#starts = 0;
    this.#holding(to, goalPolygon, false);
    this.#holding(from, startPolygon, true);
    for (let k = 0; k < 3; k++) route.waypoints[k] = from[k];
    route.count = 1;
    route.links[0] = -1;
    route.length = 0;
    if (!this.#search()) {
      route.status = 'unreachable';
      return route;
    }
    route.cost = this.#g[mesh.maxNodes];
    this.#rebuild();
    return route;
  }

  /** Reads and checks this query's weights. */
  #weigh(costs: RouteCosts | undefined): void {
    const mesh = this.#mesh, areas = costs?.areas, links = costs?.links, weights = this.#linkWeight;
    let weighted = false;
    if (areas !== undefined) {
      for (let i = 0; i < areas.length; i++) {
        const w = areas[i];
        if (!(w >= 1 && w < Infinity)) fail(`route finder: the cost of area ${i} must be 1 or more, not ${w}`);
        if (w !== 1) weighted = true;
      }
    }
    // Where no two neighbours differ in area, weights count in the cost but cannot bend a route.
    this.#weighted = weighted && mesh.mixed;
    this.#areaCosts = weighted ? areas! : null;
    for (let l = 0; l < weights.length; l++) {
      const kind = mesh.links[l].kind, w = links?.get(kind) ?? 1;
      if (!(w >= 1)) fail(`route finder: the cost of "${kind}" links must be 1 or more, not ${w}`);
      weights[l] = w;
    }
  }

  /** Stamps the connected parts that a walker from `part` can get to, over the links it takes. */
  #spread(part: number): void {
    const mesh = this.#mesh, side = mesh.points.endSide, component = mesh.component, reach = this.#reach, query = this.#query;
    reach[part] = query;
    const first = this.#firstOut, next = this.#nextOut, todo = this.#toSpread, links = mesh.links.length;
    if (links === 0) return;
    // The links by the part they leave, built again for each flood: the parts change with the doors. Read once per part,
    // the whole list would take the square of its length when its links are listed against their way.
    first[part] = -1;
    for (let l = 0; l < links * 2; l++) first[component[side[l]]] = -1;
    for (let l = 0; l < links; l++) {
      if (this.#linkWeight[l] === Infinity) continue;
      const from = component[side[l * 2]];
      next[l] = first[from];
      first[from] = l;
    }
    todo[0] = part;
    for (let i = 0, n = 1; i < n; i++) {
      for (let l = first[todo[i]]; l >= 0; l = next[l]) {
        const to = component[side[l * 2 + 1]];
        if (reach[to] === query) continue;
        reach[to] = query;
        todo[n++] = to;
      }
    }
  }

  /** A* from the start to the goal within a growing bound; false when the goal cannot be seen at all. */
  #search(): boolean {
    const mesh = this.#mesh, goal = mesh.maxNodes, from = this.#from, to = this.#goal;
    const dx = to[0] - from[0], dz = to[2] - from[2];
    this.#target = -1;
    for (this.#bound[0] = Math.sqrt(dx * dx + dz * dz) * 1.25 + 2 * mesh.cellSize; ; this.#bound[0] = Math.max(2 * this.#bound[0], this.#least[0])) {
      this.#least[0] = Infinity;
      if (++this.#generation === 0x7fffffff) { this.#seen.fill(0); this.#done.fill(0); this.#generation = 1; }
      this.#heapSize = 0;
      this.#cut = false;
      this.#look(-1);
      while (this.#heapSize > 0) {
        const node = this.#pop();
        if (node === goal) return true;
        this.#done[node] = this.#generation;
        const link = this.#linkFrom(node);
        if (link >= 0) this.#take(node, link);
        else this.#look(node);
      }
      if (!this.#cut) return false;
    }
  }

  /** The link whose start is this node, or −1. */
  #linkFrom(node: number): number {
    const mesh = this.#mesh, i = node - mesh.maxNodes - 1 - mesh.points.borders;
    return i >= 0 && (i & 1) === 0 ? i >> 1 : -1;
  }

  /** Offers the far end of a link from its start. */
  #take(node: number, link: number): void {
    const mesh = this.#mesh, at = (mesh.points.borders + link * 2 + 1) * 3, apex = this.#apex, v = this.#v;
    apex[2] = this.#g[node];
    this.#apexNode = node;
    this.#from2[0] = mesh.points.positions[at]; this.#from2[1] = mesh.points.positions[at + 2];
    v[12] = this.#from2[0]; v[13] = this.#from2[1];
    this.#length[0] = mesh.links[link].cost * this.#linkWeight[link];
    this.#relax(node + 1);
  }

  /**
   * Looks from the start (−1), from a turning node or from a point into the mesh. While searching it offers every node and the goal
   * it sees; while tracing it follows the one direction of the target and keeps the portals crossed.
   */
  #look(node: number): void {
    const mesh = this.#mesh, apex = this.#apex;
    this.#apexNode = node;
    if (node < 0) {
      apex[0] = this.#from[0]; apex[1] = this.#from[2]; apex[2] = 0;
      for (let i = 0; i < this.#starts && this.#depth < 0; i++) this.#seed(this.#atStart[i], false);
    } else if (node < mesh.maxNodes) {
      const at = mesh.nodeVertex[node] * 3;
      apex[0] = mesh.positions[at]; apex[1] = mesh.positions[at + 2];
      apex[2] = this.#g[node];
      // Over floor of one cost a path bends only round a wall. A weighted one may turn any way, towards cheaper floor.
      if (this.#target >= 0 || this.#weighted) this.#fan(node, false);
      else this.#turn(node);
    } else {
      const points = mesh.points, i = node - mesh.maxNodes - 1;
      apex[0] = points.positions[i * 3]; apex[1] = points.positions[i * 3 + 2];
      apex[2] = this.#g[node];
      if (i < points.borders) {
        const c = points.borderCorner[i];
        this.#seed(mesh.polygon[c], false);
        if (this.#depth < 0) this.#seed(mesh.polygon[mesh.twin[c]], false);
      } else {
        const end = i - points.borders;
        for (let h = points.endStart[end]; h < points.endStart[end + 1] && this.#depth < 0; h++) {
          if (points.endActive[h] !== 0) this.#seed(points.endPolygons[h], false);
        }
      }
    }
    this.#walk();
  }

  /** The directions that stay taut after turning at `node`: between straight on and the wall the path bends around. */
  #turn(node: number): void {
    const mesh = this.#mesh, pos = mesh.positions, v = this.#v, apex = this.#apex;
    const parent = this.#parent[node], a = mesh.nodeFrom[node] * 3, b = mesh.nodeTo[node] * 3;
    this.#place2(parent);
    const bx = this.#from2[0] - apex[0], bz = this.#from2[1] - apex[1];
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
      // At a wall, or all the way round.
      if (!mesh.open(mesh.previous[c]) || mesh.twin[mesh.previous[c]] === mesh.nodeCorner[node]) break;
    }
  }

  /** #from2 = x, z of a node, or of the start for −1. */
  #place2(node: number): void {
    const mesh = this.#mesh, out = this.#from2;
    if (node < 0) { out[0] = this.#from[0]; out[1] = this.#from[2]; return; }
    const positions = node < mesh.maxNodes ? mesh.positions : mesh.points.positions;
    const at = (node < mesh.maxNodes ? mesh.nodeVertex[node] : node - mesh.maxNodes - 1) * 3;
    out[0] = positions[at]; out[1] = positions[at + 2];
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
      if (!this.#wide && !this.#within(0, 2, 12)) return;
    } else {
      const a = mesh.vertex[k], b = mesh.vertex[mesh.next[k]], apex = this.#apex;
      // Any path on has to pass the edge: to it from the apex, then from it to the goal.
      this.#length[0] = apex[2];
      this.#query2[0] = apex[0]; this.#query2[1] = apex[1];
      this.#toEdge(a, b);
      this.#query2[0] = this.#goal[0]; this.#query2[1] = this.#goal[2];
      this.#toEdge(a, b);
      const least = this.#length[0];
      if (least > this.#bound[0]) { this.#cut = true; if (least < this.#least[0]) this.#least[0] = least; return; }
      // Both distances are under what the way costs: no weight or link is cheaper than the line.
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
    else {
      this.#place2(this.#target);
      v[12] = this.#from2[0] - this.#apex[0]; v[13] = this.#from2[1] - this.#apex[1];
    }
  }

  /**
   * What polygon p shows in the cone: its turning nodes (but for those on the edge `back`, shown by the polygon
   * before), its points and the goal. A polygon that holds the apex shows everything, or what is in the wedge.
   * `depth` portals of the trail lead from the apex to it.
   */
  #see(p: number, back: number, narrowed: boolean, depth: number): void {
    const mesh = this.#mesh, pos = mesh.positions, v = this.#v, apex = this.#apex, goal = mesh.maxNodes;
    const r = back < 0 ? 4 : 0, l = r + 2, target = this.#target, weighted = this.#weighted;
    this.route.searched++;
    for (let k = mesh.polygonStart[p]; k < mesh.polygonStart[p + 1]; k++) {
      const node = mesh.cornerNode[k];
      if (node < 0 || node === this.#apexNode || (back >= 0 && (k === back || k === mesh.next[back]))) continue;
      if (!weighted && (mesh.nodeKind[node] & TAUT) === 0) continue;
      if (target >= 0 && node !== target) continue;
      const at = mesh.nodeVertex[node] * 3;
      v[12] = pos[at] - apex[0]; v[13] = pos[at + 2] - apex[1];
      if (narrowed && !this.#within(r, l, 12)) continue;
      if (target >= 0) { this.#depth = depth; this.#found = p; }
      else this.#offer(node, p, depth);
    }
    if (mesh.points.count > 0) this.#seePoints(p, narrowed ? r : -1, depth);
    if (this.#depth >= 0 || this.#atGoal[p] !== this.#query || (target >= 0 && target !== goal)) return;
    v[12] = this.#goal[0] - apex[0]; v[13] = this.#goal[2] - apex[1];
    if (narrowed && !this.#within(r, l, 12)) return;
    if (target >= 0) { this.#depth = depth; this.#found = p; }
    else this.#offer(goal, p, depth);
  }

  /** The points of polygon p: those along its area borders when weights can bend a route, and the link starts. */
  #seePoints(p: number, r: number, depth: number): void {
    const mesh = this.#mesh, points = mesh.points, first = mesh.maxNodes + 1;
    if (this.#weighted) {
      for (let k = mesh.polygonStart[p]; k < mesh.polygonStart[p + 1]; k++) {
        const e = mesh.portal[k];
        if (e < 0 || mesh.closed[e] !== 0) continue;
        for (let i = points.portalStart[e]; i < points.portalStart[e + 1]; i++) this.#seePoint(first + i, i, p, r, depth);
      }
    }
    for (let h = points.firstStart[p]; h >= 0; h = points.nextStart[h]) {
      const end = points.entryEnd[h];
      if (this.#linkWeight[end >> 1] !== Infinity) this.#seePoint(first + points.borders + end, points.borders + end, p, r, depth);
    }
  }

  #seePoint(node: number, point: number, p: number, r: number, depth: number): void {
    const at = point * 3, positions = this.#mesh.points.positions, v = this.#v;
    if (node === this.#apexNode || (this.#target >= 0 && node !== this.#target)) return;
    v[12] = positions[at] - this.#apex[0]; v[13] = positions[at + 2] - this.#apex[1];
    if (r >= 0 && !this.#within(r, r + 2, 12)) return;
    if (this.#target >= 0) { this.#depth = depth; this.#found = p; }
    else this.#offer(node, p, depth);
  }

  /**
   * A node or the goal is seen from the apex, v[12], v[13] away in polygon p: offers the straight way to it, weighed
   * by the floor it crosses. The direction is passed in the array, since a fraction passed to a call can be boxed.
   */
  #offer(node: number, p: number, depth: number): void {
    const apex = this.#apex, v = this.#v;
    if (this.#done[node] === this.#generation) return;
    const dx = v[12], dz = v[13];
    let length = Math.sqrt(dx * dx + dz * dz);
    const costs = this.#areaCosts;
    if (costs !== null) {
      // The line leaves each polygon of the trail where it crosses the portal into the next one.
      const mesh = this.#mesh, pos = mesh.positions, areas = mesh.areas, trail = this.#trail;
      let t = 0, sum = 0;
      for (let i = 0; i < depth; i++) {
        const c = trail[i], a = mesh.vertex[c] * 3, b = mesh.vertex[mesh.next[c]] * 3;
        const ex = pos[b] - pos[a], ez = pos[b + 2] - pos[a + 2], across = dx * ez - dz * ex;
        let at = across === 0 ? t : ((pos[a] - apex[0]) * ez - (pos[a + 2] - apex[1]) * ex) / across;
        at = at < t ? t : at > 1 ? 1 : at;
        const area = areas[mesh.polygon[c]];
        sum += (at - t) * (area < costs.length ? costs[area] : 1);
        t = at;
      }
      const area = areas[p];
      sum += (1 - t) * (area < costs.length ? costs[area] : 1);
      length *= sum;
    }
    this.#from2[0] = apex[0] + dx; this.#from2[1] = apex[1] + dz;
    v[12] = this.#from2[0]; v[13] = this.#from2[1];
    this.#length[0] = length;
    this.#relax(node);
  }

  /** Keeps the way to a node at v[12], v[13] that costs #length[0] from the apex node, if it is the cheapest so far. */
  #relax(node: number): void {
    const generation = this.#generation, goal = this.#goal;
    if (this.#done[node] === generation) return;
    const g = this.#apex[2] + this.#length[0];
    const hx = goal[0] - this.#v[12], hz = goal[2] - this.#v[13], f = g + Math.sqrt(hx * hx + hz * hz);
    // The rounding of two sums must not push a straight line over the bound.
    if (f > this.#bound[0] * (1 + EPS)) { this.#cut = true; if (f < this.#least[0]) this.#least[0] = f; return; }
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
    const mesh = this.#mesh, pos = mesh.positions, chain = this.#chain, goal = mesh.maxNodes, points = mesh.points;
    let n = 0;
    for (let node = goal; node >= 0; node = this.#parent[node]) chain[n++] = node;
    let at = -1, arrived = -1;
    for (let i = n - 1; i >= 0; i--) {
      const node = chain[i], link = at < 0 ? -1 : this.#linkFrom(at);
      if (link >= 0) {
        // Not walked: the route names the link at its start and goes to its end, even straight up.
        const end = points.borders + link * 2 + 1;
        for (let j = 0; j < 3; j++) this.#point[j] = points.positions[end * 3 + j];
        this.route.links[this.route.count - 1] = link;
        this.#waypoint(this.#point, true);
        at = node;
        arrived = points.endSide[link * 2 + 1];
        continue;
      }
      this.#target = node;
      this.#depth = -1;
      this.#look(at);
      if (this.#depth < 0) {
        // Seen by the search within the rounding of several cones, and outside one of them on the straight line.
        this.#wide = true;
        this.#look(at);
        this.#wide = false;
      }
      const depth = this.#depth;
      if (node === goal) this.#point.set(this.#goal);
      else {
        const from = node < goal ? pos : points.positions, v = (node < goal ? mesh.nodeVertex[node] : node - goal - 1) * 3;
        this.#point[0] = from[v]; this.#point[1] = from[v + 1]; this.#point[2] = from[v + 2];
      }
      const px = this.#apex[0], pz = this.#apex[1], dx = this.#point[0] - px, dz = this.#point[2] - pz;
      // The turn itself goes round a vertex, from the polygon the last leg came in by to the one this leg leaves by.
      if (at >= 0 && depth >= 0 && arrived >= 0) this.#turned(at, arrived, depth > 0 ? mesh.polygon[this.#trail[0]] : this.#found);
      for (let k = 0; k < depth; k++) {
        const c = this.#trail[k], e = mesh.portal[c];
        this.#cross(e);
        if (mesh.crease[e] === 0) continue;
        const a = mesh.vertex[c] * 3, b = mesh.vertex[mesh.next[c]] * 3;
        const sa = dx * (pos[a + 2] - pz) - dz * (pos[a] - px), sb = dx * (pos[b + 2] - pz) - dz * (pos[b] - px);
        let t = sa === sb ? 0 : sa / (sa - sb);
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        for (let j = 0; j < 3; j++) this.#closest[j] = pos[a + j] + (pos[b + j] - pos[a + j]) * t;
        this.#waypoint(this.#closest, false);
      }
      this.#waypoint(this.#point, false);
      at = node;
      arrived = depth < 0 ? -1 : this.#found;
    }
    this.#depth = -1;
    if (this.route.count > 1 && arrived >= 0 && this.#split(arrived)) this.#pull(arrived);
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
    mesh.closestOn(p, this.#point, this.#closest);
    const last = route.count * 3 - 3, before = last - 3;
    let ex = out[last] - out[before], ey = out[last + 1] - out[before + 1], ez = out[last + 2] - out[before + 2];
    route.length -= Math.sqrt(ex * ex + ey * ey + ez * ez);
    for (let k = 0; k < 3; k++) to[k] = out[last + k] = this.#closest[k];
    ex = out[last] - out[before]; ey = out[last + 1] - out[before + 1]; ez = out[last + 2] - out[before + 2];
    route.length += Math.sqrt(ex * ex + ey * ey + ez * ez);
    this.#measure(this.#asked, to);
    route.goalMoved = this.#length[0];
  }

  /** The portals crossed in turning at a node, from polygon `a` to polygon `b`. */
  #turned(node: number, a: number, b: number): void {
    const mesh = this.#mesh, i = node - mesh.maxNodes - 1;
    if (i < 0) { this.#around(node, a, b); return; }
    // A border point lies on one edge. A link's end is left from the side it was reached on.
    if (i < mesh.points.borders && a !== b) this.#cross(mesh.portal[mesh.points.borderCorner[i]]);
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
      if (!mesh.open(mesh.previous[c]) || mesh.twin[mesh.previous[c]] === mesh.nodeCorner[node]) break;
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
    if (route.portalCount === route.portals.length) route.portals = grown(route.portals, new Int32Array(2 * route.portals.length + 8));
    route.portals[route.portalCount++] = portal;
  }

  #waypoint(p: Float64Array, always: boolean): void {
    const route = this.route, last = route.count * 3 - 3;
    // Only weights and links can make a route longer than the arrays: it may then cross the same floor twice.
    if (last + 6 > route.waypoints.length) {
      route.waypoints = grown(route.waypoints, new Float64Array(2 * route.waypoints.length));
      route.links = grown(route.links, new Int32Array(2 * route.links.length));
    }
    const out = route.waypoints;
    const dx = p[0] - out[last], dy = p[1] - out[last + 1], dz = p[2] - out[last + 2];
    const step = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!always && step <= 1e-9) return;
    out[last + 3] = p[0]; out[last + 4] = p[1]; out[last + 5] = p[2];
    route.links[route.count] = -1;
    route.count++;
    route.length += step;
  }

  /** #length[0] = the distance between two points. A returned fraction would be boxed where the call is not inlined. */
  #measure(a: Float64Array, b: Float64Array): void {
    const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2];
    this.#length[0] = Math.sqrt(x * x + y * y + z * z);
  }

  /**
   * The polygon nearest to #point (of any for −1, of those this query reaches for −2), and in #closest the point to use. The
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
            if (p === polygon || (part === -2 && this.#reach[mesh.component[p]] !== this.#query)) continue;
            mesh.closestOn(p, this.#point, this.#closest);
            // On the mesh counts as on it: rounding must not decide which side of a shared edge a point is on.
            const d = closest[3] <= mesh.same * mesh.same ? 0 : closest[3];
            if (d < best || (d === best && p < polygon)) { best = d; polygon = p; }
          }
        }
      }
    }
    mesh.closestOn(polygon, point, closest);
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
          mesh.closestOn(p, this.#point, this.#closest);
          if (!(this.#closest[3] <= (on ? mesh.same * mesh.same : ON * ON))) continue;
          held[p] = this.#stamp;
          this.#holders[count++] = p;
        }
      }
    }
    return count;
  }
}
