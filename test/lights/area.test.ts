// The area lights' numbers on the CPU: the form factor against closed forms, and area-math.ts (the twin of the
// shaders, with the fitted LTC table) against a numerical integration of the engine's BRDF over the rectangle.

import assert from 'node:assert/strict';
import test from 'node:test';
import * as brdf from '../../src/render/material-layout.ts';
import { areaShade, formFactor, ltcAt, type V3 } from '../../src/lights/area-math.ts';

/** ∫∫ of the BRDF over a rectangle of unit radiance, as seen from the origin with normal +z. */
function numeric(corners: readonly V3[], NoV: number, roughness: number, f0: number, albedo: number, n = 160): { diffuse: number; specular: number } {
  const [a, b, , d] = corners;
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
  const nl = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const area = Math.hypot(...nl);
  const V = [Math.sqrt(1 - NoV * NoV), 0, NoV];
  const alpha = roughness * roughness, ms = brdf.energyCompensation(f0, brdf.specularAlbedo(NoV, roughness));
  let diffuse = 0, specular = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const s = (i + 0.5) / n, t = (j + 0.5) / n;
    const p = [0, 1, 2].map(k => a[k] + u[k] * s + v[k] * t);
    const r = Math.hypot(p[0], p[1], p[2]);
    const L = p.map(x => x / r);
    if (L[2] <= 0) continue;
    const dw = Math.abs(nl[0] * L[0] + nl[1] * L[1] + nl[2] * L[2]) / (r * r) / (n * n);
    const h = [L[0] + V[0], L[1] + V[1], L[2] + V[2]], hl = Math.hypot(h[0], h[1], h[2]);
    const NoH = h[2] / hl, VoH = (V[0] * h[0] + V[1] * h[1] + V[2] * h[2]) / hl;
    const w = brdf.schlickWeight(VoH);
    diffuse += albedo * 0.96 * (1 - w) / Math.PI * L[2] * dw;
    specular += (f0 + (1 - f0) * w) * brdf.distributionGgx(NoH, alpha) * brdf.visibilitySmithGgxCorrelated(NoV, L[2], alpha) * L[2] * ms * dw;
  }
  assert.ok(area > 0);
  return { diffuse, specular };
}

/** A rectangle facing the origin, its centre `distance` away at `elevation` and `azimuth` degrees. */
function rect(distance: number, elevation: number, azimuth: number, halfWidth: number, halfHeight: number): V3[] {
  const e = elevation * Math.PI / 180, z = azimuth * Math.PI / 180;
  const c = [distance * Math.cos(e) * Math.cos(z), distance * Math.cos(e) * Math.sin(z), distance * Math.sin(e)];
  const right = [-Math.sin(z), Math.cos(z), 0], up = [-Math.sin(e) * Math.cos(z), -Math.sin(e) * Math.sin(z), Math.cos(e)];
  return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([x, y]) =>
    [0, 1, 2].map(k => c[k] + right[k] * x * halfWidth + up[k] * y * halfHeight) as unknown as V3);
}

const CASES: readonly (readonly [string, V3[]])[] = [
  ['overhead', rect(1, 90, 0, 0.5, 0.5)],
  ['mirror side, 45°', rect(2, 45, 180, 0.5, 0.5)],
  ['4 m away', rect(4, 45, 180, 0.5, 0.5)],
  ['partly below the horizon', rect(1.5, 8, 180, 0.6, 0.6)],
  ['to the side, 30°', rect(2, 30, 90, 1, 0.3)],
];

test('form factor: a square seen from below its centre, and one the horizon halves', () => {
  // The closed form for a rectangle's corner (Howell's catalogue, B-4): a 1 × 1 square at height 1, four quarters.
  const X = 0.5, Y = 0.5;
  const corner = (X / Math.sqrt(1 + X * X) * Math.atan(Y / Math.sqrt(1 + X * X)) + Y / Math.sqrt(1 + Y * Y) * Math.atan(X / Math.sqrt(1 + Y * Y))) / (2 * Math.PI);
  assert.ok(Math.abs(formFactor([[-0.5, -0.5, 1], [0.5, -0.5, 1], [0.5, 0.5, 1], [-0.5, 0.5, 1]]) - 4 * corner) < 1e-9);
  // A vertical square centred on the horizon gives what its upper half gives.
  const whole = formFactor([[1, -0.5, -0.5], [1, 0.5, -0.5], [1, 0.5, 0.5], [1, -0.5, 0.5]]);
  const upper = formFactor([[1, -0.5, 0], [1, 0.5, 0], [1, 0.5, 0.5], [1, -0.5, 0.5]]);
  assert.ok(upper > 0.01 && Math.abs(whole - upper) < 1e-9);
  assert.equal(formFactor([[1, -0.5, -1], [1, 0.5, -1], [1, 0.5, -0.1], [1, -0.5, -0.1]]), 0);
});

test('area light: diffuse and specular against the integration, by roughness and view angle', () => {
  // [roughness, N·V, the largest error of the specular term as a share of the light's peak at this roughness]
  const BOUNDS: readonly (readonly [number, number, number])[] = [
    [0.25, 1, 0.01], [0.25, 0.707, 0.02], [0.25, 0.3, 0.05],
    [0.5, 1, 0.015], [0.5, 0.707, 0.04], [0.5, 0.3, 0.12],
    [0.8, 1, 0.01], [0.8, 0.707, 0.02], [0.8, 0.3, 0.02],
    [1, 1, 0.01], [1, 0.707, 0.01], [1, 0.3, 0.01],
  ];
  for (const [roughness, NoV, bound] of BOUNDS) {
    for (const [name, corners] of CASES) {
      // A metal: the specular term alone, f0 0.9.
      const want = numeric(corners, NoV, roughness, 0.9, 0), got = areaShade(corners, NoV, roughness, 0.9, 0);
      assert.ok(Math.abs(got.specular - want.specular) <= bound, `${name}, roughness ${roughness}, NoV ${NoV}: ${got.specular} against ${want.specular}`);
      // The diffuse term leaves out the engine's (1 − V·H)⁵ weight: nothing head on, up to 17 % at a grazing view.
      const d = numeric(corners, NoV, roughness, 0.04, 0.8), g = areaShade(corners, NoV, roughness, 0.04, 0.8);
      const relative = Math.abs(g.diffuse - d.diffuse) / d.diffuse;
      assert.ok(relative <= (NoV === 1 ? 0.002 : NoV > 0.5 ? 0.03 : 0.18), `${name}, NoV ${NoV}: diffuse ${g.diffuse} against ${d.diffuse}`);
    }
  }
});

test('LTC table: a rough lobe seen head on is nearly the clamped cosine, a smooth one narrow', () => {
  const rough = ltcAt([], 1, 1), smooth = ltcAt([], 0.1, 1);
  // M⁻¹ = [[a,0,b],[0,c,0],[d,0,1]]: symmetric head on, and a narrow lobe needs a large inverse scale.
  assert.ok(Math.abs(rough[1]) < 1e-3 && Math.abs(rough[3]) < 1e-3 && Math.abs(rough[0] - rough[2]) < 0.01);
  assert.ok(smooth[0] > 50 && rough[0] < 3, `${smooth[0]} ${rough[0]}`);
  assert.ok(smooth[4] > 0.99 && smooth[5] < 0.001);
});

test('a rectangle wholly below the surface\'s horizon lights it with nothing, highlight included', () => {
  // The fitted distribution reaches below the horizon at a slanted view; without clipping there first, a rough metal
  // seen at N·V 0.3 took 0.03 to 0.09 from a panel behind its own plane.
  const panel: V3[] = [[-2, -0.5, -1.05], [-2, 0.5, -1.05], [-2, 0.5, -0.05], [-2, -0.5, -0.05]];
  for (const roughness of [0.1, 0.3, 0.5, 0.8]) for (const NoV of [1, 0.7, 0.3, 0.1]) {
    const got = areaShade(panel, NoV, roughness, 0.9, 0.8);
    assert.equal(got.specular, 0, `roughness ${roughness}, NoV ${NoV}: ${got.specular}`);
    assert.equal(got.diffuse, 0);
  }
});
