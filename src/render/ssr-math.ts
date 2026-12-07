// Screen-space reflections (plan 0.6.0): the trace and the composite as the shader (shaders/ssr.wgsl.ts) computes them,
// written once more on the CPU so tests can check where a reflection lands and what a miss leaves.
//
// The forward pass (an SSR variant) writes two targets beside the scene colour:
//   A (rgba8unorm)   the view-space normal, octahedral in xy (0…1), the roughness, and the specular weight: the
//                    factor the environment's specular term was scaled by (Fresnel times specular occlusion);
//   B (rgba16float)  that environment specular term itself, as it was added to the pixel.
// The trace marches the reflected view ray in view space from each pixel's surface, at most `steps` steps over
// `maxDistance`, projecting each point and comparing it with the depth there: a point behind the surface by less than
// `thickness` × its distance is a hit, refined by halving SSR_REFINE times. A point still in the pixel the ray starts
// from never hits (it would find the surface it leaves). Its colour comes from the opaque colour
// capture (the scene before blended draws). The confidence fades with the roughness (none at SSR_MAX_ROUGHNESS), near
// the screen's edges, with the ray's length, and for rays turning back toward the camera. The trace stores the hit's
// colour premultiplied by its confidence, so a half-resolution trace upsamples into the composite without darkening
// a reflection's edges. The composite then replaces the environment's share of the specular lighting by the
// reflection, by its confidence:
//   colour + alpha · (weight · (confidence · hit) − confidence · B),
// where alpha is the pixel's coverage: the scene colour is premultiplied (a transparent canvas clears to alpha 0), the
// reflection and B are not, and the pixel's alpha stays as it is.
// on pixels that take a reflection themselves (drawn, with a specular weight, below SSR_MAX_ROUGHNESS), so a matte
// pixel beside a polished one never takes its neighbour's, and a miss (confidence 0) leaves the pixel exactly as it
// was, the environment's response included.
//
// Depth is reverse-Z (perspective with an infinite far plane, or orthographic); positions come from the inverse of
// the projection as drawn (jittered, when TAA is on), so they match the depth buffer.

import { defineStruct } from './struct-layout.ts';

/** The passes' uniform (shaders/ssr.wgsl.ts, shaders/gl/ssr.glsl.ts), written by src/render/ssr.ts. */
export const SSR_PARAMS = defineStruct('SsrParams', [
  // The projection as drawn (jittered with TAA on) and its inverse.
  ['proj', 'mat4x4f'],
  ['invProj', 'mat4x4f'],
  // Render rectangle (width, height), then the full-resolution targets' allocated size.
  ['rect', 'vec4f'],
  // Steps, longest ray (view-space units), thickness (share of distance), trace resolution scale.
  ['trace', 'vec4f'],
  // The trace target's allocated size, then the trace rectangle (ssrTraceSize of the render rectangle).
  ['traceSize', 'vec4f'],
]);

/** Roughness at and above which a surface takes no reflection. */
export const SSR_MAX_ROUGHNESS = 0.6;
/** Halvings that refine a hit between two steps. */
export const SSR_REFINE = 4;
/** Share of the screen at each edge over which a reflection fades out. */
export const SSR_EDGE_FADE = 0.1;

/** What the trace reads besides the images: the projection as drawn, its inverse, and the quality controls. */
export interface SsrParams {
  /** Column-major projection and its inverse (16 numbers each). */
  readonly proj: ArrayLike<number>;
  readonly invProj: ArrayLike<number>;
  readonly steps: number;
  /** View-space length of the longest ray. */
  readonly maxDistance: number;
  /** How far behind the surface a point may be and still hit it, as a share of the point's distance. */
  readonly thickness: number;
}

/** One frame's images, `width` × `height` (the render rectangle is the whole of them here). */
export interface SsrFrame {
  readonly width: number;
  readonly height: number;
  /** Reverse-Z depth per pixel (0: nothing drawn). */
  readonly depth: Float32Array;
  /** Target A, 4 per pixel: octahedral normal xy in 0…1, roughness, specular weight. */
  readonly surface: Float32Array;
  /** The opaque colour capture, RGBA per pixel. */
  readonly opaque: Float32Array;
}

/** A unit vector as octahedral xy in 0…1 (what target A stores). */
export function encodeOctahedral(x: number, y: number, z: number): [number, number] {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let u = x / s, v = y / s;
  if (z < 0) {
    const ou = u, ov = v;
    u = (1 - Math.abs(ov)) * (ou >= 0 ? 1 : -1);
    v = (1 - Math.abs(ou)) * (ov >= 0 ? 1 : -1);
  }
  return [u * 0.5 + 0.5, v * 0.5 + 0.5];
}

export function decodeOctahedral(ex: number, ey: number): [number, number, number] {
  const u = ex * 2 - 1, v = ey * 2 - 1;
  let x = u, y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  const t = Math.max(-z, 0);
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** View-space position of the point drawn at uv (0…1, y down) with reverse-Z depth d. */
export function viewPosition(m: ArrayLike<number>, u: number, v: number, d: number): [number, number, number] {
  const nx = u * 2 - 1, ny = 1 - v * 2;
  const x = m[0] * nx + m[4] * ny + m[8] * d + m[12];
  const y = m[1] * nx + m[5] * ny + m[9] * d + m[13];
  const z = m[2] * nx + m[6] * ny + m[10] * d + m[14];
  const w = m[3] * nx + m[7] * ny + m[11] * d + m[15];
  return [x / w, y / w, z / w];
}

/** Where a view-space point is drawn: uv (0…1, y down), or null behind the camera. */
export function projectView(m: ArrayLike<number>, x: number, y: number, z: number): [number, number] | null {
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (cw <= 0) return null;
  return [(cx / cw) * 0.5 + 0.5, 0.5 - (cy / cw) * 0.5];
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/** Depth at uv, nearest texel (as the shader's textureLoad). */
function depthAt(f: SsrFrame, u: number, v: number): number {
  const x = Math.min(Math.max(Math.floor(u * f.width), 0), f.width - 1), y = Math.min(Math.max(Math.floor(v * f.height), 0), f.height - 1);
  return f.depth[y * f.width + x];
}

/** Whether the surface at pixel i takes a reflection: drawn, with a specular weight, below SSR_MAX_ROUGHNESS. */
function takesReflection(depth: Float32Array, surface: Float32Array, i: number): boolean {
  return depth[i] > 0 && surface[i * 4 + 3] > 0 && surface[i * 4 + 2] < SSR_MAX_ROUGHNESS;
}

/** The trace's size for a frame at `scale` (1 or 0.5) of its resolution. */
export function ssrTraceSize(width: number, height: number, scale: number): [number, number] {
  return [Math.max(1, Math.ceil(width * scale)), Math.max(1, Math.ceil(height * scale))];
}

/**
 * The reflection at each trace pixel, RGBA into `out` (ssrTraceSize of the frame at `scale`): the hit's opaque colour
 * times the confidence, and the confidence (0: a miss, or a surface that takes none). A trace pixel reads one pixel of
 * the frame, found in integers: its own at full resolution, the bottom-right of its 2 × 2 block at half (the block's
 * centre is a corner, where rounding would choose between four), and the ray starts at that pixel's centre, where its
 * depth is. The shader computes the same in float32.
 */
export function ssrTrace(f: SsrFrame, p: SsrParams, out: Float32Array, scale = 1): void {
  const { width: w, height: h } = f;
  const [tw, th] = ssrTraceSize(w, h, scale);
  const persp = p.proj[11] !== 0, step = Math.round(1 / scale);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const o = (ty * tw + tx) * 4;
      out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
      const px = Math.min(tx * step + (step >> 1), w - 1), py = Math.min(ty * step + (step >> 1), h - 1);
      const u = (px + 0.5) / w, v = (py + 0.5) / h;
      const i = py * w + px;
      if (!takesReflection(f.depth, f.surface, i)) continue;
      const d = f.depth[i], rough = f.surface[i * 4 + 2];
      const P = viewPosition(p.invProj, u, v, d);
      const N = decodeOctahedral(f.surface[i * 4], f.surface[i * 4 + 1]);
      // View direction: from the camera (perspective) or along −z (orthographic).
      let V: number[] = persp ? P.slice() : [0, 0, -1];
      const vl = Math.hypot(V[0], V[1], V[2]);
      V = V.map((c) => c / vl);
      const k = 2 * (V[0] * N[0] + V[1] * N[1] + V[2] * N[2]);
      const R = [V[0] - k * N[0], V[1] - k * N[1], V[2] - k * N[2]];
      const hit = march(f, p, P, R, px, py);
      if (hit === null) continue;
      const [hu, hv, t] = hit;
      const edge = Math.min(smoothstep(0, SSR_EDGE_FADE, hu), smoothstep(0, SSR_EDGE_FADE, 1 - hu), smoothstep(0, SSR_EDGE_FADE, hv), smoothstep(0, SSR_EDGE_FADE, 1 - hv));
      const conf = edge * (1 - smoothstep(0.5 * SSR_MAX_ROUGHNESS, SSR_MAX_ROUGHNESS, rough)) * (1 - smoothstep(0.5, 1, t / p.maxDistance))
        * (1 - smoothstep(0, 0.5, R[2]));
      const c = bilinear(f.opaque, w, h, hu, hv);
      out[o] = c[0] * conf; out[o + 1] = c[1] * conf; out[o + 2] = c[2] * conf; out[o + 3] = conf;
    }
  }
}

/** March from P (drawn at pixel sx, sy) along R: the hit's uv and ray length, or null. */
function march(f: SsrFrame, p: SsrParams, P: number[], R: number[], sx: number, sy: number): [number, number, number] | null {
  let prev = 0;
  for (let s = 1; s <= p.steps; s++) {
    const t = (p.maxDistance * s) / p.steps;
    const r = probe(f, p, P, R, t, sx, sy);
    if (r === null) return null;
    if (r > 0) {
      // Between prev and t: halve toward the crossing.
      let lo = prev, hi = t;
      for (let k = 0; k < SSR_REFINE; k++) {
        const mid = 0.5 * (lo + hi);
        const m = probe(f, p, P, R, mid, sx, sy);
        if (m !== null && m > 0) hi = mid; else lo = mid;
      }
      const q = projectView(p.proj, P[0] + R[0] * hi, P[1] + R[1] * hi, P[2] + R[2] * hi);
      return q === null ? null : [q[0], q[1], hi];
    }
    prev = t;
  }
  return null;
}

/**
 * At ray length t: null when the point leaves the screen or passes the camera; 1 behind the surface there within
 * thickness, and out of the start pixel (sx, sy); 0 otherwise.
 */
function probe(f: SsrFrame, p: SsrParams, P: number[], R: number[], t: number, sx: number, sy: number): number | null {
  const qx = P[0] + R[0] * t, qy = P[1] + R[1] * t, qz = P[2] + R[2] * t;
  const q = projectView(p.proj, qx, qy, qz);
  if (q === null || q[0] < 0 || q[0] > 1 || q[1] < 0 || q[1] > 1) return null;
  if (Math.floor(q[0] * f.width) === sx && Math.floor(q[1] * f.height) === sy) return 0;
  const d = depthAt(f, q[0], q[1]);
  if (d <= 0) return 0;
  const sz = viewPosition(p.invProj, q[0], q[1], d)[2];
  const behind = sz - qz;
  return behind > 0 && behind < p.thickness * -qz ? 1 : 0;
}

function bilinear(img: Float32Array, w: number, h: number, u: number, v: number): number[] {
  const fx = u * w - 0.5, fy = v * h - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const out = [0, 0, 0, 0];
  for (const [dx, dy, wt] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]] as const) {
    const xx = Math.min(Math.max(x0 + dx, 0), w - 1), yy = Math.min(Math.max(y0 + dy, 0), h - 1), o = (yy * w + xx) * 4;
    for (let k = 0; k < 4; k++) out[k] += img[o + k] * wt;
  }
  return out;
}

/**
 * The composite of a `width` × `height` frame: colour + alpha · (weight · trace.rgb − trace.a · B) on pixels that take
 * a reflection (colour premultiplied by alpha, the pixel's coverage, which is kept), never below 0; other pixels as
 * they are. `trace` is ssrTrace's output at `scale`, sampled
 * bilinearly at each pixel's centre (clamped to its edges, as the shader's sampler).
 */
export function ssrComposite(
  f: Pick<SsrFrame, 'width' | 'height' | 'depth' | 'surface'>, color: Float32Array, envSpecular: Float32Array, trace: Float32Array, scale: number, out: Float32Array,
): void {
  const [tw, th] = ssrTraceSize(f.width, f.height, scale);
  for (let y = 0; y < f.height; y++) {
    for (let x = 0; x < f.width; x++) {
      const i = y * f.width + x, o = i * 4;
      out[o + 3] = color[o + 3];
      if (!takesReflection(f.depth, f.surface, i)) {
        out[o] = color[o]; out[o + 1] = color[o + 1]; out[o + 2] = color[o + 2];
        continue;
      }
      const r = bilinear(trace, tw, th, ((x + 0.5) * scale) / tw, ((y + 0.5) * scale) / th);
      const weight = f.surface[o + 3];
      const a = color[o + 3];
      for (let k = 0; k < 3; k++) out[o + k] = Math.max(color[o + k] + a * (weight * r[k] - r[3] * envSpecular[o + k]), 0);
    }
  }
}
