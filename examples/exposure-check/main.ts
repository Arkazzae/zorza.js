// GPU check of auto exposure over the bloom chain: the real shaders (shaders/bloom.wgsl.ts and
// shaders/post-exposure.wgsl.ts on WebGPU, shaders/gl/bloom.glsl.ts on WebGL 2), opaque and transparent, on a
// transparent canvas's frame whose left 40 % nothing covers, against their CPU twin (src/render/exposure-math.ts).
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/exposure-check/index.html --frames 5
// The meter of zorzajs/tone (shaders/exposure-weighted.wgsl.ts and its GLSL) runs over the same frame, at strength
// 0.32 and centre weight 1.
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import BLOOM_WGSL, { BLOOM_TRANSPARENT_WGSL } from '../../shaders/bloom.wgsl.ts';
import EXPOSURE_WGSL, { EXPOSURE_TRANSPARENT_WGSL } from '../../shaders/post-exposure.wgsl.ts';
import { bloomFragmentGlsl, EXPOSURE_FRAGMENT_GLSL, EXPOSURE_TRANSPARENT_GLSL } from '../../shaders/gl/bloom.glsl.ts';
import { GLSL_HEADER } from '../../shaders/gl/common.glsl.ts';
import { EXPOSURE_WEIGHTED_TRANSPARENT_WGSL, EXPOSURE_WEIGHTED_WGSL } from '../../shaders/exposure-weighted.wgsl.ts';
import { EXPOSURE_WEIGHTED_GLSL, EXPOSURE_WEIGHTED_TRANSPARENT_GLSL } from '../../shaders/gl/exposure-weighted.glsl.ts';
import { bloomDownLevel, bloomFirstLevel, exposureFrame, type ExposureState, type RgbaImage } from '../../src/render/exposure-math.ts';
import { bloomMipSizes, POST_FLOATS, PostStruct } from '../../src/render/post-settings.ts';
import { f32Index } from '../../src/render/struct-layout.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend: 'webgpu' };
Object.assign(globalThis, { __zorza: harness });

const W = 160, H = 96, LEVELS = bloomMipSizes(W, H, 2, 6);
const PARAMS = { key: 0.18, min: 2 ** -4, max: 2 ** 4, snap: true, brighter: 3, darker: 1, dt: 1 / 60 };
const WEIGHTED = { ...PARAMS, strength: 0.32, centerWeight: 1 };

function toHalf(v: number): number {
  const f = new Float32Array([v]), x = new Uint32Array(f.buffer)[0];
  const sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
  if (e <= 0) return sign | Math.round((m | 0x800000) / 2 ** (14 - e));
  if (e >= 31) return sign | 0x7c00;
  return sign | ((e << 10) + Math.round(m / 8192));
}
function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >>> 10) & 0x1f, m = h & 0x3ff;
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
}

/** The fixture: no coverage on the left 40 % (tiny premultiplied leftovers), a luminance gradient at coverage 0.7 elsewhere. */
function fixture(): Float32Array {
  const data = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    if (x < 0.4 * W) { const t = 2e-6 * (1 + ((x * 7 + y * 13) % 11)); data.set([t, t, t, 0], o); }
    else { const l = 0.05 + 2 * (x / W) * (y / H), a = 0.7; data.set([l * a, l * 0.8 * a, l * 0.6 * a, a], o); }
  }
  // As stored in an rgba16float scene target.
  return data.map((v) => fromHalf(toHalf(v)));
}

function postUniform(strength = 0, centerWeight = 0): Float32Array {
  const f = new Float32Array(POST_FLOATS);
  const at = (field: string): number => f32Index(PostStruct, field);
  f.set([1, 1, 1, 1], at('sceneUv'));
  f.set([W, H, W, H], at('sceneSize'));
  f.set([0, 0.7, Math.min(1, (0.5 * W) / LEVELS[0][0]) / W, Math.min(1, (0.5 * H) / LEVELS[0][1]) / H], at('bloom'));
  f.set([PARAMS.key, PARAMS.min, PARAMS.max, 1], at('exposure'));
  f.set([PARAMS.brighter, PARAMS.darker, PARAMS.dt, strength], at('adapt'));
  f.set([0, 0, 0, centerWeight], at('dof'));
  return f;
}

function twin(scene: Float32Array, transparent: boolean, params: Parameters<typeof exposureFrame>[3] = PARAMS): ExposureState {
  let level: RgbaImage = bloomFirstLevel({ width: W, height: H, data: scene }, W, H, LEVELS[0][0], LEVELS[0][1], transparent);
  for (let i = 1; i < LEVELS.length; i++) level = bloomDownLevel(level, LEVELS[i][0], LEVELS[i][1], transparent);
  return exposureFrame(level, transparent, { adapted: 0, multiplier: 1, initialised: false, metered: 0 }, params);
}

async function webgpu(scene: Float32Array, transparent: boolean, errors: string[], weighted = false): Promise<number[]> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const bloom = device.createShaderModule({ code: transparent ? BLOOM_TRANSPARENT_WGSL : BLOOM_WGSL });
  const exposure = device.createShaderModule({ code: weighted
    ? (transparent ? EXPOSURE_WEIGHTED_TRANSPARENT_WGSL : EXPOSURE_WEIGHTED_WGSL) : (transparent ? EXPOSURE_TRANSPARENT_WGSL : EXPOSURE_WGSL) });
  const pipe = (module: GPUShaderModule, entry: string, format: GPUTextureFormat, writeMask = 0xf) => device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module, entryPoint: 'vs_fullscreen' }, fragment: { module, entryPoint: entry, targets: [{ format, writeMask }] },
    primitive: { topology: 'triangle-list' },
  });
  const [first, down, meter] = await Promise.all([pipe(bloom, 'fs_bloom_first', 'rgba16float'), pipe(bloom, 'fs_bloom_down', 'rgba16float'), pipe(exposure, 'fs_exposure', 'rgba8unorm', 0)]);
  const post = device.createBuffer({ size: POST_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(post, 0, weighted ? postUniform(WEIGHTED.strength, WEIGHTED.centerWeight) : postUniform());
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const tex = (w: number, h: number) => device.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
  const sceneTex = tex(W, H);
  device.queue.writeTexture({ texture: sceneTex }, Uint16Array.from(scene, toHalf), { bytesPerRow: W * 8 }, [W, H]);
  const levels = LEVELS.map(([w, h]) => tex(w, h));
  const state = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const dummy = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT });
  const e = device.createCommandEncoder();
  // 'auto' layouts hold only what an entry point reads: the plain downsample reads no Post uniform.
  const draw = (pipeline: GPURenderPipeline, src: GPUTexture, target: GPUTexture, withPost: boolean, extra: GPUBindGroupEntry[] = []): void => {
    const p = e.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    p.setPipeline(pipeline);
    p.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView() }, { binding: 1, resource: sampler }, ...(withPost ? [{ binding: 2, resource: { buffer: post } }] : []), ...extra,
    ] }));
    p.draw(3);
    p.end();
  };
  draw(first, sceneTex, levels[0], true);
  for (let i = 1; i < levels.length; i++) draw(down, levels[i - 1], levels[i], false);
  draw(meter, levels[levels.length - 1], dummy, true, [{ binding: 3, resource: { buffer: state } }]);
  e.copyBufferToBuffer(state, 0, read, 0, 16);
  device.queue.submit([e.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  return [...new Float32Array(read.getMappedRange().slice(0))];
}

function webgl(scene: Float32Array, transparent: boolean, errors: string[], weighted = false): number[] | null {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) { errors.push('no WebGL 2'); return null; }
  if (!gl.getExtension('EXT_color_buffer_float')) { errors.push('no EXT_color_buffer_float'); return null; }
  const vsText = `${GLSL_HEADER}
out vec2 v_uv;
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0); v_uv = p; }`;
  const program = (fsText: string): WebGLProgram => {
    const p = gl.createProgram()!;
    for (const [type, text] of [[gl.VERTEX_SHADER, vsText], [gl.FRAGMENT_SHADER, fsText]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, text); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) errors.push(`GLSL: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) errors.push(`GLSL link: ${gl.getProgramInfoLog(p)}`);
    return p;
  };
  const first = program(bloomFragmentGlsl('first', transparent)), down = program(bloomFragmentGlsl('down', transparent));
  const meter = program(weighted
    ? (transparent ? EXPOSURE_WEIGHTED_TRANSPARENT_GLSL : EXPOSURE_WEIGHTED_GLSL) : (transparent ? EXPOSURE_TRANSPARENT_GLSL : EXPOSURE_FRAGMENT_GLSL));
  if (weighted) { gl.useProgram(meter); gl.uniform2f(gl.getUniformLocation(meter, 'meter'), WEIGHTED.strength, WEIGHTED.centerWeight); }
  const ubo = gl.createBuffer();
  gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
  gl.bufferData(gl.UNIFORM_BUFFER, postUniform(), gl.STATIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
  for (const p of [first, down, meter]) gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, 'Post'), 0);
  const tex = (w: number, h: number, format: number, type: number, data: ArrayBufferView | null): WebGLTexture => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, gl.RGBA, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  // GL textures hold their rows from the bottom up (bloom.glsl.ts).
  const flipped = new Uint16Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) flipped[(H - 1 - y) * W * 4 + x] = toHalf(scene[y * W * 4 + x]);
  const sceneTex = tex(W, H, gl.RGBA16F, gl.HALF_FLOAT, flipped);
  const levels = LEVELS.map(([w, h]) => tex(w, h, gl.RGBA16F, gl.HALF_FLOAT, null));
  const state = [tex(1, 1, gl.RGBA32F, gl.FLOAT, new Float32Array(4)), tex(1, 1, gl.RGBA32F, gl.FLOAT, null)];
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  const draw = (p: WebGLProgram, src: WebGLTexture, target: WebGLTexture, w: number, h: number, extra?: WebGLTexture): void => {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src); gl.uniform1i(gl.getUniformLocation(p, 'src'), 0);
    if (extra) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, extra); gl.uniform1i(gl.getUniformLocation(p, 'state'), 1); }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  draw(first, sceneTex, levels[0], LEVELS[0][0], LEVELS[0][1]);
  for (let i = 1; i < levels.length; i++) draw(down, levels[i - 1], levels[i], LEVELS[i][0], LEVELS[i][1]);
  draw(meter, levels[levels.length - 1], state[1], 1, 1, state[0]);
  const out = new Float32Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, out);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) errors.push(`WebGL error ${err}`);
  return [...out];
}

async function main(): Promise<void> {
  const errors: string[] = [];
  const scene = fixture();
  const checks: { name: string; pass: boolean; metered: number; want: number; multiplier: number }[] = [];
  for (const transparent of [false, true]) {
    const want = twin(scene, transparent);
    for (const [api, state] of [['WGSL', await webgpu(scene, transparent, errors)], ['GLSL', webgl(scene, transparent, errors)]] as const) {
      if (state === null) { checks.push({ name: `${api} ${transparent ? 'transparent' : 'opaque'}`, pass: false, metered: NaN, want: want.metered, multiplier: NaN }); continue; }
      // [0] adapted, [1] multiplier, [2] initialised, [3] metered (log2): half-float levels against the twin's doubles.
      const pass = Math.abs(state[3] - want.metered) < 0.02 && Math.abs(state[0] - want.adapted) < 0.02 && Math.abs(state[1] / want.multiplier - 1) < 0.02 && state[2] === 1;
      checks.push({ name: `${api} ${transparent ? 'transparent' : 'opaque'} meter`, pass, metered: state[3], want: want.metered, multiplier: state[1] });
    }
  }
  for (const transparent of [false, true]) {
    const want = twin(scene, transparent, WEIGHTED), name = transparent ? 'transparent' : 'opaque';
    for (const [api, state] of [['WGSL', await webgpu(scene, transparent, errors, true)], ['GLSL', webgl(scene, transparent, errors, true)]] as const) {
      const pass = state !== null && Math.abs(state[3] - want.metered) < 0.02 && Math.abs(state[1] / want.multiplier - 1) < 0.02;
      checks.push({ name: `${api} ${name} weighted meter`, pass, metered: state?.[3] ?? NaN, want: want.metered, multiplier: state?.[1] ?? NaN });
    }
  }
  // The point of the transparent meter: it reads the covered part, which the opaque one underestimates.
  const [opaque, transparent] = [twin(scene, false).metered, twin(scene, true).metered];
  checks.push({ name: 'transparent meter above the biased opaque one', pass: transparent > opaque + 0.5, metered: transparent, want: opaque, multiplier: 0 });
  harness.stats = { checks, gpuErrors: errors };
  const failed = checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.metered} vs ${c.want})`);
  if (errors.length > 0) failed.push(`errors: ${errors.join('; ')}`);
  if (failed.length > 0) harness.error = `exposure checks failed: ${failed.join(', ')}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
