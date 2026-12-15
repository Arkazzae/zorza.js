// Brute-force references for the tracing core: every triangle of every instance, in (instance, record) order, with
// the traversal's own triangle test. Used by test/gi/trace-*.test.ts and the benchmark's correctness check.
import {
  DETERMINANT_NOISE, INSTANCE_DOUBLES, INSTANCE_IDENTITY, INSTANCE_MIRRORED, INSTANCE_WORDS, TRIANGLE_WORDS,
} from '../../../src/gi/trace/layout.ts';
import type { TraceScene } from '../../../src/gi/trace/scene.ts';
import { ANY_HIT, ORIGIN_FRONT } from '../../../src/gi/trace/traverse.ts';

/** The result of one brute-force query, in the fields the core reports. */
export interface BruteHit { hit: boolean; t: number; instance: number; record: number; front: boolean }

/** Index of mesh m's first triangle record and one past its last. */
export function meshRecords(scene: TraceScene, mesh: number): [number, number] {
  const first = scene.meshTriangles[mesh];
  return [first, mesh + 1 < scene.meshCount ? scene.meshTriangles[mesh + 1] : scene.triangles.length / TRIANGLE_WORDS];
}

/**
 * The least (t, instance, record) over all triangles: a later triangle wins only if strictly nearer. Maps the ray
 * into each instance with the traversal's arithmetic and tests every record with the same acceptance rules.
 */
export function bruteForce(scene: TraceScene, ray: Float64Array, flags: number): BruteHit {
  if (scene.dirty) scene.commit();
  const any = (flags & ANY_HIT) !== 0, minimum = ray[7];
  const atOrigin = !any && (flags & ORIGIN_FRONT) !== 0 && minimum === 0;
  const tris = scene.triangles, xf = scene.instances;
  let best = ray[6], hitInstance = -1, hitRecord = -1, hitFront = false;
  for (let i = 0; i < scene.instanceCount; i++) {
    const x = i * INSTANCE_DOUBLES, flagsWord = scene.instanceWords[i * INSTANCE_WORDS + 2];
    const mesh = scene.instanceWords[i * INSTANCE_WORDS + 1], mirrored = (flagsWord & INSTANCE_MIRRORED) !== 0;
    const px = ray[0] - xf[x + 9], py = ray[1] - xf[x + 10], pz = ray[2] - xf[x + 11];
    let ox = px, oy = py, oz = pz, dx = ray[3], dy = ray[4], dz = ray[5];
    if ((flagsWord & INSTANCE_IDENTITY) === 0) {
      ox = xf[x] * px + xf[x + 1] * py + xf[x + 2] * pz;
      oy = xf[x + 3] * px + xf[x + 4] * py + xf[x + 5] * pz;
      oz = xf[x + 6] * px + xf[x + 7] * py + xf[x + 8] * pz;
      dx = xf[x] * ray[3] + xf[x + 1] * ray[4] + xf[x + 2] * ray[5];
      dy = xf[x + 3] * ray[3] + xf[x + 4] * ray[4] + xf[x + 5] * ray[5];
      dz = xf[x + 6] * ray[3] + xf[x + 7] * ray[4] + xf[x + 8] * ray[5];
    }
    const [first, end] = meshRecords(scene, mesh);
    for (let record = first; record < end; record++) {
      const o = record * TRIANGLE_WORDS;
      const ax = tris[o + 4], ay = tris[o + 5], az = tris[o + 6], bx = tris[o + 8], by = tris[o + 9], bz = tris[o + 10];
      const qx0 = dy * bz - dz * by, qy0 = dz * bx - dx * bz, qz0 = dx * by - dy * bx;
      const det = ax * qx0 + ay * qy0 + az * qz0;
      if (det === 0) continue;
      const sx = ox - tris[o], sy = oy - tris[o + 1], sz = oz - tris[o + 2];
      const u = (sx * qx0 + sy * qy0 + sz * qz0) / det;
      if (u < 0 || u > 1) continue;
      const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
      const v = (dx * qx + dy * qy + dz * qz) / det;
      if (v < 0 || u + v > 1) continue;
      const t = (bx * qx + by * qy + bz * qz) / det;
      const front = det > 0 !== mirrored;
      if (!(t < best) || (!(t > minimum) && !(atOrigin && t === 0 && front))) continue;
      const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by)) + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
        + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
      if (!(Math.abs(det) > DETERMINANT_NOISE * noise)) continue;
      best = t; hitInstance = i; hitRecord = record; hitFront = front;
      if (any) return { hit: true, t, instance: i, record, front };
    }
  }
  return { hit: hitInstance >= 0, t: best, instance: hitInstance, record: hitRecord, front: hitFront };
}

/** World-space corners of every triangle record, 9 doubles per record, one array per instance. */
export function worldCorners(scene: TraceScene): Float64Array[] {
  const tris = scene.triangles, xf = scene.instances, out: Float64Array[] = [];
  for (let i = 0; i < scene.instanceCount; i++) {
    const mesh = scene.instanceWords[i * INSTANCE_WORDS + 1], x = i * INSTANCE_DOUBLES;
    const [first, end] = meshRecords(scene, mesh);
    const world = new Float64Array((end - first) * 9);
    for (let r = first; r < end; r++) {
      const o = r * TRIANGLE_WORDS;
      for (let k = 0; k < 3; k++) {
        const lx = tris[o] + (k === 1 ? tris[o + 4] : k === 2 ? tris[o + 8] : 0);
        const ly = tris[o + 1] + (k === 1 ? tris[o + 5] : k === 2 ? tris[o + 9] : 0);
        const lz = tris[o + 2] + (k === 1 ? tris[o + 6] : k === 2 ? tris[o + 10] : 0);
        const w = (r - first) * 9 + k * 3;
        world[w] = xf[x + 12] * lx + xf[x + 13] * ly + xf[x + 14] * lz + xf[x + 9];
        world[w + 1] = xf[x + 15] * lx + xf[x + 16] * ly + xf[x + 17] * lz + xf[x + 10];
        world[w + 2] = xf[x + 18] * lx + xf[x + 19] * ly + xf[x + 20] * lz + xf[x + 11];
      }
    }
    out.push(world);
  }
  return out;
}
