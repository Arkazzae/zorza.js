// The metallic-roughness BRDF (src/render/material-layout.ts, shaders/pbr.wgsl.ts):
// the WGSL functions are translated to JavaScript and compared with the CPU
// mirror, so the two cannot drift apart; the mirror is then integrated over the
// hemisphere (white furnace) to show what the multiple-scattering compensation
// does: a white metal of any roughness keeps at least 97.8 % of uniform light (for N·V ≥ 0.02)
// and never gains energy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALBEDO_FIT, ALBEDO_FIT_K, DIELECTRIC_F0, FOOTPRINT_KERNEL, FOOTPRINT_MAX, FOOTPRINT_REACH, MIN_ROUGHNESS, brdfTerms, brdfTermsSpecular,
  distributionGgx, distributionGgxFiltered, energyCompensation, footprintKernel, footprintRoughness, schlickWeight, specularAlbedo,
  visibilitySmithGgxCorrelated,
} from '../../src/render/material-layout.ts';
import { directionalAlbedo, evalFit, fitX, ggx, referenceGrid, singleScatterLoss, smithLambda } from '../../tools/brdf-fit.ts';
import pbrWgsl, { PBR_SPECULAR_WGSL } from '../../shaders/pbr.wgsl.ts';
import forwardWgsl, { loadCoatText, MODULE_CLEARCOAT, forwardModuleWgsl, forwardSpecularWgsl } from '../../shaders/forward.wgsl.ts';
import { PBR_SPECULAR_GLSL } from '../../shaders/gl/forward-specular.glsl.ts';
import { PBR_GLSL } from '../../shaders/gl/pbr.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { FEATURE_CLEARCOAT } from '../../src/render/materials.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();

/**
 * Translates the named WGSL functions (and the module's f32 constants) to JavaScript. Only
 * the subset the BRDF is written in is understood: `let`/`var`, `if`, scalar arithmetic,
 * sqrt/log/max/min/clamp/pow and `vec3f(x)`, which becomes the scalar x, so a vec3f function
 * computes one channel. Anything else fails: an unknown call throws, a swizzle gives NaN.
 */
function translate(src: string, names: readonly string[]): Record<string, (...args: number[]) => number> {
  const consts = [...src.matchAll(/^const (\w+): f32 = ([^;]+);$/gm)].map((m) => `const ${m[1]} = ${m[2]};`);
  const fns = names.map((name) => {
    const start = src.indexOf(`fn ${name}(`);
    assert.ok(start >= 0, `fn ${name} not found`);
    const open = src.indexOf('{', start);
    let depth = 0, end = open;
    for (; end < src.length; end++) {
      if (src[end] === '{') depth++;
      else if (src[end] === '}' && --depth === 0) break;
    }
    const params = /\(([^)]*)\)/.exec(src.slice(start, open))![1].split(',').map((p) => p.split(':')[0].trim()).filter(Boolean);
    const body = src.slice(open + 1, end)
      .replace(/\/\/.*$/gm, '')
      .replace(/\blet (\w+) =/g, 'const $1 =')
      .replace(/\bvar (\w+) =/g, 'let $1 =')
      .replace(/\bvec3f\(/g, 'splat(');
    assert.doesNotMatch(body, /:\s*(f32|vec\w+)|\bvec[24]|\.[xyzwrgb]\b/, `fn ${name} leaves the translatable subset`);
    return `function ${name}(${params.join(', ')}) {${body}}`;
  });
  const helpers = 'const sqrt = Math.sqrt, log = Math.log, max = Math.max, min = Math.min, pow = Math.pow;\n'
    + 'const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi), splat = (x) => x;';
  return new Function(`${helpers}\n${consts.join('\n')}\n${fns.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const wgsl = translate(pbrWgsl, [
  'D_GGXFiltered', 'V_SmithGGXCorrelated', 'schlickWeight', 'specularAlbedo', 'energyCompensation', 'brdfTerms', 'footprintKernel',
  'footprintRoughness',
]);

let seed = 12345;
const rand = (lo: number, hi: number): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return lo + ((seed + 0.5) / 2 ** 32) * (hi - lo);
};
const close = (a: number, b: number, what: string): void => {
  assert.ok(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: WGSL ${a}, mirror ${b}`);
};

test('the WGSL BRDF computes what the TypeScript mirror computes', () => {
  for (let k0 = 0; k0 < 4000; k0++) {
    const NoV = rand(1e-4, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1);
    const r = rand(MIN_ROUGHNESS, 1), a = r * r, f0 = rand(0, 1), dc = rand(0, 1), ms = rand(1, 3.5), e = rand(0.3, 1.02);
    // Half the kernels are 0 (a flat surface), and half the half-vectors lie inside the kernel, where the other branch runs.
    const k = k0 % 2 === 0 ? 0 : footprintKernel(rand(0, 1) ** 4 * FOOTPRINT_MAX * 1.2);
    const NoHk = k0 % 4 === 1 ? Math.sqrt(1 / (1 + rand(0, 1) * k)) : NoH;
    close(wgsl.D_GGXFiltered(NoHk, a, k), distributionGgxFiltered(NoHk, a, k), 'D_GGXFiltered');
    close(wgsl.footprintKernel(k * 3), footprintKernel(k * 3), 'footprintKernel');
    close(wgsl.footprintRoughness(a, k), footprintRoughness(a, k), 'footprintRoughness');
    close(wgsl.V_SmithGGXCorrelated(NoV, NoL, a), visibilitySmithGgxCorrelated(NoV, NoL, a), 'V_SmithGGXCorrelated');
    close(wgsl.schlickWeight(VoH), schlickWeight(VoH), 'schlickWeight');
    close(wgsl.specularAlbedo(NoV, r), specularAlbedo(NoV, r), 'specularAlbedo');
    close(wgsl.energyCompensation(f0, e), energyCompensation(f0, e), 'energyCompensation');
    close(wgsl.brdfTerms(NoV, NoL, NoHk, VoH, a, k, f0, dc, ms), brdfTerms(NoV, NoL, NoHk, VoH, a, k, f0, dc, ms), 'brdfTerms');
  }
  // The forward pass compensates both light loops with one factor per fragment.
  assert.match(forwardWgsl, /let ms = energyCompensation\(f0, specularAlbedo\(NoV, s\.roughness\)\);/);
  // Three calls: the flat and clustered walks of local lights, and the directional loop.
  assert.equal(forwardWgsl.match(/brdf\(N, V, L, NoV, NoL, a, s\.footprint, f0, diffuseColor, ms\)/g)?.length, 3);
  // The roughness the energy terms use is the material's; the pixel's kernel travels beside it and reaches
  // the distribution of both light loops and the environment lookup's level, nothing else.
  assert.match(forwardWgsl, /s\.footprint = specularFootprint\(ng\);/);
  assert.doesNotMatch(forwardWgsl, /s\.roughness = \w+\(ng\b/);
  assert.match(forwardWgsl, /let a = s\.roughness \* s\.roughness;/);
  assert.match(forwardWgsl, /footprintRoughness\(a, s\.footprint\) \* maxMip/);
  assert.match(forwardWgsl, /textureSampleLevel\(envBrdf, envSampler, uv, 0\.0\)\.rg/);
  assert.match(forwardWgsl, /let broad = textureSampleLevel\(envCube, envSampler, N, maxMip\)\.rgb;/);
  assert.match(forwardWgsl, /lod = max\(0\.0, maxMip \+ log2\(roughness\)\);/);
  assert.match(forwardWgsl, /envBRDFApprox\(f0, s\.roughness, NoV\)/);
  assert.match(forwardWgsl, /let f0 = mix\(vec3f\(DIELECTRIC_F0\), s\.base, s\.metallic\);/);
});

test('the hemisphere integral is right: VNDF change of variables against a plain grid', () => {
  // A midpoint grid in (cos θ, φ) converges for rough lobes; the VNDF quadrature must agree with it.
  const plain = (mu: number, r: number, n: number): number => {
    const a = r * r, vx = Math.sqrt(1 - mu * mu);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const cl = (i + 0.5) / n, sl = Math.sqrt(1 - cl * cl);
      for (let j = 0; j < n; j++) {
        const phi = (Math.PI * (j + 0.5)) / n;
        let hx = sl * Math.cos(phi) + vx, hy = sl * Math.sin(phi), hz = cl + mu;
        const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl;
        sum += brdfTerms(mu, cl, hz, vx * hx + mu * hz, a, 0, 1, 0, 1);
      }
    }
    return (sum * 2 * Math.PI) / (n * n);
  };
  for (const [mu, r] of [[0.3, 0.7], [0.8, 0.7], [0.5, 1], [0.1, 0.85]]) {
    const vndf = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, r * r, 0, 1, 0, 1), 768, 128);
    const grid = plain(mu, r, 600);
    assert.ok(Math.abs(vndf - grid) < 2e-4, `μ ${mu}, r ${r}: VNDF ${vndf}, grid ${grid}`);
  }
});

test('the mirror\'s D and V are GGX with height-correlated Smith: its albedo is 1 − the single-scattering loss', () => {
  // Over the visible normals f · N·L / pdf = G2 / G1(v) exactly when D and V are right, so the
  // two estimators below agree to rounding on every sample; a wrong D or V would not.
  for (const r of [MIN_ROUGHNESS, 0.1, 0.3, 0.6, 1]) {
    for (const mu of [0.02, 0.2, 0.6, 1]) {
      const a = r * r;
      const e = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 0, 1, 0, 1), 256, 64);
      const loss = singleScatterLoss(mu, r, 256, 64);
      assert.ok(Math.abs(e - (1 - loss)) < 1e-6, `μ ${mu}, r ${r}: ${e} against ${1 - loss}`);
    }
  }
  assert.ok(Math.abs(ggx(0.9, 0.3) - distributionGgx(0.9, 0.3)) < 1e-15);
  assert.ok(Math.abs(smithLambda(1, 0.5)) < 1e-15);
});

test('white furnace: compensated white metal keeps 97.8-100 % of uniform light at every roughness for N·V ≥ 0.02, and never gains', () => {
  let lowest = Infinity, highest = -Infinity, before = Infinity;
  for (const r of [MIN_ROUGHNESS, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]) {
    for (const mu of [1e-4, 0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.85, 1]) {
      const a = r * r;
      const ms = energyCompensation(1, specularAlbedo(mu, r));
      const single = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 0, 1, 0, 1), 768, 128);
      const compensated = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 0, 1, 0, ms), 768, 128);
      assert.ok(compensated >= single, `μ ${mu}, r ${r}`);
      highest = Math.max(highest, compensated); before = Math.min(before, single);
      // At N·V = 1e-4 (the shader's floor) the guard of V_SmithGGXCorrelated against a zero
      // denominator already removes light from the smoothest lobe (0.84 instead of E_ss 0.99 at
      // r = MIN_ROUGHNESS); the compensation cannot know, so the lower bound starts at 0.02.
      if (mu >= 0.02) lowest = Math.min(lowest, compensated);
    }
  }
  // Quadrature error at this resolution is below 1e-4 (the fit's own check uses 4× more samples).
  assert.ok(highest <= 1 + 1e-4, `gains energy: ${highest}`);
  assert.ok(lowest >= 1 - 0.0221 - 1e-4, `loses more than the fit's bound: ${lowest}`);
  assert.ok(before < 0.31, `the uncompensated lobe keeps ${before} at r = 1, μ = 1`);
});

test('the fitted albedo never falls below E_ss, also between the fitting points and in single precision', () => {
  // A coarser cut of the check tools/brdf-fit.ts runs when it publishes the constants.
  const pts = [referenceGrid(14, 14, true, 384, 96), referenceGrid(14, 14, true, 384, 96, 1), referenceGrid(6, 6, false, 384, 96)].flat();
  for (const p of pts) {
    const e32 = evalFit(ALBEDO_FIT, ALBEDO_FIT_K, Math.fround(fitX(Math.fround(p.mu), Math.fround(p.r))), Math.fround(p.r), true);
    assert.ok(Math.abs(e32 - specularAlbedo(p.mu, p.r)) < 2e-5, 'single precision');
    const ratio = p.e / e32;
    assert.ok(ratio <= 1 + 5e-5, `r ${p.r}, μ ${p.mu}: E_ss ${p.e} above the fit ${e32}`);
    assert.ok(ratio >= 1 - 0.0221 - 5e-5, `r ${p.r}, μ ${p.mu}: fit ${e32} too far above E_ss ${p.e}`);
  }
});

// ---- The distribution averaged over a pixel (specular anti-aliasing, ARCHITECTURE §7) ----

/** P22, the GGX distribution of slopes: D · cos⁴ θ_h at slope distance d = tan θ_h. */
const slopes = (d: number, a: number, k: number): number => {
  const c2 = 1 / (1 + d * d);
  return distributionGgxFiltered(Math.sqrt(c2), a, k) * c2 * c2;
};

test('the filtered distribution is GGX averaged over the paraboloid kernel, and GGX itself for a flat surface', () => {
  for (let i = 0; i < 2000; i++) {
    const r = rand(MIN_ROUGHNESS, 1), NoH = i < 1000 ? rand(0, 1) : 1 - 10 ** rand(-9, -1);
    const d = distributionGgx(NoH, r * r);
    assert.ok(Math.abs(distributionGgxFiltered(NoH, r * r, 0) - d) <= 1e-9 * d, `k = 0, r ${r}, N·H ${NoH}`);
  }
  // The average of the distribution of slopes over the kernel K(q) = 2 / (π k) · (1 − |q|² / k) centred on the
  // half-vector's slope d, by two quadratures: E[K(d − s)] over slopes s drawn from GGX (radius α √(u / (1 − u)),
  // u uniform), which resolves a lobe narrower than the kernel, and, where the lobe lies well outside the kernel
  // and that one has no samples, E[P22(d − q)] over q drawn from the kernel (radius √(k (1 − √(1 − u)))).
  const average = (d: number, a: number, k: number, nu: number, nphi: number): number => {
    const overLobe = d < Math.sqrt(k) + 10 * a;
    let sum = 0;
    for (let i = 0; i < nu; i++) {
      const u = (i + 0.5) / nu, rad = overLobe ? a * Math.sqrt(u / (1 - u)) : Math.sqrt(k * (1 - Math.sqrt(1 - u)));
      for (let j = 0; j < nphi; j++) {
        const phi = (Math.PI * (j + 0.5)) / nphi; // the other half-circle mirrors this one
        const q2 = (d - rad * Math.cos(phi)) ** 2 + (rad * Math.sin(phi)) ** 2;
        if (!overLobe) sum += (a * a) / (Math.PI * (q2 + a * a) ** 2);
        else if (q2 < k) sum += (2 / (Math.PI * k)) * (1 - q2 / k);
      }
    }
    return sum / (nu * nphi);
  };
  // [slope distance of the half-vector, α, kernel radius]: inside the kernel, on its edge, outside, kernel
  // far wider and far narrower than the lobe, the smoothest lobe under the widest kernel.
  const cases = [
    [0, 0.002025, 0.02], [0.012, 0.002025, 0.02], [0.02, 0.002025, 0.02], [0.03, 0.002025, 0.02], [0.2, 0.002025, 0.02],
    [0.05, 0.1, 0.3], [0.5, 0.1, 0.3], [0.3, 0.25, 0.3], [0.2, 0.01, 0.3], [0.31, 0.01, 0.3], [0.1, 0.3, 0.01],
    [0.1, 0.002025, Math.sqrt(footprintKernel(1))], [2, 0.5, Math.sqrt(footprintKernel(1))],
  ];
  for (const [d, a, rho] of cases) {
    const closed = slopes(d, a, rho * rho), numeric = average(d, a, rho * rho, 3000, 720);
    assert.ok(Math.abs(closed - numeric) <= 2e-3 * closed, `d ${d}, α ${a}, radius ${rho}: closed form ${closed}, quadrature ${numeric}`);
  }
});

test('averaging over a pixel moves light and removes none; the kernel has no tail', () => {
  for (const r of [MIN_ROUGHNESS, 0.1, 0.3, 0.7, 1]) {
    for (const k of [0, 1e-8, 1e-6, 1e-4, 1e-2, footprintKernel(1)]) {
      // ∫ D cos θ dω = ∫ P22 d²(slope) = 1, with slope distance c · v / (1 − v), v in (0, 1). The average
      // itself integrates to exactly one; returning GGX beyond the reach gives up at most 0.05 % of it.
      const a = r * r, c = Math.sqrt(k + a * a), n = 40000;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const v = (i + 0.5) / n, d = (c * v) / (1 - v);
        sum += slopes(d, a, k) * 2 * Math.PI * d * (c / ((1 - v) * (1 - v)));
      }
      assert.ok(sum / n < 1 + 1e-4 && sum / n > 1 - 5e-4, `r ${r}, k ${k}: the filtered distribution integrates to ${sum / n}`);
      // At the reach, where the function changes from the average to GGX, the two are within 0.34 % of each other
      // (the average is the larger out in the lobe's tail and the smaller where the reach lies inside its core).
      if (k > 0) {
        const inside = Math.sqrt(1 / (1 + (FOOTPRINT_REACH - 1e-6) * k)), outside = Math.sqrt(1 / (1 + (FOOTPRINT_REACH + 1e-6) * k));
        const step = distributionGgxFiltered(inside, a, k) / distributionGgx(inside, a) - 1;
        assert.ok(Math.abs(step) <= 0.0034, `r ${r}, k ${k}: a step of ${step} at the reach`);
        assert.ok(Math.abs(distributionGgxFiltered(outside, a, k) - distributionGgx(outside, a)) <= 1e-9 * distributionGgx(outside, a), `r ${r}, k ${k}: GGX beyond the reach`);
      }
      // Nothing beyond the kernel's own reach changes: three kernel radii from the half-vector the filtered
      // distribution is within 30 % of GGX and ten radii away within 3 %, whatever the roughness, where
      // widening the roughness to α² + k multiplies the distribution out there by up to (α² + k) / α².
      if (k > 0) {
        for (const [reach, bound] of [[3, 0.3], [10, 0.03]]) {
          const d = reach * Math.sqrt(k), NoH = Math.sqrt(1 / (1 + d * d));
          const ratio = distributionGgxFiltered(NoH, a, k) / distributionGgx(NoH, a);
          assert.ok(Math.abs(ratio - 1) <= bound, `r ${r}, k ${k}, ${reach} radii out: ${ratio} × GGX`);
        }
      }
      // And the peak is bounded by the kernel's: a lobe narrower than the pixel cannot outshine it.
      assert.ok(k === 0 || distributionGgxFiltered(1, a, k) <= 2 / (Math.PI * k) * (1 + 1e-12));
    }
  }
});

test('white furnace with the kernel on: within 5.5 % below and 1.5 % above for N·V ≥ 0.3, up to 25 % above at N·V 0.1 under the widest kernel', () => {
  // The averaged D integrates to one, but it is paired with a visibility term taken at the pixel centre's N·V and
  // N·L, which is right while the pixel holds few normals. Where it holds many and is seen at a grazing angle (the
  // last pixel of a silhouette) the visibility does change across it and a white metal reflects more than it gets.
  // A plain grid, as above: the kernel makes even the smoothest lobe wide enough for it.
  const albedo = (mu: number, r: number, k: number, n: number): number => {
    const a = r * r, vx = Math.sqrt(1 - mu * mu), ms = energyCompensation(1, specularAlbedo(mu, r));
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const cl = (i + 0.5) / n, sl = Math.sqrt(1 - cl * cl);
      for (let j = 0; j < n; j++) {
        const phi = (Math.PI * (j + 0.5)) / n;
        let hx = sl * Math.cos(phi) + vx, hy = sl * Math.sin(phi), hz = cl + mu;
        const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl;
        sum += brdfTerms(mu, cl, hz, vx * hx + mu * hz, a, k, 1, 0, ms);
      }
    }
    return (sum * 2 * Math.PI) / (n * n);
  };
  let lowest = Infinity, highest = 0, grazing = 0, halfway = 0;
  for (const turn of [0.1, 0.224, Math.sqrt(FOOTPRINT_MAX)]) { // radians the normal turns across the pixel
    for (const r of [MIN_ROUGHNESS, 0.3, 0.5]) {
      for (const mu of [0.1, 0.3, 0.5, 1]) {
        const e = albedo(mu, r, footprintKernel(turn * turn), 500);
        if (mu >= 0.3) { lowest = Math.min(lowest, e); highest = Math.max(highest, e); }
        else if (turn > 0.3) grazing = Math.max(grazing, e);
        else halfway = Math.max(halfway, e);
      }
    }
  }
  assert.ok(lowest > 0.945 - 5e-3 && highest < 1.015, `N·V ≥ 0.3: ${lowest} to ${highest}`);
  assert.ok(halfway < 1.07 && grazing > 1.1 && grazing < 1.25, `N·V 0.1: ${halfway} up to half the cap, ${grazing} at the cap`);
});

test('the filtered distribution is safe in single precision', () => {
  // The shader's arithmetic, each operation rounded to f32 (the logarithm rounded once): finite, positive and
  // within 0.1 % of the double result for the same rounded inputs, over the smoothest lobes and N·H up to 1.
  const fr = Math.fround;
  const single = (NoH: number, a: number, k: number): number => {
    const a2 = fr(a * a), c2 = fr(NoH * NoH), s2 = fr(1 - c2), kc = fr(k * c2), ac = fr(a2 * c2);
    if (s2 > fr(FOOTPRINT_REACH * kc)) { const f = fr(s2 + ac); return fr(a2 / fr(fr(fr(Math.PI) * f) * f)); }
    const p = fr(s2 - kc);
    const t = fr(Math.sqrt(fr(fr(p * p) + fr(ac * fr(fr(2 * fr(s2 + kc)) + ac)))));
    const e = fr(ac - p);
    let num = fr(fr(e + t) + fr(2 * ac)), den = fr(ac * fr(fr(t + s2) + ac));
    if (e < 0) { num = fr(2 * fr(fr(t - e) + fr(2 * s2))); den = fr(fr(t - e) * fr(fr(t + s2) + ac)); }
    const n = fr(num / den), z = fr(0.5 * fr(kc * n));
    const nn = fr(fr(a2 * n) * n);
    if (z < 0.25) {
      let h = fr(0.125);
      for (const coefficient of [-1 / 7, 1 / 6, -0.2, 0.25, -1 / 3, 0.5]) h = fr(fr(coefficient) + fr(z * h));
      return fr(fr(nn * h) * fr(0.5 / Math.PI));
    }
    return fr(fr(nn * fr(z - fr(Math.log(fr(1 + z))))) / fr(fr(fr(2 * fr(Math.PI)) * z) * z));
  };
  let worst = 0;
  for (const r of [MIN_ROUGHNESS, 0.06, 0.1, 0.2, 0.5, 1]) {
    for (const k of [0, 1e-9, 1e-7, 1e-5, 1e-3, 1e-2, footprintKernel(0.05), footprintKernel(1)]) {
      for (let i = 0; i <= 3000; i++) {
        const NoH = fr(i < 1500 ? i / 1500 : 1 - 10 ** ((-8 * (i - 1500)) / 1500)), a = fr(r * r), kf = fr(k);
        const s = single(NoH, a, kf), d = distributionGgxFiltered(NoH, a, kf);
        assert.ok(Number.isFinite(s) && s > 0, `r ${r}, k ${k}, N·H ${NoH}: ${s}`);
        // Within rounding of the reach the two precisions may take different ways out, 0.34 % apart at most.
        const c2 = NoH * NoH, atReach = Math.abs(1 - c2 - FOOTPRINT_REACH * kf * c2) < 1e-6 * (1 - c2);
        if (!atReach) worst = Math.max(worst, Math.abs(s - d) / d);
      }
    }
  }
  assert.ok(worst < 1e-3, `single precision is ${worst} off`);
});

test('the kernel constant puts the first zero of the kernel\'s spectrum on the pixel grid\'s fundamental', () => {
  // The paraboloid's spectrum is 8 J₂(x) / x², x = 2π · radius · frequency. With pixels one unit apart and the
  // normal turning d per pixel, the radius is √FOOTPRINT_KERNEL pixels: J₂(2π √FOOTPRINT_KERNEL) = 0.
  const besselJ2 = (x: number): number => {
    let sum = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) { const tau = (Math.PI * (i + 0.5)) / n; sum += Math.cos(2 * tau - x * Math.sin(tau)); }
    return sum / n;
  };
  const x = 2 * Math.PI * Math.sqrt(FOOTPRINT_KERNEL);
  assert.ok(Math.abs(besselJ2(x)) < 1e-12 && besselJ2(x - 0.1) > 0 && besselJ2(x + 0.1) < 0 && besselJ2(x / 2) > 0.2);
  assert.equal(footprintKernel(0.01), FOOTPRINT_KERNEL * 0.01);
  assert.equal(footprintKernel(7), FOOTPRINT_KERNEL * FOOTPRINT_MAX);
  // The environment lookup's roughness: α² widened by the normal's squared change across the pixel.
  assert.ok(Math.abs(footprintRoughness(0.09, footprintKernel(0.01)) ** 4 - (0.09 * 0.09 + 0.01)) < 1e-15);
  assert.equal(footprintRoughness(0.5, 0), Math.sqrt(0.5));
  assert.equal(footprintRoughness(1, footprintKernel(1)), 1);
});

// ---- KHR_materials_specular (brdfTermsSpecular, the specular forward module) ----

test('the WGSL BRDF with KHR_materials_specular computes what the mirror computes, and the specular module calls it', () => {
  const spec = translate(pbrWgsl + PBR_SPECULAR_WGSL, ['D_GGXFiltered', 'V_SmithGGXCorrelated', 'schlickWeight', 'brdfTermsSpecular']);
  for (let i = 0; i < 4000; i++) {
    const NoV = rand(1e-4, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1), r = rand(MIN_ROUGHNESS, 1), a = r * r;
    const k = i % 2 === 0 ? 0 : footprintKernel(rand(0, 1) ** 4 * FOOTPRINT_MAX);
    const f0 = rand(0, 1), f90 = rand(0, 1), d0Max = rand(0, 1), s = rand(0, 1), dc = rand(0, 1), ms = rand(1, 3.5);
    close(
      spec.brdfTermsSpecular(NoV, NoL, NoH, VoH, a, k, f0, f90, d0Max, s, dc, ms),
      brdfTermsSpecular(NoV, NoL, NoH, VoH, a, k, f0, f90, d0Max, s, dc, ms), 'brdfTermsSpecular',
    );
  }
  // Every specular text: f0 and f90 mixed with the metal's, the largest channel of the dielectric's f0, both light loops
  // and the environment through them, and the compensation with the f0 that has the extension in it.
  for (const placed of [false, true]) for (const extended of [false, true]) {
    const text = forwardSpecularWgsl(placed, extended);
    assert.match(text, /let f0 = mix\(s\.specular\.rgb, s\.base, s\.metallic\);\n {2}let f90 = mix\(s\.specular\.a, 1\.0, s\.metallic\);/);
    assert.match(text, /let d0Max = max\(s\.specular\.r, max\(s\.specular\.g, s\.specular\.b\)\);/);
    assert.equal(text.match(/brdfSpecular\(N, V, L, NoV, NoL, a, s\.footprint, f0, f90, d0Max, s\.specular\.a, diffuseColor, ms\)/g)?.length, 3);
    assert.match(text, /let ms = energyCompensation\(f0, specularAlbedo\(NoV, s\.roughness\)\);/);
    assert.match(text, /envBRDFApproxSpecular\(f0, f90, s\.roughness, NoV\)/);
    assert.doesNotMatch(text, /brdf\(N, V|envBRDFApprox\(f0, s\.roughness|DIELECTRIC_F0\), s\.base/);
    // The clamp of f0 from the ior × colour comes before the weight, as the extension places it.
    assert.match(text, /s\.specular = vec4f\(min\(sp\.baseColor\.rgb \* specularColor, vec3f\(1\.0\)\) \* specularWeight, specularWeight\);/);
  }
});

/**
 * The extension's own definition, one channel at a time from all three: fresnel_mix of the dielectric with
 * f0_color = specular colour, weight = specular, its base weighted by 1 − max_value(fresnel), the metal untouched,
 * the two mixed by metallic (KHR_materials_specular, Implementation; glTF 2.0 appendix B).
 */
function specularReference(
  NoV: number, NoL: number, NoH: number, VoH: number, a: number, base: number[], metallic: number, weight: number, color: number[],
): number[] {
  const w = (1 - Math.abs(VoH)) ** 5;
  const lobe = distributionGgx(NoH, a) * visibilitySmithGgxCorrelated(NoV, NoL, a);
  const fresnel = color.map((c) => {
    const f0 = Math.min(DIELECTRIC_F0 * c, 1) * weight;
    return f0 + (weight - f0) * w;
  });
  const maxValue = Math.max(...fresnel);
  return base.map((b, c) => {
    const dielectric = fresnel[c] * lobe + (1 - maxValue) * (b / Math.PI);
    const metal = (b + (1 - b) * w) * lobe;
    return ((1 - metallic) * dielectric + metallic * metal) * NoL;
  });
}

test('KHR_materials_specular: the shader\'s arithmetic is the extension\'s definition at sample points', () => {
  let worst = 0;
  for (let i = 0; i < 20000; i++) {
    const NoV = rand(1e-3, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1), r = rand(MIN_ROUGHNESS, 1), a = r * r;
    const base = [rand(0, 1), rand(0, 1), rand(0, 1)], metallic = i % 3 === 0 ? 0 : rand(0, 1), weight = i % 5 === 0 ? 1 : rand(0, 1);
    // Colours up to 40 reach the clamp (0.04 × 25 = 1); a channel at 0 leaves the dielectric's specular to the others.
    const color = [rand(0, 40), i % 7 === 0 ? 0 : rand(0, 3), rand(0, 1.5)];
    const want = specularReference(NoV, NoL, NoH, VoH, a, base, metallic, weight, color);
    // What the shader is given: sampleSurface's dielectric f0 and weight, shadeSurface's mixes and the largest channel.
    const d0 = color.map((c) => Math.min(DIELECTRIC_F0 * c, 1) * weight), d0Max = Math.max(...d0);
    for (let c = 0; c < 3; c++) {
      const f0 = d0[c] + (base[c] - d0[c]) * metallic, f90 = weight + (1 - weight) * metallic;
      const got = brdfTermsSpecular(NoV, NoL, NoH, VoH, a, 0, f0, f90, d0Max, weight, base[c] * (1 - metallic), 1);
      worst = Math.max(worst, Math.abs(got - want[c]) / Math.max(1, Math.abs(want[c])));
    }
  }
  assert.ok(worst < 1e-12, `the shader's arithmetic is ${worst} from the definition`);
  // At the extension's defaults it is the BRDF without it, to rounding.
  for (let i = 0; i < 2000; i++) {
    const NoV = rand(1e-3, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1), r = rand(MIN_ROUGHNESS, 1), a = r * r;
    const b = rand(0, 1), m = rand(0, 1), k = footprintKernel(rand(0, 0.1)), f0 = DIELECTRIC_F0 + (b - DIELECTRIC_F0) * m, ms = rand(1, 2);
    const plain = brdfTerms(NoV, NoL, NoH, VoH, a, k, f0, b * (1 - m), ms);
    const extended = brdfTermsSpecular(NoV, NoL, NoH, VoH, a, k, f0, 1, DIELECTRIC_F0, 1, b * (1 - m), ms);
    assert.ok(Math.abs(plain - extended) <= 1e-12 * Math.max(1, plain), `defaults: ${plain} against ${extended}`);
  }
});

test('KHR_materials_specular: the environment term keeps f0 · A and scales the grazing share B by f90', () => {
  // envBRDFApprox (Karis) in JavaScript, as pbr.wgsl.ts writes it, and the specular module's form of it.
  const env = (f0: number, r: number, NoV: number): number => {
    const rx = r * -1 + 1, ry = r * -0.0275 + 0.0425, rz = r * -0.572 + 1.04, rw = r * 0.022 - 0.04;
    const a004 = Math.min(rx * rx, 2 ** (-9.28 * NoV)) * rx + ry;
    return f0 * (-1.04 * a004 + rz) + (1.04 * a004 + rw);
  };
  assert.match(pbrWgsl, /return f0 \* ab\.x \+ ab\.y;/);
  assert.match(PBR_SPECULAR_WGSL, /let b = envBRDFApprox\(vec3f\(0\.0\), roughness, NoV\);\n {2}return envBRDFApprox\(f0, roughness, NoV\) \+ \(f90 - 1\.0\) \* b;/);
  for (let i = 0; i < 1000; i++) {
    const f0 = rand(0, 1), f90 = rand(0, 1), r = rand(MIN_ROUGHNESS, 1), NoV = rand(1e-4, 1);
    const A = env(1, r, NoV) - env(0, r, NoV), B = env(0, r, NoV);
    assert.ok(Math.abs(env(f0, r, NoV) + (f90 - 1) * env(0, r, NoV) - (f0 * A + f90 * B)) < 1e-12);
  }
});

test('KHR_materials_specular white furnace: no light beyond what the glTF dielectric already reflects; past the clamp a mirror', () => {
  // A white dielectric under uniform light. glTF's own dielectric, its diffuse part weighted by 1 − F(V·H) with the
  // half-vector of each light, reflects more than it receives at grazing views (1.83 at N·V 0.02 and roughness
  // 0.045), so the extension is held to the larger of that and 1. Weights and colours are those of the extension's
  // figures and beyond its clamp (0.04 × 25 = 1).
  // The lobe through the visible normals, as above; the diffuse part, which they sample poorly where the lobe is narrow,
  // on a plain grid (cos θ, φ) of the light. ms = 0 leaves the diffuse part alone, a diffuse colour of 0 the lobe.
  const grid = (mu: number, f: (NoL: number, NoH: number, VoH: number) => number, n = 120): number => {
    const vx = Math.sqrt(1 - mu * mu);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const cl = (i + 0.5) / n, sl = Math.sqrt(1 - cl * cl);
      for (let j = 0; j < n; j++) {
        const phi = (Math.PI * (j + 0.5)) / n;
        let hx = sl * Math.cos(phi) + vx, hy = sl * Math.sin(phi), hz = cl + mu;
        const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl;
        sum += f(cl, hz, vx * hx + mu * hz);
      }
    }
    return (sum * 2 * Math.PI) / (n * n);
  };
  const albedo = (mu: number, r: number, weight: number, color: number[], channel: number): number => {
    const a = r * r, d0 = color.map((c) => Math.min(DIELECTRIC_F0 * c, 1) * weight), d0Max = Math.max(...d0), f0 = d0[channel];
    const ms = energyCompensation(f0, specularAlbedo(mu, r));
    return directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTermsSpecular(mu, NoL, NoH, VoH, a, 0, f0, weight, d0Max, weight, 0, ms), 384, 64)
      + grid(mu, (NoL, NoH, VoH) => brdfTermsSpecular(mu, NoL, NoH, VoH, a, 0, f0, weight, d0Max, weight, 1, 0));
  };
  const plain = (mu: number, r: number): number => {
    const ms = energyCompensation(DIELECTRIC_F0, specularAlbedo(mu, r));
    return directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, r * r, 0, DIELECTRIC_F0, 0, ms), 384, 64)
      + grid(mu, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, r * r, 0, DIELECTRIC_F0, 1, 0));
  };
  assert.ok(Math.abs(plain(0.02, MIN_ROUGHNESS) - 1.833) < 2e-3, 'the plain dielectric at a grazing view');
  let excess = -Infinity;
  for (const r of [MIN_ROUGHNESS, 0.3, 0.7, 1]) {
    for (const mu of [0.02, 0.3, 0.7, 1]) {
      const bound = Math.max(plain(mu, r), 1);
      for (const weight of [0, 0.5, 1]) {
        for (const color of [[1, 1, 1], [10, 10, 10], [25, 25, 25], [1000, 0, 0], [0, 3, 0.5]]) {
          for (const channel of [0, 1]) excess = Math.max(excess, albedo(mu, r, weight, color, channel) - bound);
        }
      }
      // No specular at all leaves Lambert, which reflects exactly what it receives.
      assert.ok(Math.abs(albedo(mu, r, 0, [1, 1, 1], 0) - 1) < 1e-3, `weight 0, μ ${mu}, r ${r}`);
    }
  }
  // Quadrature error at this resolution is a few 10⁻⁴ (the white metal's test above uses four times the samples).
  assert.ok(excess < 5e-4, `reflects ${excess} more than the plain dielectric or 1`);
  // Past the clamp the dielectric is a white mirror: F = 1 at every angle and no diffuse part, the compensated white metal.
  for (let i = 0; i < 500; i++) {
    const NoV = rand(1e-3, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1), a = rand(MIN_ROUGHNESS, 1) ** 2, ms = rand(1, 3);
    const d0 = Math.min(DIELECTRIC_F0 * rand(25, 1e6), 1);
    assert.equal(brdfTermsSpecular(NoV, NoL, NoH, VoH, a, 0, d0, 1, d0, 1, 1, ms), brdfTerms(NoV, NoL, NoH, VoH, a, 0, 1, 0, ms));
  }
});

test('half-vector normalisation guards L + V == 0 in WGSL and GLSL PBR/clearcoat shaders', () => {
  for (const [name, src] of [
    ['pbr.wgsl', pbrWgsl],
    ['pbr.wgsl specular', PBR_SPECULAR_WGSL],
    ['forward.wgsl clearcoat', forwardModuleWgsl(MODULE_CLEARCOAT)],
    ['pbr.glsl', PBR_GLSL],
    ['pbr.glsl specular', PBR_SPECULAR_GLSL],
    ['forward.glsl clearcoat', forwardFragmentGlsl(optionsOf(FEATURE_CLEARCOAT, 0, 0))],
  ] as const) {
    assert.doesNotMatch(src, /\bnormalize\(L \+ V\)/, `${name} still calls unguarded normalize(L + V)`);
  }
  // brdf, brdfSpecular and coatSpecular take H from the one shared function of their language.
  for (const [fn, src] of [
    ['fn brdf(', pbrWgsl], ['fn brdfSpecular(', PBR_SPECULAR_WGSL], ['fn coatSpecular(', forwardModuleWgsl(MODULE_CLEARCOAT)],
    ['vec3 brdf(', PBR_GLSL], ['vec3 brdfSpecular(', PBR_SPECULAR_GLSL], ['float coatSpecular(', forwardFragmentGlsl(optionsOf(FEATURE_CLEARCOAT, 0, 0))],
  ] as const) {
    const body = src.slice(src.indexOf(fn), src.indexOf('\n}\n', src.indexOf(fn)));
    assert.match(body, /^  (let|vec3) H = halfVector\(L, V\);$/m, fn);
  }
  // Without a select: at or above the threshold the max does nothing and H is unit; below it hv · 1e5 is shorter than
  // 1e-5 · 1e5 = 1 and finite, 0 where L = −V. Checked in f32 for each language's text, over |hv|² down to 0.
  for (const [lang, src, re] of [
    ['WGSL', pbrWgsl, /fn halfVector\(L: vec3f, V: vec3f\) -> vec3f \{\n  let hv = L \+ V;\n  return hv \* inverseSqrt\(max\(dot\(hv, hv\), ([\d.e-]+)\)\);\n\}/],
    ['GLSL', PBR_GLSL, /vec3 halfVector\(vec3 L, vec3 V\) \{\n  vec3 hv = L \+ V;\n  return hv \* inversesqrt\(max\(dot\(hv, hv\), ([\d.e-]+)\)\);\n\}/],
  ] as const) {
    const m = re.exec(src);
    assert.ok(m, `${lang} halfVector is not the guarded normalisation`);
    const eps = Math.fround(Number(m[1])), f = Math.fround;
    for (let e = -50; e <= 2; e += 0.25) {
      for (const dir of [[1, 0, 0], [0.6, -0.8, 0], [1, 1, 1]]) {
        const s = 10 ** e / Math.hypot(dir[0], dir[1], dir[2]);
        const hv = dir.map((c) => f(c * s));
        const d2 = f(f(f(hv[0] * hv[0]) + f(hv[1] * hv[1])) + f(hv[2] * hv[2]));
        const inv = f(1 / Math.sqrt(Math.max(d2, eps)));
        const len = Math.hypot(...hv.map((c) => f(c * inv)));
        assert.ok(Number.isFinite(len) && len <= 1 + 1e-6, `${lang} |hv| 1e${e}: |H| ${len}`);
        if (d2 >= eps) assert.ok(Math.abs(len - 1) < 1e-6, `${lang} |hv| 1e${e}: |H| ${len}, not unit`);
      }
    }
    const zero = f(0 * f(1 / Math.sqrt(Math.max(0, eps))));
    assert.equal(zero, 0, `${lang}: L = −V gives H = 0`);
  }
  // When L == -V, H falls back to 0 so NoH = 0 and VoH = 0; the BRDF stays finite without a specular spike.
  for (const r of [MIN_ROUGHNESS, 0.3, 1]) {
    const a = r * r, ms = energyCompensation(DIELECTRIC_F0, specularAlbedo(1e-4, r));
    const v = brdfTerms(1e-4, 0.5, 0, 0, a, 0, DIELECTRIC_F0, 0.5, ms);
    const vs = brdfTermsSpecular(1e-4, 0.5, 0, 0, a, 0, DIELECTRIC_F0, 1, DIELECTRIC_F0, 1, 0.5, ms);
    assert.ok(Number.isFinite(v) && v >= 0, `brdfTerms finite at NoH=VoH=0 (r=${r}): ${v}`);
    assert.ok(Number.isFinite(vs) && vs >= 0, `brdfTermsSpecular finite at NoH=VoH=0 (r=${r}): ${vs}`);
  }
});
