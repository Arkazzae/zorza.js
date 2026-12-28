// The KHR lobes' shading against references written here from the Khronos specifications. KHR_materials_sheen: the
// "Charlie" distribution D = (2 + 1/α) sin θh^(1/α) / 2π with α = sheenRoughness², Estevez and Kulla's fitted Λ and
// V = 1 / ((1 + Λ(N·V) + Λ(N·L)) · 4 N·V N·L). The WGSL functions are translated to JavaScript and evaluated; the
// directional albedo table is compared with a numerical integral of the reference lobe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, { MODULE_SPECULAR, forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { forwardLobesWgsl } from '../../shaders/lobes.wgsl.ts';
import { SHEEN_ALBEDO, SHEEN_ALBEDO_SIZE } from '../../shaders/sheen-albedo.ts';
import { FEATURE_LOBES } from '../../src/render/lobe-layout.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { materialFeatures, optional } from '../../src/render/materials.ts';
import { LOBES } from '../../src/render/lobes.ts';
import { forwardLobesGlsl } from '../../shaders/gl/lobes.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';

void forwardWgsl;
optional.m = LOBES;
await loadForwardText({ glass: false, clearcoat: false, specular: true, secondaryUv: false, customEnvironment: false });
const text = forwardLobesWgsl(forwardModuleWgsl(MODULE_SPECULAR), FEATURE_LOBES);

function body(name: string): { params: string[]; code: string } {
  const start = text.indexOf(`fn ${name}(`);
  assert.ok(start >= 0, `fn ${name} not found`);
  const open = text.indexOf('{', start);
  let depth = 0, end = open;
  for (; end < text.length; end++) {
    if (text[end] === '{') depth++;
    else if (text[end] === '}' && --depth === 0) break;
  }
  const params = /\(([^)]*)\)/.exec(text.slice(start, open))![1].split(',').map(p => p.split(':')[0].trim()).filter(Boolean);
  return { params, code: text.slice(open + 1, end).replace(/\/\/.*$/gm, '').replace(/\blet (\w+) =/g, 'const $1 =').replace(/\bvar (\w+) =/g, 'let $1 =').replace(/(\d)u\b/g, '$1') };
}

/** sheenDV and sheenAlbedo of the lobe text as JavaScript. */
function translated(): { sheenDV: (NoV: number, NoL: number, NoH: number, r: number) => number; sheenAlbedo: (NoX: number, r: number) => number } {
  const table = /const SHEEN_E = array<f32, 256>\(([^)]*)\);/.exec(text)![1].split(',').map(Number);
  const fns = ['sheenL', 'sheenLambda', 'sheenDV', 'sheenAlbedo'].map(n => {
    const { params, code } = body(n);
    return `function ${n}(${params.join(', ')}) {${code}}`;
  });
  return new Function('SHEEN_E', `const sqrt = Math.sqrt, exp = Math.exp, pow = Math.pow, min = Math.min, max = Math.max, PI = Math.PI;
    const clamp = (x, a, b) => Math.min(Math.max(x, a), b), mix = (a, b, t) => a + (b - a) * t;
    const u32 = x => Math.trunc(x), f32 = x => x;
    ${fns.join('\n')}
    return { sheenDV, sheenAlbedo };`)(table);
}

// The reference, from the specification's appendix.
function charlie(NoH: number, roughness: number): number {
  const alpha = roughness * roughness, sin2 = Math.max(1 - NoH * NoH, 0);
  return (2 + 1 / alpha) * sin2 ** (1 / (2 * alpha)) / (2 * Math.PI);
}

function lambda(x: number, alpha: number): number {
  const t = (1 - alpha) ** 2, at = (p: number, q: number): number => p + (q - p) * t;
  const l = (v: number): number => at(21.5473, 25.3245) / (1 + at(3.82987, 3.32435) * v ** at(0.19823, 0.16801)) + at(-1.9776, -1.27393) * v + at(-4.32054, -4.85967);
  return Math.abs(x) < 0.5 ? Math.exp(l(x)) : Math.exp(2 * l(0.5) - l(1 - x));
}

const visibility = (NoV: number, NoL: number, r: number): number => 1 / ((1 + lambda(NoV, r * r) + lambda(NoL, r * r)) * 4 * NoV * NoL);

/** E(N·V): the lobe's integral against N·L over the hemisphere, by quadrature in the light's direction. */
function albedo(NoV: number, roughness: number, steps = 192): number {
  const V = [Math.sqrt(1 - NoV * NoV), 0, NoV];
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const NoL = (i + 0.5) / steps, s = Math.sqrt(1 - NoL * NoL);
    for (let j = 0; j < steps; j++) {
      const phi = 2 * Math.PI * (j + 0.5) / steps;
      const H = [V[0] + s * Math.cos(phi), V[1] + s * Math.sin(phi), V[2] + NoL];
      const NoH = H[2] / Math.hypot(H[0], H[1], H[2]);
      sum += charlie(NoH, roughness) * visibility(NoV, NoL, roughness) * NoL;
    }
  }
  return sum * (1 / steps) * (2 * Math.PI / steps);
}

test('the sheen distribution and visibility are the specification\'s', () => {
  const { sheenDV } = translated();
  for (const r of [0.07, 0.3, 0.6, 1]) for (const NoV of [0.05, 0.4, 0.6, 1]) for (const NoL of [0.1, 0.49, 0.51, 0.9]) {
    for (const NoH of [0.1, 0.7, 0.95]) {
      const want = charlie(NoH, r) * visibility(NoV, NoL, r), got = sheenDV(NoV, NoL, NoH, r);
      assert.ok(Math.abs(got - want) <= 1e-9 * Math.max(1, want), `r ${r} NoV ${NoV} NoL ${NoL} NoH ${NoH}: ${got} vs ${want}`);
    }
  }
});

test('the sheen albedo table is the reference lobe\'s integral, capped at 1, within its stated error', () => {
  const { sheenAlbedo } = translated();
  assert.equal(SHEEN_ALBEDO.length, SHEEN_ALBEDO_SIZE ** 2);
  assert.ok(SHEEN_ALBEDO.every(v => v >= 0 && v <= 1), 'the base under sheen is never negative');
  for (const [r, bound] of [[0.07, 0.12], [0.2, 0.12], [0.3, 0.015], [0.55, 0.015], [1, 0.015]]) {
    for (const NoV of [0.03, 0.1, 0.25, 0.5, 0.75, 1]) {
      const want = Math.min(albedo(NoV, r), 1), got = sheenAlbedo(NoV, r);
      assert.ok(Math.abs(got - want) <= bound, `r ${r} NoV ${NoV}: table ${got}, integral ${want}`);
    }
  }
});

// KHR_materials_diffuse_roughness names the energy-preserving Oren-Nayar model (EON, Portsmouth, Kutz and Hill 2025). Its
// single scattering is Fujii's lobe, rho/π · A (1 + r s/t), with A = 1 / (1 + (1/2 − 2/(3π)) r); its multiple scattering
// is made so that a white surface reflects all it receives, from every direction: the integral is that reference.
type Eon = { eonDiffuse: (rho: number, r: number, muI: number, muO: number, LdotV: number) => number; diffuseScale: (s: { diffuseRoughness: number; base: number }, NoV: number) => number };

function eon(): Eon {
  const fns = ['fonAlbedo', 'eonDiffuse', 'diffuseScale'].map(n => {
    const { params, code } = body(n);
    return `function ${n}(${params.join(', ')}) {${code}}`;
  });
  return new Function(`const max = Math.max, min = Math.min, PI = Math.PI, vec3f = x => x;
    const clamp = (x, a, b) => Math.min(Math.max(x, a), b), select = (f, t, c) => (c ? t : f);
    ${fns.join('\n')}
    return { eonDiffuse, diffuseScale };`)() as Eon;
}

/** The directional albedo of eonDiffuse seen at cosine muO, by quadrature over the light's direction. */
function reflected(f: Eon, rho: number, r: number, muO: number, steps = 160): number {
  const vx = Math.sqrt(1 - muO * muO);
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const muI = (i + 0.5) / steps, s = Math.sqrt(1 - muI * muI);
    for (let j = 0; j < steps; j++) {
      const phi = 2 * Math.PI * (j + 0.5) / steps;
      sum += f.eonDiffuse(rho, r, muI, muO, vx * s * Math.cos(phi) + muO * muI) * muI;
    }
  }
  return sum * (1 / steps) * (2 * Math.PI / steps);
}

test('the diffuse roughness lobe is Lambert at 0, keeps the energy of a white surface and matches its environment scale', () => {
  const f = eon();
  assert.ok(Math.abs(f.eonDiffuse(0.6, 0, 0.3, 0.8, 0.5) - 0.6 / Math.PI) < 1e-6);
  // The single scattering term alone: a black surface has neither term, and the slope in rho at 0 is Fujii's.
  const r = 0.7, A = 1 / (1 + (0.5 - 2 / (3 * Math.PI)) * r), rho = 1e-6;
  for (const [muI, muO, LdotV] of [[0.9, 0.4, 0.8], [0.3, 0.5, -0.4]]) {
    const s = LdotV - muI * muO, st = s > 0 ? s / Math.max(muI, muO) : s;
    assert.ok(Math.abs(f.eonDiffuse(rho, r, muI, muO, LdotV) / rho - A * (1 + r * st) / Math.PI) < 1e-5);
  }
  for (const rough of [0.25, 0.6, 1]) for (const muO of [0.1, 0.4, 0.75, 1]) {
    assert.ok(Math.abs(reflected(f, 1, rough, muO) - 1) < 0.006, `white furnace at ${rough}, ${muO}: ${reflected(f, 1, rough, muO)}`);
    for (const colour of [0.2, 0.8]) {
      const want = reflected(f, colour, rough, muO), got = colour * f.diffuseScale({ diffuseRoughness: rough, base: colour }, muO);
      assert.ok(Math.abs(got - want) < 0.006, `albedo at ${rough}, ${muO}, ${colour}: ${got} vs ${want}`);
    }
  }
});

// KHR_materials_iridescence, the extension's "Iridescence Fresnel": the reference below is written from that section,
// per channel. The shader's functions are run one channel at a time (their vectors become that channel's number).
const XYZ_TO_REC709 = [[3.2404542, -0.9692660, 0.0556434], [-1.5371385, 1.8760108, -0.2040259], [-0.4985314, 0.0415560, 1.0572252]];

function sensitivity(opd: number, shift: number): number[] {
  const phase = 2 * Math.PI * opd * 1e-9;
  const val = [5.4856e-13, 4.4201e-13, 5.2481e-13], pos = [1.681e6, 1.7953e6, 2.2084e6], variance = [4.3278e9, 9.3046e9, 6.6121e9];
  const xyz = val.map((v, i) => v * Math.sqrt(2 * Math.PI * variance[i]) * Math.cos(pos[i] * phase + shift) * Math.exp(-phase * phase * variance[i]));
  xyz[0] += 9.747e-14 * Math.sqrt(2 * Math.PI * 4.5282e9) * Math.cos(2.2399e6 * phase + shift) * Math.exp(-4.5282e9 * phase * phase);
  return [0, 1, 2].map(c => xyz.reduce((sum, v, column) => sum + XYZ_TO_REC709[column][c] * v / 1.0685e-7, 0));
}

function thinFilm(ior: number, f0: number, thickness: number, cos1: number): number[] {
  const schlick = (r: number, cos: number): number => r + (1 - r) * (1 - cos) ** 5;
  const cos2sq = 1 - (1 / ior) ** 2 * (1 - cos1 * cos1);
  if (cos2sq < 0) return [1, 1, 1];
  const cos2 = Math.sqrt(cos2sq);
  const R12 = schlick(((ior - 1) / (ior + 1)) ** 2, cos1), T121 = 1 - R12;
  const root = Math.sqrt(Math.min(f0 + 0.0001, 0.9999)), baseIor = (1 + root) / (1 - root);
  const R23 = schlick(((baseIor - ior) / (baseIor + ior)) ** 2, cos2);
  const phi = (ior < 1 ? 0 : Math.PI) + (baseIor < ior ? Math.PI : 0);
  const opd = 2 * ior * thickness * cos2;
  const R123 = Math.min(Math.max(R12 * R23, 1e-5), 0.9999), Rs = T121 * T121 * R23 / (1 - R123);
  const out = [R12 + Rs, R12 + Rs, R12 + Rs];
  let Cm = Rs - T121;
  for (let m = 1; m <= 2; m++) {
    Cm *= Math.sqrt(R123);
    sensitivity(m * opd, m * phi).forEach((s, c) => { out[c] += Cm * 2 * s; });
  }
  return out.map(v => Math.max(v, 0));
}

function film(): (ior: number, f0: number, thickness: number, cos1: number) => number[] {
  const parts = body('filmSensitivity');
  const matrix = /return mat3x3f\(vec3f\(([^)]*)\), vec3f\(([^)]*)\), vec3f\(([^)]*)\)\) \* xyz;/.exec(parts.code)!;
  assert.deepEqual(matrix.slice(1).map(c => c.split(',').map(Number)), XYZ_TO_REC709);
  const fresnel = body('iridescentFresnel');
  const code = parts.code.replace(matrix[0], 'return xyz;').replace('xyz.x +=', 'if (CH === 0) xyz +=').replace('shift.x', 'shift');
  const make = new Function('CH', 'sensitivity', `const sqrt = Math.sqrt, cos = Math.cos, exp = Math.exp, PI = Math.PI;
    const max = Math.max, min = Math.min, clamp = (x, a, b) => Math.min(Math.max(x, a), b), select = (f, t, c) => (c ? t : f), f32 = x => x;
    const vec3f = (...a) => a.length === 1 ? a[0] : a[CH];
    const schlickWeight = c => (1 - c) ** 5;
    function channel(opd, shift) {${code}}
    function iridescentFresnel(${fresnel.params.join(', ')}) {${fresnel.code.replace(/filmSensitivity/g, 'sensitivity')}}
    return { channel, iridescentFresnel };`) as (ch: number, s: unknown) => { channel: (opd: number, shift: number) => number; iridescentFresnel: (...a: number[]) => number };
  const channels = [0, 1, 2].map(c => make(c, null));
  const rgb = (opd: number, shift: number): number[] => {
    const xyz = channels.map(f => f.channel(opd, shift));
    return [0, 1, 2].map(c => xyz.reduce((sum, v, column) => sum + XYZ_TO_REC709[column][c] * v, 0));
  };
  return (ior, f0, thickness, cos1) => [0, 1, 2].map(c => make(c, (opd: number, shift: number) => rgb(opd, shift)[c]).iridescentFresnel(ior, f0, thickness, cos1));
}

test('the thin film\'s Fresnel is the extension\'s', () => {
  const got = film();
  for (const ior of [1.05, 1.3, 2.2]) for (const f0 of [0.04, 0.5, 0.95]) for (const thickness of [50, 400, 900]) for (const cos1 of [1, 0.6, 0.1]) {
    const want = thinFilm(ior, f0, thickness, cos1), at = got(ior, f0, thickness, cos1);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(at[c] - want[c]) <= 1e-9, `ior ${ior} f0 ${f0} ${thickness} nm cos ${cos1} channel ${c}: ${at[c]} vs ${want[c]}`);
  }
  // Apart from the formulas: at no path difference each of the eye's integrals is 1 (the sensitivities are normalized),
  // so the colour is the matrix's row sums; and a film of the air's own index leaves the base's reflectance at normal
  // incidence.
  sensitivity(0, 0).forEach((v, c) => assert.ok(Math.abs(v - XYZ_TO_REC709.reduce((sum, column) => sum + column[c], 0)) < 0.005, `white ${v}`));
  got(1.0, 0.3, 600, 1).forEach(v => assert.ok(Math.abs(v - 0.3) < 0.02, `air film ${v}`));
});

// KHR_materials_anisotropy: D = 1 / (π αt αb ((h·t)²/αt² + (h·b)²/αb² + (h·n)²)²), and the extension's appendix gives the
// height-correlated visibility for it.
test('the anisotropic lobe is the extension\'s, holds its projected area and turns with its direction', () => {
  const fns = ['anisoD', 'anisoV'].map(n => {
    const { params, code } = body(n);
    return `function ${n}(${params.join(', ')}) {${code}}`;
  });
  const { anisoD, anisoV } = new Function(`const sqrt = Math.sqrt, min = Math.min, max = Math.max, PI = Math.PI, FOOTPRINT_KERNEL = 0.25;
    ${fns.join('\n')}
    return { anisoD, anisoV };`)() as { anisoD: (...a: number[]) => number; anisoV: (...a: number[]) => number };
  const at = 0.6, ab = 0.15;
  for (const [NoH, TdotH, BdotH] of [[1, 0, 0], [0.9, 0.3, 0.2], [0.4, -0.5, 0.7]]) {
    const q = (TdotH / at) ** 2 + (BdotH / ab) ** 2 + NoH ** 2;
    const want = 1 / (Math.PI * at * ab * q * q), got = anisoD(NoH, TdotH, BdotH, at, ab, 0);
    assert.ok(Math.abs(got - want) <= 1e-9 * want, `D ${got} vs ${want}`);
  }
  // Every microfacet normal together covers the surface once: the integral of D(h) (h·n) over the hemisphere is 1.
  const n = 600;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const NoH = (i + 0.5) / n, s = Math.sqrt(1 - NoH * NoH);
    for (let j = 0; j < 256; j++) {
      const phi = 2 * Math.PI * (j + 0.5) / 256;
      area += anisoD(NoH, s * Math.cos(phi), s * Math.sin(phi), at, ab, 0) * NoH;
    }
  }
  area *= (1 / n) * (2 * Math.PI / 256);
  assert.ok(Math.abs(area - 1) < 0.01, `projected area ${area}`);
  // The long axis is the one along the direction: the same tilt reflects more light along t than across it.
  assert.ok(anisoD(0.9, 0.436, 0, at, ab, 0) > anisoD(0.9, 0, 0.436, at, ab, 0) * 4);
  // With equal alphas the visibility is the isotropic height-correlated Smith term.
  const a = 0.3, NoV = 0.6, NoL = 0.35, sv = Math.sqrt(1 - NoV * NoV), sl = Math.sqrt(1 - NoL * NoL);
  const iso = 0.5 / (NoL * Math.sqrt(NoV * NoV * (1 - a * a) + a * a) + NoV * Math.sqrt(NoL * NoL * (1 - a * a) + a * a));
  assert.ok(Math.abs(anisoV(NoV, NoL, sv * 0.6, sv * 0.8, sl, 0, a, a) - iso) < 1e-9);
});

// N·V and N·L of a surface met head on are 1 only to rounding (forward.wgsl.ts does not clamp them), so the Λ fit is
// evaluated a little past 1, where its second branch would raise a negative number to a fractional power.
test('a cosine rounded above 1 shades as 1', () => {
  const { sheenDV } = translated(), above = 1 + 2 ** -23;
  for (const r of [0.07, 0.4, 1]) {
    const want = sheenDV(1, 1, 1, r);
    for (const [NoV, NoL] of [[above, 1], [1, above], [above, above]]) {
      const got = sheenDV(NoV, NoL, 1, r);
      assert.ok(Math.abs(got - want) <= 1e-5 * want, `roughness ${r}, N·V ${NoV}, N·L ${NoL}: ${got} vs ${want}`);
    }
  }
  // The GLSL twin, which the translation above does not read.
  const glsl = forwardLobesGlsl(forwardFragmentGlsl(optionsOf(materialFeatures(resolveMaterial({ name: 'm', sheen: { color: [1, 1, 1] } }, 0)), 0, 0, false, 0, FEATURE_LOBES)), FEATURE_LOBES);
  const code = /float sheenL\(float x, float alpha\) \{([^}]*)\}\s*float sheenLambda\(float cosTheta, float alpha\) \{([\s\S]*?)\n\}/.exec(glsl)!;
  const lambda = new Function(`const mix = (a, b, t) => a + (b - a) * t, pow = Math.pow, exp = Math.exp, max = Math.max;
    const sheenL = (x, alpha) => {${code[1].replace(/float (\w+) =/g, 'const $1 =')}};
    return (cosTheta, alpha) => {${code[2]}};`)() as (cosTheta: number, alpha: number) => number;
  for (const alpha of [0.0049, 0.16, 1]) assert.equal(lambda(above, alpha), lambda(1, alpha));
});
