// GPU check of a baked impostor's view grid and draw math: the WGSL (shaders/impostor-view.wgsl.ts, in a compute
// shader on WebGPU) and the GLSL (shaders/gl/impostor-view.glsl.ts, in a fragment shader on WebGL 2) against their CPU
// twin (src/core/math/impostor-grid.ts), on random directions and rays, in both grid kinds. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/impostor-check/index.html --frames 5
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import impostorView from '../../shaders/impostor-view.wgsl.ts';
import impostorViewGl from '../../shaders/gl/impostor-view.glsl.ts';
import { GLSL_HEADER } from '../../shaders/gl/common.glsl.ts';
import {
  encodeImpostorDirection, impostorBlend, impostorHitPosition, impostorParallaxUv, impostorTileUv, selectImpostorTiles, type ImpostorGridKind,
} from '../../src/core/math/impostor-grid.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend: 'webgpu' };
Object.assign(globalThis, { __zorza: harness });

const N = 1024, GRID = 8, RADIUS = 1.7, ROWS = 6;

/** Per sample: direction (w: the depth to try), ray origin; outputs, ROWS vec4 per sample, laid out alike on both. */
const BODY_WGSL = /* wgsl */ `
fn impostorCheck(d: vec3f, depth01: f32, o: vec3f, grid: i32, hemi: bool, radius: f32, row: u32) -> vec4f {
  let e = impostorEncode(d, hemi);
  let t = impostorTiles(d, grid, hemi);
  let uv = impostorTileUv(t.a, grid, hemi, radius, o, -d);
  let par = impostorParallaxUv(t.a, grid, hemi, radius, depth01, o, -d);
  let hit = impostorHitPosition(t.a, grid, hemi, radius, depth01, o, -d);
  let blend = impostorBlend(vec4f(abs(d), 1.0), vec4f(abs(o) * 0.2, 0.5), vec4f(1.0, 1.0, 1.0, 0.25), t.weights);
  switch (row) {
    case 0u: { return vec4f(e, uv.xy); }
    case 1u: { return vec4f(vec2f(t.a), vec2f(t.b)); }
    case 2u: { return vec4f(vec2f(t.c), t.weights.xy); }
    case 3u: { return vec4f(t.weights.z, uv.z, par.xy); }
    case 4u: { return vec4f(hit.xyz, blend.a); }
    default: { return vec4f(blend.rgb, 0.0); }
  }
}`;

const BODY_GLSL = /* glsl */ `
vec4 impostorCheck(vec3 d, float depth01, vec3 o, int grid, bool hemi, float radius, int row) {
  vec2 e = impostorEncode(d, hemi);
  ImpostorTiles t = impostorTiles(d, grid, hemi);
  vec3 uv = impostorTileUv(t.a, grid, hemi, radius, o, -d);
  vec3 par = impostorParallaxUv(t.a, grid, hemi, radius, depth01, o, -d);
  vec4 hit = impostorHitPosition(t.a, grid, hemi, radius, depth01, o, -d);
  vec4 blend = impostorBlend(vec4(abs(d), 1.0), vec4(abs(o) * 0.2, 0.5), vec4(1.0, 1.0, 1.0, 0.25), t.weights);
  if (row == 0) return vec4(e, uv.xy);
  if (row == 1) return vec4(vec2(t.a), vec2(t.b));
  if (row == 2) return vec4(vec2(t.c), t.weights.xy);
  if (row == 3) return vec4(t.weights.z, uv.z, par.xy);
  if (row == 4) return vec4(hit.xyz, blend.a);
  return vec4(blend.rgb, 0.0);
}`;

/** What the CPU twin gives for sample k, ROWS × 4 floats. */
function expected(d: ArrayLike<number>, depth01: number, o: ArrayLike<number>, kind: ImpostorGridKind): Float64Array {
  const out = new Float64Array(ROWS * 4), enc = new Float64Array(2), tiles = new Int32Array(6), w = new Float64Array(3);
  const uv = new Float64Array(2), par = new Float64Array(2), hit = new Float64Array(3), blend = new Float64Array(4);
  encodeImpostorDirection(enc, d[0], d[1], d[2], kind);
  selectImpostorTiles(tiles, w, d[0], d[1], d[2], GRID, kind);
  const okUv = impostorTileUv(uv, tiles[0], tiles[1], GRID, kind, RADIUS, o[0], o[1], o[2], -d[0], -d[1], -d[2]);
  impostorParallaxUv(par, tiles[0], tiles[1], GRID, kind, RADIUS, depth01, o[0], o[1], o[2], -d[0], -d[1], -d[2]);
  impostorHitPosition(hit, tiles[0], tiles[1], GRID, kind, RADIUS, depth01, o[0], o[1], o[2], -d[0], -d[1], -d[2]);
  impostorBlend(blend, [Math.abs(d[0]), Math.abs(d[1]), Math.abs(d[2]), 1, Math.abs(o[0]) * 0.2, Math.abs(o[1]) * 0.2, Math.abs(o[2]) * 0.2, 0.5, 1, 1, 1, 0.25], w);
  out.set([enc[0], enc[1], uv[0], uv[1], tiles[0], tiles[1], tiles[2], tiles[3], tiles[4], tiles[5], w[0], w[1], w[2], okUv ? 1 : 0, par[0], par[1], hit[0], hit[1], hit[2], blend[3], blend[0], blend[1], blend[2], 0]);
  return out;
}

/** Worst difference of a GPU sample from the CPU's; rows of tiles and weights compared as a tile → weight map. */
function compare(gpu: ArrayLike<number>, cpu: Float64Array): { worst: number; flip: boolean } {
  const tileMap = (v: ArrayLike<number>): Map<string, number> => {
    const m = new Map<string, number>();
    for (let s = 0; s < 3; s++) { const k = `${v[4 + s * 2]},${v[5 + s * 2]}`; m.set(k, (m.get(k) ?? 0) + [v[10], v[11], v[12]][s]); }
    return m;
  };
  const a = tileMap(gpu), b = tileMap(cpu);
  let diff = 0;
  for (const k of new Set([...a.keys(), ...b.keys()])) diff = Math.max(diff, Math.abs((a.get(k) ?? 0) - (b.get(k) ?? 0)));
  // On a triangle's diagonal float32 may take the other one: the tile maps then agree, but the first tile (whose uv,
  // parallax and hit the other rows give) differs; compare those only when it is the same tile.
  const sameFirst = gpu[4] === cpu[4] && gpu[5] === cpu[5];
  let worst = Math.max(Math.abs(gpu[0] - cpu[0]), Math.abs(gpu[1] - cpu[1]), Math.min(diff, 1e-4));
  const rel = (i: number): number => Math.abs(gpu[i] - cpu[i]) / Math.max(1, Math.abs(cpu[i]));
  for (const i of [19, 20, 21, 22]) worst = Math.max(worst, rel(i));
  if (sameFirst && cpu[13] === 1) for (const i of [2, 3, 14, 15, 16, 17, 18]) worst = Math.max(worst, rel(i));
  return { worst, flip: diff > 1e-4 };
}

function inputsFor(kind: ImpostorGridKind, seed0: number): Float32Array {
  let seed = seed0;
  const rand = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) / 16777216; };
  const inputs = new Float32Array(N * 8);
  for (let k = 0; k < N; k++) {
    let x = 0, y = 0, z = 0, l = 0;
    do { x = rand() * 2 - 1; y = kind === 'hemisphere' ? rand() : rand() * 2 - 1; z = rand() * 2 - 1; l = Math.hypot(x, y, z); } while (l < 0.1 || l > 1);
    inputs.set([x / l, y / l, z / l, rand(), (rand() - 0.5) * 2 + x / l * 4, (rand() - 0.5) * 2 + y / l * 4, (rand() - 0.5) * 2 + z / l * 4, 0], k * 8);
  }
  return inputs;
}

async function runWebGpu(kind: ImpostorGridKind, inputs: Float32Array, errors: string[]): Promise<Float32Array> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const module = device.createShaderModule({ code: impostorView + BODY_WGSL + /* wgsl */ `
    struct Params { grid: i32, hemi: u32, radius: f32, count: u32 }
    @group(0) @binding(0) var<uniform> params: Params;
    @group(0) @binding(1) var<storage, read> inputs: array<vec4f>;
    @group(0) @binding(2) var<storage, read_write> outputs: array<vec4f>;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let k = id.x;
      if (k >= params.count) { return; }
      let a = inputs[k * 2u];
      let o = inputs[k * 2u + 1u].xyz;
      for (var row = 0u; row < ${ROWS}u; row++) {
        outputs[k * ${ROWS}u + row] = impostorCheck(a.xyz, a.w, o, params.grid, params.hemi != 0u, params.radius, row);
      }
    }` });
  for (const m of (await module.getCompilationInfo()).messages) if (m.type === 'error') errors.push(`WGSL: ${m.message} (line ${m.lineNum})`);
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const p = new ArrayBuffer(16), dv = new DataView(p);
  dv.setInt32(0, GRID, true); dv.setUint32(4, kind === 'hemisphere' ? 1 : 0, true); dv.setFloat32(8, RADIUS, true); dv.setUint32(12, N, true);
  device.queue.writeBuffer(params, 0, p);
  const inBuf = device.createBuffer({ size: inputs.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(inBuf, 0, inputs);
  const size = N * ROWS * 16;
  const outBuf = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readBuf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  const pass = e.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: inBuf } }, { binding: 2, resource: { buffer: outBuf } },
  ] }));
  pass.dispatchWorkgroups(Math.ceil(N / 64));
  pass.end();
  e.copyBufferToBuffer(outBuf, 0, readBuf, 0, size);
  device.queue.submit([e.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  return new Float32Array(readBuf.getMappedRange().slice(0));
}

function runWebGl(kind: ImpostorGridKind, inputs: Float32Array, errors: string[]): Float32Array | null {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2');
  if (!gl) { errors.push('no WebGL 2'); return null; }
  if (!gl.getExtension('EXT_color_buffer_float')) { errors.push('WebGL 2 without EXT_color_buffer_float'); return null; }
  const compile = (type: number, src: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) errors.push(`GLSL: ${gl.getShaderInfoLog(s)}`);
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, `${GLSL_HEADER}
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`);
  const fs = compile(gl.FRAGMENT_SHADER, `${GLSL_HEADER}
${impostorViewGl}
${BODY_GLSL}
uniform highp sampler2D inputs;
uniform int grid;
uniform bool hemi;
uniform float radius;
out vec4 result;
void main() {
  int k = int(gl_FragCoord.x);
  int row = int(gl_FragCoord.y);
  vec4 a = texelFetch(inputs, ivec2(k * 2, 0), 0);
  vec3 o = texelFetch(inputs, ivec2(k * 2 + 1, 0), 0).xyz;
  result = impostorCheck(a.xyz, a.w, o, grid, hemi, radius, row);
}`);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { errors.push(`GLSL link: ${gl.getProgramInfoLog(prog)}`); return null; }
  const input = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, input);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N * 2, 1, 0, gl.RGBA, gl.FLOAT, inputs);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const target = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, target);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N, ROWS, 0, gl.RGBA, gl.FLOAT, null);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  gl.viewport(0, 0, N, ROWS);
  gl.useProgram(prog);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, input);
  gl.uniform1i(gl.getUniformLocation(prog, 'inputs'), 0);
  gl.uniform1i(gl.getUniformLocation(prog, 'grid'), GRID);
  gl.uniform1i(gl.getUniformLocation(prog, 'hemi'), kind === 'hemisphere' ? 1 : 0);
  gl.uniform1f(gl.getUniformLocation(prog, 'radius'), RADIUS);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const raw = new Float32Array(N * ROWS * 4);
  gl.readPixels(0, 0, N, ROWS, gl.RGBA, gl.FLOAT, raw);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) errors.push(`WebGL error ${err}`);
  // Rows of the texture (row y, sample x) into the WebGPU layout (sample k, row y).
  const out = new Float32Array(N * ROWS * 4);
  for (let row = 0; row < ROWS; row++) for (let k = 0; k < N; k++) out.set(raw.subarray((row * N + k) * 4, (row * N + k) * 4 + 4), (k * ROWS + row) * 4);
  return out;
}

async function main(): Promise<void> {
  const errors: string[] = [];
  const checks: { name: string; pass: boolean; worst: number; flips: number }[] = [];
  for (const [kind, seed] of [['sphere', 12345], ['hemisphere', 777]] as [ImpostorGridKind, number][]) {
    const inputs = inputsFor(kind, seed);
    const cpu = Array.from({ length: N }, (_, k) => expected(inputs.subarray(k * 8, k * 8 + 3), inputs[k * 8 + 3], inputs.subarray(k * 8 + 4, k * 8 + 7), kind));
    for (const [api, out] of [['WGSL', await runWebGpu(kind, inputs, errors)], ['GLSL', runWebGl(kind, inputs, errors)]] as const) {
      if (out === null) { checks.push({ name: `${api} ${kind}`, pass: false, worst: NaN, flips: 0 }); continue; }
      let worst = 0, flips = 0;
      for (let k = 0; k < N; k++) {
        const r = compare(out.subarray(k * ROWS * 4, (k + 1) * ROWS * 4), cpu[k]);
        worst = Math.max(worst, r.worst);
        if (r.flip) flips++;
      }
      checks.push({ name: `${api} ${kind}`, pass: worst < 1e-3 && flips === 0, worst, flips });
    }
  }
  harness.stats = { checks, gpuErrors: errors };
  const failed = checks.filter((c) => !c.pass).map((c) => `${c.name} (worst ${c.worst}, ${c.flips} flips)`);
  if (errors.length > 0) failed.push(`errors: ${errors.join('; ')}`);
  if (failed.length > 0) harness.error = `impostor checks failed: ${failed.join(', ')}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
