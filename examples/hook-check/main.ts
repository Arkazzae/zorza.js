// GPU check of portable hooks (RFC 20 rung 1): each corpus row is a WGSL function `f(x: vec4f) -> vec4f` that runs as
// WGSL on WebGPU and as the GLSL src/gpu/hooks/wgsl-glsl.ts makes of it on WebGL 2, over the same grid of inputs, and
// the results must agree where both languages prescribe the same value. Some rows also say
// what WGSL defines (integer division by zero, a round's tie), checked on both. The inputs include negatives, zeros,
// ties at .5 and large values. As a GL renderer holds its targets, the GL side keeps the grid bottom-up (rows from the
// bottom), so screen-space derivatives are compared as a hook sees them; the corpus texture is uploaded top first on
// both, as material textures are. On Chrome over Metal, plain GLSL `/`, `%` and shifts happen to give WGSL's results
// for a zero divisor, MIN / −1 and counts of 32 or more, so the integer rows cannot tell the translation's helpers from
// none there; GLSL ES 3.00 leaves those results undefined, and other drivers (ANGLE over GL on Linux) can. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/hook-check/index.html --frames 5
// A failed row sets __zorza.error, so tools/shot.ts exits non-zero.

import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { checkHook } from '../../src/gpu/hooks/wgsl-subset.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>,
  backend: 'webgpu+webgl2', gpuErrors: [] as string[] };
Object.assign(globalThis, { __zorza: harness });

const W = 16, H = 16;
const VALUES = [0, -0, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 1, -1, 3.75, -3.75, 7, -7, 0.25, -0.25, 100.5, -100.5, 1e6, -1e6, 3.5, -4.5, 12, -13, 0.1, -0.1, 65535, -65536, 31, 33, 2, -2];
const TEX = 4;

/** The input grid: four values a pixel, varying across components and pixels. */
function grid(): Float32Array {
  const out = new Float32Array(W * H * 4);
  for (let i = 0; i < W * H; i++) for (let c = 0; c < 4; c++) out[i * 4 + c] = VALUES[(i * (c + 1) + c * 7 + (i >> 4) * 3) % VALUES.length];
  return out;
}

/** The environment every row may use. */
const ENVIRONMENT = `
struct Params { scale: vec4f, offset: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
`;
const PARAMS = new Float32Array([1.5, -1.5, 0.75, -2, 0.25, 0.5, -3, 4]);

interface Row {
  readonly name: string;
  readonly wgsl: string;
  /** Largest difference allowed, relative to max(1, |value|); 0: equal. */
  readonly tolerance?: number;
  /** Use a controlled field; validate permitted derivative values per API. */
  readonly derivative?: 'affine' | 'bilinear';
  /** What WGSL defines, for rows about semantics: the expected output for an input. */
  readonly expect?: (x: number[]) => number[];
}

const f32 = Math.fround;
const truncDiv = (a: number, b: number): number => (b === 0 || (a === -2147483648 && b === -1) ? a : Math.trunc(a / b));
const truncRem = (a: number, b: number): number => (b === 0 || (a === -2147483648 && b === -1) ? 0 : a - b * Math.trunc(a / b) || 0);
const roundEven = (v: number): number => { const r = Math.round(v); return Math.abs(v % 1) === 0.5 ? 2 * Math.round(v / 2) : r; };

const ROWS: Row[] = [
  { name: 'float % truncates, negatives included', wgsl: 'fn f(x: vec4f) -> vec4f { return x % params.scale; }', tolerance: 1e-6 },
  { name: 'float % by a scalar literal', wgsl: 'fn f(x: vec4f) -> vec4f { return vec4f(x.x % 2, x.y % -2.5, x.z % 0.5, x.w % 3); }', tolerance: 1e-6 },
  {
    name: 'i32 / and %: negatives, zero divisor, MIN / -1',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let a = vec2i(i32(clamp(x.x, -1e6, 1e6)), i32(clamp(x.y, -1e6, 1e6)));
  let b = vec2i(i32(clamp(x.z, -100.0, 100.0)), i32(clamp(x.w, -100.0, 100.0)));
  let m = -2147483647 - 1;
  let q = a / b;
  let r = a % b;
  let zero = i32(x.w * 0.0);
  return vec4f(f32(q.x), f32(r.y), f32(m / select(b.x, -1, x.x > 50.0) == m), f32((m % select(zero, -1, x.y > 0.0)) + (a.x / zero) - a.x));
}`,
    expect: (x) => {
      const cl = (v: number, l: number): number => Math.trunc(Math.min(Math.max(v, -l), l));
      const a = [cl(x[0], 1e6), cl(x[1], 1e6)], b = [cl(x[2], 100), cl(x[3], 100)];
      const bx = x[0] > 50 ? -1 : b[0];
      return [truncDiv(a[0], b[0]), truncRem(a[1], b[1]), truncDiv(-2147483648, bx) === -2147483648 ? 1 : 0, 0];
    },
  },
  {
    name: 'u32 / and % by zero',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let a = u32(abs(clamp(x.x, -1e6, 1e6)));
  let b = u32(abs(clamp(x.y, -100.0, 100.0)));
  let zero = u32(abs(x.w) * 0.0);
  return vec4f(f32(a / b), f32(a % b), f32(a / zero), f32(a % zero));
}`,
    expect: (x) => {
      const a = Math.trunc(Math.abs(Math.min(Math.max(x[0], -1e6), 1e6))), b = Math.trunc(Math.abs(Math.min(Math.max(x[1], -100), 100)));
      return [b === 0 ? a : Math.trunc(a / b), b === 0 ? 0 : a % b, a, 0];
    },
  },
  { name: 'round takes a tie to even', wgsl: 'fn f(x: vec4f) -> vec4f { return round(x); }', expect: (x) => x.map((v) => (Math.abs(v) > 1e5 ? v : roundEven(v))) },
  { name: 'fma', wgsl: 'fn f(x: vec4f) -> vec4f { return fma(x, params.scale, params.offset); }', tolerance: 1e-6 },
  { name: 'dpdx, dpdy, fwidth and dpdyFine on a constant gradient', derivative: 'affine',
    wgsl: 'fn f(x: vec4f) -> vec4f { return vec4f(dpdx(x.x), dpdy(x.y), fwidth(x.z), dpdyFine(x.w)); }' },
  { name: 'local derivatives on a varying gradient', derivative: 'bilinear',
    wgsl: 'fn f(x: vec4f) -> vec4f { return vec4f(dpdx(x.x), dpdy(x.y), fwidth(x.z), dpdyFine(x.w)); }' },
  {
    name: 'vector comparisons are component-wise',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let y = params.scale;
  return select(vec4f(0.0), vec4f(1.0), x < y) + select(vec4f(0.0), vec4f(10.0), x == y) + select(vec4f(0.0), vec4f(100.0), x != -y) + f32(all(x >= y)) * 1000.0;
}`,
  },
  {
    name: 'select on scalars and on int vectors; mixed literals',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let s = select(1, 2, x.x > 0.0);
  let v = select(vec4i(1, 2, 3, 4), vec4i(-1), x > vec4f(0.5));
  let u = select(vec2u(7u), vec2u(9u, 11u), vec2(x.y > 0, x.z > 0));
  return vec4f(f32(s) + 0.5 * x.w + 1, f32(v.x + v.w), f32(u.x), f32(u.y) + 2 * x.y);
}`, tolerance: 1e-6,
  },
  {
    name: 'shifts take their count modulo 32; bitcast; wrapping arithmetic',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let n = u32(abs(clamp(x.x, -40.0, 40.0)));
  let a = 0x12345678u << n;
  let b = i32(-1024) >> n;
  let c = bitcast<u32>(x.y);
  let d = i32(2147483647) + i32(clamp(x.z, 0.0, 10.0));
  return vec4f(f32(a & 0xffffu), f32(b), f32((c >> 16u) & 0xffffu), f32(d % 1000));
}`,
  },
  {
    name: 'switch without fallthrough',
    wgsl: `fn f(x: vec4f) -> vec4f {
  var out = vec4f(0.0);
  let k = i32(clamp(x.x, -3.0, 5.0));
  switch (k) {
    case 0, 1: { out.x = 10.0; }
    case 2: { out.y = 20.0; if (x.y > 0.0) { break; } out.y = 21.0; }
    case -1: { out.z = 30.0; }
    default: { out.w = f32(k); }
  }
  return out;
}`,
  },
  {
    name: 'arrays: constructors, a loop and out-of-range indices clamped',
    wgsl: `fn f(x: vec4f) -> vec4f {
  var a = array<f32, 4>(1.0, 2.0, 3.0, 4.0);
  var sum = 0.0;
  for (var i = 0; i < 4; i++) { a[i] = a[i] * x.w; sum += a[i]; }
  let k = i32(clamp(x.x, -100.0, 100.0));
  let v = vec3f(5.0, 6.0, 7.0);
  let m = mat2x2f(1.0, 2.0, 3.0, 4.0);
  return vec4f(a[k], v[k], m[k].y, sum);
}`, tolerance: 1e-6,
  },
  {
    name: 'names GLSL reserves',
    wgsl: `fn input(output: f32) -> f32 { let sample = output * 2.0; let length = sample + 1.0; return length; }
fn texture(gl_x: f32, wgsl_y: f32) -> f32 { var dot = gl_x - wgsl_y; return dot; }
fn f(x: vec4f) -> vec4f { let fixed = input(x.x); let x__y = texture(x.y, x.z); return vec4f(fixed, x__y, x.w, 0.0); }`, tolerance: 1e-6,
  },
  {
    name: 'a name GLSL reserves beside its suffixed spelling, in nested scopes',
    wgsl: `fn g() -> f32 {
  let texture = 1.0;
  {
    let texture_ = 2.0;
    return texture + texture_;
  }
}
fn f(x: vec4f) -> vec4f { return vec4f(g(), 0.0, 0.0, 0.0); }`, expect: () => [3, 0, 0, 0],
  },
  {
    name: 'hex literals that end in f keep every digit, as an f32, a mask and a bound',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let top: i32 = 0x7fffffff;
  return vec4f(f32(0xff), f32(0x1f), f32(top & 0xff), f32(u32(abs(x.x)) & 0xffu));
}`, expect: (x) => [255, 31, 255, Math.trunc(Math.abs(x[0])) & 255],
  },
  {
    name: 'bit counts, reverses and first bits (no GLSL ES 3.00 builtin)',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let u = bitcast<u32>(x.x) ^ 0x0f0f0f0fu;
  let i = i32(clamp(x.y, -1e6, 1e6));
  let r = reverseBits(u);
  return vec4f(f32(countOneBits(u)), f32(r >> 16u), f32(firstLeadingBit(i)) + f32(firstLeadingBit(u)) * 100.0, f32(firstTrailingBit(u)) + f32(firstTrailingBit(vec2i(i, 0)).y) * 100.0);
}`,
  },
  {
    name: 'matrices, transpose and determinant',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let m = mat3x3f(x.xyz, x.yzw, vec3f(1.0, x.w, 0.5));
  let t = transpose(m) * vec3f(1.0, 2.0, 3.0);
  let p = mat2x3f(vec3f(1.0), x.xyz) * vec2f(0.5, x.w);
  return vec4f(t.x + p.y, t.y, determinant(m) / 1e6, p.z);
}`, tolerance: 1e-5,
  },
  {
    name: 'compound assignments, swizzle writes, loops and structs',
    wgsl: `struct Acc { v: vec3f, n: i32 }
fn step1(a: Acc, k: f32) -> Acc { var b = a; b.v.y += k; b.v *= 0.5; b.n++; return b; }
fn f(x: vec4f) -> vec4f {
  var a = Acc(x.xyz, 0);
  var i = 0;
  while (i < 3) { a = step1(a, x.w); i += 1; }
  loop { if (a.n >= 5) { break; } a.n += 1; }
  var bits = 6u;
  bits <<= 2u;
  bits %= 5u;
  return vec4f(a.v, f32(a.n) + f32(bits) * 10.0);
}`, tolerance: 1e-6,
  },
  {
    name: 'a material texture sampled and loaded: same rows on both',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let uv = fract(abs(x.xy) * 0.37);
  let s = textureSampleLevel(tex, samp, uv, 0.0);
  let d = textureDimensions(tex);
  let l = textureLoad(tex, vec2i(i32(uv.x * f32(d.x)), i32(uv.y * f32(d.y))), 0);
  return vec4f(s.x, s.y + l.z, l.w, f32(d.x * 10u + d.y));
}`, tolerance: 1e-4,
  },
  {
    name: 'transcendentals',
    wgsl: `fn f(x: vec4f) -> vec4f {
  let y = clamp(x, vec4f(-10.0), vec4f(10.0));
  // atan2 at y = 0 and x < 0 is +pi or -pi by the sign of the zero, which backends do not keep alike.
  return vec4f(sin(y.x) + atan2(select(y.y, 1.0, y.y == 0.0), y.z), exp2(y.y * 0.5) + inverseSqrt(abs(y.z) + 1.0), smoothstep(-1.0, 1.0, y.z) + saturate(y.w), length(y.xy) + pow(abs(y.w), 0.5));
}`, tolerance: 2e-5,
  },
];

// ---------------------------------------------------------------------------

const VS_WGSL = `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

async function runWebGpu(device: GPUDevice, row: Row, input: Float32Array, texData: Float32Array, errors: string[]): Promise<Float32Array | null> {
  const code = `${ENVIRONMENT}\n${row.wgsl}\n@group(1) @binding(0) var inputTex: texture_2d<f32>;\n${VS_WGSL}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return f(textureLoad(inputTex, vec2i(p.xy), 0)); }`;
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ code });
  const info = await module.getCompilationInfo();
  const bad = info.messages.filter((m) => m.type === 'error');
  for (const m of bad) errors.push(`${row.name}: WGSL ${m.lineNum}:${m.linePos} ${m.message} [${code.split('\n')[m.lineNum - 1]?.trim()}]`);
  if (bad.length > 0) { await device.popErrorScope(); return null; }
  const F = GPUShaderStage.FRAGMENT;
  const envLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: F, buffer: { type: 'uniform' } }, { binding: 1, visibility: F, texture: { sampleType: 'float' } }, { binding: 2, visibility: F, sampler: { type: 'filtering' } },
  ] });
  const inLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, texture: { sampleType: 'unfilterable-float' } }] });
  const pipeline = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [envLayout, inLayout] }),
    vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' },
  });
  const params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(params, 0, PARAMS);
  const tex = device.createTexture({ size: [TEX, TEX], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: tex }, Uint16Array.from(texData, toHalf), { bytesPerRow: TEX * 8 }, [TEX, TEX]);
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const inTex = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: inTex }, input, { bytesPerRow: W * 16 }, [W, H]);
  const target = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const read = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  const p = e.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
  p.setPipeline(pipeline);
  p.setBindGroup(0, device.createBindGroup({ layout: envLayout, entries: [{ binding: 0, resource: { buffer: params } }, { binding: 1, resource: tex.createView() }, { binding: 2, resource: sampler }] }));
  p.setBindGroup(1, device.createBindGroup({ layout: inLayout, entries: [{ binding: 0, resource: inTex.createView() }] }));
  p.draw(3);
  p.end();
  e.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: W * 16 }, [W, H]);
  device.queue.submit([e.finish()]);
  const err = await device.popErrorScope();
  if (err !== null) errors.push(`${row.name}: WebGPU ${err.message}`);
  await read.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(read.getMappedRange().slice(0));
  read.unmap();
  return out;
}

function runWebGl(gl: WebGL2RenderingContext, row: Row, input: Float32Array, texData: Float32Array, errors: string[]): Float32Array | null {
  let hook: string;
  try {
    hook = hookGlsl(checkHook({ name: row.name, source: row.wgsl, environment: ENVIRONMENT }), { environment: true });
  } catch (e) {
    errors.push(`${row.name}: translation: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  const header = '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n';
  const vs = `${header}void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
  const fs = `${header}${hook}\nuniform highp sampler2D inputTex;\nout vec4 fragColor;\nvoid main() { fragColor = f(texelFetch(inputTex, ivec2(gl_FragCoord.xy), 0)); }`;
  const prog = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, text);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { errors.push(`${row.name}: GLSL ${gl.getShaderInfoLog(s)}\n${text}`); return null; }
    gl.attachShader(prog, s);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { errors.push(`${row.name}: GLSL link ${gl.getProgramInfoLog(prog)}`); return null; }
  gl.useProgram(prog);
  const ubo = gl.createBuffer();
  gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
  gl.bufferData(gl.UNIFORM_BUFFER, PARAMS, gl.STATIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
  const block = gl.getUniformBlockIndex(prog, 'ParamsBlock');
  if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, block, 0);
  const texture = (w: number, h: number, internal: number, format: number, type: number, data: ArrayBufferView | null, linear: boolean): WebGLTexture => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, linear ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  // The material texture top row first (as the engine uploads images); the grid bottom-up (as a GL target holds it).
  const tex = texture(TEX, TEX, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, Uint16Array.from(texData, toHalf), true);
  const inTex = texture(W, H, gl.RGBA32F, gl.RGBA, gl.FLOAT, flipRows(input), false);
  const target = texture(W, H, gl.RGBA32F, gl.RGBA, gl.FLOAT, null, false);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  gl.viewport(0, 0, W, H);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, inTex);
  const texAt = gl.getUniformLocation(prog, 'tex');
  if (texAt !== null) gl.uniform1i(texAt, 0);
  gl.uniform1i(gl.getUniformLocation(prog, 'inputTex'), 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const out = new Float32Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, out);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) errors.push(`${row.name}: WebGL error ${err}`);
  return flipRows(out);
}

function flipRows(a: Float32Array): Float32Array {
  const out = new Float32Array(a.length), row = W * 4;
  for (let y = 0; y < H; y++) out.set(a.subarray(y * row, (y + 1) * row), (H - 1 - y) * row);
  return out;
}

function toHalf(v: number): number {
  const f = new Float32Array([v]), x = new Uint32Array(f.buffer)[0];
  const sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
  if (e <= 0) return sign | Math.round((m | 0x800000) / 2 ** (14 - e));
  if (e >= 31) return sign | 0x7c00;
  return sign | ((e << 10) + Math.round(m / 8192));
}

// WGSL §17.6 permits fine or coarse for unqualified derivatives. GLSL ES 3.00 §8.13 only exposes
// local differencing and may use piecewise linear approximations. The affine case checks both signs
// and magnitudes on both APIs. The bilinear case accepts the neighboring row or column for coarse
// differences. WGSL's explicit dpdyFine must use the current column.
function gradientGrid(varying: boolean): Float32Array {
  const values = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const varied = varying ? x * y : 0;
    const i = (y * W + x) * 4;
    values[i] = 2 * x + varied;
    values[i + 1] = -32 * y + varied;
    values[i + 2] = 3 * x - 32 * y + varied;
    values[i + 3] = 4 * y + varied;
  }
  return values;
}

function derivativeReadings(mode: NonNullable<Row['derivative']>, pixel: number, fineY: boolean): number[][] {
  if (mode === 'affine') return [[2], [-32], [35], [4]];
  const x = pixel % W, y = Math.floor(pixel / W);
  const localColumns = [x - 1, x, x + 1].filter(column => column >= 0 && column < W);
  const localRows = [y - 1, y, y + 1].filter(row => row >= 0 && row < H);
  return [
    localRows.map(row => 2 + row),
    localColumns.map(column => -32 + column),
    localRows.flatMap(row => localColumns.map(column => 35 + row - column)),
    (fineY ? [x] : localColumns).map(column => 4 + column),
  ];
}

const close = (a: number, b: number, tol: number): boolean =>
  (Number.isNaN(a) && Number.isNaN(b)) || a === b || Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => {
    const message = (e as GPUUncapturedErrorEvent).error.message;
    harness.gpuErrors.push(message);
    errors.push(message);
    // The row verdicts can already be published when the event arrives.
    if (harness.ready) harness.error ??= `hook checks failed: WebGPU ${message}`;
  });
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) throw new Error('no WebGL 2');
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
  gl.getExtension('OES_texture_float_linear');
  const corpus = grid(), affine = gradientGrid(false), varying = gradientGrid(true);
  const texData = new Float32Array(TEX * TEX * 4).map((_, i) => ((i * 37) % 23) / 22);
  const rows: { name: string; pass: boolean; mismatches: number; worst: string; spec: number }[] = [];
  for (const row of ROWS) {
    const input = row.derivative === 'affine' ? affine : row.derivative === 'bilinear' ? varying : corpus;
    const before = errors.length;
    const gpu = await runWebGpu(device, row, input, texData, errors);
    const glOut = runWebGl(gl, row, input, texData, errors);
    let mismatches = 0, spec = 0, worst = '';
    if (glOut !== null && gpu !== null) {
      for (let i = 0; i < W * H; i++) {
        const x = [...input.subarray(i * 4, i * 4 + 4)], a = [...gpu.subarray(i * 4, i * 4 + 4)], b = [...glOut.subarray(i * 4, i * 4 + 4)];
        if (row.derivative) {
          const wgsl = derivativeReadings(row.derivative, i, true), glsl = derivativeReadings(row.derivative, i, false);
          const matches = (out: number[], allowed: number[][]): boolean =>
            out.every((value, k) => allowed[k].some(candidate => close(value, candidate, 1e-6)));
          if (!matches(a, wgsl) || !matches(b, glsl)) {
            spec++;
            if (worst === '') worst = `pixel ${i} wgsl [${a}] in ${JSON.stringify(wgsl)}, glsl [${b}] in ${JSON.stringify(glsl)}`;
          }
          continue;
        }
        const ok = a.every((v, k) => close(v, b[k], row.tolerance ?? 0));
        if (!ok) { mismatches++; if (worst === '') worst = `x [${x}] wgsl [${a}] glsl [${b}]`; }
        if (row.expect !== undefined) {
          const want = row.expect(x).map(f32);
          if (!want.every((v, k) => close(v, a[k], 1e-6))) { spec++; if (worst === '') worst = `x [${x}] wgsl [${a}] expected [${want}]`; }
        }
      }
    }
    rows.push({ name: row.name, pass: glOut !== null && gpu !== null && mismatches === 0 && spec === 0 && errors.length === before, mismatches, worst, spec });
  }
  harness.stats = { rows, errors };
  const failed = rows.filter((r) => !r.pass).map((r) => `${r.name} (${r.mismatches} mismatched, ${r.spec} outside the expected rule: ${r.worst})`);
  if (errors.length > 0) failed.push(`errors: ${errors.join(' | ')}`);
  if (failed.length > 0) harness.error = `hook checks failed: ${failed.join('; ')}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
