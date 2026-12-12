// Where screen-space reflections should land in the SSR check's scenes (examples/ssr-check), from the CPU twin of the
// trace (examples/support/ssr/ssr-math.ts). The scenes are made of floor patches on the plane y = 0 and axis-aligned boxes, so
// each pixel's surface is found by casting a ray through the pixel's centre, exactly, instead of reading the GPU's
// buffers: depth (reverse-Z, through the camera's projection), the view-space normal, the roughness and whether the
// surface takes a reflection. The boxes that are markers carry colour 1 in the opaque capture and everything else 0,
// so the twin's trace and composite give, per pixel, the confidence with which a marker is seen in the reflection.
// test/render/temporal-measures.test.ts checks the cast and the mirror on a known setup.

import { encodeOctahedral, ssrComposite, ssrTrace, type SsrFrame, type SsrParams } from '../support/ssr/ssr-math.ts';
import { invert4 } from '../shared/temporal-measures.ts';

/** A rectangle of floor on y = 0, from (x0, z0) to (x1, z1). */
export interface FloorPatch {
  readonly x0: number;
  readonly z0: number;
  readonly x1: number;
  readonly z1: number;
  readonly roughness: number;
}

/** An axis-aligned box from its centre and half extents. */
export interface MarkerBox {
  readonly center: readonly [number, number, number];
  readonly half: readonly [number, number, number];
  /** A marker shows in the opaque capture with colour 1; other boxes with 0. */
  readonly marker: boolean;
}

export interface ExpectedScene {
  readonly floor: readonly FloorPatch[];
  readonly boxes: readonly MarkerBox[];
}

/** The camera matrices as drawn (column-major): view (world to view) and projection. */
export interface DrawnCamera {
  readonly view: ArrayLike<number>;
  readonly proj: ArrayLike<number>;
}

/** Roughness of the boxes' faces in the frame: above SSR_MAX_ROUGHNESS, so they take no reflection themselves. */
const BOX_ROUGHNESS = 1;

/** A frame of `scene` seen through `camera` at `width` × `height`, as the SSR passes would read it. */
export function castFrame(scene: ExpectedScene, camera: DrawnCamera, width: number, height: number): SsrFrame {
  const vp = mul4(camera.proj, camera.view), inv = new Float64Array(16);
  if (!invert4(vp, inv)) throw new Error('castFrame: the camera has no inverse');
  const depth = new Float32Array(width * height), surface = new Float32Array(width * height * 4), opaque = new Float32Array(width * height * 4);
  const v = camera.view;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = ((x + 0.5) / width) * 2 - 1, ny = 1 - ((y + 0.5) / height) * 2;
      // Two points of the pixel's ray, at reverse-Z depths 1 (the near plane) and 0.5.
      const a = unproject(inv, nx, ny, 1), b = unproject(inv, nx, ny, 0.5);
      const dir = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      let best = Infinity, normal: number[] = [0, 1, 0], rough = 1, weight = 0, colour = 0;
      // The floor.
      if (dir[1] !== 0) {
        const t = -a[1] / dir[1];
        if (t > 0) {
          const px = a[0] + dir[0] * t, pz = a[2] + dir[2] * t;
          for (const f of scene.floor) {
            if (px >= f.x0 && px <= f.x1 && pz >= f.z0 && pz <= f.z1 && t < best) {
              best = t; normal = [0, 1, 0]; rough = f.roughness; weight = 1; colour = 0;
            }
          }
        }
      }
      for (const box of scene.boxes) {
        const hit = slab(a, dir, box);
        if (hit !== null && hit[0] < best) {
          best = hit[0]; normal = hit[1]; rough = BOX_ROUGHNESS; weight = 0; colour = box.marker ? 1 : 0;
        }
      }
      if (best === Infinity) continue;
      const wx = a[0] + dir[0] * best, wy = a[1] + dir[1] * best, wz = a[2] + dir[2] * best;
      const clip = transform(vp, wx, wy, wz);
      const i = y * width + x;
      depth[i] = clip[2] / clip[3];
      const n = [v[0] * normal[0] + v[4] * normal[1] + v[8] * normal[2], v[1] * normal[0] + v[5] * normal[1] + v[9] * normal[2], v[2] * normal[0] + v[6] * normal[1] + v[10] * normal[2]];
      const l = Math.hypot(n[0], n[1], n[2]);
      const [ox, oy] = encodeOctahedral(n[0] / l, n[1] / l, n[2] / l);
      surface[i * 4] = ox; surface[i * 4 + 1] = oy; surface[i * 4 + 2] = rough; surface[i * 4 + 3] = weight;
      opaque[i * 4] = colour; opaque[i * 4 + 1] = colour; opaque[i * 4 + 2] = colour; opaque[i * 4 + 3] = 1;
    }
  }
  return { width, height, depth, surface, opaque };
}

/**
 * Per pixel, the confidence × marker colour the twin's trace (at `scale`, 1 or 0.5) and composite give a surface that
 * takes a reflection: 0 where no marker is seen in it, up to 1.
 */
export function expectedReflection(frame: SsrFrame, proj: ArrayLike<number>, trace: Omit<SsrParams, 'proj' | 'invProj'>, scale: number): Float32Array {
  const invProj = new Float64Array(16);
  if (!invert4(proj, invProj)) throw new Error('expectedReflection: the projection has no inverse');
  const tw = Math.max(1, Math.ceil(frame.width * scale)), th = Math.max(1, Math.ceil(frame.height * scale));
  const traced = new Float32Array(tw * th * 4);
  ssrTrace(frame, { ...trace, proj, invProj }, traced, scale);
  const n = frame.width * frame.height;
  const colour = new Float32Array(n * 4), env = new Float32Array(n * 4), out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) colour[i * 4 + 3] = 1;
  ssrComposite(frame, colour, env, traced, scale, out);
  const result = new Float32Array(n);
  for (let i = 0; i < n; i++) result[i] = out[i * 4];
  return result;
}

/** Pixels of an expected reflection at or above `level`. */
export function reflectionMask(expected: Float32Array, level: number): Uint8Array {
  const m = new Uint8Array(expected.length);
  for (let i = 0; i < expected.length; i++) if (expected[i] >= level) m[i] = 1;
  return m;
}

function unproject(inv: ArrayLike<number>, nx: number, ny: number, d: number): number[] {
  const p = transform4(inv, nx, ny, d, 1);
  return [p[0] / p[3], p[1] / p[3], p[2] / p[3]];
}

function transform(m: ArrayLike<number>, x: number, y: number, z: number): number[] {
  return transform4(m, x, y, z, 1);
}

function transform4(m: ArrayLike<number>, x: number, y: number, z: number, w: number): number[] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

/** a × b, column-major. */
export function mul4(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    out[c * 4 + r] = s;
  }
  return out;
}

/** Nearest entry of the ray o + t·d (t > 0) into the box, with the face's world normal. */
function slab(o: number[], d: number[], box: MarkerBox): [number, number[]] | null {
  let tmin = -Infinity, tmax = Infinity, axis = -1, sign = 0;
  for (let k = 0; k < 3; k++) {
    const lo = box.center[k] - box.half[k], hi = box.center[k] + box.half[k];
    if (d[k] === 0) {
      if (o[k] < lo || o[k] > hi) return null;
      continue;
    }
    let t0 = (lo - o[k]) / d[k], t1 = (hi - o[k]) / d[k], s = -1;
    if (t0 > t1) { const t = t0; t0 = t1; t1 = t; s = 1; }
    if (t0 > tmin) { tmin = t0; axis = k; sign = s; }
    tmax = Math.min(tmax, t1);
    if (tmin > tmax) return null;
  }
  if (tmin <= 0 || axis < 0) return null;
  const n = [0, 0, 0];
  n[axis] = sign;
  return [tmin, n];
}
