// The metallic-roughness BRDF (src/render/brdf.ts, shaders/pbr.wgsl.ts):
// the WGSL functions are translated to JavaScript and compared with the CPU
// mirror, so the two cannot drift apart; the mirror is then integrated over the
// hemisphere (white furnace) to show what the multiple-scattering compensation
// does: a white metal of any roughness keeps at least 97.8 % of uniform light (for N·V ≥ 0.02)
// and never gains energy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALBEDO_FIT, ALBEDO_FIT_K, MIN_ROUGHNESS, brdfTerms, distributionGgx, energyCompensation, schlickWeight, specularAlbedo,
  visibilitySmithGgxCorrelated,
} from '../../src/render/brdf.ts';
import { directionalAlbedo, evalFit, fitX, ggx, referenceGrid, singleScatterLoss, smithLambda } from '../../tools/brdf-fit.ts';
import pbrWgsl from '../../shaders/pbr.wgsl.ts';
import forwardWgsl from '../../shaders/forward.wgsl.ts';

/**
 * Translates the named WGSL functions (and the module's f32 constants) to JavaScript. Only
 * the subset the BRDF is written in is understood: `let`/`var`, scalar arithmetic,
 * sqrt/max/min/clamp/pow and `vec3f(x)`, which becomes the scalar x, so a vec3f function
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
  const helpers = 'const sqrt = Math.sqrt, max = Math.max, min = Math.min, pow = Math.pow;\n'
    + 'const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi), splat = (x) => x;';
  return new Function(`${helpers}\n${consts.join('\n')}\n${fns.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const wgsl = translate(pbrWgsl, ['D_GGX', 'V_SmithGGXCorrelated', 'schlickWeight', 'specularAlbedo', 'energyCompensation', 'brdfTerms']);

let seed = 12345;
const rand = (lo: number, hi: number): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return lo + ((seed + 0.5) / 2 ** 32) * (hi - lo);
};
const close = (a: number, b: number, what: string): void => {
  assert.ok(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: WGSL ${a}, mirror ${b}`);
};

test('the WGSL BRDF computes what the TypeScript mirror computes', () => {
  for (let k = 0; k < 2000; k++) {
    const NoV = rand(1e-4, 1), NoL = rand(0, 1), NoH = rand(0, 1), VoH = rand(0, 1);
    const r = rand(MIN_ROUGHNESS, 1), a = r * r, f0 = rand(0, 1), dc = rand(0, 1), ms = rand(1, 3.5), e = rand(0.3, 1.02);
    close(wgsl.D_GGX(NoH, a), distributionGgx(NoH, a), 'D_GGX');
    close(wgsl.V_SmithGGXCorrelated(NoV, NoL, a), visibilitySmithGgxCorrelated(NoV, NoL, a), 'V_SmithGGXCorrelated');
    close(wgsl.schlickWeight(VoH), schlickWeight(VoH), 'schlickWeight');
    close(wgsl.specularAlbedo(NoV, r), specularAlbedo(NoV, r), 'specularAlbedo');
    close(wgsl.energyCompensation(f0, e), energyCompensation(f0, e), 'energyCompensation');
    close(wgsl.brdfTerms(NoV, NoL, NoH, VoH, a, f0, dc, ms), brdfTerms(NoV, NoL, NoH, VoH, a, f0, dc, ms), 'brdfTerms');
  }
  // The forward pass compensates both light loops with one factor per fragment.
  assert.match(forwardWgsl, /let ms = energyCompensation\(f0, specularAlbedo\(NoV, s\.roughness\)\);/);
  assert.equal(forwardWgsl.match(/brdf\(N, V, L, NoV, NoL, a, f0, diffuseColor, ms\)/g)?.length, 2);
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
        sum += brdfTerms(mu, cl, hz, vx * hx + mu * hz, a, 1, 0, 1);
      }
    }
    return (sum * 2 * Math.PI) / (n * n);
  };
  for (const [mu, r] of [[0.3, 0.7], [0.8, 0.7], [0.5, 1], [0.1, 0.85]]) {
    const vndf = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, r * r, 1, 0, 1), 768, 128);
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
      const e = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 1, 0, 1), 256, 64);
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
      const single = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 1, 0, 1), 768, 128);
      const compensated = directionalAlbedo(mu, r, (NoL, NoH, VoH) => brdfTerms(mu, NoL, NoH, VoH, a, 1, 0, ms), 768, 128);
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
