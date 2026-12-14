// GPU checks of the post passes against their CPU twins (src/render/taa-math.ts, examples/support/ssr/ssr-math.ts): synthetic
// frames go through the real WebGPU passes (src/render/taa.ts, examples/support/ssr/ssr.ts) and through the WebGL 2 programs
// (shaders/gl/taa.glsl.ts, examples/support/ssr/ssr.glsl.ts) on the page's GPU; each result is read back and compared with what
// the twin computes from the same inputs, at the precision of the targets (half floats), with the same gates for both
// backends. The GL side keeps every image's render rectangle in its bottom rows, as a GL target holds it. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/post-check/index.html --frames 5
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero; __zorza.stats lists every check.

import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { encodeTaaPass, initTaaPass, resizeTaaPass } from '../../src/render/taa.ts';
import { TAA_ALPHA, TAA_PARAMS, taaResolve, type TaaFrame } from '../../src/render/taa-math.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { encodeSsrPass, initSsrPass, resizeSsrPass } from '../support/ssr/ssr.ts';
import { encodeOctahedral, SSR_PARAMS, ssrComposite, ssrTrace, ssrTraceSize, type SsrFrame } from '../support/ssr/ssr-math.ts';
import { OUTPUT_VERTEX_GLSL } from '../../shaders/gl/output.glsl.ts';
import { TAA_FRAGMENT_GLSL, TAA_GL_SAMPLERS } from '../../shaders/gl/taa.glsl.ts';
import { SSR_COMPOSITE_FRAGMENT_GLSL, SSR_COMPOSITE_GL_SAMPLERS, SSR_TRACE_FRAGMENT_GLSL, SSR_TRACE_GL_SAMPLERS } from '../support/ssr/ssr.glsl.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend: 'webgpu+webgl2' };
Object.assign(globalThis, { __zorza: harness });

const W = 64, H = 32;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

interface TaaFixture extends TaaFrame {
  /** The same rounded scene colour, encoded for an RGBA16F upload on either backend. */
  readonly color16: Uint16Array;
}

/** float → nearest half float, and back (what an rgba16float target stores). */
function toHalf(v: number): number {
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  f32[0] = v;
  const x = u32[0], sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
  if (e <= 0) return sign | Math.round((m | 0x800000) / 2 ** (14 - e));
  if (e >= 31) return sign | 0x7c00;
  const r = Math.round(m / 8192);
  return sign | ((e << 10) + r);
}
function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >>> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
const half = (v: number): number => fromHalf(toHalf(v));

type Rows = Float32Array | Uint16Array | Uint8Array;

/** Top-down rows to GL rows and back: the rectangle's `rh` rows reversed into rows [0, rh), the rest as they are. */
function glRows<T extends Rows>(data: T, w: number, rh: number, channels: number): T {
  const out = data.slice() as T, row = w * channels;
  for (let y = 0; y < rh; y++) out.set(data.subarray(y * row, (y + 1) * row), (rh - 1 - y) * row);
  return out;
}

/** A `w` × `h` image at the top left of an `aw` × `ah` one (zeros elsewhere). */
function padded(data: Float32Array, w: number, h: number, aw: number, ah: number, channels: number): Float32Array {
  const out = new Float32Array(aw * ah * channels);
  for (let y = 0; y < h; y++) out.set(data.subarray(y * w * channels, (y + 1) * w * channels), y * aw * channels);
  return out;
}

// ---------------------------------------------------------------------------
// WebGL 2: the programs with textures and targets as a GL renderer holds them.

interface GlTexture { readonly tex: WebGLTexture; readonly w: number; readonly h: number }

interface Gl {
  readonly gl: WebGL2RenderingContext;
  program(fragment: string, block: string, samplers: readonly string[]): WebGLProgram;
  texture(w: number, h: number, kind: 'rg32f' | 'depth' | 'rgba16f' | 'rgba8', topDown: Rows | null, rh: number, linear: boolean): GlTexture;
  /** Draws `program` into `target` over the rectangle `rw` × `rh` at its bottom left, the rest cleared to 0. */
  draw(program: WebGLProgram, uniform: Float32Array, inputs: readonly (readonly [string, GlTexture])[], target: GlTexture, rw: number, rh: number): void;
  /** The target's texels, top-down over its rectangle's `rh` rows. */
  read(target: GlTexture, rh: number): Float32Array;
}

function createGl(errors: string[]): Gl | null {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) { errors.push('no WebGL 2'); return null; }
  if (!gl.getExtension('EXT_color_buffer_float')) { errors.push('no EXT_color_buffer_float'); return null; }
  const ubo = gl.createBuffer()!, fb = gl.createFramebuffer()!, units = new Map<WebGLProgram, readonly string[]>();
  const formats = {
    rg32f: [gl.RG32F, gl.RG, gl.FLOAT], depth: [gl.DEPTH_COMPONENT32F, gl.DEPTH_COMPONENT, gl.FLOAT],
    rgba16f: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT], rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
  } as const;
  const channels = { rg32f: 2, depth: 1, rgba16f: 4, rgba8: 4 } as const;
  const check = (what: string): void => {
    const e = gl.getError();
    if (e !== gl.NO_ERROR) errors.push(`WebGL error ${e} (${what})`);
  };
  return {
    gl,
    program(fragment, block, samplers) {
      const p = gl.createProgram()!;
      for (const [type, text] of [[gl.VERTEX_SHADER, OUTPUT_VERTEX_GLSL], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, text);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) errors.push(`GLSL: ${gl.getShaderInfoLog(s)}`);
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) errors.push(`GLSL link: ${gl.getProgramInfoLog(p)}`);
      gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, block), 0);
      units.set(p, samplers);
      gl.useProgram(p);
      samplers.forEach((name, unit) => {
        const at = gl.getUniformLocation(p, name);
        if (at === null) errors.push(`GLSL: no sampler ${name}`);
        gl.uniform1i(at, unit);
      });
      check('program');
      return p;
    },
    texture(w, h, kind, topDown, rh, linear) {
      const tex = gl.createTexture()!, [internal, format, type] = formats[kind];
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, topDown === null ? null : glRows(topDown, w, rh, channels[kind]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, linear ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      check(`texture ${kind}`);
      return { tex, w, h };
    },
    draw(program, uniform, inputs, target, rw, rh) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.tex, 0);
      gl.viewport(0, 0, target.w, target.h);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, rw, rh);
      gl.useProgram(program);
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
      gl.bufferData(gl.UNIFORM_BUFFER, uniform, gl.DYNAMIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
      const names = units.get(program)!;
      if (inputs.length !== names.length) errors.push(`draw: ${inputs.length} inputs for ${names.length} samplers`);
      for (const [name, t] of inputs) {
        const unit = names.indexOf(name);
        if (unit < 0) errors.push(`draw: the program has no sampler ${name}`);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.SCISSOR_TEST);
      check('draw');
    },
    read(target, rh) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.tex, 0);
      const out = new Float32Array(target.w * target.h * 4);
      gl.readPixels(0, 0, target.w, target.h, gl.RGBA, gl.FLOAT, out);
      check('read');
      return glRows(out, target.w, rh, 4);
    },
  };
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const cache = createPipelineCache(device);
  const mem = createMemory();
  const pass = await initTaaPass(cache, mem);
  resizeTaaPass(device, mem, pass, W, H);
  const gl = createGl(errors);

  // Depth written by a draw from an r32float source (a depth texture cannot be written from the CPU).
  const depthWriter = device.createShaderModule({ code: /* wgsl */ `
    @group(0) @binding(0) var src: texture_2d<f32>;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
      return textureLoad(src, vec2i(pos.xy), 0).r;
    }` });
  const depthPipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module: depthWriter, entryPoint: 'vs' }, fragment: { module: depthWriter, entryPoint: 'fs', targets: [] },
    primitive: { topology: 'triangle-list' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });
  // The pass's textures are not copy sources: a draw copies its output into one that is.
  const blitModule = device.createShaderModule({ code: /* wgsl */ `
    @group(0) @binding(0) var src: texture_2d<f32>;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
      return textureLoad(src, vec2i(pos.xy), 0);
    }` });
  const blitPipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module: blitModule, entryPoint: 'vs' }, fragment: { module: blitModule, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
    primitive: { topology: 'triangle-list' },
  });
  const readable = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const color = device.createTexture({ size: [W, H], format: 'rgba16float', usage });
  const velocity = device.createTexture({ size: [W, H], format: 'rg32float', usage });
  const depthSrc = device.createTexture({ size: [W, H], format: 'r32float', usage });
  const depth = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
  const views = { color: color.createView(), depth: depth.createView(), velocity: velocity.createView() };
  const depthGroup = device.createBindGroup({ layout: depthPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: depthSrc.createView() }] });

  const upload = (f: TaaFixture): void => {
    device.queue.writeTexture({ texture: color }, f.color16, { bytesPerRow: W * 8 }, [W, H]);
    device.queue.writeTexture({ texture: velocity }, f.velocity, { bytesPerRow: W * 8 }, [W, H]);
    device.queue.writeTexture({ texture: depthSrc }, f.depth, { bytesPerRow: W * 4 }, [W, H]);
    const e = device.createCommandEncoder();
    const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: views.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } });
    p.setPipeline(depthPipeline); p.setBindGroup(0, depthGroup); p.draw(3); p.end();
    device.queue.submit([e.finish()]);
  };
  const resolve = async (f: TaaFixture, reset: boolean): Promise<Float32Array> => {
    upload(f);
    const e = device.createCommandEncoder();
    const out = encodeTaaPass(pass, e, { ...views, renderWidth: f.renderWidth, renderHeight: f.renderHeight, reproject: f.reproject, reset });
    const blit = e.beginRenderPass({ colorAttachments: [{ view: readable.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    blit.setPipeline(blitPipeline);
    blit.setBindGroup(0, device.createBindGroup({ layout: blitPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: out }] }));
    blit.draw(3);
    blit.end();
    const buffer = device.createBuffer({ size: W * H * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    e.copyTextureToBuffer({ texture: readable }, { buffer, bytesPerRow: W * 8 }, [W, H]);
    device.queue.submit([e.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const halves = new Uint16Array(buffer.getMappedRange().slice(0));
    buffer.destroy();
    return Float32Array.from(halves, fromHalf);
  };

  // The GL resolve uses the same scene colour and depth bindings as the full-size renderer.
  const glTaa = gl === null ? null : (() => {
    const program = gl.program(TAA_FRAGMENT_GLSL, 'TaaParams', TAA_GL_SAMPLERS);
    const targets = [gl.texture(W, H, 'rgba16f', null, H, true), gl.texture(W, H, 'rgba16f', null, H, true)];
    let write = 0, prevW = 0, prevH = 0;
    return (f: TaaFixture, reset: boolean): Float32Array => {
      const rw = f.renderWidth, rh = f.renderHeight, fresh = reset || rw !== prevW || rh !== prevH;
      const u = new Float32Array(TAA_PARAMS.size >> 2);
      u.set([rw, rh, W, H, prevW, prevH, TAA_ALPHA, fresh ? 1 : 0]);
      u.set(f.reproject, 8);
      const currentDepth = gl.texture(W, H, 'depth', f.depth, rh, false);
      const inputs = [
        ['currentTex', gl.texture(W, H, 'rgba16f', f.color16, rh, true)], ['sceneDepth', currentDepth],
        ['velocityTex', gl.texture(W, H, 'rg32f', f.velocity, rh, false)], ['historyTex', targets[1 - write]],
        // A single camera aliases the current depth into this slot. Only temporal views read it.
        ['previousDepth', currentDepth],
      ] as const;
      gl.draw(program, u, inputs, targets[write], rw, rh);
      const out = gl.read(targets[write], rh);
      prevW = rw; prevH = rh; write = 1 - write;
      return out;
    };
  })();

  const frame = (paint: (x: number, y: number) => number[], over: Partial<Omit<TaaFrame, 'color'>> = {}): TaaFixture => {
    const c = new Float32Array(W * H * 4), d = new Float32Array(W * H).fill(0.5), v = new Float32Array(W * H * 2);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) c.set(paint(x, y), (y * W + x) * 4);
    const color16 = Uint16Array.from(c, toHalf);
    for (let i = 0; i < c.length; i++) c[i] = fromHalf(color16[i]);
    return { width: W, height: H, renderWidth: W, renderHeight: H, color: c, color16, depth: d, velocity: v, reproject: IDENTITY, ...over };
  };
  const checks: { name: string; pass: boolean; worst: number }[] = [];
  const taaWorst = (gpu: Float32Array, cpu: Float32Array, f: TaaFrame): number => {
    let worst = 0;
    for (let y = 0; y < f.renderHeight; y++) {
      for (let x = 0; x < f.renderWidth; x++) {
        for (let k = 0; k < 4; k++) {
          const i = (y * W + x) * 4 + k, err = Math.abs(gpu[i] - half(cpu[i])) / Math.max(1, Math.abs(cpu[i]));
          if (!Number.isFinite(err)) return Infinity;
          if (err > worst) worst = err;
        }
      }
    }
    return worst;
  };
  const compare = async (name: string, first: TaaFixture, second: TaaFixture): Promise<void> => {
    // The reset shader writes the current colour. Start the reference from that fixture instead of a GPU readback.
    const cpu = new Float32Array(W * H * 4);
    taaResolve(second, { color: first.color, renderWidth: first.renderWidth, renderHeight: first.renderHeight }, false, cpu);
    const history = await resolve(first, true);
    const gpu = await resolve(second, false);
    const worst = Math.max(taaWorst(history, first.color, first), taaWorst(gpu, cpu, second));
    checks.push({ name: `taa wgsl ${name}`, pass: worst <= 4e-3, worst });
    if (glTaa === null) return;
    const glHistory = glTaa(first, true);
    const glOut = glTaa(second, false);
    const glWorst = Math.max(taaWorst(glHistory, first.color, first), taaWorst(glOut, cpu, second));
    checks.push({ name: `taa glsl ${name}`, pass: glWorst <= 4e-3, worst: glWorst });
  };

  const checker = (x: number, y: number): number[] => ((x + y) & 1 ? [1, 0.2, 0.1, 1] : [0.05, 0.3, 0.9, 0.5]);
  await compare('stationary checker', frame(checker), frame(checker));
  const background = [0.2, 0.25, 0.3, 1], bright = [8, 6, 2, 1];
  const vel = new Float32Array(W * H * 2), dep = new Float32Array(W * H).fill(0.2);
  for (let y = 0; y < H; y++) for (let x = 20; x < 28; x++) { vel[(y * W + x) * 2] = 8; dep[y * W + x] = 0.8; }
  await compare('moving square and its uncovered trail',
    frame((x) => (x >= 12 && x < 20 ? bright : background)),
    frame((x) => (x >= 20 && x < 28 ? bright : background), { velocity: vel, depth: dep }));
  // Down and right: a y velocity (pixels, y down) on both backends.
  const diag = new Float32Array(W * H * 2), diagDepth = new Float32Array(W * H).fill(0.2);
  const inSquare = (x: number, y: number, x0: number, y0: number): boolean => x >= x0 && x < x0 + 8 && y >= y0 && y < y0 + 8;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inSquare(x, y, 24, 14)) { diag.set([8, 5], (y * W + x) * 2); diagDepth[y * W + x] = 0.8; }
  await compare('square moving down and right',
    frame((x, y) => (inSquare(x, y, 16, 9) ? bright : checker(x, y))),
    frame((x, y) => (inSquare(x, y, 24, 14) ? bright : checker(x, y)), { velocity: diag, depth: diagDepth }));
  const shift = IDENTITY.slice();
  shift[12] = -6 / W;
  const sky = (x: number, y: number): number[] => [x / W, y / H, 1 - x / W, 1];
  await compare('sky through the reprojection', frame((x, y) => sky(x + 3, y)), frame(sky, { depth: new Float32Array(W * H), reproject: shift }));
  // The camera's motion with a y part: last frame's pixel is 3 left and 2 up of this one.
  const shiftY = shift.slice();
  shiftY[13] = 4 / H;
  await compare('sky through a reprojection with a y shift', frame((x, y) => sky(x + 3, y + 2)), frame(sky, { depth: new Float32Array(W * H), reproject: shiftY }));
  await compare('a smaller render rectangle', frame(checker, { renderWidth: 40, renderHeight: 24 }), frame((x, y) => checker(x + 1, y), { renderWidth: 40, renderHeight: 24 }));

  // ---- SSR: the plan's fixture, two bright props over a polished and a matte patch ----
  const glSsr = gl === null ? null : {
    trace: gl.program(SSR_TRACE_FRAGMENT_GLSL, 'SsrParams', SSR_TRACE_GL_SAMPLERS),
    composite: gl.program(SSR_COMPOSITE_FRAGMENT_GLSL, 'SsrParams', SSR_COMPOSITE_GL_SAMPLERS),
  };
  const ssrCheck = async (name: string, options: { orthographic?: boolean; scale: 1 | 0.5; rect?: [number, number] }): Promise<void> => {
    const AW = 160, AH = 96, [RW, RH] = options.rect ?? [AW, AH];
    const fixture = ssrFixture(RW, RH, options.orthographic === true);
    const q8 = (v: number): number => Math.round(v * 255) / 255;
    const surface = fixture.surface.map(q8), opaque = fixture.opaque.map(half), env = fixture.env.map(half), scene = fixture.scene.map(half);
    const params = { steps: 64, maxDistance: 12, thickness: 0.15 };
    const frameCpu: SsrFrame = { width: RW, height: RH, depth: fixture.depth, surface, opaque };
    const [tw, th] = ssrTraceSize(RW, RH, options.scale);
    const cpuTrace = new Float32Array(tw * th * 4), cpu = new Float32Array(RW * RH * 4);
    ssrTrace(frameCpu, { proj: fixture.proj, invProj: fixture.invProj, ...params }, cpuTrace, options.scale);
    ssrComposite(frameCpu, scene, env, cpuTrace, options.scale, cpu);
    /** `gpu`: the composite, top-down, AW wide. A hit decided at a threshold may fall the other way in float32: a few pixels, not a pattern. */
    const judge = (api: string, gpu: Float32Array): void => {
      let off = 0, reflected = 0, worst = 0;
      for (let y = 0; y < RH; y++) {
        for (let x = 0; x < RW; x++) {
          const i = y * RW + x, g = (y * AW + x) * 4;
          let err = 0;
          for (let k = 0; k < 4; k++) err = Math.max(err, Math.abs(gpu[g + k] - half(cpu[i * 4 + k])) / Math.max(1, Math.abs(cpu[i * 4 + k])));
          if (err > 1e-2) off++;
          worst = Math.max(worst, err);
          if (cpu[i * 4] > 2) reflected++;
        }
      }
      checks.push({ name: `ssr ${api} ${name} (${reflected} reflected pixels, ${off} off)`, pass: off <= RW * RH * 0.005 && reflected > 30, worst });
    };

    const tex = (format: GPUTextureFormat): GPUTexture => device.createTexture({ size: [AW, AH], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const halves = (a: Float32Array): Uint16Array => Uint16Array.from(a, toHalf);
    const sSurface = tex('rgba8unorm'), sOpaque = tex('rgba16float'), sEnv = tex('rgba16float'), sScene = tex('rgba16float'), sDepthSrc = tex('r32float');
    const sDepth = device.createTexture({ size: [AW, AH], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    // The frame fills the render rectangle at the top left of the allocated targets.
    device.queue.writeTexture({ texture: sSurface }, Uint8Array.from(fixture.surface, (v) => Math.round(v * 255)), { bytesPerRow: RW * 4 }, [RW, RH]);
    device.queue.writeTexture({ texture: sOpaque }, halves(fixture.opaque), { bytesPerRow: RW * 8 }, [RW, RH]);
    device.queue.writeTexture({ texture: sEnv }, halves(fixture.env), { bytesPerRow: RW * 8 }, [RW, RH]);
    device.queue.writeTexture({ texture: sScene }, halves(fixture.scene), { bytesPerRow: RW * 8 }, [RW, RH]);
    const depthFull = padded(fixture.depth, RW, RH, AW, AH, 1);
    device.queue.writeTexture({ texture: sDepthSrc }, depthFull, { bytesPerRow: AW * 4 }, [AW, AH]);
    {
      const e = device.createCommandEncoder();
      const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: sDepth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } });
      p.setPipeline(depthPipeline);
      p.setBindGroup(0, device.createBindGroup({ layout: depthPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: sDepthSrc.createView() }] }));
      p.draw(3); p.end();
      device.queue.submit([e.finish()]);
    }
    const ssr = await initSsrPass(cache, mem, 'rgba16float', { ...params, resolution: options.scale });
    resizeSsrPass(device, mem, ssr, AW, AH);
    const sReadable = device.createTexture({ size: [AW, AH], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const se = device.createCommandEncoder();
    const ssrOut = encodeSsrPass(ssr, se, {
      scene: sScene.createView(), depth: sDepth.createView(), surface: sSurface.createView(), envSpecular: sEnv.createView(), opaque: sOpaque.createView(),
      renderWidth: RW, renderHeight: RH, proj: fixture.proj, invProj: fixture.invProj,
    });
    const sb = se.beginRenderPass({ colorAttachments: [{ view: sReadable.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    sb.setPipeline(blitPipeline);
    sb.setBindGroup(0, device.createBindGroup({ layout: blitPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: ssrOut }] }));
    sb.draw(3); sb.end();
    const sBuffer = device.createBuffer({ size: AW * AH * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    se.copyTextureToBuffer({ texture: sReadable }, { buffer: sBuffer, bytesPerRow: AW * 8 }, [AW, AH]);
    device.queue.submit([se.finish()]);
    await sBuffer.mapAsync(GPUMapMode.READ);
    judge('wgsl', Float32Array.from(new Uint16Array(sBuffer.getMappedRange().slice(0)), fromHalf));

    if (gl === null || glSsr === null) return;
    // The same inputs as a GL renderer holds them; the uniform as examples/support/ssr/ssr.ts writes it.
    const [taw, tah] = ssrTraceSize(AW, AH, options.scale);
    const u = new Float32Array(SSR_PARAMS.size >> 2);
    u.set(fixture.proj, 0);
    u.set(fixture.invProj, 16);
    u.set([RW, RH, AW, AH, params.steps, params.maxDistance, params.thickness, options.scale, taw, tah, tw, th], 32);
    const pad = (a: Float32Array): Float32Array => padded(a, RW, RH, AW, AH, 4);
    const gDepth = gl.texture(AW, AH, 'depth', depthFull, RH, false);
    const gSurface = gl.texture(AW, AH, 'rgba8', Uint8Array.from(pad(fixture.surface), (v) => Math.round(v * 255)), RH, false);
    const gOpaque = gl.texture(AW, AH, 'rgba16f', halves(pad(fixture.opaque)), RH, true);
    const gEnv = gl.texture(AW, AH, 'rgba16f', halves(pad(fixture.env)), RH, false);
    const gScene = gl.texture(AW, AH, 'rgba16f', halves(pad(fixture.scene)), RH, false);
    const gTrace = gl.texture(taw, tah, 'rgba16f', null, th, true), gOut = gl.texture(AW, AH, 'rgba16f', null, RH, false);
    gl.draw(glSsr.trace, u, [['sceneDepth', gDepth], ['surfaceTex', gSurface], ['opaqueTex', gOpaque]], gTrace, tw, th);
    gl.draw(glSsr.composite, u, [['sceneDepth', gDepth], ['surfaceTex', gSurface], ['sceneTex', gScene], ['envTex', gEnv], ['traceTex', gTrace]], gOut, RW, RH);
    judge('glsl', gl.read(gOut, RH));
  };
  await ssrCheck('perspective, full resolution', { scale: 1 });
  await ssrCheck('perspective, half resolution', { scale: 0.5 });
  await ssrCheck('orthographic', { scale: 1, orthographic: true });
  await ssrCheck('a smaller render rectangle', { scale: 1, rect: [120, 72] });
  await ssrCheck('a smaller render rectangle at half resolution', { scale: 0.5, rect: [117, 71] });

  harness.stats = { checks, gpuErrors: errors };
  const failed = checks.filter((c) => !c.pass).map((c) => `${c.name} (worst ${c.worst})`);
  if (gl === null) failed.push('no WebGL 2 checks ran');
  if (errors.length > 0) failed.push(`errors: ${errors.join('; ')}`);
  if (failed.length > 0) harness.error = `post checks failed: ${failed.join(', ')}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

/** The plan's SSR fixture, raycast on the CPU: depth, target A, the opaque colour, target B and the scene colour. */
function ssrFixture(w: number, h: number, orthographic: boolean) {
  const view = mat4.create(), proj = mat4.create(), viewProj = mat4.create(), invProj = mat4.create(), invViewProj = mat4.create();
  mat4.lookAt(view, new Float32Array([0, 3, 9]), new Float32Array([0, 0.5, 0]), new Float32Array([0, 1, 0]));
  if (orthographic) mat4.orthographicReverseZ(proj, -6, 6, -6 * h / w, 6 * h / w, 0.1, 100);
  else mat4.perspectiveReverseZ(proj, (45 * Math.PI) / 180, w / h, 0.1);
  mat4.mul(viewProj, proj, view);
  mat4.invert(invProj, proj);
  mat4.invert(invViewProj, viewProj);
  const props = [{ min: [-3, 0.4, -1], max: [-1.5, 1.9, 0.5] }, { min: [1.5, 0.4, -1], max: [3, 1.9, 0.5] }];
  const depth = new Float32Array(w * h), surface = new Float32Array(w * h * 4), opaque = new Float32Array(w * h * 4), env = new Float32Array(w * h * 4), scene = new Float32Array(w * h * 4);
  const xf = (m: Float32Array, x: number, y: number, z: number, ww: number): number[] => [0, 1, 2, 3].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r] * ww);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const nx = ((px + 0.5) / w) * 2 - 1, ny = 1 - ((py + 0.5) / h) * 2;
      const a = xf(invViewProj, nx, ny, 1, 1), b = xf(invViewProj, nx, ny, 0.5, 1);
      const o = [a[0] / a[3], a[1] / a[3], a[2] / a[3]], e = [b[0] / b[3], b[1] / b[3], b[2] / b[3]];
      let dir = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
      const l = Math.hypot(dir[0], dir[1], dir[2]);
      dir = dir.map((c) => c / l);
      let best = Infinity, normal = [0, 0, 0], bright = false;
      if (dir[1] < 0) { const t = -o[1] / dir[1]; if (t > 0 && Math.abs(o[0] + dir[0] * t) < 6 && Math.abs(o[2] + dir[2] * t) < 6) { best = t; normal = [0, 1, 0]; } }
      for (const box of props) {
        let t0 = -Infinity, t1 = Infinity, axis = -1, sign = 0;
        for (let k = 0; k < 3; k++) {
          const ta = (box.min[k] - o[k]) / dir[k], tb = (box.max[k] - o[k]) / dir[k];
          const near = Math.min(ta, tb), far = Math.max(ta, tb);
          if (near > t0) { t0 = near; axis = k; sign = ta < tb ? -1 : 1; }
          t1 = Math.min(t1, far);
        }
        if (t0 <= t1 && t0 > 0 && t0 < best) { best = t0; normal = [0, 0, 0]; normal[axis] = sign; bright = true; }
      }
      const i = py * w + px;
      if (best === Infinity) { scene.set([0.02, 0.03, 0.05, 1], i * 4); continue; }
      const p = [o[0] + dir[0] * best, o[1] + dir[1] * best, o[2] + dir[2] * best];
      const c = xf(viewProj, p[0], p[1], p[2], 1);
      depth[i] = c[2] / c[3];
      const vn = xf(view, normal[0], normal[1], normal[2], 0);
      const [ex, ey] = encodeOctahedral(vn[0], vn[1], vn[2]);
      surface.set([ex, ey, bright ? 0.9 : p[0] < 0 ? 0.05 : 0.9, bright ? 0 : 1], i * 4);
      const col = bright ? 5 : 0.1;
      opaque.set([col, col, col, 1], i * 4);
      const sp = bright ? [0, 0, 0] : [0.04, 0.05, 0.06];
      env.set([...sp, 0], i * 4);
      scene.set([col + sp[0], col + sp[1], col + sp[2], 1], i * 4);
    }
  }
  return { proj, invProj, depth, surface, opaque, env, scene };
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
