import {
  DETERMINANT_NOISE as LAYOUT_DETERMINANT_NOISE, INSTANCE_DOUBLES as LAYOUT_INSTANCE_DOUBLES,
  INSTANCE_IDENTITY as LAYOUT_INSTANCE_IDENTITY, INSTANCE_MIRRORED as LAYOUT_INSTANCE_MIRRORED,
  INSTANCE_WORDS as LAYOUT_INSTANCE_WORDS, NODE_COUNT as LAYOUT_NODE_COUNT, NODE_FIRST as LAYOUT_NODE_FIRST,
  NODE_WORDS as LAYOUT_NODE_WORDS, SLAB_FAR as LAYOUT_SLAB_FAR, TINY_DIRECTION as LAYOUT_TINY_DIRECTION,
  TRIANGLE_INDEX as LAYOUT_TRIANGLE_INDEX, TRIANGLE_MESH as LAYOUT_TRIANGLE_MESH, TRIANGLE_WORDS as LAYOUT_TRIANGLE_WORDS,
  STACK_SIZE,
} from './layout.ts';
import type { TraceScene } from './scene.ts';

// V8's optimizing compiler reads an imported binding through its module cell at every use, with a check that it is
// initialized, but folds a constant of this module into the code. The loops read the layout through these copies.
const DETERMINANT_NOISE = LAYOUT_DETERMINANT_NOISE, INSTANCE_DOUBLES = LAYOUT_INSTANCE_DOUBLES,
  INSTANCE_IDENTITY = LAYOUT_INSTANCE_IDENTITY, INSTANCE_MIRRORED = LAYOUT_INSTANCE_MIRRORED,
  INSTANCE_WORDS = LAYOUT_INSTANCE_WORDS, NODE_COUNT = LAYOUT_NODE_COUNT, NODE_FIRST = LAYOUT_NODE_FIRST,
  NODE_WORDS = LAYOUT_NODE_WORDS, SLAB_FAR = LAYOUT_SLAB_FAR, TINY_DIRECTION = LAYOUT_TINY_DIRECTION,
  TRIANGLE_INDEX = LAYOUT_TRIANGLE_INDEX, TRIANGLE_MESH = LAYOUT_TRIANGLE_MESH, TRIANGLE_WORDS = LAYOUT_TRIANGLE_WORDS;

/** Return at the first hit in (minimum, maximum): a shadow ray. Without it the query finds the closest hit. */
export const ANY_HIT = 1;
/**
 * Closest hit only: when the minimum distance is 0, a front face through the ray origin is a hit at distance 0. A
 * probe lying on a face sees that face; a ray leaving a face through its back passes it.
 */
export const ORIGIN_FRONT = 2;
/** Read each instance's local origin from `query.origins` (see prepareOrigins) instead of mapping the ray origin. */
export const PREPARED = 4;

/** Per-caller traversal state and result. Reused for every ray; tracing allocates nothing. */
export class TraceQuery {
  readonly stack = new Int32Array(STACK_SIZE);
  readonly stackNear = new Float64Array(STACK_SIZE);
  /** Local ray origins per instance for PREPARED traces. */
  readonly origins: Float64Array;
  /** Distance and the barycentric u, v of the last hit. */
  readonly hit = new Float64Array(3);
  /** Instance, triangle record, source triangle index, and 1 for a front face or 0 for a back face. */
  readonly hitWords = new Int32Array(4);
  /** Nodes visited and triangles tested, summed over every trace. */
  readonly counters = new Float64Array(2);
  /** Instance and triangle record of the last hit traceAny found, or −1: a triangle worth testing first (see blocks). */
  readonly blocker = new Int32Array([-1, -1]);

  constructor(scene: TraceScene) {
    this.origins = new Float64Array(scene.instanceCount * 3);
  }
}

/**
 * Writes each instance's local origin for the origin in ray[0 … 2] to query.origins, with the arithmetic trace uses:
 * M (o − p), or o − p for a translated instance. A caller tracing many rays from one point prepares once.
 */
export function prepareOrigins(scene: TraceScene, ray: Float64Array, query: TraceQuery): void {
  const t = scene.instances, words = scene.instanceWords, origins = query.origins;
  for (let i = 0; i < scene.instanceCount; i++) {
    const o = i * INSTANCE_DOUBLES;
    const x = ray[0] - t[o + 9], y = ray[1] - t[o + 10], z = ray[2] - t[o + 11];
    if ((words[i * INSTANCE_WORDS + 2] & INSTANCE_IDENTITY) !== 0) {
      origins[i * 3] = x; origins[i * 3 + 1] = y; origins[i * 3 + 2] = z;
    } else {
      origins[i * 3] = t[o] * x + t[o + 1] * y + t[o + 2] * z;
      origins[i * 3 + 1] = t[o + 3] * x + t[o + 4] * y + t[o + 5] * z;
      origins[i * 3 + 2] = t[o + 6] * x + t[o + 7] * y + t[o + 8] * z;
    }
  }
}

/**
 * Traces ray = [origin xyz, direction xyz, maximum, minimum] (world space, any direction length; distances are in
 * units of that length) through the scene. Returns whether it hit; the hit is in query.hit and query.hitWords. An
 * ANY_HIT ray goes to traceAny, which sets neither.
 *
 * A hit is a triangle whose Möller-Trumbore test, in double over the f32 record, gives minimum < t < maximum, with
 * inclusive edges; ORIGIN_FRONT adds t = 0 on a front face. The closest hit is the least (t, instance, triangle
 * record), so the result does not depend on the order of the trees: boxes are culled only when they start beyond the
 * best distance, never when they start exactly at it.
 *
 * This loop and traceAny's are written to be transliterated to WGSL: no recursion, no closure, no call but Math.min,
 * Math.max, Math.abs and Math.imul (WGSL min, max, abs and i32 multiplication), one fixed stack of STACK_SIZE entries,
 * and integer node words. Each visit of an interior node tests both children's boxes, descends into one and keeps the
 * other on the stack; this one takes the nearer first and keeps the farther with its entry distance, which culls it
 * once a nearer hit is found. No root's own box is tested: the top root's first visit tests its children, and a bottom
 * root is entered once its top leaf, the instance's box in world space, is met. A box only culls, and a triangle's test
 * accepts no hit outside a box that holds the triangle (layout.ts, Padding), so an untested box changes the work, never
 * the result. The stack cannot overflow: see STACK_SIZE in layout.ts.
 *
 * Word offsets are formed in int32, with Math.imul and `| 0`, as WGSL's i32 arithmetic forms them: V8 compiles them to
 * plain 32-bit operations, where it checks a JavaScript sum or product for overflow before every load. They fit while
 * each of the scene's arrays holds fewer than 2^31 words (8 GiB). Closest-hit and any-hit rays take separate
 * functions, so V8 optimizes each on the feedback of its own rays and neither carries the other's branches.
 *
 * A shadow ray may first test one remembered triangle with blocks (traceAny's leaf test for that triangle alone) and
 * take traceAny only when that triangle does not block it. The answer is traceAny's either way, so the port may keep
 * this step or drop it; the probe solver keeps the last blocker of each light (ProbeRayQuery.blocked).
 */
export function trace(scene: TraceScene, ray: Float64Array, query: TraceQuery, flags: number): boolean {
  if ((flags & ANY_HIT) !== 0) return traceAny(scene, ray, query);
  if (scene.dirty) scene.commit();
  if (scene.instanceCount === 0) return false;
  const nodes = scene.nodes, words = scene.nodeWords, triangles = scene.triangles;
  const transforms = scene.instances, instanceWords = scene.instanceWords;
  const stack = query.stack, stackNear = query.stackNear, origins = query.origins;
  const wox = ray[0], woy = ray[1], woz = ray[2], wdx = ray[3], wdy = ray[4], wdz = ray[5], minimum = ray[7];
  let best = ray[6];
  const prepared = (flags & PREPARED) !== 0, atOrigin = (flags & ORIGIN_FRONT) !== 0 && minimum === 0;
  // Reciprocal directions for the slab tests only. Near-zero components become TINY_DIRECTION.
  const tiny = TINY_DIRECTION;
  const wix = 1 / (wdx > -tiny && wdx < tiny ? tiny : wdx);
  const wiy = 1 / (wdy > -tiny && wdy < tiny ? tiny : wdy);
  const wiz = 1 / (wdz > -tiny && wdz < tiny ? tiny : wdz);
  // Word offsets of the near slab planes, min (0, 1, 2) or max (4, 5, 6) by the sign of the direction, and of the far
  // planes opposite them.
  // A slab distance is a finite plane minus a finite origin times a finite reciprocal, so it is never NaN, and
  // Math.max and Math.min narrow the interval as comparisons would. V8 compiles them to one instruction each; a
  // comparison per plane is a branch the processor cannot predict, which made the slab tests twice as slow.
  const wnx = wix >= 0 ? 0 : 4, wny = wiy >= 0 ? 1 : 5, wnz = wiz >= 0 ? 2 : 6;
  const wfx = 4 - wnx, wfy = 6 - wny, wfz = 8 - wnz;
  // The current ray: world space in the top tree, instance space in a bottom tree.
  let ox = wox, oy = woy, oz = woz, dx = wdx, dy = wdy, dz = wdz, ix = wix, iy = wiy, iz = wiz;
  let nx = wnx, ny = wny, nz = wnz, fx = wfx, fy = wfy, fz = wfz;
  let instance = -1, mirrored = false, base = 0, size = 0, visits = 0, tests = 0;
  let hitInstance = -1, hitRecord = -1, hitU = 0, hitV = 0, hitFront = false;
  let node = scene.topRoot;

  while (node >= 0) {
    visits++;
    // Words are below 2^31: `| 0` reads them as int32, which V8 keeps unboxed (a uint32 read can box).
    const o = Math.imul(node, NODE_WORDS);
    const count = words[(o + NODE_COUNT) | 0] | 0, first = words[(o + NODE_FIRST) | 0] | 0;
    if (count === 0) {
      // Interior: test both children, go to the nearer, keep the farther.
      const l = Math.imul(first, NODE_WORDS), r = (l + NODE_WORDS) | 0;
      let nearL = minimum, farL = best, nearR = minimum, farR = best;
      nearL = Math.max(nearL, (nodes[(l + nx) | 0] - ox) * ix);
      farL = Math.min(farL, (nodes[(l + fx) | 0] - ox) * ix);
      nearL = Math.max(nearL, (nodes[(l + ny) | 0] - oy) * iy);
      farL = Math.min(farL, (nodes[(l + fy) | 0] - oy) * iy);
      nearL = Math.max(nearL, (nodes[(l + nz) | 0] - oz) * iz);
      farL = Math.min(farL, (nodes[(l + fz) | 0] - oz) * iz);
      nearR = Math.max(nearR, (nodes[(r + nx) | 0] - ox) * ix);
      farR = Math.min(farR, (nodes[(r + fx) | 0] - ox) * ix);
      nearR = Math.max(nearR, (nodes[(r + ny) | 0] - oy) * iy);
      farR = Math.min(farR, (nodes[(r + fy) | 0] - oy) * iy);
      nearR = Math.max(nearR, (nodes[(r + nz) | 0] - oz) * iz);
      farR = Math.min(farR, (nodes[(r + fz) | 0] - oz) * iz);
      const hitL = nearL <= farL * SLAB_FAR, hitR = nearR <= farR * SLAB_FAR;
      if (hitL && hitR) {
        if (nearL <= nearR) {
          stack[size] = (first + 1) | 0; stackNear[size] = nearR; size = (size + 1) | 0;
          node = first;
        } else {
          stack[size] = first; stackNear[size] = nearL; size = (size + 1) | 0;
          node = (first + 1) | 0;
        }
        continue;
      }
      if (hitL) { node = first; continue; }
      if (hitR) { node = (first + 1) | 0; continue; }
    } else if (instance < 0) {
      // Top leaf: enter its instance. A prepared origin is already in instance space.
      const k = first, x = k * INSTANCE_DOUBLES, w = k * INSTANCE_WORDS, instanceFlags = instanceWords[w + 2];
      const identity = (instanceFlags & INSTANCE_IDENTITY) !== 0;
      if (prepared) {
        ox = origins[k * 3]; oy = origins[k * 3 + 1]; oz = origins[k * 3 + 2];
      } else {
        const px = wox - transforms[x + 9], py = woy - transforms[x + 10], pz = woz - transforms[x + 11];
        if (identity) {
          ox = px; oy = py; oz = pz;
        } else {
          ox = transforms[x] * px + transforms[x + 1] * py + transforms[x + 2] * pz;
          oy = transforms[x + 3] * px + transforms[x + 4] * py + transforms[x + 5] * pz;
          oz = transforms[x + 6] * px + transforms[x + 7] * py + transforms[x + 8] * pz;
        }
      }
      if (!identity) {
        dx = transforms[x] * wdx + transforms[x + 1] * wdy + transforms[x + 2] * wdz;
        dy = transforms[x + 3] * wdx + transforms[x + 4] * wdy + transforms[x + 5] * wdz;
        dz = transforms[x + 6] * wdx + transforms[x + 7] * wdy + transforms[x + 8] * wdz;
        ix = 1 / (dx > -tiny && dx < tiny ? tiny : dx);
        iy = 1 / (dy > -tiny && dy < tiny ? tiny : dy);
        iz = 1 / (dz > -tiny && dz < tiny ? tiny : dz);
        nx = ix >= 0 ? 0 : 4; ny = iy >= 0 ? 1 : 5; nz = iz >= 0 ? 2 : 6;
        fx = 4 - nx; fy = 6 - ny; fz = 8 - nz;
      }
      instance = k;
      mirrored = (instanceFlags & INSTANCE_MIRRORED) !== 0;
      base = size;
      node = instanceWords[w] | 0;
      continue;
    } else {
      // Bottom leaf: Möller-Trumbore in double, in the arithmetic order of the GI tracer it replaces.
      for (let record = first, end = (first + count) | 0; record < end; record = (record + 1) | 0) {
        tests++;
        const tr = Math.imul(record, TRIANGLE_WORDS);
        const ax = triangles[(tr + 4) | 0], ay = triangles[(tr + 5) | 0], az = triangles[(tr + 6) | 0];
        const bx = triangles[(tr + 8) | 0], by = triangles[(tr + 9) | 0], bz = triangles[(tr + 10) | 0];
        const px = dy * bz - dz * by;
        const py = dz * bx - dx * bz;
        const pz = dx * by - dy * bx;
        const det = ax * px + ay * py + az * pz;
        if (det === 0) continue;
        const sx = ox - triangles[tr], sy = oy - triangles[(tr + 1) | 0], sz = oz - triangles[(tr + 2) | 0];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const t = (bx * qx + by * qy + bz * qz) / det;
        if (!(t <= best)) continue;
        const front = det > 0 !== mirrored;
        if (!(t > minimum) && !(atOrigin && t === 0 && front)) continue;
        if (t === best && (hitInstance < 0 || instance > hitInstance || (instance === hitInstance && record > hitRecord))) continue;
        // A determinant that its own rounding could have produced from zero gives no reliable u, v or t: the ray runs
        // in the triangle's plane, or the triangle has no area at this precision. Checked only for a hit about to be
        // taken, so it costs nothing on the rays that miss. Math.abs rather than a conditional negation: each
        // negation would get its first type feedback only when its product first turns negative, and V8 discards the
        // optimized trace each time one does.
        const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by))
          + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
          + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
        if (!(Math.abs(det) > DETERMINANT_NOISE * noise)) continue;
        best = t; hitInstance = instance; hitRecord = record; hitU = u; hitV = v; hitFront = front;
      }
    }
    // Pop the next entry that can still hold a hit no farther than the best; leave a bottom tree when its entries
    // are used up. Restore the world ray only when another node remains to use it.
    node = -1;
    while (size > 0) {
      if (instance >= 0 && size === base) {
        instance = -1;
        mirrored = false;
        ox = wox; oy = woy; oz = woz; dx = wdx; dy = wdy; dz = wdz; ix = wix; iy = wiy; iz = wiz;
        nx = wnx; ny = wny; nz = wnz; fx = wfx; fy = wfy; fz = wfz;
      }
      size = (size - 1) | 0;
      // Read at every pop, not only for an entry still worth visiting, which early rays rarely meet: V8 turns a load
      // that has never run into a return to the interpreter, and would compile this function again.
      const next = stack[size];
      if (stackNear[size] <= best) {
        node = next;
        break;
      }
    }
  }
  query.counters[0] += visits;
  query.counters[1] += tests;
  if (hitInstance < 0) return false;
  query.hit[0] = best; query.hit[1] = hitU; query.hit[2] = hitV;
  const hitWords = query.hitWords;
  hitWords[0] = hitInstance;
  hitWords[1] = hitRecord;
  hitWords[2] = scene.triangleWords[hitRecord * TRIANGLE_WORDS + TRIANGLE_INDEX] | 0;
  hitWords[3] = hitFront ? 1 : 0;
  return true;
}

/**
 * Whether the ray (as in trace, flags aside) hits a triangle with minimum < t < maximum: a shadow ray. Sets no result
 * field, only query.counters. The traversal is trace's with two choices that change the work, never the answer:
 * between two top-tree children it takes the farther first, and it keeps no entry distances, since its maximum
 * distance stays fixed until it returns. A shadow ray starts on a surface, so the nearest instance box is usually the
 * mesh it leaves, which rarely blocks it; in a bottom tree it takes the nearer child first, as trace does.
 */
export function traceAny(scene: TraceScene, ray: Float64Array, query: TraceQuery): boolean {
  if (scene.dirty) scene.commit();
  if (scene.instanceCount === 0) return false;
  const nodes = scene.nodes, words = scene.nodeWords, triangles = scene.triangles;
  const transforms = scene.instances, instanceWords = scene.instanceWords, stack = query.stack;
  const wox = ray[0], woy = ray[1], woz = ray[2], wdx = ray[3], wdy = ray[4], wdz = ray[5];
  const best = ray[6], minimum = ray[7];
  // Reciprocals and slab planes as in trace.
  const tiny = TINY_DIRECTION;
  const wix = 1 / (wdx > -tiny && wdx < tiny ? tiny : wdx);
  const wiy = 1 / (wdy > -tiny && wdy < tiny ? tiny : wdy);
  const wiz = 1 / (wdz > -tiny && wdz < tiny ? tiny : wdz);
  const wnx = wix >= 0 ? 0 : 4, wny = wiy >= 0 ? 1 : 5, wnz = wiz >= 0 ? 2 : 6;
  const wfx = 4 - wnx, wfy = 6 - wny, wfz = 8 - wnz;
  let ox = wox, oy = woy, oz = woz, dx = wdx, dy = wdy, dz = wdz, ix = wix, iy = wiy, iz = wiz;
  let nx = wnx, ny = wny, nz = wnz, fx = wfx, fy = wfy, fz = wfz;
  let instance = -1, base = 0, size = 0, visits = 0, tests = 0, found = false;
  let node = scene.topRoot;

  while (node >= 0) {
    visits++;
    const o = Math.imul(node, NODE_WORDS);
    const count = words[(o + NODE_COUNT) | 0] | 0, first = words[(o + NODE_FIRST) | 0] | 0;
    if (count === 0) {
      const l = Math.imul(first, NODE_WORDS), r = (l + NODE_WORDS) | 0;
      let nearL = minimum, farL = best, nearR = minimum, farR = best;
      nearL = Math.max(nearL, (nodes[(l + nx) | 0] - ox) * ix);
      farL = Math.min(farL, (nodes[(l + fx) | 0] - ox) * ix);
      nearL = Math.max(nearL, (nodes[(l + ny) | 0] - oy) * iy);
      farL = Math.min(farL, (nodes[(l + fy) | 0] - oy) * iy);
      nearL = Math.max(nearL, (nodes[(l + nz) | 0] - oz) * iz);
      farL = Math.min(farL, (nodes[(l + fz) | 0] - oz) * iz);
      nearR = Math.max(nearR, (nodes[(r + nx) | 0] - ox) * ix);
      farR = Math.min(farR, (nodes[(r + fx) | 0] - ox) * ix);
      nearR = Math.max(nearR, (nodes[(r + ny) | 0] - oy) * iy);
      farR = Math.min(farR, (nodes[(r + fy) | 0] - oy) * iy);
      nearR = Math.max(nearR, (nodes[(r + nz) | 0] - oz) * iz);
      farR = Math.min(farR, (nodes[(r + fz) | 0] - oz) * iz);
      const hitL = nearL <= farL * SLAB_FAR, hitR = nearR <= farR * SLAB_FAR;
      if (hitL && hitR) {
        if (instance < 0 ? nearL > nearR : nearL <= nearR) {
          stack[size] = (first + 1) | 0; size = (size + 1) | 0;
          node = first;
        } else {
          stack[size] = first; size = (size + 1) | 0;
          node = (first + 1) | 0;
        }
        continue;
      }
      if (hitL) { node = first; continue; }
      if (hitR) { node = (first + 1) | 0; continue; }
    } else if (instance < 0) {
      const k = first, x = k * INSTANCE_DOUBLES, w = k * INSTANCE_WORDS;
      const px = wox - transforms[x + 9], py = woy - transforms[x + 10], pz = woz - transforms[x + 11];
      if ((instanceWords[w + 2] & INSTANCE_IDENTITY) !== 0) {
        ox = px; oy = py; oz = pz;
      } else {
        ox = transforms[x] * px + transforms[x + 1] * py + transforms[x + 2] * pz;
        oy = transforms[x + 3] * px + transforms[x + 4] * py + transforms[x + 5] * pz;
        oz = transforms[x + 6] * px + transforms[x + 7] * py + transforms[x + 8] * pz;
        dx = transforms[x] * wdx + transforms[x + 1] * wdy + transforms[x + 2] * wdz;
        dy = transforms[x + 3] * wdx + transforms[x + 4] * wdy + transforms[x + 5] * wdz;
        dz = transforms[x + 6] * wdx + transforms[x + 7] * wdy + transforms[x + 8] * wdz;
        ix = 1 / (dx > -tiny && dx < tiny ? tiny : dx);
        iy = 1 / (dy > -tiny && dy < tiny ? tiny : dy);
        iz = 1 / (dz > -tiny && dz < tiny ? tiny : dz);
        nx = ix >= 0 ? 0 : 4; ny = iy >= 0 ? 1 : 5; nz = iz >= 0 ? 2 : 6;
        fx = 4 - nx; fy = 6 - ny; fz = 8 - nz;
      }
      instance = k;
      base = size;
      node = instanceWords[w] | 0;
      continue;
    } else {
      // The side of a hit does not matter here, and a hit at the maximum is no hit: t === best fails trace's tie rule
      // while no hit is held.
      for (let record = first, end = (first + count) | 0; record < end; record = (record + 1) | 0) {
        tests++;
        const tr = Math.imul(record, TRIANGLE_WORDS);
        const ax = triangles[(tr + 4) | 0], ay = triangles[(tr + 5) | 0], az = triangles[(tr + 6) | 0];
        const bx = triangles[(tr + 8) | 0], by = triangles[(tr + 9) | 0], bz = triangles[(tr + 10) | 0];
        const px = dy * bz - dz * by;
        const py = dz * bx - dx * bz;
        const pz = dx * by - dy * bx;
        const det = ax * px + ay * py + az * pz;
        if (det === 0) continue;
        const sx = ox - triangles[tr], sy = oy - triangles[(tr + 1) | 0], sz = oz - triangles[(tr + 2) | 0];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const t = (bx * qx + by * qy + bz * qz) / det;
        if (!(t < best && t > minimum)) continue;
        const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by))
          + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
          + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
        if (!(Math.abs(det) > DETERMINANT_NOISE * noise)) continue;
        found = true;
        query.blocker[0] = instance; query.blocker[1] = record;
        break;
      }
      if (found) break;
    }
    // A shadow ray has no distance pruning on pop, so the next stack entry always wins.
    if (size === 0) break;
    if (instance >= 0 && size === base) {
      instance = -1;
      ox = wox; oy = woy; oz = woz; dx = wdx; dy = wdy; dz = wdz; ix = wix; iy = wiy; iz = wiz;
      nx = wnx; ny = wny; nz = wnz; fx = wfx; fy = wfy; fz = wfz;
    }
    size = (size - 1) | 0;
    node = stack[size];
  }
  query.counters[0] += visits;
  query.counters[1] += tests;
  return found;
}

/**
 * Whether triangle record `record` of instance `instance` blocks the ray (as in traceAny), by traceAny's own instance
 * map and triangle test: what traceAny's leaf would answer for that triangle. A true answer is traceAny's answer too,
 * whichever triangle traceAny would meet first, since a triangle that blocks the ray lies in boxes the ray meets
 * before its maximum (layout.ts, Padding) and traceAny culls no other box. So a caller may test a likely blocker, such
 * as query.blocker, before traceAny; the answer is the same. Counts one triangle test.
 */
export function blocks(scene: TraceScene, ray: Float64Array, query: TraceQuery, instance: number, record: number): boolean {
  if (scene.dirty) scene.commit();
  query.counters[1]++;
  const transforms = scene.instances, instanceWords = scene.instanceWords, triangles = scene.triangles;
  const x = instance * INSTANCE_DOUBLES, w = instance * INSTANCE_WORDS, tr = Math.imul(record, TRIANGLE_WORDS);
  // A record of another mesh, or none, answers nothing.
  if (!(instance >= 0 && instance < scene.instanceCount && record >= 0 && tr < triangles.length)) return false;
  if (scene.triangleWords[(tr + TRIANGLE_MESH) | 0] !== instanceWords[w + 1]) return false;
  const wox = ray[0], woy = ray[1], woz = ray[2], wdx = ray[3], wdy = ray[4], wdz = ray[5];
  const best = ray[6], minimum = ray[7];
  const px = wox - transforms[x + 9], py = woy - transforms[x + 10], pz = woz - transforms[x + 11];
  let ox = px, oy = py, oz = pz, dx = wdx, dy = wdy, dz = wdz;
  if ((instanceWords[w + 2] & INSTANCE_IDENTITY) === 0) {
    ox = transforms[x] * px + transforms[x + 1] * py + transforms[x + 2] * pz;
    oy = transforms[x + 3] * px + transforms[x + 4] * py + transforms[x + 5] * pz;
    oz = transforms[x + 6] * px + transforms[x + 7] * py + transforms[x + 8] * pz;
    dx = transforms[x] * wdx + transforms[x + 1] * wdy + transforms[x + 2] * wdz;
    dy = transforms[x + 3] * wdx + transforms[x + 4] * wdy + transforms[x + 5] * wdz;
    dz = transforms[x + 6] * wdx + transforms[x + 7] * wdy + transforms[x + 8] * wdz;
  }
  const ax = triangles[(tr + 4) | 0], ay = triangles[(tr + 5) | 0], az = triangles[(tr + 6) | 0];
  const bx = triangles[(tr + 8) | 0], by = triangles[(tr + 9) | 0], bz = triangles[(tr + 10) | 0];
  const px2 = dy * bz - dz * by;
  const py2 = dz * bx - dx * bz;
  const pz2 = dx * by - dy * bx;
  const det = ax * px2 + ay * py2 + az * pz2;
  if (det === 0) return false;
  const sx = ox - triangles[tr], sy = oy - triangles[(tr + 1) | 0], sz = oz - triangles[(tr + 2) | 0];
  const u = (sx * px2 + sy * py2 + sz * pz2) / det;
  if (u < 0 || u > 1) return false;
  const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
  const v = (dx * qx + dy * qy + dz * qz) / det;
  if (v < 0 || u + v > 1) return false;
  const t = (bx * qx + by * qy + bz * qz) / det;
  if (!(t < best && t > minimum)) return false;
  const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by))
    + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
    + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
  return Math.abs(det) > DETERMINANT_NOISE * noise;
}
