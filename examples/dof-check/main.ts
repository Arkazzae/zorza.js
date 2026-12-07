// GPU check of depth of field: the real pass (src/render/post-dof-pass.ts over shaders/post-dof.wgsl.ts) on the frame
// test/render/dof-math.test.ts uses (checkered bands at 2 m, 5 m in focus, and 20 m), each stage against the CPU twin
// (src/render/dof-math.ts) fed the GPU's previous stage, so a difference points at one stage. The composite runs in the
// output pass, so only the twin's tests cover it. A WebGL 2 twin can be pointed at the same fixture and twin.
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/dof-check/index.html --frames 5
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import { createPipelineCache, shaderChecks } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { dofGather, dofPrefilter, dofTiles, type DofImage, type DofParams } from '../../src/render/dof-math.ts';
import { dofSizes, executeDofPass, initDofPass, resizeDofPass } from '../../src/render/post-dof-pass.ts';
import { POST_FLOATS, PostStruct } from '../../src/render/post-settings.ts';
import { f32Index } from '../../src/render/struct-layout.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend: 'webgpu' };
Object.assign(globalThis, { __zorza: harness });

const W = 128, H = 96, NEAR = 0.1;
const P: DofParams = { k: 8, focusOverNear: 5 / NEAR, maxRadius: 12, samples: 64 };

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

/** test/render/dof-math.test.ts's frame: x < 40 at 2 m, 40 ≤ x < 88 at 5 m (in focus), x ≥ 88 at 20 m; 4-texel checkers. */
function fixture(): { scene: DofImage; depth: Float32Array } {
  const data = new Float32Array(W * H * 4), depth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dist = x < 40 ? 2 : x < 88 ? 5 : 20, on = ((x >> 2) + (y >> 2)) & 1;
    const c = x < 40 ? (on ? [1, 0.1, 0.1] : [1, 1, 1]) : x < 88 ? (on ? [0.1, 0.8, 0.1] : [0, 0, 0]) : (on ? [0.1, 0.2, 1] : [1, 1, 1]);
    data.set([c[0], c[1], c[2], 1], (y * W + x) * 4);
    depth[y * W + x] = NEAR / dist;
  }
  // The scene as an rgba16float target stores it.
  return { scene: { width: W, height: H, data: data.map((v) => fromHalf(toHalf(v))) }, depth };
}

function postUniform(): Float32Array {
  const f = new Float32Array(POST_FLOATS), u = new Uint32Array(f.buffer);
  const at = (field: string): number => f32Index(PostStruct, field);
  f.set([1, 1, 1, 1], at('sceneUv'));
  f.set([W, H, W, H], at('sceneSize'));
  u[at('mode') + 3] = P.samples;
  f.set([P.k, P.focusOverNear, P.maxRadius, 0], at('dof'));
  return f;
}

const FULLSCREEN = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;
// Writes an r32float texture into a depth32float one (depth formats take no copies in).
const DEPTH_WGSL = /* wgsl */ `${FULLSCREEN}
@group(0) @binding(0) var src: texture_2d<f32>;
@fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(src, vec2i(p.xy), 0).r; }`;
// Copies a pass texture (no COPY_SRC) into an rgba32float one that can be read back.
const COPY_WGSL = /* wgsl */ `${FULLSCREEN}
@group(0) @binding(0) var src: texture_2d<f32>;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureLoad(src, vec2i(p.xy), 0); }`;

interface GpuStages { coc: DofImage; tiles: DofImage; gather: DofImage }

async function runGpu(scene: DofImage, depth: Float32Array, errors: string[]): Promise<GpuStages> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const cache = createPipelineCache(device), mem = createMemory();
  const post = device.createBuffer({ size: POST_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(post, 0, postUniform());
  const pass = await initDofPass(cache, post);
  await shaderChecks(cache);

  const sceneTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: sceneTex }, Uint16Array.from(scene.data, toHalf), { bytesPerRow: W * 8 }, [W, H]);
  const depthSrc = device.createTexture({ size: [W, H], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: depthSrc }, depth, { bytesPerRow: W * 4 }, [W, H]);
  const depthTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });

  const loadLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [loadLayout] });
  const depthModule = device.createShaderModule({ code: DEPTH_WGSL }), copyModule = device.createShaderModule({ code: COPY_WGSL });
  const [depthPipe, copyPipe] = await Promise.all([
    device.createRenderPipelineAsync({
      layout, vertex: { module: depthModule, entryPoint: 'vs' }, fragment: { module: depthModule, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' }, primitive: { topology: 'triangle-list' },
    }),
    device.createRenderPipelineAsync({
      layout, vertex: { module: copyModule, entryPoint: 'vs' }, fragment: { module: copyModule, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]);

  const e = device.createCommandEncoder();
  const dp = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depthTex.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } });
  dp.setPipeline(depthPipe);
  dp.setBindGroup(0, device.createBindGroup({ layout: loadLayout, entries: [{ binding: 0, resource: depthSrc.createView() }] }));
  dp.draw(3);
  dp.end();

  resizeDofPass(device, mem, pass, W, H, sceneTex.createView(), depthTex.createView());
  executeDofPass(pass, e);

  // Each stage's texture, copied out: [width, height, buffer, bytes a row].
  const { half, tiles } = dofSizes(W, H);
  const reads = [half, tiles, half].map(([w, h], i) => {
    const target = device.createTexture({ size: [w, h], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const p = e.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    p.setPipeline(copyPipe);
    p.setBindGroup(0, device.createBindGroup({ layout: loadLayout, entries: [{ binding: 0, resource: pass.textures[i]!.createView() }] }));
    p.draw(3);
    p.end();
    const row = Math.ceil((w * 16) / 256) * 256;
    const buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    e.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: row }, [w, h]);
    return { w, h, buffer, row };
  });
  device.queue.submit([e.finish()]);
  const images = await Promise.all(reads.map(async ({ w, h, buffer, row }): Promise<DofImage> => {
    await buffer.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(buffer.getMappedRange()), data = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) data.set(raw.subarray((y * row) / 4, (y * row) / 4 + w * 4), y * w * 4);
    buffer.unmap();
    return { width: w, height: h, data };
  }));
  return { coc: images[0], tiles: images[1], gather: images[2] };
}

interface Diff { max: number; mean: number; over: number; worst: string }

/** Per-pixel largest channel difference (channels `from` to `to`): its largest and mean, and the share of pixels over `tolerance`. */
function diff(got: DofImage, want: DofImage, from: number, to: number, tolerance: number): Diff {
  let max = 0, sum = 0, over = 0, worst = '';
  const n = got.width * got.height;
  for (let i = 0; i < n; i++) {
    let d = 0;
    for (let c = from; c < to; c++) d = Math.max(d, Math.abs(got.data[i * 4 + c] - want.data[i * 4 + c]));
    if (d > max) {
      max = d;
      const x = i % got.width, y = Math.floor(i / got.width), g = [...got.data.subarray(i * 4, i * 4 + 4)], w = [...want.data.subarray(i * 4, i * 4 + 4)];
      worst = `(${x}, ${y}) gpu [${g.map((v) => v.toFixed(4))}] twin [${w.map((v) => v.toFixed(4))}]`;
    }
    sum += d;
    if (d > tolerance) over++;
  }
  return { max, mean: sum / n, over: over / n, worst };
}

async function main(): Promise<void> {
  const errors: string[] = [];
  const { scene, depth } = fixture();
  const gpu = await runGpu(scene, depth, errors);
  const [hw, hh] = dofSizes(W, H).half;
  // Each stage from the GPU's previous one; the GPU stores rgba16float (CoC, result) and r16float (tiles).
  const coc = dofPrefilter(scene, depth, W, H, hw, hh, P);
  const tiles = dofTiles(gpu.coc);
  const gather = dofGather(gpu.coc, gpu.tiles, P);
  const stages = {
    // Half floats: 2^-11 of the value; colour ≤ 1, CoC ≤ 12.
    prefilterColour: diff(gpu.coc, coc, 0, 3, 1e-3),
    prefilterCoc: diff(gpu.coc, coc, 3, 4, 1e-2),
    tiles: diff(gpu.tiles, tiles, 0, 1, 0),
    // The sample offsets round(cos(a) · r) with a f32 rotation: a few samples land one pixel over, each moving the result by
    // about one sample's share of a colour step (1/n, n up to 64).
    gather: diff(gpu.gather, gather, 0, 4, 4e-3),
  };
  const checks = [
    { name: 'prefilter colour', pass: stages.prefilterColour.max < 2e-3 },
    { name: 'prefilter CoC', pass: stages.prefilterCoc.max < 1e-2 },
    { name: 'tiles', pass: stages.tiles.max === 0 },
    { name: 'gather', pass: stages.gather.mean < 1e-3 && stages.gather.over < 0.02 && stages.gather.max < 0.1 },
    // The fixture is worth checking: the far band blurs, the in-focus band away from the near one does not.
    { name: 'gather blurs the far band and not the in-focus one', pass: gpu.gather.data[(10 * hw + 56) * 4 + 3] > 0.99 && gpu.gather.data[(10 * hw + 38) * 4 + 3] === 0 },
  ];
  harness.stats = { checks, stages, gpuErrors: errors };
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  if (errors.length > 0) failed.push(`errors: ${errors.join('; ')}`);
  if (failed.length > 0) harness.error = `depth of field checks failed: ${failed.join(', ')} ${JSON.stringify(stages)}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
