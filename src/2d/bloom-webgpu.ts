import { bloomMipSizes } from '../gpu/bloom-size.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, createMemory, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { BloomConfig2D } from './bloom-options.ts';
import { BLOOM_FILTERS_2D_WGSL, BLOOM_PRESENT_2D_WGSL } from './bloom-webgpu-shaders.ts';

export const BLOOM_FORMAT_2D: GPUTextureFormat = 'rgba16float';
const TARGET_FORMAT: GPUTextureFormat = 'rgba8unorm-srgb';
const FRAGMENT = 2;

interface BloomFrame {
  readonly width: number;
  readonly height: number;
  readonly mem: GpuMemory;
  readonly scene: GPUTextureView;
  readonly downGroups: GPUBindGroup[];
  readonly upGroups: GPUBindGroup[];
  readonly downPasses: GPURenderPassDescriptor[];
  readonly upPasses: GPURenderPassDescriptor[];
  readonly output: GPUBindGroup;
}

export async function makeBloomGpu2D(cache: PipelineCache, mem: GpuMemory, canvasFormat: GPUTextureFormat, config: BloomConfig2D) {
  const { device } = cache;
  const filterLayout = bindGroupLayout(cache, '2d bloom filter', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const outputLayout = bindGroupLayout(cache, '2d bloom resolve', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: FRAGMENT, buffer: { type: 'uniform', minBindingSize: 16 } },
  ]);
  const filterPipeLayout = pipelineLayout(cache, '2d bloom filter', [filterLayout]);
  const outputPipeLayout = pipelineLayout(cache, '2d bloom resolve', [outputLayout]);
  const filterModule = shaderModule(cache, '2d bloom filters', BLOOM_FILTERS_2D_WGSL);
  const outputModule = shaderModule(cache, '2d bloom resolve', BLOOM_PRESENT_2D_WGSL);
  const alpha: GPUBlendComponent = { srcFactor: 'constant', dstFactor: 'one-minus-constant' };
  const filter = (entry: string, blend?: GPUBlendState) => renderPipeline(cache, `2d bloom ${entry}`, {
    layout: filterPipeLayout, vertex: { module: filterModule, entryPoint: 'vs_fullscreen' },
    fragment: { module: filterModule, entryPoint: entry, targets: [{ format: BLOOM_FORMAT_2D, blend }] },
  });
  const resolve = (format: GPUTextureFormat) => renderPipeline(cache, `2d bloom resolve ${format}`, {
    layout: outputPipeLayout, vertex: { module: outputModule, entryPoint: 'vs_fullscreen' },
    fragment: { module: outputModule, entryPoint: 'present', targets: [{ format }] },
  });
  const [first, down, up, display, offscreen] = await Promise.all([
    filter('first'), filter('down'), filter('up', { color: alpha, alpha }),
    resolve(canvasFormat), resolve(TARGET_FORMAT), shaderChecks(cache),
  ]);
  const sampler = device.createSampler({ label: '2d bloom linear', minFilter: 'linear', magFilter: 'linear' });
  const uniform = createBuffer(device, mem, '2d bloom strength', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const controls = new Float32Array(4);
  const constant: GPUColorDict = { r: config.radius, g: config.radius, b: config.radius, a: config.radius };
  const canvasKey = {};
  const frames = new Map<object, BloomFrame>();
  const outputAttachment: GPURenderPassColorAttachment = { view: null!, loadOp: 'clear', storeOp: 'store' };
  const composite: GPURenderPassDescriptor = { label: '2d bloom resolve', colorAttachments: [outputAttachment] };
  let strength = config.strength, radius = config.radius;

  function writeStrength(): void {
    controls[0] = strength;
    device.queue.writeBuffer(uniform, 0, controls);
  }
  writeStrength();

  function remove(key: object): void {
    const frame = frames.get(key);
    if (frame) releaseScope(frame.mem);
    frames.delete(key);
  }

  return {
    get enabled() { return strength > 0; },
    get radius() { return radius; },
    configure(nextStrength: number, nextRadius: number) {
      if (nextStrength !== strength) {
        strength = nextStrength;
        writeStrength();
        if (strength === 0) {
          for (const key of frames.keys()) remove(key);
        }
      }
      radius = nextRadius;
      constant.r = constant.g = constant.b = constant.a = nextRadius;
    },
    remove,
    /** Explicit resize or first active render to this viewport. */
    frame(width: number, height: number, key = canvasKey): BloomFrame {
      const current = frames.get(key);
      if (current?.width === width && current.height === height) return current;
      const scope = createMemory(mem);
      try {
        const sizes = bloomMipSizes(width, height, config.divisor, config.levels);
        const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
        const scene = createTexture(device, scope, { label: '2d HDR scene', size: [width, height], format: BLOOM_FORMAT_2D, usage }, true).createView();
        const chain = createTexture(device, scope, {
          label: '2d bloom chain', size: sizes[0], format: BLOOM_FORMAT_2D, mipLevelCount: sizes.length, usage,
        }, true);
        const views = sizes.map((_, level) => chain.createView({ baseMipLevel: level, mipLevelCount: 1 }));
        const attach = (view: GPUTextureView, loadOp: GPULoadOp): GPURenderPassDescriptor =>
          ({ colorAttachments: [{ view, loadOp, storeOp: 'store' }] });
        const group = (src: GPUTextureView): GPUBindGroup =>
          device.createBindGroup({ layout: filterLayout, entries: [{ binding: 0, resource: src }, { binding: 1, resource: sampler }] });
        const output = device.createBindGroup({ layout: outputLayout, entries: [
          { binding: 0, resource: scene }, { binding: 1, resource: views[0] }, { binding: 2, resource: sampler },
          { binding: 3, resource: { buffer: uniform } },
        ] });
        const frame: BloomFrame = {
          width, height, mem: scope, scene,
          downGroups: views.map((_, i) => group(i === 0 ? scene : views[i - 1])),
          upGroups: views.slice(1).map(group),
          downPasses: views.map(view => attach(view, 'clear')),
          upPasses: views.slice(0, -1).map(view => attach(view, 'load')),
          output,
        };
        remove(key);
        frames.set(key, frame);
        return frame;
      } catch (problem) {
        releaseScope(scope);
        throw problem;
      }
    },
    encode(
      frame: BloomFrame, encoder: GPUCommandEncoder, target: GPUTextureView, toTexture: boolean,
      timestamps?: GPURenderPassTimestampWrites,
    ): number {
      const downCount = frame.downPasses.length, upCount = radius > 0 ? frame.upPasses.length : 0;
      for (let i = 0; i < downCount; i++) {
        const pass = encoder.beginRenderPass(frame.downPasses[i]);
        pass.setPipeline(i === 0 ? first : down);
        pass.setBindGroup(0, frame.downGroups[i]);
        pass.draw(3);
        pass.end();
      }
      for (let i = upCount - 1; i >= 0; i--) {
        const pass = encoder.beginRenderPass(frame.upPasses[i]);
        pass.setPipeline(up);
        pass.setBindGroup(0, frame.upGroups[i]);
        pass.setBlendConstant(constant);
        pass.draw(3);
        pass.end();
      }
      outputAttachment.view = target;
      composite.timestampWrites = timestamps;
      const pass = encoder.beginRenderPass(composite);
      pass.setPipeline(toTexture ? offscreen : display);
      pass.setBindGroup(0, frame.output);
      pass.draw(3);
      pass.end();
      outputAttachment.view = null!;
      return downCount + upCount + 1;
    },
  };
}
