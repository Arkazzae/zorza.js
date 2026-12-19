// Portable hooks (RFC 20 rung 1) on the CPU: what src/gpu/hooks/wgsl-subset.ts refuses, naming the hook, the line and the
// column, and what src/gpu/hooks/wgsl-glsl.ts writes for the cases GLSL ES 3.00 treats otherwise. examples/hook-check
// runs each translation against WebGPU on a GPU.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { createRng } from '../../src/core/math/scalar.ts';
import { GLSL_RESERVED } from '../../src/gpu/hooks/glsl-reserved.ts';
import { hookGlsl, hookGlslNames } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { checkHook } from '../../src/gpu/hooks/wgsl-subset.ts';

const ENV = `
struct Params { scale: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
`;
const check = (source: string, environment = ENV) => checkHook({ name: 'h', source, environment });
const glsl = (source: string): string => hookGlsl(check(source));

test('each construct outside the RFC\'s subset is refused at its line and column', () => {
  const refused: [string, RegExp][] = [
    ['fn f() -> f32 {\n  let x: f16 = 1.0h;\n  return 1.0;\n}', /hook h: 2:10: f16 is not portable/],
    ['fn f(p: ptr<function, f32>) {}', /1:9: pointers are not portable/],
    ['fn f() {\n  var a: atomic<u32>;\n}', /2:10: atomics are not portable/],
    ['fn f() { var a: array<f32>; }', /1:17: runtime-sized arrays are not portable/],
    ['fn f() -> f32 { return g(); }\nfn g() -> f32 { return f(); }', /recursion is not portable: f → g → f/],
    ['fn f() {\n  discard;\n}', /2:3: discard is not portable/],
    ['fn f() -> vec4f { return textureGather(0, tex, samp, vec2f(0.0)); }', /1:26: textureGather has no portable form/],
    ['fn f() -> f32 { return textureSampleCompare(tex, samp, vec2f(0.0), 0.5); }', /comparison sampling has no portable form/],
    ['fn f() -> u32 { return pack4x8unorm(vec4f(0.0)); }', /4 × 8 pack ops have no portable form/],
    ['fn f() { workgroupBarrier(); }', /workgroup operations are compute only/],
    ['var<workgroup> w: f32;', /1:1: workgroup variables are compute only/],
    ['fn f() -> f32 { return subgroupAdd(1.0); }', /subgroup operations are not portable/],
    ['@group(0) @binding(3) var t2: texture_depth_2d;', /depth textures are not portable/],
    ['fn f() -> i32 { let a = 3; return a / 0; }', /1:39: integer division by a constant zero is an error in WGSL/],
    ['fn f() { let filter = 1.0; }', /1:14: 'filter' is a word WGSL reserves/],
    ['@group(0) @binding(4) var<uniform> extra: Params;', /a hook declares no uniform buffers: the engine's environment declares them/],
    ['fn f() { loop { continuing { } } }', /continuing blocks are not portable/],
    ['fn f() -> f32 { return 1.0 + 1u; }', /1:24: \+ mixes abstract-float and u32/],
    ['fn f() -> f32 { let x = 1; return x * 2.0; }', /\* mixes i32 and abstract-float/],
    ['fn f() -> vec2f { var v = vec2f(1.0); v.xy = vec2f(2.0); return v; }', /WGSL assigns one vector component at a time/],
    ['fn f() { let x = 1; x = 2; }', /'x' is not a var/],
    ['fn f() -> f32 { return modf(1.5).fract; }', /modf returns a struct, which is not portable yet/],
    ['@vertex fn f() {}', /a hook function takes no @vertex/],
    ['enable f16;', /'enable' directives are not portable/],
    ['fn f() -> i32 { let a: i32 = 2147483648; return a; }', /1:30: 2147483648 does not fit i32/],
    ['fn f() -> i32 { let a = 2147483648; return a; }', /does not fit i32/],
    ['fn f() -> i32 { return 3000000000; }', /does not fit i32/],
    ['fn f() -> u32 { let a: u32 = 4294967296; return a; }', /1:30: 4294967296 does not fit u32/],
  ];
  for (const [src, want] of refused) assert.throws(() => check(src), want, src);
});

test('abstract literals take the type of what they meet, and i32 or f32 where they meet nothing typed', () => {
  const out = glsl(`fn f(x: f32, n: u32) -> vec4f {
  let a = 1;
  let b = 2.5;
  let c = max(x, 0) + vec3(0, 1, 0).y * x;
  let d = n + 1;
  return vec4f(c, f32(a), b, f32(d));
}`);
  assert.match(out, /int a = 1;/);
  assert.match(out, /float b = 2\.5;/);
  assert.match(out, /max\(x, 0\.0\) \+ \(vec3\(0\.0, 1\.0, 0\.0\)\.y \* x\)/);
  assert.match(out, /uint d = \(n \+ 1u\);/);
});

test('the GLSL keeps WGSL\'s results where GLSL ES 3.00 differs', () => {
  const out = glsl(`fn f(x: vec4f, i: i32, u: u32, k: u32) -> vec4f {
  var a = array<f32, 3>(1.0, 2.0, 3.0);
  let r = x % vec4f(2.0);
  let q = i / i32(u);
  let s = u << k;
  let lt = x < vec4f(0.5);
  let sel = select(vec2i(1), vec2i(2), lt.xy);
  let t = round(x.x) + fma(x.y, x.z, x.w) + dpdy(x.x);
  var z: vec3f;
  return vec4f(r.x + a[i] + f32(q + sel.x) + t + z.x, f32(s), f32(countOneBits(u)), 0.0);
}`);
  assert.match(out, /vec4 wgsl_rem_vec4\(vec4 a, vec4 b\) \{ return a - b \* trunc\(a \/ b\); \}/);
  assert.match(out, /int wgsl_div_int\(int a, int b\) \{\n {2}if \(b == 0 \|\| \(a == \(-2147483647 - 1\) && b == -1\)\) return a;/);
  assert.match(out, /\(u << \(k & 31u\)\)/);
  assert.match(out, /bvec4 lt = lessThan\(x, vec4\(0\.5\)\);/);
  assert.match(out, /wgsl_select_ivec2\(ivec2\(1\), ivec2\(2\), lt\.xy\)/);
  assert.match(out, /roundEven\(x\.x\)/);
  assert.match(out, /\(x\.y \* x\.z \+ x\.w\)/);
  assert.match(out, /\(-dFdy\(x\.x\)\)/);
  assert.match(out, /a\[min\(uint\(i\), 2u\)\]/);
  assert.match(out, /vec3 z = vec3\(0\.0\);/, 'a var without a value starts at zero');
  assert.match(out, /uint wgsl_countOneBits_uint\(uint x\)/);
});

test('textures map to GLSL samplers: the sampler argument goes, a layer joins the coordinates', () => {
  const out = hookGlsl(checkHook({
    name: 'h', environment: `${ENV}@group(0) @binding(5) var layers: texture_2d_array<f32>;`,
    source: `fn f(uv: vec2f, l: i32) -> vec4f {
  return textureSample(tex, samp, uv) + textureSampleLevel(layers, samp, uv, l, 0.0) + textureLoad(tex, vec2u(1u, 2u), 0) + vec4f(vec2f(textureDimensions(tex)), 0.0, 0.0);
}`,
  }), { environment: true });
  assert.match(out, /texture\(tex, uv\)/);
  assert.match(out, /textureLod\(layers, vec3\(uv, float\(l\)\), 0\.0\)/);
  assert.match(out, /texelFetch\(tex, ivec2\(uvec2\(1u, 2u\)\), 0\)/);
  assert.match(out, /uvec2\(textureSize\(tex, 0\)\)/);
  assert.match(out, /uniform highp sampler2D tex;/);
  assert.doesNotMatch(out, /\bsamp\b/, 'no sampler in GLSL');
  assert.match(out, /layout\(std140\) uniform ParamsBlock \{\n {2}vec4 scale;\n\} params;/);
});

test('names GLSL reserves get a suffix, consistently; the environment\'s names stay', () => {
  const out = glsl(`fn input(output: f32) -> f32 { let sample = output * params.scale.x; return sample; }
fn f(x: f32) -> f32 { let gl_y = input(x); let a__b = gl_y; return a__b; }`);
  assert.match(out, /float input_\(float output_\)/);
  assert.match(out, /float sample_ = \(output_ \* params\.scale\.x\);/);
  assert.match(out, /float wgl_y = input_\(x\);/);
  assert.match(out, /float a_u_b = wgl_y;/);
  assert.doesNotMatch(out, /struct Params/, 'the environment is the engine\'s to declare');
});

test('functions may call ones declared below them: prototypes come first', () => {
  const out = glsl('fn f() -> f32 { return g(2.0); }\nfn g(x: f32) -> f32 { return x * 2.0; }');
  assert.ok(out.indexOf('float g(float x);') < out.indexOf('float f()\n'));
});

const names = (body: string, reserved?: string[], environment = ENV) => {
  const mod = check(`fn f() -> f32 {\n${body}\n}`, environment);
  return { mod, ...hookGlslNames(mod, { reserved }) };
};
const declared = (text: string): string[] => [...text.matchAll(/^\s*(?:const )?(?:float|int|uint|bool) (\w+) =/gm)].map((m) => m[1]);

test('hook names map to distinct GLSL names, never one with a double underscore', () => {
  const same = (body: string, hook: string[], reserved?: string[]) => {
    const { text, name } = names(body, reserved);
    const out = hook.map((n) => name(n));
    assert.equal(new Set(out).size, hook.length, `${body}: ${out}`);
    for (const o of out) assert.doesNotMatch(o, /__/, o);
    const decls = declared(text);
    assert.equal(new Set(decls).size, decls.length, `${body}: declares ${decls}`);
    return { text, out };
  };
  same('  let a__b = 1.0; let a_u_b = 2.0; return a__b + a_u_b;', ['a__b', 'a_u_b']);
  same('  let a_u_b = 2.0; let a__b = 1.0; return a__b + a_u_b;', ['a__b', 'a_u_b']);
  same('  let texture = 1.0; let texture_ = 2.0; return texture + texture_;', ['texture', 'texture_']);
  same('  let texture_ = 2.0; let texture = 1.0; return texture + texture_;', ['texture', 'texture_']);
  same('  let x_u_ = 1.0; let x__ = 2.0; return x_u_ + x__;', ['x_u_', 'x__']);
  same('  let x__ = 2.0; let x_u_ = 1.0; return x_u_ + x__;', ['x_u_', 'x__']);
  const r = same('  let foo_ = 1.0; return foo_;', ['foo_'], ['foo_']);
  assert.match(r.text, /float foo_x = 1\.0;/);
  const nested = same('  let texture = 1.0;\n  {\n    let texture_ = 2.0;\n    return texture + texture_;\n  }', ['texture', 'texture_']);
  assert.match(nested.text, /float texture_ = 1\.0;/);
  assert.match(nested.text, /float texture_x = 2\.0;/, 'the inner name does not shadow the outer one');
});

test('a hook name equal to an environment name keeps its spelling, a renamed one never takes an environment name', () => {
  const shadow = names('  let scale = params.scale.x; let params = 2.0; return scale + params;');
  assert.deepEqual(['params', 'scale'].map((n) => shadow.name(n)), ['params', 'scale']);
  assert.match(shadow.text, /float params = 2\.0;/);
  assert.match(shadow.text, /float scale = params\.scale\.x;/);
  const env = `${ENV}\nstruct Held { input_: vec4f }\n@group(0) @binding(3) var<uniform> held: Held;`;
  for (const body of ['let input = 1.0; let input_ = 2.0;', 'let input_ = 2.0; let input = 1.0;']) {
    const { name, text } = names(`  ${body} return input + input_;`, undefined, env);
    assert.equal(name('input_'), 'input_', 'unchanged: it shadows the field name');
    assert.notEqual(name('input'), name('input_'));
    assert.equal(name('input'), 'input_x', 'renamed: not an environment name');
    const decls = declared(text);
    assert.equal(new Set(decls).size, decls.length, `declares ${decls}`);
  }
});

test('hook names that collide with nothing keep the spelling they had', () => {
  const { name } = names('  let a__b = 1.0; let gl_y = 2.0; let input = 3.0; let plain = 4.0; return a__b + gl_y + input + plain;');
  assert.deepEqual(['a__b', 'gl_y', 'input', 'plain'].map((n) => name(n)), ['a_u_b', 'wgl_y', 'input_', 'plain']);
});

test('random hook names: distinct, valid and stable in one module', () => {
  const rng = createRng(20261212);
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rng() * a.length)];
  const heads = ['a', 'b', 'u', 'x', 'texture', 'input', 'half', 'gl_', 'wgsl_', 'mix', '_a', 'params', 'scale', 'tex', 'samp'];
  const pieces = [...heads, '_', '__', '0', '1', '9'];
  const reservedPool = ['texture_', 'a_', 'x_u_', 'a_u_b', 'input_', 'u_', 'b_x', 'x_', 'wgl_a', 'mix_', 'a_u_', 'ux'];
  let hooks = 0, names2 = 0;
  for (let k = 0; k < 500; k++) {
    const count = 2 + Math.floor(rng() * 7), picked = new Set<string>();
    for (let tries = 0; picked.size < count && tries < 200; tries++) {
      let n = pick(heads);
      for (let p = Math.floor(rng() * 4); p > 0; p--) n += pick(pieces);
      picked.add(n);
    }
    const reserved = reservedPool.filter(() => rng() < 0.4);
    const list = [...picked];
    let mod;
    try { mod = check(`fn f() -> f32 {\n${list.map((n, i) => `  let ${n} = ${i}.0;`).join('\n')}\n  return ${list.join(' + ')};\n}`); } catch { continue; }
    hooks++;
    const { text, name } = hookGlslNames(mod, { reserved });
    const out = list.map((n) => name(n));
    names2 += out.length;
    assert.equal(new Set(out).size, out.length, `${list} -> ${out}`);
    for (let i = 0; i < out.length; i++) {
      const o = out[i];
      assert.doesNotMatch(o, /__/, `${list[i]} -> ${o}`);
      assert.ok(!o.startsWith('gl_') && !o.startsWith('wgsl_') && !GLSL_RESERVED.has(o) && !reserved.includes(o), `${list[i]} -> ${o}`);
      assert.equal(name(list[i]), o, 'the same hook name maps the same way');
    }
    assert.deepEqual(declared(text), out, 'each local is declared once, as mapped');
  }
  assert.ok(hooks > 150 && names2 > 500, `${hooks} hooks, ${names2} names`);
});

test('an abstract integer literal must fit the type it ends up as', () => {
  for (const [src, want] of [
    ['let a: i32 = -2147483648;', /int a = \(-2147483647 - 1\);/],
    ['let a = -2147483648;', /int a = \(-2147483647 - 1\);/],
    ['let a: i32 = -0x80000000;', /int a = \(-2147483647 - 1\);/],
    ['let a: i32 = 2147483647;', /int a = 2147483647;/],
    ['let a = -2147483647;', /int a = \(-2147483647\);/],
    ['let a = 2147483647;', /int a = 2147483647;/],
    ['let a: u32 = 4294967295;', /uint a = 4294967295u;/],
    ['let a = 4294967295u;', /uint a = 4294967295u;/],
  ] as [string, RegExp][]) {
    const out = glsl(`fn f() { ${src} }`);
    assert.match(out, want, src);
    assert.doesNotMatch(out, /\(-\(-/, src);
  }
  for (const src of ['let a = 2147483648u; let b: i32 = 2147483648;', 'let a = 2147483648;', 'let a: i32 = 4294967296;'])
    assert.throws(() => check(`fn f() { ${src} }`), /does not fit i32/, src);
  assert.throws(() => check('fn f() { let a: u32 = 4294967296; }'), /does not fit u32/);
});

test('a hex literal is all of its digits: only i or u is a suffix there', () => {
  const emits = (decl: string): string => glsl(`fn f() { ${decl} }`);
  for (const [src, want] of [
    ['let a: i32 = 0xff;', /int a = 255;/], ['let a: u32 = 0xff;', /uint a = 255u;/], ['let a: f32 = 0xff;', /float a = 255\.0;/],
    ['let a: i32 = 0x1f;', /int a = 31;/], ['let a = 0x1f;', /int a = 31;/],
    ['let a: i32 = 0xFF;', /int a = 255;/], ['let a = 0xffu;', /uint a = 255u;/], ['let a = 0xffi;', /int a = 255;/], ['let a: i32 = 0x10;', /int a = 16;/],
    ['let a: i32 = 0x7fffffff;', /int a = 2147483647;/],
    ['let a: u32 = 0x80000000;', /uint a = 2147483648u;/], ['let a: u32 = 0xffffffff;', /uint a = 4294967295u;/],
    ['let a: i32 = -0x80000000;', /int a = \(-2147483647 - 1\);/],
  ] as [string, RegExp][]) assert.match(emits(src), want, src);
  for (const [src, want] of [
    ['let a: i32 = 0x80000000;', /does not fit i32/], ['let a: i32 = 0xffffffff;', /does not fit i32/], ['let a: u32 = 0x100000000;', /does not fit u32/],
  ] as [string, RegExp][]) assert.throws(() => check(`fn f() { ${src} }`), want, src);
  assert.match(glsl('fn f(x: u32) -> u32 { return x & 0xff; }'), /x & 255u/);
  assert.match(glsl('fn f(x: i32) -> i32 { return x & 0xff; }'), /x & 255\)/);
  assert.throws(() => check('fn f() { let a = 0x1p4; }'));
});

test('integer division splats scalar operands and abstract float remainder uses truncation', () => {
  assert.match(glsl('fn f() -> vec3i { return vec3i(4, 6, 8) / 2; }'), /wgsl_div_int3\(ivec3\(4, 6, 8\), ivec3\(2\)\)/);
  assert.match(glsl('fn f(v: vec2u) -> vec2u { return 8u / v; }'), /wgsl_div_uint2\(uvec2\(8u\), v\)/);
  assert.match(glsl('fn f() { if (5.5 % 2.0 > 1.0) { return; } }'), /wgsl_rem_float\(5.5, 2.0\)/);
});
