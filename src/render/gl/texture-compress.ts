// The block encoder of pictures compressed at load (TextureOptions.compress) on WebGL 2, as texture-compress-webgpu.ts
// is on WebGPU. WebGL 2 has no compute, so a fragment shader (shaders/gl/block-bc.glsl.ts, block-astc.glsl.ts) draws
// each block as one RGBA32UI texel; the target is read into a pixel buffer, and the block texture's levels are written
// from that buffer. The blocks stay with the driver: nothing is read back to the page.
//
// A slice of blocks is drawn at a time, and the fence of the slice before it is waited for in between, as frames may run
// meanwhile (a scene edit's textures). The state a slice sets is put back before that wait.

import blockAstcGlsl from '../../../shaders/gl/block-astc.glsl.ts';
import blockBcGlsl from '../../../shaders/gl/block-bc.glsl.ts';
import blockFitGlsl, { BLOCK_VERTEX_GLSL } from '../../../shaders/gl/block-fit.glsl.ts';
import { EngineError } from '../../core/assert.ts';
import { dropProgram, finishProgram, programsSettled, startProgram, type Gl, type StartedProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record as keepIn, release, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import type { TexturePixels } from '../../scene-contract/content-types.ts';
import { checkSceneOpen } from '../backend.ts';
import type { ResolvedTexture } from '../content-defaults.ts';
import {
  BLOCK_BYTES, blockChoice, blockLevels, chainBlocks, chainBytes, keep, keepsTexels, kernelsFor, reportKept, SLICE_BLOCKS,
  type BlockKernel, type BlockLevel, type BlockSession, type GlCompressed,
} from '../texture-compress.ts';
import { isPixels, texelBytes, texelSize } from '../texture-sources.ts';

type TextureBlocks = typeof import('../texture-blocks.ts');

const TEXTS: Readonly<Record<BlockKernel, string>> = {
  bc7: blockBcGlsl, bc5: `#define BC5\n${blockBcGlsl}`, astc: blockAstcGlsl, astcNormal: `#define NORMAL\n${blockAstcGlsl}`,
};
/** The fragment shader of an encoder, drawn with BLOCK_VERTEX_GLSL. */
export const blockEncoderGlsl = (kernel: BlockKernel): string => blockFitGlsl + TEXTS[kernel];

interface Kernel {
  readonly program: WebGLProgram;
  readonly level: WebGLUniformLocation | null;
  readonly first: WebGLUniformLocation | null;
  readonly shape: WebGLUniformLocation | null;
}

interface Kernels {
  readonly started: Map<BlockKernel, StartedProgram>;
  readonly ready: Map<BlockKernel, Kernel>;
}

/** By an engine's root scope, which deletes the programs with the engine: later scenes and edits find them here. */
const kernelsOf = new WeakMap<GpuMemory, Kernels>();

function kernelsIn(mem: GpuMemory): Kernels {
  let root = mem;
  while (root.parent !== null) root = root.parent;
  let k = kernelsOf.get(root);
  if (k === undefined) kernelsOf.set(root, k = { started: new Map(), ready: new Map() });
  return k;
}

function startKernel(record: Gl, mem: GpuMemory, kernel: BlockKernel): void {
  const { started } = kernelsIn(mem), gl = record.gl;
  if (started.has(kernel)) return;
  const label = `block encoder ${kernel}`;
  const program = startProgram(gl, label, BLOCK_VERTEX_GLSL, blockEncoderGlsl(kernel));
  started.set(kernel, program);
  let root = mem;
  while (root.parent !== null) root = root.parent;
  keepIn(root, { label, gl, destroy: () => dropKernel(record, mem, kernel, program) }, COUNT_NONE, 0);
}

/** A kernel that no picture asked to encode with was never finished, so it still holds its two shaders. */
function dropKernel(record: Gl, mem: GpuMemory, kernel: BlockKernel, program: StartedProgram): void {
  const { started, ready } = kernelsIn(mem);
  // A kernel whose link failed is deleted already, and no longer listed.
  if (record.lost || started.get(kernel) !== program) return;
  if (ready.has(kernel)) record.gl.deleteProgram(program.program);
  else dropProgram(record.gl, program);
}

async function readyKernel(record: Gl, mem: GpuMemory, kernel: BlockKernel): Promise<Kernel> {
  const { started, ready } = kernelsIn(mem), gl = record.gl, own = started.get(kernel)!;
  await programsSettled(gl, record.caps.parallelCompile, [own], () => mem.released);
  checkSceneOpen(mem, 'scene textures');
  let k = ready.get(kernel);
  if (k === undefined) {
    let program: WebGLProgram;
    try {
      program = finishProgram(gl, own);
    } catch (error) {
      started.delete(kernel);
      throw error;
    }
    const at = (name: string): WebGLUniformLocation | null => gl.getUniformLocation(program, name);
    k = { program, level: at('level'), first: at('first'), shape: at('shape') };
    ready.set(kernel, k);
  }
  return k;
}

interface Item {
  readonly name: string;
  readonly source: ImageBitmap | TexturePixels;
  /** Whether the source is this load's own, to close once it is uploaded. */
  readonly own: boolean;
  readonly sample: GPUTextureFormat;
  readonly kernel: BlockKernel;
  /** The block format's WebGL enum. */
  readonly stored: GLenum;
  readonly texture: GlTexture;
  readonly levels: readonly BlockLevel[];
}

/** Starts a load into `mem`: issues the programs the pictures that ask may need, which compile while they decode. */
export function startGlBlockSession(kit: TextureBlocks, record: Gl, mem: GpuMemory, descs: readonly ResolvedTexture[]): BlockSession<GlCompressed> {
  const support = kit.glBlockSupport(record.caps);
  for (const kernel of kernelsFor(descs, support)) startKernel(record, mem, kernel);
  const items: Item[] = [], kept = new Map<string, string[]>();
  return {
    add(t, source, sample) {
      if (t.compress !== true) return null;
      const { width, height } = source, choice = blockChoice(sample, support), why = keepsTexels(width, height, choice);
      if (why !== null) return keep(kept, why, t.name);
      const [format, kernel] = choice!, levels = blockLevels(width, height, t.mipmaps !== false, 1);
      const stored = kit.glBlockFormat(record.gl, format)!;
      const texture = kit.createGlBlockTexture(
        record, mem, t.name, format, stored, width, height, levels.length, chainBytes(levels), sample, width * height * texelSize(sample),
      );
      items.push({ name: t.name, source, own: source !== t.image, sample, kernel, stored, texture, levels });
      return { texture, format };
    },
    async run() {
      reportKept(kept);
      if (items.length === 0) return;
      const kernels = new Map<BlockKernel, Kernel>();
      for (const { kernel } of items) if (!kernels.has(kernel)) kernels.set(kernel, await readyKernel(record, mem, kernel));
      await encodeItems(record, mem, items, kernels);
    },
  };
}

async function encodeItems(record: Gl, mem: GpuMemory, items: readonly Item[], kernels: ReadonlyMap<BlockKernel, Kernel>): Promise<void> {
  const gl = record.gl;
  let most = 0, wide = 0, tall = 0;
  for (const { levels } of items) {
    most = Math.max(most, chainBlocks(levels));
    for (const l of levels) { wide = Math.max(wide, l.across); tall = Math.max(tall, Math.min(l.down, stripRows(l))); }
  }
  const target = createGlTexture(record, mem, { label: 'block encoder target', width: wide, height: tall, internalFormat: gl.RGBA32UI, bytesPerTexel: 16 });
  gl.bindTexture(gl.TEXTURE_2D, null);
  const blocks = createGlBuffer(record, mem, 'block encoder blocks', most * BLOCK_BYTES, gl.PIXEL_PACK_BUFFER, gl.STREAM_COPY);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  const framebuffer = gl.createFramebuffer(), vao = gl.createVertexArray();
  // The fence of the slice before the one being drawn: one runs while the next is issued, and no more wait.
  let before: WebGLSync | null = null;
  try {
    let slice = 0;
    begin(gl, framebuffer, vao, target);
    for (const item of items) {
      const texels = uploadTexels(record, mem, item), kernel = kernels.get(item.kernel)!, srgb = item.sample === 'rgba8unorm-srgb' ? 1 : 0;
      for (const l of item.levels) {
        for (let first = 0; first < l.down; first += stripRows(l)) {
          const rows = Math.min(stripRows(l), l.down - first), size = rows * l.across;
          if (slice > 0 && slice + size > SLICE_BLOCKS) {
            end(gl);
            const fence: WebGLSync | null = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), last: WebGLSync | null = before;
            gl.flush();
            before = fence;
            await drawn(record, mem, last);
            begin(gl, framebuffer, vao, target);
            slice = 0;
          }
          slice += size;
          gl.useProgram(kernel.program);
          gl.bindTexture(gl.TEXTURE_2D, texels.handle);
          gl.uniform1i(kernel.level, l.level);
          gl.uniform1i(kernel.first, first);
          gl.uniform3i(kernel.shape, l.width, l.height, srgb);
          gl.viewport(0, 0, l.across, rows);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, blocks.handle);
          gl.readPixels(0, 0, l.across, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, (l.offset + first * l.stride) * BLOCK_BYTES);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        }
      }
      gl.bindTexture(gl.TEXTURE_2D, item.texture.handle);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, blocks.handle);
      for (const l of item.levels) {
        gl.compressedTexSubImage2D(gl.TEXTURE_2D, l.level, 0, 0, l.width, l.height, item.stored, l.across * l.down * BLOCK_BYTES, l.offset * BLOCK_BYTES);
      }
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
      release(mem, texels);
    }
    end(gl);
  } finally {
    if (!record.lost) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteVertexArray(vao);
      gl.deleteSync(before);
    }
    release(mem, target);
    release(mem, blocks);
  }
}

/** Rows of blocks of a level drawn at once. */
function stripRows(l: BlockLevel): number {
  return Math.max(1, Math.floor(SLICE_BLOCKS / l.across));
}

/** The encoder's state: no blending, depth, culling or scissor; its framebuffer and an empty vertex array bound, unit 0 active. */
function begin(gl: WebGL2RenderingContext, framebuffer: WebGLFramebuffer | null, vao: WebGLVertexArrayObject | null, target: GlTexture): void {
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.bindVertexArray(vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.handle, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindSampler(0, null);
}

/** Unbinds what begin and the draws bound. */
function end(gl: WebGL2RenderingContext): void {
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindVertexArray(null);
  gl.useProgram(null);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/** Waits until the GPU has passed `fence`, leaving the page its time at least once, and deletes it. */
async function drawn(record: Gl, mem: GpuMemory, fence: WebGLSync | null): Promise<void> {
  const gl = record.gl;
  do await new Promise<void>((resolve) => setTimeout(resolve, 0));
  while (fence !== null && !record.lost && !gl.isContextLost() && gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED);
  if (!record.lost) gl.deleteSync(fence);
  checkSceneOpen(mem, 'scene textures');
  if (record.lost) throw new EngineError('scene textures: the WebGL context was lost');
}

const UPLOADS: Readonly<Record<string, readonly [internal: 'SRGB8_ALPHA8' | 'RGBA8' | 'RG8', format: 'RGBA' | 'RG']>> = {
  'rgba8unorm-srgb': ['SRGB8_ALPHA8', 'RGBA'], 'rgba8unorm': ['RGBA8', 'RGBA'], 'rg8unorm': ['RG8', 'RG'],
};

/** A picture's texels in a texture of its own with their mips, as gl/texture-upload.ts uploads an uncompressed one, bound to unit 0. */
function uploadTexels(record: Gl, mem: GpuMemory, { name, source, own, sample, levels }: Item): GlTexture {
  const gl = record.gl, { width, height } = source, [internal, format] = UPLOADS[sample];
  const texture = createGlTexture(record, mem, {
    label: `${name} texels`, width, height, internalFormat: gl[internal], bytesPerTexel: texelSize(sample), levels: levels.length,
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  // texelFetch reads a complete texture only: every level is there, whatever the default filters ask for.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels.length > 1 ? gl.NEAREST_MIPMAP_NEAREST : gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  if (isPixels(source)) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl[format], gl.UNSIGNED_BYTE, texelBytes(source, sample));
  } else {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl[format], gl.UNSIGNED_BYTE, source);
    if (own) source.close();
  }
  if (levels.length > 1) gl.generateMipmap(gl.TEXTURE_2D);
  return texture;
}
