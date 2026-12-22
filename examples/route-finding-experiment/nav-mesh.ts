// A prepared navigation mesh: convex polygons on the ground plane (XZ, y up) that share whole edges. Loading checks
// the data and builds the adjacency the route finder reads; a shared edge is a portal, any other edge is a wall.
// The mesh is data: nothing here generates it from geometry.

import { fail } from '../../src/core/assert.ts';

/** The JSON form of a navigation mesh. Lengths in metres. */
export interface NavMeshData {
  /** x, y, z of each vertex. */
  readonly vertices: ArrayLike<number>;
  /** The vertex indices of each polygon, convex in XZ, three or more, in either winding. */
  readonly polygons: ArrayLike<ArrayLike<number>>;
  /** Named sets of shared edges, each edge as its two vertex indices, that close and open together. */
  readonly doors?: Readonly<Record<string, ArrayLike<ArrayLike<number>>>>;
}

/** A loaded mesh: portals between polygons, and which of them are closed. */
export interface NavMesh {
  readonly polygonCount: number;
  readonly portalCount: number;
  /** x, y, z per vertex. */
  readonly positions: Float64Array;
  /** Polygon p has the corners polygonVertices[polygonStart[p] … polygonStart[p + 1]), wound so that the XZ cross product of two successive edges is positive. */
  readonly polygonStart: Int32Array;
  readonly polygonVertices: Int32Array;
  /** Per corner: the portal of the edge from this corner to the next, or −1 for a wall. */
  readonly polygonPortals: Int32Array;
  /** Per portal: its two vertices, in the order the first polygon winds them. */
  readonly portalVertices: Int32Array;
  /** Per portal: the two polygons; the first is the one with the lower index. */
  readonly portalPolygons: Int32Array;
  /** Per portal: 1 while closed. */
  readonly closed: Uint8Array;
  /** Per vertex: 1 when a wall edge ends at it. */
  readonly onWall: Uint8Array;
  /** Bytes of the arrays above. */
  readonly bytes: number;
  /** Closes or opens every portal of a door. Allocation-free. */
  setDoorClosed(name: string, closed: boolean): void;
}

/** Checks the data and builds the mesh. Throws naming the first polygon, edge or door that is wrong. */
export function createNavMesh(data: NavMeshData): NavMesh {
  if (data === null || typeof data !== 'object' || !data.vertices || !data.polygons) fail('navmesh: expected { vertices, polygons }');
  const count = data.vertices.length;
  if (count < 9 || count % 3 !== 0) fail('navmesh: vertices must hold x, y, z of three or more vertices');
  const positions = Float64Array.from(data.vertices);
  for (let i = 0; i < count; i++) if (!Number.isFinite(positions[i])) fail(`navmesh: vertices[${i}] is not finite`);
  const vertexCount = count / 3, polygonCount = data.polygons.length;
  if (polygonCount < 1) fail('navmesh: no polygons');
  const polygonStart = new Int32Array(polygonCount + 1);
  for (let p = 0; p < polygonCount; p++) {
    const poly = data.polygons[p];
    if (!poly || !(poly.length >= 3)) fail(`navmesh: polygon ${p} needs three or more vertex indices`);
    polygonStart[p + 1] = polygonStart[p] + poly.length;
  }
  const corners = polygonStart[polygonCount];
  const polygonVertices = new Int32Array(corners), polygonPortals = new Int32Array(corners).fill(-1);
  const seen = new Set<number>();
  for (let p = 0; p < polygonCount; p++) {
    const poly = data.polygons[p], n = poly.length, o = polygonStart[p];
    seen.clear();
    for (let i = 0; i < n; i++) {
      const v = poly[i];
      if (!(Number.isInteger(v) && v >= 0 && v < vertexCount)) fail(`navmesh: polygon ${p} names vertex ${v}, outside 0 to ${vertexCount - 1}`);
      if (seen.has(v)) fail(`navmesh: polygon ${p} names vertex ${v} twice`);
      seen.add(v);
      polygonVertices[o + i] = v;
    }
    let positive = 0, negative = 0, turns = 0, spikes = 0;
    for (let i = 0; i < n; i++) {
      const a = polygonVertices[o + i] * 3, b = polygonVertices[o + (i + 1) % n] * 3, c = polygonVertices[o + (i + 2) % n] * 3;
      const ux = positions[b] - positions[a], uz = positions[b + 2] - positions[a + 2];
      const wx = positions[c] - positions[b], wz = positions[c + 2] - positions[b + 2];
      if (ux === 0 && uz === 0) fail(`navmesh: polygon ${p} has an edge of no length in XZ`);
      const cross = ux * wz - uz * wx;
      if (cross > 0) positive++;
      else if (cross < 0) negative++;
      else if (ux * wx + uz * wz < 0) spikes++;
      // Edge directions of a simple convex polygon make one turn, so they enter the upper half plane once.
      if ((uz < 0 || (uz === 0 && ux < 0)) && (wz > 0 || (wz === 0 && wx > 0))) turns++;
    }
    if ((positive > 0 && negative > 0) || positive + negative === 0 || spikes > 0 || turns !== 1) fail(`navmesh: polygon ${p} is not convex in XZ`);
    if (negative > 0) polygonVertices.subarray(o, o + n).reverse();
  }
  // Shared edges. The key is the unordered vertex pair.
  const edges = new Map<number, number>();
  const pv: number[] = [], pp: number[] = [];
  for (let p = 0; p < polygonCount; p++) {
    const o = polygonStart[p], n = polygonStart[p + 1] - o;
    for (let i = 0; i < n; i++) {
      const a = polygonVertices[o + i], b = polygonVertices[o + (i + 1) % n];
      const key = Math.min(a, b) * vertexCount + Math.max(a, b);
      const first = edges.get(key);
      if (first === undefined) { edges.set(key, o + i); continue; }
      let q = 0;
      while (polygonStart[q + 1] <= first) q++;
      if (polygonPortals[first] !== -1) fail(`navmesh: the edge ${a}-${b} belongs to more than two polygons (polygon ${p})`);
      if (polygonVertices[first] !== b) fail(`navmesh: polygons ${q} and ${p} lie on the same side of the edge ${a}-${b}`);
      const portal = pp.length / 2;
      polygonPortals[first] = portal; polygonPortals[o + i] = portal;
      pv.push(b, a); pp.push(q, p);
    }
  }
  const portalCount = pp.length / 2;
  const portalVertices = Int32Array.from(pv), portalPolygons = Int32Array.from(pp);
  const onWall = new Uint8Array(vertexCount);
  for (let p = 0; p < polygonCount; p++) {
    for (let k = polygonStart[p]; k < polygonStart[p + 1]; k++) {
      if (polygonPortals[k] !== -1) continue;
      onWall[polygonVertices[k]] = 1;
      onWall[polygonVertices[k + 1 === polygonStart[p + 1] ? polygonStart[p] : k + 1]] = 1;
    }
  }
  const closed = new Uint8Array(portalCount);
  const doors = new Map<string, Int32Array>();
  for (const [name, list] of Object.entries(data.doors ?? {})) {
    const portals = new Int32Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const a = list[i]?.[0], b = list[i]?.[1];
      const corner = edges.get(Math.min(a, b) * vertexCount + Math.max(a, b));
      const portal = corner === undefined ? -1 : polygonPortals[corner];
      if (portal < 0) fail(`navmesh: door "${name}" edge ${i} is not an edge shared by two polygons`);
      portals[i] = portal;
    }
    if (portals.length === 0) fail(`navmesh: door "${name}" has no edges`);
    doors.set(name, portals);
  }
  const bytes = positions.byteLength + polygonStart.byteLength + polygonVertices.byteLength + polygonPortals.byteLength
    + portalVertices.byteLength + portalPolygons.byteLength + closed.byteLength + onWall.byteLength;
  return {
    polygonCount, portalCount, positions, polygonStart, polygonVertices, polygonPortals, portalVertices, portalPolygons, closed, onWall, bytes,
    setDoorClosed(name, shut) {
      const portals = doors.get(name);
      if (portals === undefined) fail(`navmesh: no door "${name}"`);
      for (let i = 0; i < portals.length; i++) closed[portals[i]] = shut ? 1 : 0;
    },
  };
}
