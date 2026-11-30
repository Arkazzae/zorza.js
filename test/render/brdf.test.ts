// The metallic-roughness BRDF (src/render/brdf.ts, shaders/pbr.wgsl.ts):
// the WGSL functions are translated to JavaScript and compared with the CPU
// mirror, so the two cannot drift apart; the mirror is then integrated over the
// hemisphere (white furnace) to show what the multiple-scattering compensation
// does: a white metal of any roughness keeps at least 97.8 % of uniform light (for N·V ≥ 0.02)
// and never gains energy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALBEDO_FIT, ALBEDO_FIT_K, FOOTPRINT_KERNEL, FOOTPRINT_MAX, FOOTPRINT_REACH, MIN_ROUGHNESS, brdfTerms, distributionGgx,
  distributionGgxFiltered, energyCompensation, footprintKernel, footprintRoughness, schlickWeight, specularAlbedo,
  visibilitySmithGgxCorrelated,
} from '../../src/render/brdf.ts';
import { directionalAlbedo, evalFit, fitX, ggx, referenceGrid, singleScatterLoss, smithLambda } from '../../tools/brdf-fit.ts';
import pbrWgsl from '../../shaders/pbr.wgsl.ts';
import forwardWgsl from '../../shaders/forward.wgsl.ts';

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
  assert.equal(forwardWgsl.match(/brdf\(N, V, L, NoV, NoL, a, s\.footprint, f0, diffuseColor, ms\)/g)?.length, 2);
  // The roughness the energy terms use is the material's; the pixel's kernel travels beside it and reaches
  // the distribution of both light loops and the environment lookup's level, nothing else.
  assert.match(forwardWgsl, /s\.footprint = specularFootprint\(ng\);/);
  assert.doesNotMatch(forwardWgsl, /s\.roughness = \w+\(ng\b/);
  assert.match(forwardWgsl, /let a = s\.roughness \* s\.roughness;/);
  assert.match(forwardWgsl, /footprintRoughness\(a, s\.footprint\) \* maxMip/);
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
