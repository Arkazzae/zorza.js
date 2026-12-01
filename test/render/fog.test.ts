// Fog (ARCHITECTURE §17; shaders/fog.wgsl.ts, src/render/fog.ts, FORWARD_FOG_EDITS in shaders/forward.wgsl.ts).
// The fog texts are the texts without fog plus a list of edits, and no other module changes; the WGSL, translated to
// JavaScript, is the CPU mirror, at f32 as well, with no NaN where an MSAA edge puts z at 0 or below; fog over a
// premultiplied colour commutes with blending at one depth, which is what makes a translucent surface fade to the fog
// colour; the fog bit is decided at scene build, an opted-out material keeps the variant it had without fog, and a
// scene without fog creates no fog module and uploads the frame block it always uploaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, {
  FORWARD_FOG_EDITS, forwardModuleName, forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_SPECULAR,
} from '../../shaders/forward.wgsl.ts';
import { FOG_WGSL } from '../../shaders/fog.wgsl.ts';
import { shadowDepthMorphWgsl, shadowDepthWgsl, shadowTileWgsl } from '../../shaders/shadow.wgsl.ts';
import outputWgsl from '../../shaders/output.wgsl.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/render/content-types.ts';
import { createFog, fogFactor, fogPremultiplied, writeFogUniforms } from '../../src/render/fog.ts';
import {
  BASE_VARIANTS, createForwardPipelines, ensureForwardVariants, FEATURE_INDEX_FIRST, featureIndex, moduleFeatures, variantOf, variantWord,
} from '../../src/render/forward-pipelines.ts';
import { FRAME_FLOATS, F_FOG, FrameFogStruct, FrameStruct } from '../../src/render/frame-uniforms.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, ALPHA_OPAQUE, FEATURE_FOG, FEATURE_LOW, FEATURE_MORPH, GROUP_SPECULAR, TEX_ALL, TEX_BASE, UNLIT, buildMaterialTables, groupFeatures,
  materialFeatures,
} from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { createShadowPipelines, ensureShadowMorph, fillShadowDepth } from '../../src/render/shadow-pipelines.ts';
import { drawOrder } from '../../src/render/static-world.ts';
import { sceneColorForDisplay, type ToneMapper } from '../../src/render/post-settings.ts';
import { linearToSrgb, TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, TONEMAP_NEUTRAL, toneMap } from '../../src/render/post-tonemap.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import { FOG_HEX, fogRecipe, hexToSrgb } from '../../bench/quality/fog-recipe.ts';
import { installFakeWebGpu } from './fakes.ts';

const MATERIAL: MaterialDesc = {
  name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 1, metallicFactor: 0, normalScale: 1,
  occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
};

// ---------------------------------------------------------------------------------------------------------------
// A translator for the WGSL of shaders/fog.wgsl.ts: statements of let, var, if, assignment and return over scalar
// and vector expressions (+ − × ÷, unary −, !=, calls, members and swizzles). Vectors are arrays; arithmetic is
// componentwise with scalars broadcast. With `f32` every operation rounds to single precision, as the GPU does.
// Anything outside that subset throws, so the test cannot pass on a text it did not read.

type Value = number | number[] | boolean | Record<string, unknown>;

function tokens(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(\d+\.?\d*(?:e-?\d+)?|\w+|!=|==|<=|>=|[-+*/().,<>!])/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(src)) !== null) { out.push(m[1]); at = re.lastIndex; }
  assert.equal(src.slice(at).trim(), '', `untranslatable text: ${src.slice(at)}`);
  return out;
}

/** JavaScript text of a WGSL expression, built of the helper calls in `runtime`. */
function expression(src: string): string {
  const t = tokens(src);
  let i = 0;
  const peek = (): string | undefined => t[i];
  const take = (s?: string): string => {
    const v = t[i++];
    if (s !== undefined) assert.equal(v, s, `expected ${s} in ${src}`);
    return v;
  };
  const binary: Record<string, [number, string]> = { '!=': [1, 'ne'], '==': [1, 'eq'], '+': [2, 'add'], '-': [2, 'sub'], '*': [3, 'mul'], '/': [3, 'div'] };
  const primary = (): string => {
    const v = take();
    let e: string;
    if (v === '(') { e = parse(0); take(')'); } else if (v === '-') e = `neg(${primary()})`;
    else if (/^\d/.test(v)) e = `num(${v})`;
    else if (peek() === '(') {
      take('(');
      const args: string[] = [];
      while (peek() !== ')') { args.push(parse(0)); if (peek() === ',') take(','); }
      take(')');
      e = `call(${JSON.stringify(v)}, ${args.join(', ')})`;
    } else e = `id(${JSON.stringify(v)})`;
    while (peek() === '.') {
      take('.');
      e = `member(${e}, ${JSON.stringify(take())})`;
    }
    return e;
  };
  const parse = (min: number): string => {
    let left = primary();
    for (let op = peek(); op !== undefined && op in binary && binary[op][0] > min; op = peek()) {
      take();
      left = `${binary[op][1]}(${left}, ${parse(binary[op][0])})`;
    }
    return left;
  };
  const e = parse(0);
  assert.equal(i, t.length, `unparsed tokens in ${src}`);
  return e;
}

interface Translated {
  readonly fns: Record<string, (...args: Value[]) => Value>;
  /** The module-scope names the functions read (here `frame`), shared by every call. */
  readonly globals: Record<string, unknown>;
}

function translate(src: string, names: readonly string[], f32: boolean): Translated {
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
    const lines = src.slice(open + 1, end).replace(/\/\/.*$/gm, '').split('\n').map((l) => l.trim()).filter(Boolean);
    const body = lines.map((l) => {
      let m: RegExpExecArray | null;
      if ((m = /^(let|var) (\w+) = (.*);$/.exec(l))) return `${m[1] === 'let' ? 'const' : 'let'} ${m[2]} = ${expression(m[3])}; scope.${m[2]} = ${m[2]};`;
      if ((m = /^if \((.*)\) \{$/.exec(l))) return `if (${expression(m[1])} === true) {`;
      if ((m = /^return (.*);$/.exec(l))) return `return ${expression(m[1])};`;
      if ((m = /^(\w+) = (.*);$/.exec(l))) return `${m[1]} = ${expression(m[2])}; scope.${m[1]} = ${m[1]};`;
      if (l === '}') return '}';
      throw new Error(`untranslatable statement: ${l}`);
    });
    return `function ${name}(${params.join(', ')}) { const scope = Object.create(outer); ${params.map((p) => `scope.${p} = ${p};`).join(' ')}\n`
      + `const id = (n) => { if (!(n in scope)) throw new Error('unknown name ' + n); return scope[n]; };\n${body.join('\n')}\n}`;
  });
  const r = f32 ? Math.fround : (x: number): number => x;
  const map = (a: Value, b: Value, f: (x: number, y: number) => number): Value => {
    if (Array.isArray(a) || Array.isArray(b)) {
      const n = Array.isArray(a) ? a.length : (b as number[]).length;
      return Array.from({ length: n }, (_, k) => r(f(Array.isArray(a) ? a[k] : a as number, Array.isArray(b) ? b[k] : b as number)));
    }
    return r(f(a as number, b as number));
  };
  const SWIZZLE = /^([xyzw]{1,4}|[rgba]{1,4})$/;
  const runtime = {
    num: (x: number): number => r(x),
    neg: (a: Value): Value => map(a, 0, (x) => -x),
    add: (a: Value, b: Value): Value => map(a, b, (x, y) => x + y),
    sub: (a: Value, b: Value): Value => map(a, b, (x, y) => x - y),
    mul: (a: Value, b: Value): Value => map(a, b, (x, y) => x * y),
    div: (a: Value, b: Value): Value => map(a, b, (x, y) => x / y),
    ne: (a: Value, b: Value): boolean => a !== b,
    eq: (a: Value, b: Value): boolean => a === b,
    member: (o: Value, name: string): Value => {
      if (Array.isArray(o)) {
        assert.match(name, SWIZZLE, `swizzle ${name}`);
        const idx = [...name].map((c) => 'xyzwrgba'.indexOf(c) % 4);
        return idx.length === 1 ? o[idx[0]] : idx.map((k) => o[k]);
      }
      const v = (o as Record<string, Value>)[name];
      assert.ok(v !== undefined, `no member ${name}`);
      return v;
    },
    call: (name: string, ...args: Value[]): Value => {
      switch (name) {
        case 'max': return map(args[0], args[1], Math.max);
        case 'exp': return map(args[0], 0, Math.exp);
        case 'dot': return r((args[0] as number[]).reduce((s, x, k) => r(s + r(x * (args[1] as number[])[k])), 0));
        case 'vec4f': return args.flatMap((a) => (Array.isArray(a) ? a : [a as number]));
        default: {
          const fn = (runtime.outer as Record<string, unknown>)[name];
          assert.equal(typeof fn, 'function', `unknown call ${name}`);
          return (fn as (...a: Value[]) => Value)(...args);
        }
      }
    },
    outer: {} as Record<string, unknown>,
  };
  const make = new Function('runtime', `const { num, neg, add, sub, mul, div, ne, eq, member, call } = runtime; const outer = runtime.outer;\n${fns.join('\n')}\nreturn { ${names.join(', ')} };`);
  const out = make(runtime) as Record<string, (...args: Value[]) => Value>;
  Object.assign(runtime.outer, out);
  return { fns: out, globals: runtime.outer };
}

let seed = 4242;
const rand = (lo: number, hi: number): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return lo + ((seed + 0.5) / 2 ** 32) * (hi - lo);
};

/** The frame block's fields the fog functions read, as the translated WGSL sees them. */
function frameOf(near: number, fog: number[]): Record<string, unknown> {
  return { camera: [0, 0, 0, near], fog };
}

// ---------------------------------------------------------------------------------------------------------------

/** Every combination of module features without fog, by name. */
function baseModules(): Map<number, string> {
  const out = new Map<number, string>();
  for (let f = 0; f < 16; f++) out.set(f & MODULE_MORPH ? f | MODULE_EXTENDED : f, forwardModuleWgsl(f));
  return out;
}

test('fog texts: each is its text without fog with the fog edits; undone they give it back byte for byte, and no other module has fog', () => {
  const bases = baseModules();
  assert.equal(bases.size, 12);
  for (const [f, base] of bases) {
    const fog = forwardModuleWgsl(f | MODULE_FOG);
    assert.equal(forwardModuleName(f | MODULE_FOG), `${forwardModuleName(f)}.fog`);
    assert.equal(moduleFeatures(FEATURE_FOG) | f, f | MODULE_FOG);
    let t = fog;
    for (const [anchor, replacement, count] of [...FORWARD_FOG_EDITS].reverse()) {
      assert.equal(t.split(replacement).length, count + 1, `${forwardModuleName(f)}: ${JSON.stringify(replacement.slice(0, 40))}`);
      t = t.split(replacement).join(anchor);
    }
    assert.equal(t, base, forwardModuleName(f));
    // The three fragment entry points pass their colour through applyFog; nothing else changed in them.
    assert.equal(fog.split('applyFog(').length - 1, 4);
    assert.ok(fog.includes(FOG_WGSL));
  }
  for (const text of [...bases.values(), shadowDepthWgsl, shadowDepthMorphWgsl, shadowTileWgsl, outputWgsl]) {
    for (const word of ['applyFog', 'fogFactor', 'fog: vec4f']) assert.ok(!text.includes(word), word);
  }
  assert.equal(forwardModuleWgsl(0), forwardWgsl);
});

/** Field offsets of `struct Frame { … }` read from a WGSL text (the layouts test's rules, for vec4 and mat4 fields). */
function frameOffsets(src: string): Record<string, number> {
  const m = /struct Frame \{([^}]*)\}/.exec(src);
  assert.ok(m);
  const size: Record<string, number> = { vec4f: 16, vec4u: 16, mat4x4f: 64 };
  const out: Record<string, number> = {};
  let o = 0;
  for (const line of m[1].split('\n')) {
    const f = /^\s*(\w+):\s*(?:array<(\w+),\s*(\d+)>|(\w+)),/.exec(line);
    if (!f) continue;
    out[f[1]] = o;
    o += f[2] ? size[f[2]] * Number(f[3]) : size[f[4]];
  }
  return out;
}

test('the frame block: the fog modules declare FrameStruct and one vec4 after it, which only they read; the buffer holds both', () => {
  assert.deepEqual(frameOffsets(forwardWgsl), { ...FrameStruct.offset });
  assert.deepEqual(frameOffsets(outputWgsl), { ...FrameStruct.offset });
  const fog = forwardModuleWgsl(MODULE_FOG);
  assert.deepEqual(frameOffsets(fog), { ...FrameFogStruct.offset });
  assert.equal(FrameFogStruct.offset.fog, FrameStruct.size);
  assert.equal(FrameFogStruct.size, FrameStruct.size + 16);
  for (const [k, v] of Object.entries(FrameStruct.offset)) assert.equal(FrameFogStruct.offset[k], v, k);
  assert.equal(F_FOG * 4, FrameStruct.size);
  assert.equal(FRAME_FLOATS * 4, FrameFogStruct.size);
  const f = new Float32Array(FRAME_FLOATS).fill(-1);
  writeFogUniforms(f, createFog({ color: [0.25, 0.5, 0.75], density: 0.02 }));
  assert.deepEqual([...f.subarray(F_FOG, F_FOG + 4)], [0.25, 0.5, 0.75, Math.fround(0.02)]);
  assert.equal(f[F_FOG - 1], -1, 'nothing before the fog field is written');
});

test('the factor: the WGSL, translated, is the mirror 1 − exp(−(ρ·d)²), d the view depth near / z', () => {
  for (const f32 of [false, true]) {
    const { fns: w, globals } = translate(FOG_WGSL, ['fogFactor', 'applyFog'], f32);
    const tolerance = f32 ? 3e-6 : 1e-12;
    for (let k = 0; k < 4000; k++) {
      const near = rand(0.01, 1), depth = rand(near, 3000), density = k % 7 === 0 ? 0 : Math.exp(rand(-9, 0));
      const z = near / depth;
      globals.frame = frameOf(near, [0.3, 0.4, 0.5, density]);
      const got = w.fogFactor([0, 0, f32 ? Math.fround(z) : z, 1]) as number;
      const want = fogFactor(density, depth);
      assert.ok(Math.abs(got - want) <= tolerance, `f32 ${f32}: density ${density}, depth ${depth}: ${got} vs ${want}`);
    }
    // Where an MSAA edge extrapolates z to 0 or below (geometry at the horizon): fully fogged at any density above 0,
    // and none at density 0; never NaN, which bloom would spread over the picture.
    for (const z of [0, -0, -1e-7, -0.5, 1e-38, 1e-30]) {
      globals.frame = frameOf(0.1, [0.3, 0.4, 0.5, 0]);
      assert.equal(w.fogFactor([0, 0, z, 1]), 0, `z ${z}, density 0`);
      globals.frame = frameOf(0.1, [0.3, 0.4, 0.5, 1e-3]);
      assert.equal(w.fogFactor([0, 0, z, 1]), 1, `z ${z}, density 0.001`);
    }
  }
  // three.js's FogExp2 and Babylon.js's FOGMODE_EXP2 factor: 1 − exp(−ρ²d²). (Babylon.js's PBR shader then raises its
  // visibility to the power 2.2, which the quality suite's Babylon.js adapter takes into account.)
  assert.equal(fogFactor(0.05, 20), 1 - Math.exp(-((0.05 * 20) ** 2)));
  assert.equal(fogFactor(0, 1e300), 0);
});

/** `src` over `dst`, premultiplied, with the engine's blend state (one, one-minus-src-alpha) on colour and alpha. */
const over = (src: number[], dst: number[]): number[] => src.map((s, k) => s + dst[k] * (1 - src[3]));

test('premultiplied blending: fog commutes with blending at one depth, so a translucent surface fades to the fog colour', () => {
  const { fns: w, globals } = translate(FOG_WGSL, ['fogFactor', 'applyFog'], false);
  const out = new Float64Array(4);
  const fogged = (c: number[], f: number, fog: number[]): number[] => Array.from(fogPremultiplied(out, c[0], c[1], c[2], c[3], f, fog));
  for (let k = 0; k < 2000; k++) {
    const fog = [rand(0, 2), rand(0, 2), rand(0, 2)];
    const a = k % 10 === 0 ? 0 : rand(0, 1), f = k % 13 === 0 ? 1 : rand(0, 1);
    const colour = [rand(0, 4), rand(0, 4), rand(0, 4)];
    const surface = [colour[0] * a, colour[1] * a, colour[2] * a, a];
    const background = [rand(0, 4), rand(0, 4), rand(0, 4), 1];
    // A translucent surface fogged, over its background fogged at the same depth, is the composite fogged: the pixel
    // reads as one surface seen through fog, whatever its alpha.
    const left = over(fogged(surface, f, fog), fogged(background, f, fog));
    const right = fogged(over(surface, background), f, fog);
    for (let c = 0; c < 4; c++) assert.ok(Math.abs(left[c] - right[c]) < 1e-12, `channel ${c}: ${left[c]} vs ${right[c]}`);
    // Alpha is kept; with alpha 1 it is mix(colour, fog, f) (three.js: rgb mixed, then premultiplied).
    assert.equal(fogged(surface, f, fog)[3], a);
    const opaque = fogged([...colour, 1], f, fog);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(opaque[c] - (colour[c] + (fog[c] - colour[c]) * f)) < 1e-12);
    // Mixing the premultiplied colour towards the unpremultiplied fog colour instead would add (1 − alpha)·f of the fog
    // colour on top of the fogged background: too bright wherever alpha < 1.
    if (a < 0.99 && f > 0.01) {
      const wrong = over([0, 1, 2].map((c) => surface[c] + (fog[c] - surface[c]) * f).concat(a), fogged(background, f, fog));
      assert.ok(Math.abs(wrong[0] - right[0]) + Math.abs(wrong[1] - right[1]) + Math.abs(wrong[2] - right[2]) > 1e-6);
    }
    // The translated WGSL is the mirror: a fragment at view depth 1 under the density that gives f there.
    globals.frame = frameOf(0.1, [...fog, f >= 1 ? 1e30 : Math.sqrt(-Math.log(1 - f))]);
    const g = w.applyFog(surface, [0, 0, 0.1, 1]) as number[];
    const m = fogged(surface, f, fog);
    for (let c = 0; c < 4; c++) assert.ok(Math.abs(g[c] - m[c]) < 1e-9, `wgsl channel ${c}: ${g[c]} vs ${m[c]}`);
  }
  // At f = 1 an opaque pixel is the fog colour exactly, in single precision too: the horizon is the fog colour.
  const { fns: w32, globals: g32 } = translate(FOG_WGSL, ['fogFactor', 'applyFog'], true);
  const fog = [0.123, 0.456, 0.789].map(Math.fround);
  g32.frame = frameOf(0.1, [...fog, 1]);
  assert.deepEqual(w32.applyFog([5, 0.001, 77, 1], [0, 0, 1e-9, 1]), [...fog, 1]);
  // A blended fragment at f = 1 is fog × alpha with alpha kept: over a fully fogged background, the fog colour.
  const blended = w32.applyFog([0.3, 0.2, 0.1, 0.4].map(Math.fround), [0, 0, 1e-9, 1]) as number[];
  const pixel = over(blended, [...fog, 1]);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(pixel[c] - fog[c]) < 1e-7);
  // Alpha 0 (light added without hiding anything) fades out instead of turning into fog.
  assert.deepEqual(fogged([2, 3, 4, 0], 0.25, [9, 9, 9]), [1.5, 2.25, 3, 0]);
});

test('the fog bit: bit 26, in the material\'s half of a scene built with fog unless the material opts out; never without fog', () => {
  assert.equal(FEATURE_FOG, 1 << 26);
  assert.equal(FEATURE_FOG & (FEATURE_MORPH | FEATURE_LOW), 0);
  assert.equal(materialFeatures(MATERIAL), 0);
  assert.equal(materialFeatures({ ...MATERIAL, fog: true }), 0);
  assert.equal(materialFeatures(MATERIAL, true), FEATURE_FOG);
  assert.equal(materialFeatures({ ...MATERIAL, fog: false }, true), 0);
  assert.equal(materialFeatures({ ...MATERIAL, unlit: true, baseColorTexture: 0 }, true), TEX_BASE | UNLIT | FEATURE_FOG);
  assert.equal(moduleFeatures(FEATURE_FOG), MODULE_FOG);
  assert.equal(moduleFeatures(UNLIT | FEATURE_FOG), MODULE_EXTENDED | MODULE_FOG);
  assert.equal(moduleFeatures(TEX_ALL | (1 << 9) | FEATURE_FOG | FEATURE_MORPH), MODULE_SPECULAR | MODULE_MORPH | MODULE_EXTENDED | MODULE_FOG);
  assert.equal(groupFeatures(FEATURE_FOG), 0);
  assert.equal(groupFeatures(FEATURE_FOG | (1 << 9)), GROUP_SPECULAR);
  const t = buildMaterialTables([MATERIAL, { ...MATERIAL, name: 'sky', fog: false }], 0, true);
  assert.deepEqual([...t.featuresOf], [FEATURE_FOG, 0]);
  assert.deepEqual([...buildMaterialTables([MATERIAL, { ...MATERIAL, name: 'sky', fog: false }], 0).featuresOf], [0, 0]);
  assert.throws(() => buildMaterialTables([{ ...MATERIAL, fog: 0 as unknown as boolean }], 0, true), /material 0 \(m\): fog must be a boolean/);
});

/** A device that records what the forward pipelines are created with. */
function recordingCache() {
  const modules: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string }) => ({ label: d.label }),
    createPipelineLayout: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

function quadMesh(name: string, material: number, layout: 'static' | 'skinned' = 'static'): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  const vertices = new Uint8Array(4 * stride);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
  });
  return {
    name, layout, vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

/** Opaque, mask, blend, unlit and an unlit sky dome that opts out. */
const MATERIALS: MaterialDesc[] = [
  MATERIAL,
  { ...MATERIAL, name: 'mask', alphaMode: 'mask', doubleSided: true },
  { ...MATERIAL, name: 'blend', alphaMode: 'blend' },
  { ...MATERIAL, name: 'unlit', unlit: true },
  { ...MATERIAL, name: 'sky', unlit: true, doubleSided: true, fog: false },
];

test('variants: a scene with fog compiles the fog variant of each material and the variant without fog of the one that opts out', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const { forward, ready } = createForwardPipelines(cache, 'rgba16float', 4);
  await ready;
  const shadows = await createShadowPipelines(cache, forward);
  const content: SceneContent = { meshes: [quadMesh('q', 0), quadMesh('s', 0, 'skinned')], textures: [], materials: MATERIALS, statics: [], lights: [] };
  // Without fog: what the content always asked for, every word its own index, and no fog module.
  const plain = forwardVariantsFor(content, forward);
  for (const v of plain) assert.ok(((v / BASE_VARIANTS) | 0) < FEATURE_INDEX_FIRST);
  await ensureForwardVariants(forward, plain);
  assert.ok(modules.every((m) => !m.includes('fog')), modules.join());
  const before = new Set(modules);
  // With fog: the sky keeps every variant it had; each other material gets the variant of its word with the fog bit.
  const fogged = forwardVariantsFor(content, forward, true);
  assert.equal(fogged.size, plain.size);
  const sky = 4;
  for (const layout of [LAYOUT_STATIC, LAYOUT_SKINNED]) {
    const skyVariant = variantOf(materialFeatures(MATERIALS[sky]), layout, ALPHA_OPAQUE, 1);
    assert.ok(plain.has(skyVariant) && fogged.has(skyVariant));
    for (let m = 0; m < sky; m++) {
      const word = materialFeatures(MATERIALS[m], true);
      assert.ok(word & FEATURE_FOG);
      const v = variantOf(featureIndex(forward.features, word, 'm'), layout, [ALPHA_OPAQUE, ALPHA_MASK, ALPHA_BLEND, ALPHA_OPAQUE][m], m === 1 ? 1 : 0);
      assert.ok(fogged.has(v), `material ${m}`);
      assert.equal(variantWord(forward.features, v), word);
    }
  }
  await ensureForwardVariants(forward, fogged);
  assert.deepEqual(modules.filter((m) => !before.has(m)).sort(), ['forward.extended.fog', 'forward.fog']);
  for (const v of fogged) {
    const d = pipelines.get((forward.pipelines[v] as unknown as { label: string }).label)!;
    const word = variantWord(forward.features, v);
    const module = (d.fragment!.module as unknown as { label: string }).label;
    assert.equal(module.endsWith('.fog'), (word & FEATURE_FOG) !== 0);
    assert.equal(d.label!.endsWith('.fog'), (word & FEATURE_FOG) !== 0);
    // No constant, binding or layout of its own: fog is the module alone.
    assert.equal((d.layout as unknown as { label: string }).label, 'forward');
    const constants = Object.keys(d.fragment!.constants!);
    assert.deepEqual(constants.filter((c) => !['MAP_BASE', 'MAP_NORMAL', 'MAP_ORM', 'MAP_EMISSIVE', 'UNLIT'].includes(c)), []);
  }
  // The shadow views draw fog words with the depth pipelines of their base variant (fog changes no depth), and a fog
  // word on a mesh with morph targets with the morph ones.
  const morphWord = materialFeatures(MATERIAL, true) | FEATURE_MORPH;
  const morphVariant = variantOf(featureIndex(forward.features, morphWord, 'm'), LAYOUT_STATIC, ALPHA_OPAQUE, 0);
  await ensureShadowMorph(shadows);
  fillShadowDepth(shadows);
  for (const v of fogged) assert.equal(shadows.depth[v], shadows.byBase[v % BASE_VARIANTS]);
  assert.equal(shadows.depth[morphVariant], shadows.morphDepth[0]);
});

/** The fake WebGPU, recording the shader modules the engine creates and the floats of each upload of the frame block. */
function recordingEngineGpu() {
  const fake = installFakeWebGpu();
  const modules: string[] = [];
  const frameUploads: Float32Array[] = [];
  type Device = Record<string, unknown> & { queue: Record<string, unknown> };
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createShaderModule = device.createShaderModule as (d: { label: string }) => unknown;
      device.createShaderModule = (m: { label: string }) => { modules.push(m.label); return createShaderModule(m); };
      const writeBuffer = device.queue.writeBuffer as (...a: unknown[]) => void;
      device.queue.writeBuffer = (b: { label: string }, offset: number, data: ArrayBuffer, dataOffset: number, size: number) => {
        if (b.label === 'frame') frameUploads.push(new Float32Array(data.slice(dataOffset, dataOffset + size)));
        writeBuffer(b, offset, data, dataOffset, size);
      };
      return device;
    };
    return adapter;
  };
  return { fake, modules, frameUploads };
}

test('a scene without fog creates no fog module and uploads the frame block it always did; one with fog writes its record each frame', async () => {
  const { fake, modules, frameUploads } = recordingEngineGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const content: SceneContent = { meshes: [quadMesh('q', 0)], textures: [], materials: MATERIALS, statics: [], lights: [] };
    const plain = await engine.createScene(content);
    assert.equal(plain.fog, null);
    for (let k = 0; k < 5; k++) plain.spawn('q', { materials: [k] });
    engine.frame(plain, camera, 16);
    assert.ok(modules.every((m) => !m.includes('fog')), modules.join());
    assert.ok(frameUploads.length > 0 && frameUploads.every((u) => u.byteLength === FrameStruct.size));
    const pipelinesWithout = engine.stats.pipelines;
    plain.destroy();

    const uploads = frameUploads.length;
    const scene = await engine.createScene(content, { fog: { color: [0.5, 0.6, 0.7], density: 0.02 } });
    assert.ok(modules.includes('forward.fog') && modules.includes('forward.extended.fog'));
    assert.deepEqual([...scene.fog!.color], [0.5, 0.6, 0.7]);
    assert.equal(scene.fog!.density, 0.02);
    for (let k = 0; k < 5; k++) scene.spawn('q', { materials: [k] });
    engine.frame(scene, camera, 32);
    let last = frameUploads[frameUploads.length - 1];
    assert.ok(frameUploads.length > uploads);
    assert.equal(last.byteLength, FrameFogStruct.size);
    assert.deepEqual([...last.subarray(F_FOG, F_FOG + 4)], [0.5, 0.6, 0.7, 0.02].map(Math.fround));
    // Written by the game at run time: the next frame carries it, and nothing is compiled.
    scene.fog!.density = 0.1;
    scene.fog!.color.set([1, 0.9, 0.8]);
    engine.frame(scene, camera, 48);
    last = frameUploads[frameUploads.length - 1];
    assert.deepEqual([...last.subarray(F_FOG, F_FOG + 4)], [1, 0.9, 0.8, 0.1].map(Math.fround));
    // The sky's variant is the unlit one without fog, compiled already for the scene without fog; the others are new.
    assert.ok(engine.stats.pipelines > pipelinesWithout);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    // A material that opts out on the textures of one that does not draws with a group, a segment and a pipeline of
    // its own: two draws, where the scene without fog draws both materials' instances as one.
    const pair: SceneContent = { ...content, materials: [MATERIAL, { ...MATERIAL, name: 'opted out', fog: false }] };
    for (const fog of [false, true]) {
      const s = await engine.createScene(pair, fog ? { fog: { density: 0.01 } } : {});
      s.spawn('q'); s.spawn('q', { materials: [1] });
      engine.frame(s, camera, 64);
      assert.equal(engine.stats.dynamicDraws, fog ? 2 : 1, `fog ${fog}`);
      assert.equal(s.internal.materials.bindGroups.length, fog ? 2 : 1);
      s.destroy();
    }
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('static draw order: a scene with fog draws its statics in the order of the same scene without fog', async () => {
  // Fog words take variant numbers from the engine's table in the order scene builds meet them; inside a chunk the
  // statics sort where the word without fog would, so fog changes no overdraw (ARCHITECTURE §17, Cost).
  const { forward } = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const words = [TEX_ALL, TEX_BASE, 0, TEX_BASE | UNLIT, TEX_ALL | (1 << 9)];
  // Met in an order unlike the words' own, as a scene's materials may be.
  for (const w of [...words].reverse()) featureIndex(forward.features, w | FEATURE_FOG, 'm');
  for (const w of words) for (let base = 0; base < BASE_VARIANTS; base++) {
    const plain = w * BASE_VARIANTS + base, fogged = featureIndex(forward.features, w | FEATURE_FOG, 'm') * BASE_VARIANTS + base;
    assert.ok(fogged !== plain);
    assert.equal(drawOrder(forward, plain), plain);
    assert.equal(drawOrder(forward, fogged), plain);
  }
  // Words with a feature above bit 11 besides fog keep their number, with fog or without.
  const morph = featureIndex(forward.features, FEATURE_MORPH, 'm') * BASE_VARIANTS, morphFog = featureIndex(forward.features, FEATURE_MORPH | FEATURE_FOG, 'm') * BASE_VARIANTS;
  assert.deepEqual([drawOrder(forward, morph), drawOrder(forward, morphFog)], [morph, morphFog]);

  // The whole static world, on the fake device: the same chunk draw lists but for the variant numbers.
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const materials = [MATERIAL, { ...MATERIAL, name: 'b', baseColorTexture: 0 }, { ...MATERIAL, name: 'c', unlit: true },
      { ...MATERIAL, name: 'd', normalTexture: 1 }, { ...MATERIAL, name: 'e', alphaMode: 'mask' as const }];
    const meshes = materials.map((_, k) => ({ ...quadMesh(`q${k}`, k), aabbMin: [k, 0, 0], aabbMax: [k + 1, 1, 0] }));
    const pixel = (name: string, usage: 'baseColor' | 'normal') => ({ name, usage, colorSpace: usage === 'normal' ? 'linear' : 'srgb', image: { width: 1, height: 1, close() {} } });
    const content = {
      meshes, materials, lights: [],
      textures: [pixel('t', 'baseColor'), pixel('n', 'normal')] as unknown as SceneContent['textures'],
      statics: meshes.flatMap((_, k) => [0, 1].map((j) => ({ mesh: (k * 3 + j) % meshes.length, position: [k * 0.1, j, 0], rotation: [0, 0, 0, 1], scale: 1 }))),
    } as SceneContent;
    const lists = async (fog: boolean): Promise<number[][]> => {
      const s = await engine.createScene(content, { mergeStatics: false, ...(fog ? { fog: { density: 0.1 } } : {}) });
      const out = s.internal.world.casterLists.map((l) => {
        const v: number[] = [];
        for (let i = 0; i < l.count; i++) v.push(l.data[i * 5 + 1], l.data[i * 5 + 2]);
        return v;
      });
      s.destroy();
      return out;
    };
    const plain = await lists(false), fogged = await lists(true);
    assert.ok(plain.flat().length >= 10);
    assert.deepEqual(fogged, plain);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('sceneColorForDisplay: the scene colour each tone mapper shows as a given sRGB colour, at a given exposure', () => {
  const out = new Float64Array(3), shown = new Float64Array(3);
  const modes: [ToneMapper, number][] = [['neutral', TONEMAP_NEUTRAL], ['none', TONEMAP_LINEAR], ['aces', TONEMAP_ACES], ['agx', TONEMAP_AGX]];
  let checked = 0;
  for (const [name, id] of modes) {
    for (let k = 0; k < 5000; k++) {
      // Displayed colours the curve produces: those of random scene colours, so saturated ones beyond a gamut are not asked.
      const x = [rand(0, 2.5) ** 2, rand(0, 2.5) ** 2, rand(0, 2.5) ** 2];
      toneMap(shown, id, x[0], x[1], x[2]);
      if (Math.max(shown[0], shown[1], shown[2]) > 0.9999 || Math.min(shown[0], shown[1], shown[2]) < 1e-5) continue;
      const srgb = [...shown].map(linearToSrgb);
      const exposure = rand(0.25, 4);
      sceneColorForDisplay(out, srgb, name, exposure);
      // What the output pass makes of it: exposure, the curve, the sRGB encoding.
      toneMap(shown, id, out[0] * exposure, out[1] * exposure, out[2] * exposure);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(linearToSrgb(shown[c]) - srgb[c]) < 1e-9, `${name}: channel ${c}`);
      checked++;
    }
  }
  assert.ok(checked > 12000, `${checked}`);
  // Unreachable colours give a finite answer, never NaN: white, and a saturation beyond ACES's gamut.
  for (const [name] of modes) for (const c of [[1, 1, 1], [1, 0, 0], [0, 0, 0]]) assert.ok(sceneColorForDisplay(out, c, name).every(Number.isFinite), name);
  // The quality suite's recipe (bench/quality/fog-recipe.ts, derived separately for the fog cases) gives the same
  // colours wherever it calls the inversion exact.
  let agreed = 0;
  for (const hex of [...FOG_HEX, 0x204060, 0xd0c0a0]) for (const exposure of [0.6, 0.96, 1.6]) {
    for (const [name, mapper] of [['neutral', 'neutral'], ['aces', 'aces'], ['agx', 'agx'], ['none', 'linear']] as const) {
      const recipe = fogRecipe(mapper, hexToSrgb(hex), exposure);
      if (!recipe.exact) continue;
      sceneColorForDisplay(out, hexToSrgb(hex), name, exposure);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(out[c] - recipe.color[c]) <= 1e-9 * Math.max(1, recipe.color[c]), `${name} ${hex.toString(16)} at ${exposure}`);
      agreed++;
    }
  }
  assert.ok(agreed >= 40, `${agreed}`);
  // Under 'none' it is the sRGB decoding over the exposure.
  sceneColorForDisplay(out, [0.5, 0.25, 1 / 255], 'none', 2);
  assert.deepEqual([...out].map((v) => +v.toFixed(12)), [0.5, 0.25, 1 / 255].map((v) => +(srgbToLinear(v) / 2).toFixed(12)));
});

test('SceneOptions.fog is checked when the scene is built', () => {
  const d = createFog({});
  assert.deepEqual([[...d.color], d.density], [[0.012, 0.010, 0.009], 0]);
  assert.throws(() => createFog({ density: -1 }), /density must be a finite number ≥ 0/);
  assert.throws(() => createFog({ density: Number.NaN }), /density/);
  assert.throws(() => createFog({ color: [1, 1] }), /color must be three finite numbers/);
  assert.throws(() => createFog({ color: [1, -1, 1] }), /color/);
  assert.throws(() => createFog(null as unknown as object), /must be an object/);
});
