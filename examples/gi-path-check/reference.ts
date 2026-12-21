// Answers for the path tracer worked out without its code: quadratures of the diffuse lobe, and a brute-force camera
// image on the CPU traversal with the producer's light formulas.

import { DiffuseMesh } from '../../src/gi/geometry.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';
import type { DiffuseGiMesh } from '../../src/gi/index.ts';
import type { Vec3 } from './scenes.ts';

const F0 = 0.04;

/** (1 − F0)(1 − (1 − V·H)⁵), with cosine `vl` between the view and the light directions. */
export function lobe(vl: number): number {
  const m = 1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 + 0.5 * vl)));
  return (1 - F0) * (1 - m ** 5);
}

/** The directional albedo of a white surface seen along its normal, under uniform light: ∫ lobe cos / π dω. */
export function furnaceAlbedo(steps = 2000): number {
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const theta = (i + 0.5) / steps * Math.PI / 2;
    sum += lobe(Math.cos(theta)) * 2 * Math.sin(theta) * Math.cos(theta);
  }
  return sum * (Math.PI / 2) / steps;
}

/**
 * The radiance a glowing sphere's inner surface sends along its normal. Every point of the sphere is alike, and a chord
 * meets it at one angle at both ends, so the radiance depends on that angle only: L(v) = e + ρ ∫ lobe(v·l) L(n·l)
 * cos / π dω, iterated to its fixed point on a midpoint grid of angles.
 */
export function sphereRadiance(emission: number, albedo: number, angles = 48, turns = 48): number {
  const theta = Array.from({ length: angles }, (_, i) => (i + 0.5) / angles * Math.PI / 2);
  let radiance = new Array<number>(angles).fill(emission);
  const weight = theta.map(t => 2 * Math.sin(t) * Math.cos(t) * (Math.PI / 2) / angles);
  const value = (view: number): number => {
    let sum = 0;
    for (let i = 0; i < angles; i++) {
      let mean = 0;
      for (let k = 0; k < turns; k++) {
        const phi = (k + 0.5) / turns * Math.PI * 2;
        mean += lobe(Math.sin(view) * Math.sin(theta[i]) * Math.cos(phi) + Math.cos(view) * Math.cos(theta[i]));
      }
      sum += mean / turns * radiance[i] * weight[i];
    }
    return emission + albedo * sum;
  };
  for (let iteration = 0; iteration < 80; iteration++) {
    const next = theta.map(value);
    const moved = Math.max(...next.map((v, i) => Math.abs(v - radiance[i])));
    radiance = next;
    if (moved < 1e-9) break;
  }
  return value(0);
}

export interface View { readonly position: Vec3; readonly target: Vec3; readonly up: Vec3; readonly fovY: number }

/** The primary direction through (x, y) in pixels. */
export function direction(view: View, width: number, height: number, x: number, y: number): Vec3 {
  const f = view.target.map((t, k) => t - view.position[k]) as Vec3;
  const unit = (v: Vec3): Vec3 => { const l = Math.hypot(...v); return [v[0] / l, v[1] / l, v[2] / l]; };
  const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const forward = unit(f), right = unit(cross(forward, view.up)), up = cross(right, forward);
  const t = Math.tan(view.fovY / 2), sx = (2 * x / width - 1) * t * width / height, sy = (1 - 2 * y / height) * t;
  return unit([0, 1, 2].map(k => forward[k] + right[k] * sx + up[k] * sy) as Vec3);
}

export interface PointLight { readonly position: Vec3; readonly intensity: number; readonly color: Vec3 }

/**
 * A camera image by brute force: jittered pixels, cosine-sampled bounces, one shadow ray per point light, no roulette.
 * `lit` surfaces reflect and scatter; the next one only emits.
 */
export function cpuImage(sources: readonly DiffuseGiMesh[], lights: readonly PointLight[], sky: Vec3, view: View,
  width: number, height: number, samples: number, lit: number): Float64Array {
  const meshes = sources.map(m => new DiffuseMesh(m));
  const query = new ProbeRayQuery(new ProbeScene(meshes, sources));
  const ray = new Float64Array(8), shadow = new Float64Array(8), image = new Float64Array(width * height * 3);
  let state = 12345;
  const random = (): number => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  for (let p = 0; p < width * height; p++) {
    for (let s = 0; s < samples; s++) {
      let d = direction(view, width, height, p % width + random(), Math.floor(p / width) + random());
      ray.set([...view.position, ...d, 1e6, 0]);
      const weight: Vec3 = [1, 1, 1];
      for (let vertex = 0; vertex <= lit; vertex++) {
        if (!query.closest(meshes, ray)) {
          for (let c = 0; c < 3; c++) image[p * 3 + c] += weight[c] * sky[c];
          break;
        }
        const mesh = meshes[query.mesh];
        if (!query.front && !mesh.doubleSided) break;
        for (let c = 0; c < 3; c++) image[p * 3 + c] += weight[c] * mesh.emission[c];
        if (vertex === lit) break;
        const k = query.triangle * 3, side = query.front ? 1 : -1, r = mesh.rotation, m = mesh.normals;
        const n: Vec3 = [0, 1, 2].map(a => side * (r[a * 3] * m[k] + r[a * 3 + 1] * m[k + 1] + r[a * 3 + 2] * m[k + 2])) as Vec3;
        const x = [0, 1, 2].map(a => ray[a] + d[a] * query.distance + n[a] * 1e-6 - d[a] * 1e-6) as Vec3;
        for (const light of lights) {
          const to = light.position.map((v, a) => v - x[a]) as Vec3, far = Math.hypot(...to);
          const l = to.map(v => v / far) as Vec3, cosine = n[0] * l[0] + n[1] * l[1] + n[2] * l[2];
          if (cosine <= 0) continue;
          shadow.set([...x, ...l, far - 1e-6, 0]);
          if (query.blocked(shadow)) continue;
          const e = light.intensity * cosine / Math.max(1e-4, far * far) * lobe(-(d[0] * l[0] + d[1] * l[1] + d[2] * l[2])) / Math.PI;
          for (let c = 0; c < 3; c++) image[p * 3 + c] += weight[c] * mesh.albedo[c] * light.color[c] * e;
        }
        const u = random(), angle = random() * Math.PI * 2, a = Math.sqrt(u) * Math.cos(angle), b = Math.sqrt(u) * Math.sin(angle);
        const h = Math.sqrt(1 - u);
        const helper: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
        const t: Vec3 = [helper[1] * n[2] - helper[2] * n[1], helper[2] * n[0] - helper[0] * n[2], helper[0] * n[1] - helper[1] * n[0]];
        const length = Math.hypot(...t);
        const bt: Vec3 = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
        const next = [0, 1, 2].map(q => n[q] * h + t[q] / length * a + bt[q] / length * b) as Vec3;
        const fresnel = lobe(-(d[0] * next[0] + d[1] * next[1] + d[2] * next[2]));
        for (let c = 0; c < 3; c++) weight[c] *= mesh.albedo[c] * fresnel;
        d = next;
        ray.set([...x, ...d, 1e6, 0]);
      }
    }
    for (let c = 0; c < 3; c++) image[p * 3 + c] /= samples;
  }
  return image;
}
