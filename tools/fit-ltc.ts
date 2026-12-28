// Fits the linearly transformed cosines table of the area lights (src/lights/ltc-table.ts) from the engine's own GGX
// lobe (src/render/material-layout.ts): node tools/fit-ltc.ts. Deterministic: fixed stratified samples and a fixed search.
//
// Method: E. Heitz, J. Dupuy, S. Hill and D. Neubelt, "Real-Time Polygonal-Light Shading with Linearly Transformed
// Cosines", SIGGRAPH 2016. For each roughness and view angle a matrix M turns the clamped cosine distribution into the
// shape of D · V · N·L. The table holds M⁻¹ = [[a,0,b],[0,c,0],[d,0,1]], the lobe's integral n and the part fr of it
// weighted by Schlick's (1 − V·H)⁵, so that a specular colour gives f0 · n + (1 − f0) · fr. No published table is read.

import { writeFileSync } from 'node:fs';
import { MIN_ROUGHNESS, distributionGgx, schlickWeight, visibilitySmithGgxCorrelated } from '../src/render/material-layout.ts';

const SIZE = 32;
/** Strata per side of each sample set. */
const N = 24;
type V3 = [number, number, number];

const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };

/** D · V · N·L at light direction L and its sampling density when half vectors follow D · N·H. */
function lobe(V: V3, L: V3, a: number): { value: number; pdf: number; weight: number } {
  if (L[2] <= 0) return { value: 0, pdf: 0, weight: 0 };
  const H = norm([V[0] + L[0], V[1] + L[1], V[2] + L[2]]);
  const NoH = Math.max(H[2], 0), VoH = Math.max(dot(V, H), 1e-6);
  const D = distributionGgx(NoH, a);
  return { value: D * visibilitySmithGgxCorrelated(V[2], L[2], a) * L[2], pdf: (D * NoH) / (4 * VoH), weight: schlickWeight(VoH) };
}

interface Ltc { m: number[]; inv: number[]; det: number }

/** M = [X Y Z] · [[m11,0,m13],[0,m22,0],[0,0,1]] with Z the lobe's mean direction. */
function ltc(Z: V3, m11: number, m22: number, m13: number): Ltc {
  const X: V3 = [Z[2], 0, -Z[0]];
  const m = [
    X[0] * m11, 0, X[0] * m13 + Z[0],
    0, m22, 0,
    X[2] * m11, 0, X[2] * m13 + Z[2],
  ];
  const det = m[0] * (m[4] * m[8]) - m[2] * (m[4] * m[6]);
  const inv = [
    (m[4] * m[8]) / det, 0, -(m[2] * m[4]) / det,
    0, (m[0] * m[8] - m[2] * m[6]) / det, 0,
    -(m[4] * m[6]) / det, 0, (m[0] * m[4]) / det,
  ];
  return { m, inv, det };
}

function ltcDensity(t: Ltc, L: V3): number {
  const i = t.inv;
  const x = i[0] * L[0] + i[2] * L[2], y = i[4] * L[1], z = i[6] * L[0] + i[8] * L[2];
  const l2 = x * x + y * y + z * z, l = Math.sqrt(l2);
  // Do(w / |w|) · |det M⁻¹| / |M⁻¹ L|³ with the normalised clamped cosine Do = max(z, 0) / π.
  return Math.max(z, 0) / l / Math.PI / Math.abs(t.det) / (l2 * l);
}

const lobeDirs: V3[] = [];

/** The lobe's samples for V: directions drawn from it, and its integral, Fresnel part and mean direction. */
function survey(V: V3, a: number): { n: number; fr: number; mean: V3 } {
  lobeDirs.length = 0;
  let n = 0, fr = 0;
  const mean: V3 = [0, 0, 0];
  const fine = N * 2;
  for (let i = 0; i < fine; i++) for (let j = 0; j < fine; j++) {
    const u = (i + 0.5) / fine, phi = (2 * Math.PI * (j + 0.5)) / fine;
    const c = Math.sqrt((1 - u) / (1 + (a * a - 1) * u)), s = Math.sqrt(1 - c * c);
    const H: V3 = [s * Math.cos(phi), s * Math.sin(phi), c];
    const k = 2 * dot(V, H);
    const L: V3 = [k * H[0] - V[0], k * H[1] - V[1], k * H[2] - V[2]];
    const f = lobe(V, L, a);
    if (f.pdf <= 0) continue;
    const w = f.value / f.pdf / (fine * fine);
    n += w; fr += w * f.weight;
    mean[0] += w * L[0]; mean[2] += w * L[2];
    if (i % 2 === 0 && j % 2 === 0) lobeDirs.push(L);
  }
  return { n, fr, mean: norm(mean) };
}

/** The paper's error: |lobe − n · ltc|³ over samples of both, each weighted by the sum of the two densities. */
function error(t: Ltc, V: V3, a: number, n: number): number {
  let sum = 0;
  const add = (L: V3): void => {
    const f = lobe(V, L, a), d = ltcDensity(t, L);
    const pdf = f.pdf + d;
    if (pdf > 0) { const e = Math.abs(f.value - n * d); sum += (e * e * e) / pdf; }
  };
  for (const L of lobeDirs) add(L);
  const m = t.m;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const u = (i + 0.5) / N, phi = (2 * Math.PI * (j + 0.5)) / N;
    const r = Math.sqrt(u);
    const w: V3 = [r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u)];
    add(norm([m[0] * w[0] + m[2] * w[2], m[4] * w[1], m[6] * w[0] + m[8] * w[2]]));
  }
  return sum / (N * N);
}

function nelderMead(f: (p: number[]) => number, start: number[], step: number, iterations: number): number[] {
  const n = start.length;
  const points = [start.slice()];
  for (let k = 0; k < n; k++) { const p = start.slice(); p[k] += step; points.push(p); }
  const values = points.map(f);
  const along = (c: number[], p: number[], s: number): number[] => c.map((v, k) => v + s * (v - p[k]));
  for (let it = 0; it < iterations; it++) {
    const order = values.map((_, i) => i).sort((i, j) => values[i] - values[j]);
    const best = order[0], worst = order[n], second = order[n - 1];
    const c = new Array<number>(n).fill(0);
    for (const i of order.slice(0, n)) for (let k = 0; k < n; k++) c[k] += points[i][k] / n;
    const r = along(c, points[worst], 1), fr = f(r);
    if (fr < values[best]) {
      const e = along(c, points[worst], 2), fe = f(e);
      points[worst] = fe < fr ? e : r; values[worst] = Math.min(fe, fr);
    } else if (fr < values[second]) {
      points[worst] = r; values[worst] = fr;
    } else {
      const q = along(c, points[worst], -0.5), fq = f(q);
      if (fq < values[worst]) { points[worst] = q; values[worst] = fq; continue; }
      for (let i = 0; i <= n; i++) if (i !== best) {
        points[i] = points[i].map((v, k) => points[best][k] + 0.5 * (v - points[best][k]));
        values[i] = f(points[i]);
      }
    }
  }
  return points[values.indexOf(Math.min(...values))];
}

function halfBits(v: number): number {
  const f = new Float32Array([v]), u = new Uint32Array(f.buffer)[0];
  const sign = (u >>> 16) & 0x8000, e = ((u >>> 23) & 0xff) - 112, m = u & 0x7fffff;
  if (e >= 31) return sign | 0x7bff;
  if (e <= 0) return e < -10 ? sign : sign | (((m | 0x800000) >> (14 - e)) + (((m | 0x800000) >> (13 - e)) & 1));
  return sign | (((e << 10) | (m >> 13)) + ((m >> 12) & 1));
}

export function fitTable(): Float32Array {
  const table = new Float32Array(SIZE * SIZE * 6);
  // Roughness from rough to smooth, so each fit starts from its neighbour's (the lobe changes little between them).
  const warm: number[][] = [];
  for (let x = SIZE - 1; x >= 0; x--) {
    const roughness = Math.max(x / (SIZE - 1), MIN_ROUGHNESS), a = roughness * roughness;
    for (let y = 0; y < SIZE; y++) {
      const s = y / (SIZE - 1), NoV = Math.max(1 - s * s, 0.02);
      const V: V3 = [Math.sqrt(1 - NoV * NoV), 0, NoV];
      const { n, fr, mean } = survey(V, a);
      const straight = y === 0;
      const Z: V3 = straight ? [0, 0, 1] : mean;
      const shape = (p: number[]): Ltc => {
        const m11 = Math.max(Math.abs(p[0]), 1e-4);
        return ltc(Z, m11, straight ? m11 : Math.max(Math.abs(p[1]), 1e-4), straight ? 0 : p[2]);
      };
      const before = warm[y] ?? [a, a, 0];
      // Searched in units of a, so that the step suits a mirror and a rough surface alike.
      const fit = (from: number[]): number[] => nelderMead((q) => error(shape([q[0] * a, q[1] * a, q[2]]), V, a, n), [from[0] / a, from[1] / a, from[2]], 0.25, 90);
      let q = fit(before);
      const other = y > 0 ? warm[y - 1] : [a, a, 0];
      if (other !== undefined) {
        const r = fit(other);
        if (error(shape([r[0] * a, r[1] * a, r[2]]), V, a, n) < error(shape([q[0] * a, q[1] * a, q[2]]), V, a, n)) q = r;
      }
      const p = [Math.abs(q[0] * a), Math.abs(q[1] * a), q[2]];
      warm[y] = p;
      const { inv } = shape(p);
      table.set([inv[0] / inv[8], inv[2] / inv[8], inv[4] / inv[8], inv[6] / inv[8], n, fr], (y * SIZE + x) * 6);
    }
  }
  return table;
}

if (import.meta.main) {
  const table = fitTable();
  const bytes = new Uint8Array(table.length * 2);
  table.forEach((v, i) => { const h = halfBits(v); bytes[i * 2] = h & 0xff; bytes[i * 2 + 1] = h >>> 8; });
  const text = `// Generated by tools/fit-ltc.ts from the engine's GGX lobe; do not edit. ${SIZE} roughness columns × ${SIZE} view rows
// (x = perceptual roughness, y = sqrt(1 − N·V)), six IEEE half floats a cell: M⁻¹'s a, b, c, d and the lobe's
// integral and Fresnel part (Heitz, Dupuy, Hill and Neubelt 2016).

export const LTC_SIZE = ${SIZE};

export const LTC_BASE64 =
${Buffer.from(bytes).toString('base64').match(/.{1,110}/g)!.map((l) => `  '${l}'`).join(' +\n')};
`;
  writeFileSync(new URL('../src/lights/ltc-table.ts', import.meta.url), text);
  console.log(`wrote src/lights/ltc-table.ts (${bytes.length} bytes of data)`);
}
