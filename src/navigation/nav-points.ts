// The points of a navigation mesh that a route can stop at besides its wall corners, built once at load: points along
// the edges where the area changes, and both ends of every link. A route over floor of one cost is straight until a
// wall turns it, but a change of cost can bend it anywhere on the border between two areas, so borders are sampled, as
// in the Steiner point methods for the weighted region problem (L. Aleksandrov, A. Maheshwari and J.-R. Sack,
// "Determining approximate shortest paths on weighted polyhedral surfaces", JACM 2005).

import { fail } from '../core/assert.ts';
import type { NavMeshArrays } from './nav-mesh.ts';

/** Vertex coordinates and link ends lie within this distance of the origin, m: products of differences stay finite and exact enough. */
export const REACH = 1e6;
const MAX_LINKS = 1 << 16, MAX_BORDER_POINTS = 1 << 20;
const SPACING = 1, RADIUS = 0.5;

/** A one-way way between two points of the mesh that is not walked. @experimental */
export interface NavLinkData {
  /** x, y, z of the end the link is taken from. */
  readonly from: ArrayLike<number>;
  /** x, y, z of the end it leads to. */
  readonly to: ArrayLike<number>;
  /** What the game does there, for example `'jump'`, `'drop'` or `'ladder'`. A search can weigh each kind. */
  readonly kind: string;
  /**
   * What taking the link costs, in metres of walking. At least the distance between its ends over XZ, so that the
   * search's estimate of the way left stays a lower bound. When left out, the distance between the two ends.
   */
  readonly cost?: number;
  /** How far each end may stand from the mesh; it is moved onto the mesh. m, above 0. @default 0.5 */
  readonly radius?: number;
}

/** A link as loaded. @experimental */
export interface NavLink {
  readonly kind: string;
  readonly cost: number;
  /** x, y, z of the ends on the mesh. */
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly radius: number;
}

/**
 * Points are numbered border points first, then two per link, its start and then its end. A point is held by the
 * polygons it lies on: a border point by the two of its edge, a link's end by those that open edges join to one of
 * them, its side. All arrays are sized here; a door only changes which holders count.
 */
export class NavPoints {
  readonly links: NavLink[] = [];
  /** Points along area borders. */
  readonly borders: number;
  readonly count: number;
  /** x, y, z per point. */
  readonly positions: Float64Array;
  /** Per border point, a corner of its edge. */
  readonly borderCorner: Int32Array;
  /** The border points of portal e are portalStart[e] … portalStart[e + 1]. */
  readonly portalStart: Int32Array;
  /**
   * Per link end (2 per link): the polygons it lies on are endPolygons[endStart[i] … endStart[i + 1]], endActive is 1
   * for those on its side as the doors are, and endSide is the one that names the side.
   */
  readonly endStart: Int32Array;
  readonly endPolygons: Int32Array;
  readonly endActive: Uint8Array;
  readonly endSide: Int32Array;
  /** Per polygon, its first link start as an index into endPolygons, then nextStart; −1 ends the list. */
  readonly firstStart: Int32Array;
  readonly nextStart: Int32Array;
  /** Per endPolygons entry, the link end it belongs to. */
  readonly entryEnd: Int32Array;
  readonly bytes: number;

  constructor(mesh: NavMeshArrays, links: ArrayLike<NavLinkData>, spacing = SPACING) {
    if (!(spacing > 0 && spacing < Infinity)) fail(`navmesh: borderSpacing must be positive, not ${spacing}`);
    if (!(links?.length >= 0 && links.length <= MAX_LINKS)) fail(`navmesh: links must be a list of at most ${MAX_LINKS}`);
    const { positions: pos, vertex, next, twin, portal, polygon, areas } = mesh;
    const portalStart = this.portalStart = new Int32Array(mesh.portalCount + 1);
    const corner: number[] = [];
    let borders = 0;
    for (let c = 0; c < vertex.length; c++) {
      const d = twin[c];
      if (d < c) continue;
      let n = 0;
      if (areas[polygon[c]] !== areas[polygon[d]]) {
        const a = vertex[c] * 3, b = vertex[next[c]] * 3, dx = pos[b] - pos[a], dz = pos[b + 2] - pos[a + 2];
        n = Math.ceil(Math.sqrt(dx * dx + dz * dz) / spacing) - 1;
        if (!(borders + n <= MAX_BORDER_POINTS)) fail(`navmesh: borderSpacing ${spacing} gives more than ${MAX_BORDER_POINTS} points`);
        corner[portal[c]] = c;
      }
      portalStart[portal[c] + 1] = n;
      borders += n;
    }
    for (let e = 0; e < mesh.portalCount; e++) portalStart[e + 1] += portalStart[e];
    this.borders = borders;
    const count = this.count = borders + links.length * 2;
    const positions = this.positions = new Float64Array(count * 3);
    const borderCorner = this.borderCorner = new Int32Array(borders);
    for (let e = 0; e < mesh.portalCount; e++) {
      const n = portalStart[e + 1] - portalStart[e];
      if (n === 0) continue;
      const c = corner[e], a = vertex[c] * 3, b = vertex[next[c]] * 3;
      for (let i = 0; i < n; i++) {
        const k = portalStart[e] + i, t = (i + 1) / (n + 1);
        borderCorner[k] = c;
        for (let j = 0; j < 3; j++) positions[k * 3 + j] = pos[a + j] + (pos[b + j] - pos[a + j]) * t;
      }
    }
    const endStart = this.endStart = new Int32Array(links.length * 2 + 1);
    const endSide = this.endSide = new Int32Array(links.length * 2);
    const holders: number[] = [];
    const point = new Float64Array(3), closest = new Float64Array(4), best = new Float64Array(3);
    for (let l = 0; l < links.length; l++) {
      const link = links[l], at = `navmesh: link ${l}`;
      if (link === null || typeof link !== 'object') fail(`${at} is not { from, to, kind }`);
      if (typeof link.kind !== 'string' || link.kind === '') fail(`${at} needs a kind`);
      const radius = link.radius ?? RADIUS;
      if (!(radius > 0 && radius <= REACH)) fail(`${at}: radius must be positive, not ${radius}`);
      const ends: [number, number, number][] = [];
      for (let side = 0; side < 2; side++) {
        const given = side === 0 ? link.from : link.to, name = side === 0 ? 'from' : 'to';
        for (let j = 0; j < 3; j++) {
          point[j] = given?.[j] as number;
          if (!(Math.abs(point[j]) <= REACH)) fail(`${at}: ${name} must be three numbers within ${REACH} m`);
        }
        const found = mesh.near(point, radius);
        let nearest = radius * radius, chosen = -1;
        for (const p of found) {
          mesh.closestOn(p, point, closest);
          if (closest[3] < nearest || (chosen < 0 && closest[3] <= nearest)) {
            nearest = closest[3]; chosen = p;
            for (let j = 0; j < 3; j++) best[j] = closest[j];
          }
        }
        if (chosen < 0) fail(`${at}: ${name} is further than its radius ${radius} m from the mesh`);
        endSide[l * 2 + side] = chosen;
        ends.push([best[0], best[1], best[2]]);
        positions.set(best, (borders + l * 2 + side) * 3);
        for (const p of found) {
          mesh.closestOn(p, best, closest);
          if (p === chosen || closest[3] <= mesh.same * mesh.same) holders.push(p);
        }
        endStart[l * 2 + side + 1] = holders.length;
      }
      const [from, to] = ends;
      const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2], flat = Math.sqrt(dx * dx + dz * dz);
      const cost = link.cost ?? Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!(cost >= flat && cost < Infinity)) fail(`${at}: cost ${cost} is below the ${flat} m between its ends over XZ`);
      this.links.push(Object.freeze({ kind: link.kind, cost, from: Object.freeze(from), to: Object.freeze(to), radius }));
    }
    this.endPolygons = Int32Array.from(holders);
    this.endActive = new Uint8Array(holders.length);
    this.entryEnd = new Int32Array(holders.length);
    for (let i = 0; i < links.length * 2; i++) this.entryEnd.fill(i, endStart[i], endStart[i + 1]);
    this.firstStart = new Int32Array(mesh.polygonCount);
    this.nextStart = new Int32Array(holders.length);
    let bytes = 0;
    for (const a of [portalStart, positions, borderCorner, endStart, endSide, this.endPolygons, this.endActive, this.entryEnd,
      this.firstStart, this.nextStart]) bytes += a.byteLength;
    this.bytes = bytes;
  }

  /** Which holders count for each link end as the doors are. `queue` has room for every polygon. */
  connect(mesh: NavMeshArrays, queue: Int32Array, seen: Int32Array): void {
    const { endStart, endPolygons, endActive, endSide, firstStart, nextStart } = this;
    seen.fill(-1);
    firstStart.fill(-1);
    for (let i = 0; i < endSide.length; i++) {
      const from = endStart[i], to = endStart[i + 1];
      // A flood from the side over the holders only: across a closed door is another place.
      queue[0] = endSide[i];
      seen[endSide[i]] = i;
      for (let n = 1, at = 0; at < n; at++) {
        for (let k = mesh.polygonStart[queue[at]]; k < mesh.polygonStart[queue[at] + 1]; k++) {
          if (!mesh.open(k)) continue;
          const q = mesh.polygon[mesh.twin[k]];
          if (seen[q] === i) continue;
          for (let h = from; h < to; h++) {
            if (endPolygons[h] === q) { seen[q] = i; queue[n++] = q; break; }
          }
        }
      }
      for (let h = from; h < to; h++) endActive[h] = seen[endPolygons[h]] === i ? 1 : 0;
    }
    for (let h = endPolygons.length - 1; h >= 0; h--) {
      if (endActive[h] === 0 || (this.entryEnd[h] & 1) !== 0) continue;
      nextStart[h] = firstStart[endPolygons[h]];
      firstStart[endPolygons[h]] = h;
    }
  }
}
