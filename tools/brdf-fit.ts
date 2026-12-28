// Numerical reference for the BRDF of src/render/material-layout.ts and the fit of its
// single-scattering directional albedo E_ss(μ, roughness), which the shader uses to
// compensate the energy lost to multiple scattering (ARCHITECTURE §7).
//
//   node tools/brdf-fit.ts      refits and prints the constants for src/render/material-layout.ts
//                               with their measured bounds (about a minute)
//
// Integrals over the hemisphere use the visible-normal (VNDF) parametrisation of GGX
// (Heitz 2018, "Sampling the GGX Distribution of Visible Normals") as a deterministic
// change of variables: a midpoint grid over the unit disc, with the radial coordinate
// u = ρ² integrated as 1 − u = eᵗ, t uniform, because the energy a smooth surface loses
// lives in the GGX tail, in the last ~α² of u.

import { ALBEDO_FIT_Q, MIN_ROUGHNESS } from '../src/render/material-layout.ts';

/** GGX Smith Λ for a direction at cosine `mu` from the normal, α = `a`. */
export function smithLambda(mu: number, a: number): number {
  const a2 = a * a;
  return (Math.sqrt(a2 + (1 - a2) * mu * mu) / mu - 1) / 2;
}

/** GGX distribution, written independently of the shader's mirror. */
export function ggx(NoH: number, a: number): number {
  const a2 = a * a, d = NoH * NoH * (a2 - 1) + 1;
  return a2 / (Math.PI * d * d);
}

/**
 * Visits the directions l of the hemisphere around n = +z for the view direction at
 * cosine `mu` (in the xz plane), each with the value of the GGX visible-normal
 * density's change of variables: ∫ g(l) dω = Σ w · g(l) / pdf(l), pdf(l) = G1(v) D(h) / (4 NoV).
 * `visit(NoL, NoH, VoH, w)` receives w already divided by pdf(l); directions below the
 * horizon are passed with NoL ≤ 0. Symmetric about the plane of incidence: half the
 * disc is visited and the weights doubled.
 */
export function visitHemisphere(mu: number, a: number, nt: number, nphi: number,
  visit: (NoL: number, NoH: number, VoH: number, w: number) => void): void {
  const vx = Math.sqrt(Math.max(0, 1 - mu * mu)), vz = mu;
  let hx = a * vx, hz = vz;
  const len = Math.hypot(hx, hz); hx /= len; hz /= len;
  // Stretched view Vh = (hx, 0, hz); T1 = (0, 1, 0); T2 = Vh × T1 = (−hz, 0, hx).
  const s = 0.5 * (1 + hz);
  const g1v = 1 / (1 + smithLambda(mu, a));
  const tmin = Math.log(1e-15), dt = -tmin / nt;
  let total = 0;
  for (let i = 0; i < nt; i++) total += Math.exp(tmin + (i + 0.5) * dt) * dt;
  for (let i = 0; i < nt; i++) {
    const w1 = Math.exp(tmin + (i + 0.5) * dt);
    const rho = Math.sqrt(1 - w1);
    const weight = (w1 * dt) / total / nphi;
    for (let j = 0; j < nphi; j++) {
      const phi = Math.PI * ((j + 0.5) / nphi - 0.5);
      const t1 = rho * Math.cos(phi);
      let t2 = rho * Math.sin(phi);
      t2 = (1 - s) * Math.sqrt(Math.max(0, 1 - t1 * t1)) + s * t2;
      const t3 = Math.sqrt(Math.max(0, 1 - t1 * t1 - t2 * t2));
      let mx = a * (-t2 * hz + t3 * hx), my = a * t1, mz = Math.max(0, t2 * hx + t3 * hz);
      const ml = Math.hypot(mx, my, mz); mx /= ml; my /= ml; mz /= ml;
      const VoH = vx * mx + vz * mz;
      const NoL = 2 * VoH * mz - vz;
      // pdf(l) = G1(v) D(h) / (4 NoV): the sample's share of the integral is weight / pdf.
      visit(NoL, mz, VoH, (weight * 4 * mu) / (g1v * ggx(mz, a)));
    }
  }
}

/**
 * Energy lost by single scattering, 1 − E_ss(μ, roughness), of GGX with α = roughness²
 * and the height-correlated Smith term, with F = 1. Computed as the expectation of
 * 1 − G2/G1(v) over the visible normals, which stays accurate where the loss is tiny.
 */
export function singleScatterLoss(mu: number, roughness: number, nt = 384, nphi = 96): number {
  const a = roughness * roughness;
  const lv = smithLambda(mu, a);
  const g1v = 1 / (1 + lv);
  let loss = 0;
  visitHemisphere(mu, a, nt, nphi, (NoL, NoH, _VoH, w) => {
    // w carries 1/pdf; the VNDF pdf already contains G1(v) D(h), so recover the sample weight.
    const share = (w * g1v * ggx(NoH, a)) / (4 * mu);
    loss += NoL <= 0 ? share : (share * smithLambda(NoL, a)) / (1 + lv + smithLambda(NoL, a));
  });
  return loss;
}

/**
 * Directional albedo ∫ f · N·L dω over the hemisphere for the view at cosine `mu`, where
 * `fCos(NoL, NoH, VoH)` returns f · N·L (as the shader's brdfTerms does) and the visible
 * normals of GGX with α = roughness² are the change of variables.
 */
export function directionalAlbedo(mu: number, roughness: number, fCos: (NoL: number, NoH: number, VoH: number) => number, nt = 384, nphi = 96): number {
  let sum = 0;
  visitHemisphere(mu, roughness * roughness, nt, nphi, (NoL, NoH, VoH, w) => { if (NoL > 0) sum += fCos(NoL, NoH, VoH) * w; });
  return sum;
}

// --- The fit -------------------------------------------------------------------------
//
// E_ss is fitted as E = 1 − (1 − x) · P(x, r) with x = q / (Q + q), q = α tan θ_v (the
// argument of Smith's Λ), and P a polynomial of degree 4 in x and in the roughness r.
// The factor 1 − x makes E → 1 at grazing view, where E_ss does tend to 1; P is smooth.
// Coefficients are a minimax fit (Lawson's iteratively reweighted least squares) of the
// relative error of E; then the whole function is scaled by 1 + ε, ε the largest relative
// shortfall found on a finer, offset grid in single precision, so that the fitted E never
// falls below E_ss and the compensation 1/E never adds energy.

export const FIT_DEGREE = 4;

export function fitX(mu: number, r: number, q0 = ALBEDO_FIT_Q): number {
  const s = r * r * Math.sqrt(Math.max(0, 1 - mu * mu));
  return s / (q0 * mu + s);
}

function solveLeastSquares(rows: number[][], rhs: number[]): number[] {
  const n = rows[0].length;
  const N = Array.from({ length: n }, () => new Float64Array(n)), y = new Float64Array(n);
  rows.forEach((a, k) => { for (let i = 0; i < n; i++) { y[i] += a[i] * rhs[k]; for (let j = 0; j < n; j++) N[i][j] += a[i] * a[j]; } });
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(N[r][c]) > Math.abs(N[p][c])) p = r;
    [N[c], N[p]] = [N[p], N[c]]; [y[c], y[p]] = [y[p], y[c]];
    for (let r = c + 1; r < n; r++) { const f = N[r][c] / N[c][c]; for (let k = c; k < n; k++) N[r][k] -= f * N[c][k]; y[r] -= f * y[c]; }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < n; k++) s -= N[i][k] * x[k]; x[i] = s / N[i][i]; }
  return x;
}

/** P(x, r) by Horner, c[i][j] the coefficient of xⁱ rʲ; `f32` rounds every step to single precision. */
export function evalFit(c: readonly (readonly number[])[], k: number, x: number, r: number, f32 = false): number {
  const R = f32 ? Math.fround : (v: number) => v;
  let p = 0;
  for (let i = c.length - 1; i >= 0; i--) {
    let row = 0;
    for (let j = c[i].length - 1; j >= 0; j--) row = R(R(row * r) + R(c[i][j]));
    p = R(R(p * x) + row);
  }
  return R(R(k) - R(R(1 - x) * p));
}

interface Sample { r: number; mu: number; e: number }

/** E_ss on an nr × nmu grid over r ∈ [MIN_ROUGHNESS, 1], μ = t^muPower (denser at grazing view, where E_ss varies fastest). */
export function referenceGrid(nr: number, nmu: number, offset: boolean, nt: number, nphi: number, muPower = 1.5): Sample[] {
  const out: Sample[] = [];
  for (let i = 0; i < nr; i++) {
    const tr = offset ? (i + 0.5) / nr : i / (nr - 1);
    const r = MIN_ROUGHNESS + (1 - MIN_ROUGHNESS) * tr;
    for (let j = 0; j < nmu; j++) {
      const tm = offset ? (j + 0.5) / nmu : j / (nmu - 1);
      const mu = Math.max(1e-4, tm ** muPower);
      out.push({ r, mu, e: 1 - singleScatterLoss(mu, r, nt, nphi) });
    }
  }
  return out;
}

/** E_ss along the four edges of the domain, n points each (μ = t^1.5 along the roughness edges). */
export function edgeGrid(n: number, nt: number, nphi: number): Sample[] {
  const out: Sample[] = [];
  const at = (r: number, mu: number) => out.push({ r, mu, e: 1 - singleScatterLoss(mu, r, nt, nphi) });
  for (let k = 0; k < n; k++) {
    const t = k / (n - 1);
    at(MIN_ROUGHNESS, Math.max(1e-4, t ** 1.5)); at(1, Math.max(1e-4, t ** 1.5));
    at(MIN_ROUGHNESS + (1 - MIN_ROUGHNESS) * t, 1e-4); at(MIN_ROUGHNESS + (1 - MIN_ROUGHNESS) * t, 1);
  }
  return out;
}

export function fitAlbedo(pts: readonly Sample[], iterations = 40): number[][] {
  const d = FIT_DEGREE;
  const X = pts.map((p) => fitX(p.mu, p.r));
  const basis = (x: number, r: number) => { const o: number[] = []; for (let i = 0; i <= d; i++) for (let j = 0; j <= d; j++) o.push(x ** i * r ** j); return o; };
  let lw = pts.map(() => 1);
  let c: number[] = [];
  for (let it = 0; it < iterations; it++) {
    const rows: number[][] = [], rhs: number[] = [];
    pts.forEach((p, k) => {
      const w = (Math.sqrt(lw[k]) * (1 - X[k])) / p.e;
      rows.push(basis(X[k], p.r).map((v) => w * v));
      rhs.push((w * (1 - p.e)) / (1 - X[k]));
    });
    c = solveLeastSquares(rows, rhs);
    const m = toMatrix(c);
    const err = pts.map((p, k) => Math.abs(p.e / evalFit(m, 1, X[k], p.r) - 1));
    const mean = err.reduce((a, v, k) => a + lw[k] * v, 0) / pts.length;
    lw = lw.map((w, k) => (w * err[k]) / mean + 1e-12);
  }
  return toMatrix(c);
}

function toMatrix(c: readonly number[]): number[][] {
  const d = FIT_DEGREE, m: number[][] = [];
  for (let i = 0; i <= d; i++) m.push(c.slice(i * (d + 1), (i + 1) * (d + 1)));
  return m;
}

/** Largest relative shortfall E_ss / E_fit − 1 (> 0 would add energy) and largest excess, single precision. */
export function fitBounds(c: readonly (readonly number[])[], k: number, pts: readonly Sample[]): { over: number; under: number; overAt: Sample; underAt: Sample } {
  let over = -Infinity, under = Infinity, overAt = pts[0], underAt = pts[0];
  for (const p of pts) {
    const e = evalFit(c, k, Math.fround(fitX(Math.fround(p.mu), Math.fround(p.r))), Math.fround(p.r), true);
    const v = p.e / e - 1;
    if (v > over) { over = v; overAt = p; }
    if (v < under) { under = v; underAt = p; }
  }
  return { over, under, overAt, underAt };
}

const round7 = (v: number) => Number(v.toPrecision(7));

if (import.meta.main) {
  const t0 = performance.now();
  const fitGrid = referenceGrid(64, 64, false, 384, 96);
  const raw = fitAlbedo(fitGrid);
  // Checked between the fitting points, at both μ spacings, and on the edges of the domain.
  const check = [referenceGrid(40, 40, true, 1024, 160), referenceGrid(40, 40, true, 1024, 160, 1), edgeGrid(161, 1024, 160)].flat();
  // Scale by 1 + ε so the fitted E never falls below E_ss (rounded coefficients, single precision).
  let c = raw.map((row) => row.map(round7)), k = 1;
  const b0 = fitBounds(c, 1, check);
  const eps = Math.max(0, b0.over) + 2e-4;
  c = raw.map((row) => row.map((v) => round7(v * (1 + eps))));
  k = round7(1 + eps);
  const b = fitBounds(c, k, check);
  console.log(`// fitted in ${((performance.now() - t0) / 1000).toFixed(0)} s on ${fitGrid.length} points, checked on ${check.length}`);
  console.log(`// two-sided fit: E_ss / E_fit − 1 in [${b0.under.toFixed(5)}, ${b0.over.toFixed(5)}]; margin ε = ${eps.toFixed(5)}`);
  console.log(`// as published: E_ss / E_fit − 1 in [${b.under.toFixed(5)}, ${b.over.toFixed(5)}] (worst shortfall at r ${b.underAt.r.toFixed(3)}, μ ${b.underAt.mu.toFixed(4)})`);
  console.log(`export const ALBEDO_FIT_K = ${k};`);
  console.log(`export const ALBEDO_FIT: readonly (readonly number[])[] = [\n${c.map((row) => `  [${row.join(', ')}],`).join('\n')}\n];`);
}
