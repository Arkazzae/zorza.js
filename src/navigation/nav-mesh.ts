// A prepared navigation mesh: convex polygons on the ground plane (XZ, y up) that share whole edges. Loading checks
// the data and builds what the route finder reads: a shared edge is a portal and any other edge a wall; around each
// wall vertex, the sectors of floor a shortest route can turn in; which polygons are connected; and a grid for
// finding the polygon under a point. The mesh is data: nothing here generates it from geometry, and nothing moves its
// walls in by an agent's radius.

import { fail } from '../core/assert.ts';

/** Vertex coordinates lie within this distance of the origin, m: products of differences stay finite and exact enough. */
export const REACH = 1e6;
const MAX_POLYGONS = 1 << 20, MAX_CORNERS = 1 << 22;
/**
 * A vertex this far inside the line through its neighbours still counts as on it, m: coordinates written with six
 * decimals, as OBJ files have them, leave a vertex on a slanted side up to 1.5 µm off it.
 */
const FLAT = 2e-6;

/**
 * The JSON form of a navigation mesh. Lengths in metres. The mesh must already be prepared for the radius of the
 * agents that walk it: its walls stand at least that far inside the real ones, since routes run along them.
 * @experimental
 */
export interface NavMeshData {
  /** x, y, z of each vertex, y up. */
  readonly vertices: ArrayLike<number>;
  /**
   * The vertex indices of each polygon, convex in XZ, three or more, in either winding. Neighbours share an edge. A
   * vertex on a side may stand up to 2 µm inside it, which takes coordinates rounded to six decimals.
   */
  readonly polygons: ArrayLike<ArrayLike<number>>;
  /**
   * Named sets of shared edges, each edge as its two vertex indices, that close and open together. An edge belongs to
   * one door at most.
   */
  readonly doors?: Readonly<Record<string, ArrayLike<ArrayLike<number>>>>;
}

/** A loaded mesh, made by {@link createNavMesh}. Finders on it see its doors. @experimental */
export interface NavMesh {
  readonly polygonCount: number;
  /** Edges shared by two polygons. */
  readonly portalCount: number;
  /** Bytes of the mesh's arrays. */
  readonly bytes: number;
  /** Goes up each time a door changes state. */
  readonly revision: number;
  /** Closes or opens every edge of a door. Allocation-free; it takes time in proportion to the mesh. */
  setDoorClosed(name: string, closed: boolean): void;
}

/** The arrays behind a {@link NavMesh}. A corner is one vertex of one polygon, and also the edge from it to the next. */
export class NavMeshArrays implements NavMesh {
  readonly polygonCount: number;
  portalCount = 0;
  bytes = 0;
  revision = 0;
  /** x, y, z per vertex. */
  readonly positions: Float64Array;
  /** Polygon p has the corners polygonStart[p] … polygonStart[p + 1], wound so that the XZ cross product of two successive edges is positive. */
  readonly polygonStart: Int32Array;
  /** Per corner: its vertex, the corners after and before it, its polygon. */
  readonly vertex: Int32Array;
  readonly next: Int32Array;
  readonly previous: Int32Array;
  readonly polygon: Int32Array;
  /** Per corner: the same edge in the neighbouring polygon, and the edge's portal; −1 for a wall. */
  readonly twin: Int32Array;
  readonly portal: Int32Array;
  /**
   * A point this near a polygon lies on it beyond rounding, m. It grows with the longest edge, so that a point too far
   * from a shared edge for this is far enough to see through it.
   */
  same = 1e-9;
  /** Per portal: 1 while closed; 1 where the floor changes slope across it. */
  closed!: Uint8Array;
  crease!: Uint8Array;
  creaseCount = 0;
  /**
   * The turning nodes: a node is a sector of floor of more than 180° around a vertex, between two walls (or closed
   * portals). Per corner: its node or −1. Per node: the vertex, the far ends of the two walls (the sector runs from
   * the first to the second in the positive sense) and one corner of the sector. Rebuilt when a door changes.
   */
  readonly cornerNode: Int32Array;
  nodeVertex!: Int32Array;
  nodeFrom!: Int32Array;
  nodeTo!: Int32Array;
  nodeCorner!: Int32Array;
  /** The most turning nodes that closing doors can give. */
  maxNodes = 0;
  /** Per polygon: the same number for polygons that open portals connect. */
  readonly component: Int32Array;
  readonly #fill: Int32Array;
  readonly #doors = new Map<string, Int32Array>();
  /** A grid over XZ: cell i holds the polygons cellPolygons[cellStart[i] … cellStart[i + 1]] whose box meets it. */
  cellSize = 0;
  originX = 0;
  originZ = 0;
  columns = 0;
  rows = 0;
  cellStart!: Int32Array;
  cellPolygons!: Int32Array;

  constructor(data: NavMeshData) {
    if (data === null || typeof data !== 'object' || !data.vertices || !data.polygons) fail('navmesh: expected { vertices, polygons }');
    const count = data.vertices.length;
    if (!(count >= 9 && count % 3 === 0 && count <= MAX_CORNERS * 3)) fail('navmesh: vertices must hold x, y, z of three or more vertices');
    const positions = this.positions = Float64Array.from(data.vertices);
    for (let i = 0; i < count; i++) if (!(Math.abs(positions[i]) <= REACH)) fail(`navmesh: vertices[${i}] is not a number within ${REACH} m`);
    const vertexCount = count / 3, polygonCount = this.polygonCount = data.polygons.length;
    if (!(polygonCount >= 1 && polygonCount <= MAX_POLYGONS)) fail(`navmesh: no polygons, or more than ${MAX_POLYGONS}`);
    const start = this.polygonStart = new Int32Array(polygonCount + 1);
    for (let p = 0; p < polygonCount; p++) {
      const n = data.polygons[p]?.length;
      if (!(n >= 3 && start[p] + n <= MAX_CORNERS)) fail(`navmesh: polygon ${p} needs three or more vertex indices, ${MAX_CORNERS} in all`);
      start[p + 1] = start[p] + n;
    }
    const corners = start[polygonCount];
    const vertex = this.vertex = new Int32Array(corners), next = this.next = new Int32Array(corners), previous = this.previous = new Int32Array(corners);
    const polygon = this.polygon = new Int32Array(corners), twin = this.twin = new Int32Array(corners).fill(-1);
    const portal = this.portal = new Int32Array(corners).fill(-1);
    this.cornerNode = new Int32Array(corners);
    this.component = new Int32Array(polygonCount);
    this.#fill = new Int32Array(polygonCount);
    const seen = new Set<number>();
    for (let p = 0; p < polygonCount; p++) {
      const poly = data.polygons[p], o = start[p], n = start[p + 1] - o;
      seen.clear();
      for (let i = 0; i < n; i++) {
        const v = poly[i];
        if (!(Number.isInteger(v) && v >= 0 && v < vertexCount)) fail(`navmesh: polygon ${p} names vertex ${v}, outside 0 to ${vertexCount - 1}`);
        if (seen.has(v)) fail(`navmesh: polygon ${p} names vertex ${v} twice`);
        seen.add(v);
        vertex[o + i] = v;
      }
      for (let i = 0; i < n; i++) {
        const a = vertex[o + i] * 3, b = vertex[o + (i + 1) % n] * 3;
        const ux = positions[b] - positions[a], uz = positions[b + 2] - positions[a + 2];
        if (ux === 0 && uz === 0) fail(`navmesh: polygon ${p} has an edge of no length in XZ`);
        this.same = Math.max(this.same, 2e-10 * Math.sqrt(ux * ux + uz * uz));
      }
      const ring = this.#outline(o, n), m = ring.length;
      let positive = 0, negative = 0, turns = 0, spikes = 0;
      for (let i = 0; i < m; i++) {
        const a = ring[i] * 3, b = ring[(i + 1) % m] * 3, c = ring[(i + 2) % m] * 3;
        const ux = positions[b] - positions[a], uz = positions[b + 2] - positions[a + 2];
        const wx = positions[c] - positions[b], wz = positions[c + 2] - positions[b + 2];
        const cross = ux * wz - uz * wx;
        if (cross > 0) positive++;
        else if (cross < 0) negative++;
        else if (ux * wx + uz * wz < 0) spikes++;
        // Edge directions of a simple convex polygon make one turn, so they enter the upper half plane once.
        if ((uz < 0 || (uz === 0 && ux < 0)) && (wz > 0 || (wz === 0 && wx > 0))) turns++;
      }
      if ((positive > 0 && negative > 0) || positive + negative === 0 || spikes > 0 || turns !== 1) fail(`navmesh: polygon ${p} is not convex in XZ`);
      if (negative > 0) vertex.subarray(o, o + n).reverse();
      for (let i = 0; i < n; i++) {
        next[o + i] = o + (i + 1) % n;
        previous[o + i] = o + (i + n - 1) % n;
        polygon[o + i] = p;
      }
    }
    // Shared edges. The key is the unordered vertex pair.
    const edges = new Map<number, number>();
    for (let c = 0; c < corners; c++) {
      const a = vertex[c], b = vertex[next[c]];
      const key = Math.min(a, b) * vertexCount + Math.max(a, b);
      const first = edges.get(key);
      if (first === undefined) { edges.set(key, c); continue; }
      if (twin[first] !== -1) fail(`navmesh: the edge ${a}-${b} belongs to more than two polygons (polygon ${polygon[c]})`);
      if (vertex[first] !== b) fail(`navmesh: polygons ${polygon[first]} and ${polygon[c]} lie on the same side of the edge ${a}-${b}`);
      twin[first] = c; twin[c] = first;
      portal[first] = portal[c] = this.portalCount++;
    }
    this.closed = new Uint8Array(this.portalCount);
    const inDoor = new Map<number, string>();
    for (const [name, list] of Object.entries(data.doors ?? {})) {
      if (!(list?.length >= 1 && list.length <= corners)) fail(`navmesh: door "${name}" has no edges`);
      const portals = new Int32Array(list.length);
      for (let i = 0; i < list.length; i++) {
        const a = list[i]?.[0], b = list[i]?.[1];
        const corner = edges.get(Math.min(a, b) * vertexCount + Math.max(a, b));
        const e = corner === undefined ? -1 : portal[corner];
        if (e < 0) fail(`navmesh: door "${name}" edge ${i} is not an edge shared by two polygons`);
        portals[i] = e;
        const other = inDoor.get(e);
        if (other !== undefined && other !== name) fail(`navmesh: doors "${other}" and "${name}" both name the edge ${a}-${b}`);
        inDoor.set(e, name);
      }
      this.#doors.set(name, portals);
    }
    this.maxNodes = corners - 2 * this.portalCount + 2 * inDoor.size;
    this.nodeVertex = new Int32Array(this.maxNodes);
    this.nodeFrom = new Int32Array(this.maxNodes);
    this.nodeTo = new Int32Array(this.maxNodes);
    this.nodeCorner = new Int32Array(this.maxNodes);
    this.#creases();
    this.#grid();
    this.#connect();
    for (const a of [positions, start, vertex, next, previous, polygon, twin, portal, this.closed, this.crease, this.cornerNode,
      this.nodeVertex, this.nodeFrom, this.nodeTo, this.nodeCorner, this.component, this.#fill, this.cellStart, this.cellPolygons]) this.bytes += a.byteLength;
  }

  setDoorClosed(name: string, closed: boolean): void {
    const portals = this.#doors.get(name);
    if (portals === undefined) fail(`navmesh: no door "${name}"`);
    const value = closed ? 1 : 0;
    let changed = false;
    for (let i = 0; i < portals.length; i++) {
      if (this.closed[portals[i]] !== value) { this.closed[portals[i]] = value; changed = true; }
    }
    if (!changed) return;
    this.revision++;
    this.#connect();
  }

  /**
   * The vertices of the polygon at corners o … o + n without those that make it concave by no more than FLAT: what the
   * convexity of the polygon is judged on.
   */
  #outline(o: number, n: number): number[] {
    const { positions: pos, vertex } = this, ring: number[] = [];
    const first = vertex[o] * 3;
    let area = 0;
    for (let i = 1; i + 1 < n; i++) {
      const b = vertex[o + i] * 3, c = vertex[o + i + 1] * 3;
      area += (pos[b] - pos[first]) * (pos[c + 2] - pos[first + 2]) - (pos[b + 2] - pos[first + 2]) * (pos[c] - pos[first]);
    }
    for (let i = 0; i < n; i++) {
      const a = (ring.length > 0 ? ring[ring.length - 1] : vertex[o + n - 1]) * 3, b = vertex[o + i] * 3, c = vertex[o + (i + 1) % n] * 3;
      const ux = pos[b] - pos[a], uz = pos[b + 2] - pos[a + 2], wx = pos[c] - pos[b], wz = pos[c + 2] - pos[b + 2];
      const cross = ux * wz - uz * wx;
      const flat = Math.sign(area) * cross <= 0 && ux * wx + uz * wz > 0 && Math.abs(cross) <= FLAT * Math.sqrt((ux + wx) * (ux + wx) + (uz + wz) * (uz + wz));
      if (!flat) ring.push(vertex[o + i]);
    }
    return ring;
  }

  /** Whether the edge of a corner can be crossed. */
  open(corner: number): boolean {
    return this.twin[corner] >= 0 && this.closed[this.portal[corner]] === 0;
  }

  /** The turning nodes and the connected parts, for the doors as they are. */
  #connect(): void {
    const { positions: pos, vertex, next, previous, twin, cornerNode, polygon, component, polygonStart } = this, fill = this.#fill;
    cornerNode.fill(-1);
    let nodes = 0;
    for (let first = 0; first < vertex.length; first++) {
      // A sector begins at a corner whose outgoing edge is a wall, and ends where the incoming edge is one.
      if (this.open(first)) continue;
      const v = vertex[first] * 3, to = vertex[next[first]] * 3;
      const fx = pos[to] - pos[v], fz = pos[to + 2] - pos[v + 2];
      let c = first, last = first, wide = false, steps = 0;
      for (;;) {
        last = previous[c];
        const u = vertex[last] * 3, x = pos[u] - pos[v], z = pos[u + 2] - pos[v + 2], cross = fx * z - fz * x;
        // Past 180°, or all the way round to the first wall again.
        if (cross < 0 || (cross === 0 && steps > 0 && fx * x + fz * z > 0)) wide = true;
        if (!this.open(last) || ++steps > vertex.length) break;
        c = twin[last];
      }
      if (!wide) continue;
      this.nodeVertex[nodes] = vertex[first];
      this.nodeFrom[nodes] = vertex[next[first]];
      this.nodeTo[nodes] = vertex[last];
      this.nodeCorner[nodes] = first;
      for (let k = first; ; k = twin[previous[k]]) {
        cornerNode[k] = nodes;
        if (k === c) break;
      }
      nodes++;
    }
    component.fill(-1);
    let parts = 0;
    for (let seed = 0; seed < this.polygonCount; seed++) {
      if (component[seed] >= 0) continue;
      component[seed] = parts;
      fill[0] = seed;
      for (let top = 1; top > 0;) {
        const p = fill[--top];
        for (let k = polygonStart[p]; k < polygonStart[p + 1]; k++) {
          if (!this.open(k)) continue;
          const q = polygon[twin[k]];
          if (component[q] < 0) { component[q] = parts; fill[top++] = q; }
        }
      }
      parts++;
    }
  }

  /** Marks the portals across which the second polygon leaves the plane of the first. */
  #creases(): void {
    const { positions: pos, vertex, twin, portal, polygon, polygonStart } = this;
    const crease = this.crease = new Uint8Array(this.portalCount);
    for (let c = 0; c < vertex.length; c++) {
      const d = twin[c];
      if (d < c) continue;
      const p = polygon[c], a = vertex[polygonStart[p]] * 3, b = vertex[polygonStart[p] + 1] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      // The largest of the fan's normals: a vertex nearly on the first edge would give one made of rounding.
      let nx = 0, ny = 0, nz = 0;
      for (let k = polygonStart[p] + 2; k < polygonStart[p + 1]; k++) {
        const e = vertex[k] * 3, wx = pos[e] - pos[a], wy = pos[e + 1] - pos[a + 1], wz = pos[e + 2] - pos[a + 2];
        const y = uz * wx - ux * wz;
        if (Math.abs(y) > Math.abs(ny)) { nx = uy * wz - uz * wy; ny = y; nz = ux * wy - uy * wx; }
      }
      const q = polygon[d];
      for (let k = polygonStart[q]; k < polygonStart[q + 1]; k++) {
        const e = vertex[k] * 3;
        const off = nx * (pos[e] - pos[a]) + ny * (pos[e + 1] - pos[a + 1]) + nz * (pos[e + 2] - pos[a + 2]);
        if (Math.abs(off / ny) > 1e-6) { crease[portal[c]] = 1; this.creaseCount++; break; }
      }
    }
  }

  /** Cells about as many as the polygons, made coarser until large polygons do not fill the lists. */
  #grid(): void {
    const { positions: pos, vertex, polygonStart, polygonCount: P } = this;
    const box = new Float64Array(P * 4);
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let p = 0; p < P; p++) {
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (let k = polygonStart[p]; k < polygonStart[p + 1]; k++) {
        const v = vertex[k] * 3;
        a = Math.min(a, pos[v]); c = Math.max(c, pos[v]);
        b = Math.min(b, pos[v + 2]); d = Math.max(d, pos[v + 2]);
      }
      box[p * 4] = a; box[p * 4 + 1] = b; box[p * 4 + 2] = c; box[p * 4 + 3] = d;
      x0 = Math.min(x0, a); z0 = Math.min(z0, b); x1 = Math.max(x1, c); z1 = Math.max(z1, d);
    }
    this.originX = x0;
    this.originZ = z0;
    for (let size = Math.sqrt((x1 - x0) * (z1 - z0) / P); ; size *= 2) {
      const columns = Math.floor((x1 - x0) / size) + 1, rows = Math.floor((z1 - z0) / size) + 1;
      if (!(columns * rows <= 4 * P + 16)) continue;
      let entries = 0;
      for (let p = 0; p < P && entries <= 8 * P + columns * rows; p++) {
        const b = p * 4;
        entries += (Math.floor((box[b + 2] - x0) / size) - Math.floor((box[b] - x0) / size) + 1)
          * (Math.floor((box[b + 3] - z0) / size) - Math.floor((box[b + 1] - z0) / size) + 1);
      }
      if (entries > 8 * P + columns * rows) continue;
      this.cellSize = size; this.columns = columns; this.rows = rows;
      const starts = this.cellStart = new Int32Array(columns * rows + 1), list = this.cellPolygons = new Int32Array(entries);
      // Counted, summed to each cell's end, then filled backwards so that every list is in polygon order.
      for (let pass = 0; pass < 2; pass++) {
        for (let p = P - 1; p >= 0; p--) {
          const b = p * 4;
          for (let j = Math.floor((box[b + 1] - z0) / size); j <= Math.floor((box[b + 3] - z0) / size); j++) {
            for (let i = Math.floor((box[b] - x0) / size); i <= Math.floor((box[b + 2] - x0) / size); i++) {
              if (pass === 0) starts[j * columns + i]++;
              else list[--starts[j * columns + i]] = p;
            }
          }
        }
        if (pass === 0) for (let i = 1; i <= columns * rows; i++) starts[i] += starts[i - 1];
      }
      return;
    }
  }
}

/**
 * Checks the data and builds the mesh. Throws naming the first vertex, polygon, edge or door that is wrong.
 * @experimental
 */
export function createNavMesh(data: NavMeshData): NavMesh {
  return new NavMeshArrays(data);
}
