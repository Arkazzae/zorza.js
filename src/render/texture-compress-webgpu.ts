// The block encoder of pictures compressed at load (TextureOptions.compress) on WebGPU. texture-upload.ts loads it, with
// its shaders, only for content that asks. A picture goes up as RGBA8 (R and G for a normal map) into a texture of its
// own with the mips the generator makes, exactly as an uncompressed one does; compute shaders (shaders/block-bc.wgsl.ts,
// shaders/block-astc.wgsl.ts) encode every level into a storage buffer, and its blocks are copied into the texture the
// scene samples. The picture's own texture is destroyed as soon as that work is submitted.
//
// A picture's stored bytes are what is encoded: an sRGB one is read through an rgba8unorm view, so the shader matches
// the bytes the device interpolates, and its mips were filtered in linear light before.

import blockAstcWgsl from '../../shaders/block-astc.wgsl.ts';
import blockBcWgsl from '../../shaders/block-bc.wgsl.ts';
import blockFitWgsl from '../../shaders/block-fit.wgsl.ts';
import { EngineError } from '../core/assert.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createBufferWithData, createTexture } from '../gpu/resources-webgpu.ts';
import { defineStruct } from '../gpu/struct-layout.ts';
import type { TexturePixels } from '../scene-contract/content-types.ts';
import { checkSceneOpen } from './backend.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import {
  BLOCK, BLOCK_BYTES, blockChoice, blockLevels, chainBlocks, chainBytes, keep, keepsTexels, kernelsFor, reportKept, SLICE_BLOCKS,
  type BlockKernel, type BlockLevel, type BlockSession,
} from './texture-compress.ts';
import { isPixels, texelBytes, texelSize } from './texture-sources.ts';

type TextureBlocks = typeof import('./texture-blocks.ts');

/** copyBufferToTexture takes rows of a multiple of 256 bytes. */
const ROW_BLOCKS = 256 / BLOCK_BYTES;
/** Bytes between the Job uniforms of two dispatches: minUniformBufferOffsetAlignment's default. */
const JOB_STRIDE = 256;
/** One dispatch of an encoder: rows of blocks of one level (shaders/block-fit.wgsl.ts). */
export const BlockJobStruct = defineStruct('Job', [
  // The first row of blocks to encode, and how many.
  ['first', 'u32'], ['rows', 'u32'],
  // Blocks across the level, and blocks from one stored row to the next.
  ['across', 'u32'], ['stride', 'u32'],
  // Where the level's blocks start in the storage buffer, in blocks.
  ['offset', 'u32'], ['level', 'u32'],
]);
/** Blocks a workgroup covers on a side (@workgroup_size). */
const GROUP = 8;

interface Kernels {
  readonly layout: GPUBindGroupLayout;
  readonly pipelines: Map<BlockKernel, Promise<GPUComputePipeline>>;
  readonly modules: Map<'bc' | 'astc', GPUShaderModule>;
}

/** The module of a family's encoders, whose entry points are the BlockKernel names. */
export const blockEncoderWgsl = (family: 'bc' | 'astc'): string => BlockJobStruct.wgsl + blockFitWgsl + (family === 'bc' ? blockBcWgsl : blockAstcWgsl);

/** Compiled once per device: later scenes and edits find them here. */
const kernelsOf = new WeakMap<GPUDevice, Kernels>();

/**
 * The compute pipeline of an encoder, compiled off the main thread. A shader the device refuses reaches the engine's
 * error report with its messages and fails the pipeline here. Importing the check of pipeline-compile.ts would split
 * that module from the start into a file of its own (tools/start-live.ts).
 */
function pipelineOf(device: GPUDevice, kernel: BlockKernel): Promise<GPUComputePipeline> {
  let k = kernelsOf.get(device);
  if (k === undefined) {
    const layout = device.createBindGroupLayout({
      label: 'block encoder',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: BlockJobStruct.size } },
      ],
    });
    k = { layout, pipelines: new Map(), modules: new Map() };
    kernelsOf.set(device, k);
  }
  const { layout, pipelines, modules } = k;
  let made = pipelines.get(kernel);
  if (made === undefined) {
    const family = kernel === 'bc7' || kernel === 'bc5' ? 'bc' : 'astc';
    let module = modules.get(family);
    if (module === undefined) {
      module = device.createShaderModule({ label: `block encoder ${family}`, code: blockEncoderWgsl(family) });
      modules.set(family, module);
    }
    made = device.createComputePipelineAsync({
      label: `block encoder ${kernel}`, layout: device.createPipelineLayout({ label: 'block encoder', bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: kernel },
    }).catch((e: unknown) => {
      throw new EngineError(`pipeline block encoder ${kernel}: ${e instanceof Error ? e.message : String(e)}`);
    });
    made.catch(() => {}); // awaited by the load that needs it
    pipelines.set(kernel, made);
  }
  return made;
}

interface Item {
  readonly name: string;
  readonly source: ImageBitmap | TexturePixels;
  /** Whether the source is this load's own, to close once it is uploaded. */
  readonly own: boolean;
  readonly sample: GPUTextureFormat;
  readonly kernel: BlockKernel;
  readonly texture: GPUTexture;
  readonly levels: readonly BlockLevel[];
}

/** Starts a load into `mem`: issues the pipelines the pictures that ask may need, which compile while they decode. */
export function startBlockSession(kit: TextureBlocks, device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly ResolvedTexture[]): BlockSession<GPUTexture> {
  const support = kit.gpuBlockSupport(device);
  for (const kernel of kernelsFor(descs, support)) void pipelineOf(device, kernel);
  const items: Item[] = [], kept = new Map<string, string[]>();
  return {
    add(t, source, sample) {
      if (t.compress !== true) return null;
      const { width, height } = source, choice = blockChoice(sample, support);
      let why = keepsTexels(width, height, choice);
      const levels = why === null ? blockLevels(width, height, t.mipmaps !== false, ROW_BLOCKS) : [];
      if (why === null && chainBlocks(levels) * BLOCK_BYTES > Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)) {
        why = `${width} × ${height} needs a larger storage buffer than this device offers`;
      }
      if (why !== null) return keep(kept, why, t.name);
      const [format, kernel] = choice!;
      const texture = kit.createBlockTexture(device, mem, t.name, format, width, height, levels.length, chainBytes(levels), sample, width * height * texelSize(sample));
      items.push({ name: t.name, source, own: source !== t.image, sample, kernel, texture, levels });
      return texture;
    },
    async run() {
      reportKept(kept);
      if (items.length === 0) return;
      const pipelines = new Map<BlockKernel, GPUComputePipeline>();
      for (const { kernel } of items) if (!pipelines.has(kernel)) pipelines.set(kernel, await pipelineOf(device, kernel));
      await mips.ready;
      checkSceneOpen(mem, 'scene textures');
      await encodeItems(device, mem, mips, items, pipelines);
    },
  };
}

/** One dispatch: rows of blocks of one level. */
interface Strip {
  readonly item: Item;
  readonly level: BlockLevel;
  readonly first: number;
  readonly rows: number;
}

async function encodeItems(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, items: readonly Item[], pipelines: ReadonlyMap<BlockKernel, GPUComputePipeline>,
): Promise<void> {
  const { layout } = kernelsOf.get(device)!, { queue } = device;
  const strips: Strip[] = [];
  let most = 0;
  for (const item of items) {
    most = Math.max(most, chainBlocks(item.levels));
    for (const level of item.levels) {
      const tall = Math.max(1, Math.floor(SLICE_BLOCKS / level.across));
      for (let first = 0; first < level.down; first += tall) strips.push({ item, level, first, rows: Math.min(tall, level.down - first) });
    }
  }
  const words = new Uint32Array((strips.length * JOB_STRIDE) / 4);
  strips.forEach(({ level, first, rows }, i) => {
    // In the order of the struct's fields, all of them u32.
    words.set([first, rows, level.across, level.stride, level.offset, level.level], (i * JOB_STRIDE) / 4);
  });
  const jobs = createBufferWithData(device, mem, 'block encoder jobs', words, GPUBufferUsage.UNIFORM);
  // One buffer for every picture in turn: a copy out of it ends before the next picture's dispatches write it.
  const blocks = createBuffer(device, mem, 'block encoder blocks', most * BLOCK_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);

  let encoder: GPUCommandEncoder | null = null, slice = 0, running: Promise<unknown> = Promise.resolve();
  const spent: GPUTexture[] = [];
  const submit = async (): Promise<void> => {
    if (encoder === null) return;
    queue.submit([encoder.finish()]);
    encoder = null;
    slice = 0;
    for (const t of spent.splice(0)) release(mem, t);
    // One slice runs while the next is recorded, so pictures' own textures never pile up.
    const before = running;
    // A lost device may reject this wait, whose last one nothing awaits; the engine reports the loss itself, and the load
    // ends as one without compression does on such a device.
    running = queue.onSubmittedWorkDone().catch(() => {});
    await before;
    checkSceneOpen(mem, 'scene textures');
  };

  let at = 0;
  for (const item of items) {
    const texels = uploadTexels(device, mem, item);
    encoder ??= device.createCommandEncoder({ label: 'block encoder' });
    if (item.levels.length > 1) generateMips(mips, texels, encoder);
    const group = device.createBindGroup({
      label: item.name, layout,
      entries: [
        { binding: 0, resource: texels.createView({ format: item.sample === 'rgba8unorm-srgb' ? 'rgba8unorm' : item.sample }) },
        { binding: 1, resource: { buffer: blocks } },
        { binding: 2, resource: { buffer: jobs, size: BlockJobStruct.size } },
      ],
    });
    const pipeline = pipelines.get(item.kernel)!;
    for (; at < strips.length && strips[at].item === item; at++) {
      const { level, rows } = strips[at], size = level.across * rows;
      if (slice > 0 && slice + size > SLICE_BLOCKS) await submit();
      encoder ??= device.createCommandEncoder({ label: 'block encoder' });
      const pass = encoder.beginComputePass({ label: item.name });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group, [at * JOB_STRIDE]);
      pass.dispatchWorkgroups(Math.ceil(level.across / GROUP), Math.ceil(rows / GROUP));
      pass.end();
      slice += size;
    }
    encoder ??= device.createCommandEncoder({ label: 'block encoder' });
    for (const { level, across, down, offset, stride } of item.levels) {
      encoder.copyBufferToTexture(
        { buffer: blocks, offset: offset * BLOCK_BYTES, bytesPerRow: stride * BLOCK_BYTES, rowsPerImage: down },
        { texture: item.texture, mipLevel: level }, [across * BLOCK, down * BLOCK],
      );
    }
    spent.push(texels);
  }
  await submit();
  release(mem, blocks);
  release(mem, jobs);
}

/** A picture's texels in a texture of its own, level 0 written and room for its mips. */
function uploadTexels(device: GPUDevice, mem: GpuMemory, { name, source, own, sample, levels }: Item): GPUTexture {
  const { width, height } = source;
  const texture = createTexture(device, mem, {
    label: `${name} texels`, size: [width, height], format: sample, mipLevelCount: levels.length,
    viewFormats: sample === 'rgba8unorm-srgb' ? ['rgba8unorm'] : [],
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  if (isPixels(source)) {
    device.queue.writeTexture({ texture }, texelBytes(source, sample) as Uint8Array<ArrayBuffer>, { bytesPerRow: width * texelSize(sample) }, [width, height]);
  } else {
    device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: false }, [width, height]);
    // The decoded picture is not needed again: a scene of many would otherwise hold them all until the last is done.
    if (own) source.close();
  }
  return texture;
}
