import type { DiffuseMesh } from '../geometry.ts';
import type { DiffuseGiMesh } from '../types.ts';
import { buildBottomTree, type BottomTree } from './bottom.ts';
import {
  DETERMINANT_NOISE as LAYOUT_DETERMINANT_NOISE, NODE_COUNT as LAYOUT_NODE_COUNT, NODE_FIRST as LAYOUT_NODE_FIRST, NODE_WORDS as LAYOUT_NODE_WORDS,
  SLAB_FAR as LAYOUT_SLAB_FAR, TINY_DIRECTION as LAYOUT_TINY_DIRECTION, TRIANGLE_INDEX as LAYOUT_TRIANGLE_INDEX,
  TRIANGLE_WORDS as LAYOUT_TRIANGLE_WORDS, STACK_SIZE,
} from './layout.ts';
import { TraceScene } from './scene.ts';
import { blocks, ORIGIN_FRONT, PREPARED, prepareOrigins, trace, traceAny, TraceQuery } from './traverse.ts';

// Copies that V8 folds into optimized code, where it reads an import at each use (see traverse.ts).
const NODE_COUNT = LAYOUT_NODE_COUNT, NODE_FIRST = LAYOUT_NODE_FIRST, NODE_WORDS = LAYOUT_NODE_WORDS,
  SLAB_FAR = LAYOUT_SLAB_FAR, TINY_DIRECTION = LAYOUT_TINY_DIRECTION, TRIANGLE_INDEX = LAYOUT_TRIANGLE_INDEX,
  TRIANGLE_WORDS = LAYOUT_TRIANGLE_WORDS, DETERMINANT_NOISE = LAYOUT_DETERMINANT_NOISE;
/** Gap records kept for one probe: more faces than meet at any sensible corner. */
const MAX_GAPS = 16;

/**
 * The probe solver's geometry on the tracing core: one bottom tree and one instance per GI mesh, in mesh order, so an
 * instance index is a mesh index. The scene holds the only copy of the triangles; a DiffuseMesh keeps none.
 */
export class ProbeScene {
  readonly scene: TraceScene;
  /** Per mesh, the exact box of its f32 triangle records in mesh space (6 numbers). */
  readonly bounds: Float64Array;
  /** Per mesh, 1 when its records hold the mesh's double v0, e1 and e2 bit for bit: f32 changed nothing. */
  readonly exact: Uint8Array;
  /**
   * Per mesh, how far a point of the authored mesh may lie from its records: 2^-23 of its largest coordinate. A record
   * keeps f32 v0 and f32 edges, so a corner v0 + e can miss the f32 rounding of its vertex, and records that should
   * meet at an edge then leave a gap or overlap of that size.
   */
  readonly tolerance: Float64Array;
  /**
   * Per mesh, the box that bounds where it can change a probe's rays (6 numbers, mesh space): the box of its bottom
   * root, which the traversal tests before any of its triangles, widened by twice the f32 rounding of its largest
   * coordinate, since a primary ray may start from its origin rounded to f32 (preparePrimary). The hit cache tests it
   * with crossesMeshBox, and the spatial schedule places it at each pose.
   */
  readonly cacheBoxes: readonly Float64Array[];
  readonly #meshes: readonly DiffuseMesh[];
  readonly #poses: Float64Array;

  /**
   * `sources[m]` is the input DiffuseMesh m was made from, which validated its positions and indices; the scene reads
   * them once, here.
   */
  constructor(meshes: readonly DiffuseMesh[], sources: readonly DiffuseGiMesh[]) {
    this.#meshes = meshes;
    const trees: BottomTree[] = [];
    this.bounds = new Float64Array(meshes.length * 6);
    this.exact = new Uint8Array(meshes.length).fill(1);
    for (let m = 0; m < meshes.length; m++) {
      const input = sources[m].positions, corners = sources[m].indices, count = corners.length / 3;
      // Per triangle, v0 and the edges e1 = v1 − v0 and e2 = v2 − v0 in double; the tree gets the corners v0 + e1 and
      // v0 + e2 they give.
      const positions = new Float64Array(count * 9), indices = new Uint32Array(count * 3);
      const box = this.bounds, o = m * 6;
      box[o] = box[o + 1] = box[o + 2] = Infinity;
      box[o + 3] = box[o + 4] = box[o + 5] = -Infinity;
      for (let t = 0; t < count; t++) {
        const a = corners[t * 3] * 3, b = corners[t * 3 + 1] * 3, c = corners[t * 3 + 2] * 3;
        for (let axis = 0; axis < 3; axis++) {
          const v0 = +input[a + axis], d1 = input[b + axis] - v0, d2 = input[c + axis] - v0, v1 = v0 + d1, v2 = v0 + d2;
          positions[t * 9 + axis] = v0; positions[t * 9 + 3 + axis] = v1; positions[t * 9 + 6 + axis] = v2;
          // The records keep f32 v0 and f32 edges: their corners, not the input vertices, bound what a ray can hit.
          const r0 = Math.fround(v0), e1 = Math.fround(Math.fround(v1) - r0), e2 = Math.fround(Math.fround(v2) - r0);
          box[o + axis] = Math.min(box[o + axis], r0, r0 + e1, r0 + e2);
          box[o + 3 + axis] = Math.max(box[o + 3 + axis], r0, r0 + e1, r0 + e2);
          if (r0 !== v0 || e1 !== d1 || e2 !== d2) this.exact[m] = 0;
        }
        indices[t * 3] = t * 3; indices[t * 3 + 1] = t * 3 + 1; indices[t * 3 + 2] = t * 3 + 2;
      }
      trees.push(buildBottomTree(positions, indices, { doubleSided: meshes[m].doubleSided }));
    }
    this.scene = new TraceScene(trees, meshes.map((_, m) => m));
    const nodes = this.scene.nodes;
    this.tolerance = new Float64Array(meshes.length);
    this.cacheBoxes = meshes.map((_, m) => {
      const o = this.scene.meshRoots[m] * NODE_WORDS, box = new Float64Array(6);
      let largest = 0;
      for (let a = 0; a < 3; a++) largest = Math.max(largest, -nodes[o + a], nodes[o + 4 + a]);
      // Rounding to f32 moves a coordinate by at most 2^-24 of it; the rounded origin lies in the root box.
      const margin = 2 ** -23 * largest + 2 ** -149;
      this.tolerance[m] = margin;
      for (let a = 0; a < 3; a++) { box[a] = nodes[o + a] - margin; box[a + 3] = nodes[o + 4 + a] + margin; }
      return box;
    });
    this.#poses = new Float64Array(meshes.length * 13).fill(NaN);
    this.sync();
  }

  /** Copies mesh m's pose into its instance. Allocates nothing: the producer calls it for each moved mesh. */
  move(m: number): void {
    const mesh = this.#meshes[m], p = mesh.position, r = mesh.rotation, poses = this.#poses, o = m * 13;
    for (let k = 0; k < 3; k++) poses[o + k] = p[k];
    for (let k = 0; k < 9; k++) poses[o + 3 + k] = r[k];
    poses[o + 12] = mesh.rotated ? 1 : 0;
    this.scene.setRigid(m, p, r, mesh.rotated);
  }

  /**
   * Copies every mesh pose that changed since the last move or sync into its instance. Equal means the same bits: the
   * same sign of zero, and a NaN, which no pose holds, never equal.
   */
  sync(): void {
    const poses = this.#poses;
    for (let m = 0; m < this.#meshes.length; m++) {
      const mesh = this.#meshes[m], p = mesh.position, r = mesh.rotation, o = m * 13;
      let same = poses[o + 12] === (mesh.rotated ? 1 : 0);
      for (let k = 0; k < 12 && same; k++) {
        const value = k < 3 ? p[k] : r[k - 3], kept = poses[o + k];
        same = value === kept && (value !== 0 || 1 / value === 1 / kept);
      }
      if (!same) this.move(m);
    }
  }
}

/**
 * Whether the ray's interval from its minimum distance to `bound[0]` meets `box`, a ProbeScene cache box, with the mesh
 * at the pose stored in `poses` (position at `offset`, row-major rotation at `offset + 3`, as DiffuseMesh keeps them).
 * It maps the ray as prepareOrigins and trace do and repeats trace's slab test of a bottom root: reciprocals with
 * TINY_DIRECTION, Math.max and Math.min, the far distance times SLAB_FAR. The cache box holds the root box and every
 * rounded origin, and rounding is monotonic, so where this returns false trace rejects the root for any closest
 * distance up to the bound, and the mesh has no hit there. It takes no double argument and calls only Math.min and
 * Math.max, because V8 boxes the doubles of a call it does not inline.
 */
export function crossesMeshBox(box: Float64Array, poses: Float64Array, offset: number, rotated: boolean,
  ray: Float64Array, bound: Float64Array): boolean {
  const wx = ray[3], wy = ray[4], wz = ray[5];
  const x0 = ray[0] - poses[offset], y0 = ray[1] - poses[offset + 1], z0 = ray[2] - poses[offset + 2];
  let ox = x0, oy = y0, oz = z0, dx = wx, dy = wy, dz = wz;
  if (rotated) {
    const r = offset + 3;
    ox = poses[r] * x0 + poses[r + 3] * y0 + poses[r + 6] * z0;
    oy = poses[r + 1] * x0 + poses[r + 4] * y0 + poses[r + 7] * z0;
    oz = poses[r + 2] * x0 + poses[r + 5] * y0 + poses[r + 8] * z0;
    dx = poses[r] * wx + poses[r + 3] * wy + poses[r + 6] * wz;
    dy = poses[r + 1] * wx + poses[r + 4] * wy + poses[r + 7] * wz;
    dz = poses[r + 2] * wx + poses[r + 5] * wy + poses[r + 8] * wz;
  }
  const tiny = TINY_DIRECTION;
  const ix = 1 / (dx > -tiny && dx < tiny ? tiny : dx);
  const iy = 1 / (dy > -tiny && dy < tiny ? tiny : dy);
  const iz = 1 / (dz > -tiny && dz < tiny ? tiny : dz);
  let near = ray[7], far = bound[0];
  near = Math.max(near, ((ix >= 0 ? box[0] : box[3]) - ox) * ix);
  far = Math.min(far, ((ix >= 0 ? box[3] : box[0]) - ox) * ix);
  near = Math.max(near, ((iy >= 0 ? box[1] : box[4]) - oy) * iy);
  far = Math.min(far, ((iy >= 0 ? box[4] : box[1]) - oy) * iy);
  near = Math.max(near, ((iz >= 0 ? box[2] : box[5]) - oz) * iz);
  far = Math.min(far, ((iz >= 0 ? box[5] : box[2]) - oz) * iz);
  return near <= far * SLAB_FAR;
}

/**
 * The probe solver's ray queries (index.ts) on the tracing core: rays in reusable storage, results in fields, and the
 * float32 origin reconciliation described at preparePrimary.
 */
export class ProbeRayQuery {
  readonly #probe: ProbeScene;
  readonly #scene: TraceScene;
  readonly #query: TraceQuery;
  readonly #prepared: boolean;
  #hasRotation = true;
  /** Flags of a closest-hit ray: ORIGIN_FRONT, and PREPARED for a primary query. */
  readonly #closest: number;
  /** Per mesh: the local origin rounded to f32, and whether primary rays start from it. */
  readonly #rounded: Float32Array;
  readonly #fromRounded: Uint8Array;
  /** Local origin in double, before any rounding, per mesh. */
  readonly #exact: Float64Array;
  readonly #stack = new Int32Array(STACK_SIZE);
  /**
   * Mesh and record of each face the current probe lies on only to the rounding of its records: its plane holds the
   * probe's local origin, but the origin is just outside its edges, so the traversal's test misses it (#atGap).
   */
  readonly #gaps = new Int32Array(MAX_GAPS * 2);
  #gapCount = 0;
  /** The blocker of shadow rays traced without one of the caller's (see blocked). */
  readonly #blocker = new Int32Array([-1, -1]);
  /** The scene's triangle records and the query's local origins, held directly for replay. */
  readonly #triangles: Float32Array;
  readonly #triangleWords: Uint32Array;
  readonly #origins: Float64Array;
  readonly originOffset = new Float64Array(3);
  rounded = false;
  distance = Infinity;
  /** The hit's source triangle in its mesh, and its triangle record in the scene, which replay takes. */
  triangle = -1;
  record = -1;
  mesh = -1;
  front = false;

  /** A query with `meshCount` > 0 serves primary rays after preparePrimary; without, it serves any ray. */
  constructor(probe: ProbeScene, meshCount = 0) {
    this.#probe = probe;
    this.#scene = probe.scene;
    this.#query = new TraceQuery(probe.scene);
    this.#prepared = meshCount > 0;
    this.#closest = ORIGIN_FRONT | (meshCount > 0 ? PREPARED : 0);
    this.#rounded = new Float32Array(probe.scene.instanceCount * 3);
    this.#fromRounded = new Uint8Array(probe.scene.instanceCount);
    this.#exact = new Float64Array(probe.scene.instanceCount * 3);
    this.#triangles = probe.scene.triangles;
    this.#triangleWords = probe.scene.triangleWords;
    this.#origins = this.#query.origins;
  }

  /**
   * Caches each mesh's local origin for a probe. A float32 mesh may round a face away from the authored position of a
   * probe that lies on it. When the probe's local position rounded to f32 lies exactly on a triangle record of such a
   * mesh (zero plane distance, inside it), that mesh's primary rays start from the rounded position, so the face
   * passes through their origin: a ray into its front hits it at distance 0 and a ray out through its back passes it.
   * The records keep every mesh in f32, so the same rule covers a double mesh whose records differ from its
   * triangles, and its hit at 0 is reported as a plain hit at the probe. A double mesh that f32 represents exactly needs
   * no rounding. A face the rounded origin misses past an edge by no more than the records' rounding counts as holding
   * it (#atGap), so a probe on the edge or corner of faces lies on each of them.
   */
  preparePrimary(meshes: readonly DiffuseMesh[], ray: Float64Array): void {
    const scene = this.#probe.scene, query = this.#query, origins = query.origins;
    prepareOrigins(scene, ray, query);
    const exact = this.#exact, rounded = this.#rounded, bounds = this.#probe.bounds;
    // Replay uses these same poses until the next probe. With no rotation
    // in the scene it can skip looking up a mesh object for each ray.
    let rotated = false;
    this.#gapCount = 0;
    for (let m = 0; m < scene.instanceCount; m++) {
      const o = m * 3;
      rotated ||= meshes[m].rotated;
      this.#fromRounded[m] = 0;
      if (!meshes[m].float32Positions && this.#probe.exact[m] === 1) continue;
      rounded[o] = origins[o]; rounded[o + 1] = origins[o + 1]; rounded[o + 2] = origins[o + 2];
      const rx = rounded[o], ry = rounded[o + 1], rz = rounded[o + 2], b = m * 6;
      const same = rx === origins[o] && ry === origins[o + 1] && rz === origins[o + 2], near = this.#probe.tolerance[m];
      if (!(rx >= bounds[b] - near && rx <= bounds[b + 3] + near && ry >= bounds[b + 1] - near && ry <= bounds[b + 4] + near
        && rz >= bounds[b + 2] - near && rz <= bounds[b + 5] + near)) continue;
      // Also where rounding moves nothing: the probe may still lie in a gap between records.
      if (!this.#onFace(m) || same) continue;
      exact[o] = origins[o]; exact[o + 1] = origins[o + 1]; exact[o + 2] = origins[o + 2];
      this.#fromRounded[m] = 1;
      origins[o] = rx; origins[o + 1] = ry; origins[o + 2] = rz;
    }
    this.#hasRotation = rotated;
  }

  /**
   * Whether mesh m's rounded origin lies on one of its triangle records: zero plane distance, and inside its edges or
   * past them by no more than the records' rounding. The latter are noted for #atGap. It reads the point from storage
   * rather than taking it as arguments: V8 boxes the doubles of a call it does not inline.
   */
  #onFace(m: number): boolean {
    const scene = this.#probe.scene, nodes = scene.nodes, words = scene.nodeWords, triangles = scene.triangles;
    const x = this.#rounded[m * 3], y = this.#rounded[m * 3 + 1], z = this.#rounded[m * 3 + 2], near = this.#probe.tolerance[m];
    const stack = this.#stack;
    let size = 1, found = false;
    stack[0] = scene.meshRoots[m];
    while (size > 0) {
      const o = stack[--size] * NODE_WORDS;
      if (x < nodes[o] - near || x > nodes[o + 4] + near || y < nodes[o + 1] - near || y > nodes[o + 5] + near
        || z < nodes[o + 2] - near || z > nodes[o + 6] + near) continue;
      const first = words[o + NODE_FIRST] | 0, count = words[o + NODE_COUNT] | 0;
      if (count === 0) {
        stack[size++] = first;
        stack[size++] = first + 1;
        continue;
      }
      for (let record = first; record < first + count; record++) {
        const tr = record * TRIANGLE_WORDS;
        const ax = triangles[tr + 4], ay = triangles[tr + 5], az = triangles[tr + 6];
        const bx = triangles[tr + 8], by = triangles[tr + 9], bz = triangles[tr + 10];
        const sx = x - triangles[tr], sy = y - triangles[tr + 1], sz = z - triangles[tr + 2];
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        if (bx * qx + by * qy + bz * qz !== 0) continue;
        // Barycentrics along the face normal, which no face is parallel to.
        const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const px = ny * bz - nz * by, py = nz * bx - nx * bz, pz = nx * by - ny * bx;
        const det = ax * px + ay * py + az * pz;
        const u = (sx * px + sy * py + sz * pz) / det, v = (nx * qx + ny * qy + nz * qz) / det;
        if (u >= 0 && v >= 0 && u + v <= 1) {
          found = true;
          continue;
        }
        // The tolerance in barycentrics: a distance over the triangle's height above each edge, |n| / the edge.
        const slack = near / Math.sqrt(nx * nx + ny * ny + nz * nz);
        const cx = bx - ax, cy = by - ay, cz = bz - az;
        if (u >= -slack * Math.sqrt(bx * bx + by * by + bz * bz) && v >= -slack * Math.sqrt(ax * ax + ay * ay + az * az)
          && u + v <= 1 + slack * Math.sqrt(cx * cx + cy * cy + cz * cz)) {
          found = true;
          if (this.#gapCount < MAX_GAPS) {
            this.#gaps[this.#gapCount * 2] = m;
            this.#gaps[this.#gapCount * 2 + 1] = record;
            this.#gapCount++;
          }
        }
      }
    }
    return found;
  }

  /**
   * Takes a hit at distance 0 on a gap face the ray meets from the front, when it comes before the traversal's hit in
   * the core's order (distance, mesh, record), and returns whether the ray hits anything. A ray leaving such a face
   * through its back passes it, as it passes a face through its origin. Rare and out of line (see closest).
   */
  #atGap(meshes: readonly DiffuseMesh[], ray: Float64Array, found: boolean): boolean {
    const triangles = this.#triangles;
    for (let g = 0; g < this.#gapCount; g++) {
      const m = this.#gaps[g * 2], record = this.#gaps[g * 2 + 1];
      if (found && this.distance === 0 && (this.mesh < m || (this.mesh === m && this.record <= record))) continue;
      let dx = ray[3], dy = ray[4], dz = ray[5];
      if (meshes[m].rotated) {
        const r = meshes[m].rotation, wx = dx, wy = dy, wz = dz;
        dx = r[0] * wx + r[3] * wy + r[6] * wz;
        dy = r[1] * wx + r[4] * wy + r[7] * wz;
        dz = r[2] * wx + r[5] * wy + r[8] * wz;
      }
      const tr = record * TRIANGLE_WORDS;
      const ax = triangles[tr + 4], ay = triangles[tr + 5], az = triangles[tr + 6];
      const bx = triangles[tr + 8], by = triangles[tr + 9], bz = triangles[tr + 10];
      const det = ax * (dy * bz - dz * by) + ay * (dz * bx - dx * bz) + az * (dx * by - dy * bx);
      // The traversal's noise bound: a ray in the face's plane meets neither side of it.
      const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by))
        + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
        + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
      if (!(det > DETERMINANT_NOISE * noise)) continue;
      found = true;
      this.distance = 0;
      this.mesh = m;
      this.record = record;
      this.triangle = this.#triangleWords[tr + TRIANGLE_INDEX] | 0;
      this.front = true;
      this.rounded = false;
      this.#atRounded(meshes);
    }
    return found;
  }

  /**
   * Traces the ray in reusable storage: origin, direction, maximum and minimum distance. A shadow ray (`any`) answers
   * only whether it hit, as blocked does.
   */
  trace(meshes: readonly DiffuseMesh[], ray: Float64Array, any: boolean): boolean {
    return any ? this.blocked(ray) : this.closest(meshes, ray);
  }

  /**
   * Whether a shadow ray hits anything between its minimum and maximum distance; no result field changes. `blocker`
   * holds the instance and triangle record that blocked the caller's previous shadow ray, or −1: it is tested first and
   * then holds the blocker found. Neighbouring hit points mostly share the triangle between them and a light, and
   * testing it first gives the same answer (see blocks).
   */
  blocked(ray: Float64Array, blocker: Int32Array = this.#blocker): boolean {
    const scene = this.#scene, query = this.#query;
    if (blocker[0] >= 0 && blocks(scene, ray, query, blocker[0], blocker[1])) return true;
    if (!traceAny(scene, ray, query)) return false;
    blocker[0] = query.blocker[0]; blocker[1] = query.blocker[1];
    return true;
  }

  /**
   * The closest hit of a ray, as trace without `any`. The solver calls this and blocked directly, and the rare hit at
   * a rounded origin is handled out of line: V8 inlines a callee only while the callee and everything it has inlined
   * stay within a budget, and these small calls keep the solver's primaryHit within it, so primaryHit runs inside
   * bounce instead of as a call per ray.
   */
  closest(meshes: readonly DiffuseMesh[], ray: Float64Array): boolean {
    const query = this.#query;
    this.rounded = false;
    if (!trace(this.#scene, ray, query, this.#closest)) {
      this.distance = ray[6];
      this.mesh = -1;
      return this.#gapCount !== 0 && this.#atGap(meshes, ray, false);
    }
    const hit = query.hitWords;
    this.mesh = hit[0];
    this.record = hit[1];
    this.triangle = hit[2];
    this.front = hit[3] === 1;
    this.distance = query.hit[0];
    if (this.distance === 0 && this.#prepared) this.#atRounded(meshes);
    if (this.#gapCount !== 0) this.#atGap(meshes, ray, true);
    return true;
  }

  /**
   * A float32 mesh shades a hit at its rounded origin on the face. A double mesh's probe lies on the authored face, so
   * its hit at 0 shades at the probe: only the records needed the rounding.
   */
  #atRounded(meshes: readonly DiffuseMesh[]): void {
    const m = this.mesh;
    if (this.#fromRounded[m] === 1 && this.front && meshes[m].float32Positions) {
      this.rounded = true;
      this.#setOriginOffset(meshes[m], m);
    }
  }

  /** The world-space shift from the probe to its rounded origin on mesh m. */
  #setOriginOffset(mesh: DiffuseMesh, m: number): void {
    const o = m * 3, origins = this.#query.origins, exact = this.#exact, offset = this.originOffset;
    const x = origins[o] - exact[o], y = origins[o + 1] - exact[o + 1], z = origins[o + 2] - exact[o + 2];
    if (mesh.rotated) {
      const r = mesh.rotation;
      offset[0] = r[0] * x + r[1] * y + r[2] * z;
      offset[1] = r[3] * x + r[4] * y + r[5] * z;
      offset[2] = r[6] * x + r[7] * y + r[8] * z;
    } else {
      offset[0] = x; offset[1] = y; offset[2] = z;
    }
  }

  /**
   * Sets the result to a hit that trace found for this probe and pose, given by its triangle record, recomputing its
   * distance with trace's arithmetic from the same local origin.
   */
  replay(meshes: readonly DiffuseMesh[], ray: Float64Array, mesh: number, record: number, front: boolean, rounded: boolean): void {
    const triangles = this.#triangles, tr = Math.imul(record, TRIANGLE_WORDS);
    this.mesh = mesh; this.record = record; this.triangle = this.#triangleWords[(tr + TRIANGLE_INDEX) | 0] | 0;
    this.front = front; this.rounded = rounded;
    if (rounded) {
      this.#setOriginOffset(meshes[mesh], mesh);
      this.distance = 0;
      return;
    }
    let dx = ray[3], dy = ray[4], dz = ray[5];
    if (this.#hasRotation && meshes[mesh].rotated) {
      const r = meshes[mesh].rotation, wx = dx, wy = dy, wz = dz;
      dx = r[0] * wx + r[3] * wy + r[6] * wz;
      dy = r[1] * wx + r[4] * wy + r[7] * wz;
      dz = r[2] * wx + r[5] * wy + r[8] * wz;
    }
    const origins = this.#origins, o = mesh * 3;
    const ax = triangles[(tr + 4) | 0], ay = triangles[(tr + 5) | 0], az = triangles[(tr + 6) | 0];
    const bx = triangles[(tr + 8) | 0], by = triangles[(tr + 9) | 0], bz = triangles[(tr + 10) | 0];
    const px = dy * bz - dz * by;
    const py = dz * bx - dx * bz;
    const pz = dx * by - dy * bx;
    const det = ax * px + ay * py + az * pz;
    const sx = origins[o] - triangles[tr], sy = origins[o + 1] - triangles[(tr + 1) | 0], sz = origins[o + 2] - triangles[(tr + 2) | 0];
    const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
    this.distance = (bx * qx + by * qy + bz * qz) / det;
  }
}
