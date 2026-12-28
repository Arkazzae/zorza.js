// GPU check of pictures compressed into blocks while they load (TextureOptions.compress), on a real device. Each
// picture (pictures.ts) is uploaded by the engine's own texture upload twice, as RGBA8 and compressed, and every level
// of both is read back:
//   - the compressed texels against the uncompressed ones, as a peak signal-to-noise ratio, beside the ratio the
//     packer's encoder reaches from the same texels (src/pack/bc.ts, src/pack/astc.ts, decoded by the packer's
//     decoders). With BC the device's must come within WITHIN of it; ASTC tries far less than the packer, and is held
//     to FLOOR instead;
//   - an opaque picture stays opaque in every texel, and a block of one colour is exact;
//   - the ledger holds the blocks' bytes and nothing else once the upload is done, and nothing after the release;
//   - a picture whose sides are not whole blocks keeps its texels, and one shrunk to the tier's size takes whole blocks;
//   - an engine draws a lit panel with a colour, a normal and an ORM picture, uncompressed, compressed by its scene and
//     compressed by an edit: the last two are the same frame, and near the first. The page shows all three.
// time=<n> also uploads n sets of colour, normal and ORM pictures of size=<s> (2,048) and reports the time to the GPU's
// last command and the bytes held, both ways; `firstMs` is the device's first compressed load, shader compilation
// included. GPU errors fail the page.
//   node tools/build.ts
//   node tools/shot.ts --page examples/compress-check/index.html --url-params "backend=webgpu&family=astc"
// backend=webgpu|webgl2; family=bc (default) or astc: the device starts with that block family alone. A device without
// ASTC, as desktop graphics cards are, still runs the ASTC encoder: the blocks are caught on their way to the texture
// and decoded by the packer's decoder (catchGpuBlocks, catchGlBlocks), and no panel is drawn. stats.decoded says which.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { createGl, type Gl } from '../../src/gpu/gl.ts';
import { acquireGl } from '../../src/gpu/gl-context.ts';
import { createGpu } from '../../src/gpu/gpu.ts';
import { createMipGenerator } from '../../src/gpu/mipmaps.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory, mipCount, releaseScope, type GlTexture, type GpuMemory } from '../../src/gpu/resources.ts';
import { decodeAstc } from '../../src/pack/astc-decode.ts';
import { encodeAstc } from '../../src/pack/astc.ts';
import { decodeBc5, decodeBc7 } from '../../src/pack/bc-decode.ts';
import { encodeBc5, encodeBc7 } from '../../src/pack/bc.ts';
import { resolveTexture, type ResolvedTexture } from '../../src/render/content-defaults.ts';
import type { GlSceneHost } from '../../src/render/gl/scene.ts';
import { uploadGlTextureList } from '../../src/render/gl/texture-upload.ts';
import { uploadTextures } from '../../src/render/texture-upload.ts';
import type { TextureDesc, TexturePixels } from '../../src/scene-contract/content-types.ts';
import { readCanvas } from '../lifecycle/harness.ts';
import { bricks, flats, gradient, leaves, normals, orm, picture, static_ } from './pictures.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const family = params.get('family') === 'astc' ? 'astc' : 'bc';
const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend, family };
Object.assign(globalThis, { __zorza: harness });

/** Decibels a BC picture may lie below the packer's. */
const WITHIN = 0.5;
/**
 * The least an ASTC picture may reach, in decibels, at its base level and at the levels below: 1 dB under what it gave
 * on an Apple M5, whose two backends agree within 0.1 dB there.
 */
const FLOOR: Readonly<Record<string, readonly [number, number]>> = {
  bricks: [54.1, 35.2], leaves: [44.5, 30.4], orm: [49.9, 29.6], normals: [33.3, 31.9], gradient: [53.8, 44.4], flats: [90, 90], random: [16.2, 22.5],
};

const failures: string[] = [];
const check = (ok: boolean, message: string): void => { if (!ok) failures.push(message); };

interface Uploaded {
  readonly mem: GpuMemory;
  readonly formats: readonly string[];
  readonly sizes: readonly (readonly [number, number])[];
  /** Level `level` of texture `i` as RGBA8 rows, sRGB-encoded for an sRGB texture. */
  read(i: number, level: number, width: number, height: number): Promise<Uint8Array>;
}
interface Device {
  readonly describe: Record<string, unknown>;
  upload(descs: readonly ResolvedTexture[], maxSize: number): Promise<Uploaded>;
  /** Whether the device decodes the family's blocks, or the packer's decoder does in its place. */
  readonly samples: boolean;
  /** Settles when the GPU has done what was submitted. */
  done(): Promise<void>;
  errors(): string | null;
}

/** Whole rows of a level's ASTC blocks as RGBA8 texels, by the packer's decoder. */
function decoded(blocks: Uint8Array, width: number, height: number, srgb: boolean): Uint8Array {
  const values = decodeAstc(blocks, width, height, 4, 4, srgb);
  return srgb ? Uint8Array.from(values) : Uint8Array.from(values, (v) => Math.round(v / 257));
}

/**
 * Has `device` pass for one with ASTC: a texture of it is a stand-in, and what is copied into one goes to buffers this
 * returns the reader of. Everything the encoder records runs as it does on a device that has the family.
 */
function catchGpuBlocks(device: GPUDevice): (texture: GPUTexture, level: number, width: number, height: number) => Promise<Uint8Array> {
  const caught = new WeakMap<GPUTexture, { buffer: GPUBuffer; row: number }[]>();
  Object.defineProperty(device, 'features', { value: new Set([...device.features, 'texture-compression-astc']) });
  const createTexture = device.createTexture.bind(device), createCommandEncoder = device.createCommandEncoder.bind(device);
  device.createTexture = (d) => {
    if (!d.format.startsWith('astc')) return createTexture(d);
    const [width, height] = d.size as number[], levels: { buffer: GPUBuffer; row: number }[] = [];
    const texture = { format: d.format, width, height, destroy() { for (const l of levels) l.buffer.destroy(); } } as unknown as GPUTexture;
    caught.set(texture, levels);
    return texture;
  };
  device.createCommandEncoder = (d) => {
    const encoder = createCommandEncoder(d), copy = encoder.copyBufferToTexture.bind(encoder);
    encoder.copyBufferToTexture = (from: GPUTexelCopyBufferInfo, to: GPUTexelCopyTextureInfo, size: Iterable<number> | GPUExtent3D) => {
      const levels = caught.get(to.texture);
      if (levels === undefined) { copy(from, to, size as GPUExtent3D); return; }
      const row = from.bytesPerRow!, bytes = row * ((size as number[])[1] / 4);
      const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyBufferToBuffer(from.buffer, from.offset!, buffer, 0, bytes);
      levels[to.mipLevel!] = { buffer, row };
    };
    return encoder;
  };
  return async (texture, level, width, height) => {
    const { buffer, row } = caught.get(texture)![level], across = Math.ceil(width / 4) * 16, down = Math.ceil(height / 4);
    await buffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buffer.getMappedRange()), blocks = new Uint8Array(across * down);
    for (let y = 0; y < down; y++) blocks.set(mapped.subarray(y * row, y * row + across), y * across);
    buffer.unmap();
    return blocks;
  };
}

/** As catchGpuBlocks, for a WebGL 2 context: the blocks are read out of the pixel buffer they would be uploaded from. */
function catchGlBlocks(record: Gl): (texture: WebGLTexture, level: number) => Uint8Array {
  const gl = record.gl, caught = new WeakMap<object, Uint8Array[]>(), formats = { COMPRESSED_RGBA_ASTC_4x4_KHR: 0x93b0, COMPRESSED_SRGB8_ALPHA8_ASTC_4x4_KHR: 0x93d0 };
  Object.assign(record.caps, { astc: true });
  const bound = (): object => gl.getParameter(gl.TEXTURE_BINDING_2D) as object;
  const getExtension = gl.getExtension.bind(gl) as (name: string) => unknown, texStorage2D = gl.texStorage2D.bind(gl);
  gl.getExtension = ((name: string) => (name === 'WEBGL_compressed_texture_astc' ? formats : getExtension(name))) as typeof gl.getExtension;
  gl.texStorage2D = (target, levels, format, width, height) => {
    if (Object.values(formats).includes(format)) caught.set(bound(), []);
    else texStorage2D(target, levels, format, width, height);
  };
  // The encoder's form alone, from the buffer bound to PIXEL_UNPACK_BUFFER.
  gl.compressedTexSubImage2D = ((_target: GLenum, level: number, _x: number, _y: number, _w: number, _h: number, _format: GLenum, size: number, offset: number) => {
    const blocks = new Uint8Array(size);
    gl.getBufferSubData(gl.PIXEL_UNPACK_BUFFER, offset, blocks);
    caught.get(bound())![level] = blocks;
  }) as typeof gl.compressedTexSubImage2D;
  return (texture, level) => caught.get(texture)![level];
}

const READ_WGSL = /* wgsl */ `
@group(0) @binding(0) var t: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureLoad(t, vec2i(p.xy), 0); }`;

async function startWebGpu(canvas: HTMLCanvasElement): Promise<Device> {
  const others = ['texture-compression-etc2', family === 'bc' ? 'texture-compression-astc' : 'texture-compression-bc'];
  const gpu = await createGpu(canvas, { disableFeatures: others, onError: (m) => console.error(m) });
  const samples = gpu.caps[family] === true;
  if (!samples && family === 'bc') throw new Error('webgpu: this device does not sample bc textures');
  const device = gpu.device, blocksOf = samples ? null : catchGpuBlocks(device), mips = createMipGenerator(createPipelineCache(device)), root = createMemory();
  const module = device.createShaderModule({ code: READ_WGSL });
  const readers = new Map(['rgba8unorm', 'rgba8unorm-srgb'].map((format) => [format, device.createRenderPipeline({
    layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: format as GPUTextureFormat }] },
  })]));
  return {
    describe: { vendor: gpu.adapter.info.vendor, architecture: gpu.adapter.info.architecture }, samples,
    errors: () => (gpu.errorCount > 0 ? gpu.lastError : null),
    done: async () => { await device.queue.onSubmittedWorkDone(); },
    async upload(descs, maxSize) {
      const mem = createMemory(root);
      const textures = await uploadTextures(device, mem, mips, descs, maxSize);
      return {
        mem, formats: textures.map((t) => t.format), sizes: textures.map((t) => [t.width, t.height]),
        async read(i, level, width, height) {
          if (blocksOf !== null && textures[i].format.startsWith('astc')) return decoded(await blocksOf(textures[i], level, width, height), width, height, descs[i].colorSpace === 'srgb');
          const format = descs[i].colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm', pipeline = readers.get(format)!;
          const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
          const row = Math.ceil(width / 64) * 256;
          const buffer = device.createBuffer({ size: row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: textures[i].createView({ baseMipLevel: level, mipLevelCount: 1 }) }],
          }));
          pass.draw(3);
          pass.end();
          encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: row }, [width, height]);
          device.queue.submit([encoder.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          const mapped = new Uint8Array(buffer.getMappedRange()), out = new Uint8Array(width * height * 4);
          for (let y = 0; y < height; y++) out.set(mapped.subarray(y * row, y * row + width * 4), y * width * 4);
          buffer.destroy();
          target.destroy();
          return out;
        },
      };
    },
  };
}

const READ_VERTEX = `#version 300 es
void main() { gl_Position = vec4(vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0, 0.0, 1.0); }`;
const READ_FRAGMENT = `#version 300 es
precision highp float;
uniform highp sampler2D t;
uniform int level;
out vec4 color;
void main() { color = texelFetch(t, ivec2(gl_FragCoord.xy), level); }`;

function startWebGl2(canvas: HTMLCanvasElement): Device {
  const context = acquireGl(canvas, { antialias: false, alpha: false });
  if (context === null) throw new Error('no WebGL 2 context');
  const without = ['WEBGL_compressed_texture_etc', ...(family === 'bc' ? ['WEBGL_compressed_texture_astc'] : ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'])];
  const record: Gl = createGl(canvas, context, { disableExtensions: without, onError: (m) => console.error(m) });
  const gl = record.gl, caps = record.caps;
  const samples = family === 'bc' ? caps.bptc && caps.rgtc : caps.astc;
  if (!samples && family === 'bc') throw new Error('webgl2: this device does not sample bc textures');
  const blocksOf = samples ? null : catchGlBlocks(record);
  const program = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, READ_VERTEX], [gl.FRAGMENT_SHADER, READ_FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  const vao = gl.createVertexArray();
  let glError: string | null = null;
  // An engine's scope, which its scenes are in: the encoder keeps its programs there (gl/texture-compress.ts kernelsIn).
  const root = createMemory();
  return {
    describe: { renderer: caps.renderer }, samples,
    errors() {
      const e = gl.getError();
      if (e !== gl.NO_ERROR) glError ??= `GL error 0x${e.toString(16)}`;
      return glError ?? (record.errorCount > 0 ? record.lastError : null);
    },
    async done() {
      // finish() alone may return before the GPU process has run the commands: a read of a texel waits for them.
      gl.finish();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    },
    async upload(descs, maxSize) {
      const mem = createMemory(root);
      const { textures, formats } = await uploadGlTextureList({ record, textureMaxSize: maxSize } as unknown as GlSceneHost, mem, descs);
      return {
        mem, formats, sizes: textures.map((t: GlTexture) => [t.width, t.height]),
        async read(i, level, width, height) {
          if (blocksOf !== null && formats[i].startsWith('astc')) return decoded(blocksOf(textures[i].handle, level), width, height, descs[i].colorSpace === 'srgb');
          const target = gl.createTexture(), framebuffer = gl.createFramebuffer(), out = new Uint8Array(width * height * 4);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindSampler(0, null);
          gl.bindTexture(gl.TEXTURE_2D, target);
          gl.texStorage2D(gl.TEXTURE_2D, 1, descs[i].colorSpace === 'srgb' ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height);
          gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
          gl.viewport(0, 0, width, height);
          gl.disable(gl.BLEND);
          gl.useProgram(program);
          gl.bindVertexArray(vao);
          gl.bindTexture(gl.TEXTURE_2D, textures[i].handle);
          gl.uniform1i(gl.getUniformLocation(program, 'level'), level);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteFramebuffer(framebuffer);
          gl.deleteTexture(target);
          return out;
        },
      };
    },
  };
}

/** Peak signal-to-noise ratio of `got` against `want` over the first `channels` channels of RGBA bytes; 99 when equal. */
function ratio(got: ArrayLike<number>, want: Uint8Array, channels: number, stride = 4): number {
  let sum = 0;
  const texels = want.length / 4;
  for (let i = 0; i < texels; i++) for (let c = 0; c < channels; c++) sum += (got[i * stride + c] - want[i * 4 + c]) ** 2;
  return sum === 0 ? 99 : Math.min(99, 10 * Math.log10((255 * 255 * texels * channels) / sum));
}

/** What the packer's encoder and decoder make of a level's texels. */
function packed(texels: Uint8Array, width: number, height: number, t: ResolvedTexture, channels: number): number {
  const normal = t.usage === 'normal', srgb = t.colorSpace === 'srgb';
  if (family === 'bc') {
    return normal ? ratio(decodeBc5(encodeBc5(texels, width, height), width, height), texels, 2, 2)
      : ratio(decodeBc7(encodeBc7(texels, width, height), width, height), texels, channels);
  }
  const blocks = encodeAstc(texels, width, height, { block: [4, 4], srgb, channels: normal ? 'rg' : 'rgba' });
  const values = decodeAstc(blocks, width, height, 4, 4, srgb);
  return ratio(srgb ? values : Array.from(values, (v) => v / 257), texels, channels);
}

const SIZE = 256;
const PICTURES: readonly { readonly desc: TextureDesc; readonly opaque?: boolean; readonly exact?: boolean }[] = [
  { desc: { name: 'bricks', usage: 'color', image: bricks(SIZE) }, opaque: true },
  { desc: { name: 'leaves', usage: 'color', image: leaves(SIZE) } },
  { desc: { name: 'orm', usage: 'orm', image: orm(SIZE) }, opaque: true },
  { desc: { name: 'normals', usage: 'normal', image: normals(SIZE) } },
  { desc: { name: 'gradient', usage: 'color', image: gradient(SIZE) }, opaque: true },
  { desc: { name: 'flats', usage: 'transmission', image: flats(SIZE), mipmaps: false }, exact: true },
  { desc: { name: 'random', usage: 'color', image: static_(SIZE) }, opaque: true },
  { desc: { name: 'small', usage: 'emissive', image: picture(12, 20, (x, y) => [x * 20, y * 12, 128 + x - y]) }, opaque: true },
  { desc: { name: 'one block', usage: 'color', image: picture(4, 4, (x, y) => [x * 80, y * 80, 40, 255 - x * 60]) } },
];

async function compare(device: Device): Promise<Record<string, unknown>[]> {
  const descs = PICTURES.map(({ desc }, i) => resolveTexture(desc, i));
  const plain = await device.upload(descs, 4096);
  await device.done();
  const t0 = performance.now(), small = await device.upload(descs.map((t) => ({ ...t, compress: true }) as ResolvedTexture), 4096);
  await device.done();
  // The device's first compressed load: its shaders load and compile in it.
  const firstMs = Math.round(performance.now() - t0);
  let bytes = 0;
  const report: Record<string, unknown>[] = [];
  for (const [i, t] of descs.entries()) {
    const { width, height } = t.image as TexturePixels, levels = t.mipmaps === false ? 1 : mipCount(width, height);
    const { opaque, exact } = PICTURES[i], channels = t.usage === 'normal' ? 2 : opaque ? 3 : 4, name = t.name;
    const want = family === 'bc' ? (t.usage === 'normal' ? 'bc5-rg-unorm' : 'bc7-rgba-unorm') : 'astc-4x4-unorm';
    check(small.formats[i] === want + (t.colorSpace === 'srgb' ? '-srgb' : ''), `${name}: uploaded as ${small.formats[i]}`);
    const got: number[] = [], packer: number[] = [];
    for (let level = 0; level < levels; level++) {
      const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
      bytes += Math.ceil(w / 4) * Math.ceil(h / 4) * 16;
      const texels = await plain.read(i, level, w, h), blocks = await small.read(i, level, w, h);
      got.push(ratio(blocks, texels, channels));
      packer.push(packed(texels, w, h, t, channels));
      if (opaque) check(blocks.every((v, k) => (k & 3) !== 3 || v === 255), `${name}: level ${level} is not opaque`);
      const least = family === 'bc' ? packer[level] - WITHIN : FLOOR[name]?.[Math.min(level, 1)] ?? 0;
      // A level of a few texels holds too few blocks for a ratio to say much: held on the levels of 16 blocks and more.
      if (w >= 16 && h >= 16) check(got[level] >= least, `${name}: level ${level} reaches ${got[level].toFixed(2)} dB, less than ${least.toFixed(2)}`);
      if (exact) check(got[level] === 99, `${name}: a block of one colour is not exact (${got[level].toFixed(2)} dB)`);
    }
    const round = (v: number[]): number[] => v.map((x) => Math.round(x * 100) / 100);
    report.push({ name, format: small.formats[i], dB: round(got), packer: round(packer) });
  }
  check(small.mem.textureBytes === bytes, `the ledger holds ${small.mem.textureBytes} texture bytes; the blocks take ${bytes}`);
  check(small.mem.bufferBytes === 0, `the encoder left ${small.mem.bufferBytes} buffer bytes`);
  const held = { plain: plain.mem.textureBytes, compressed: small.mem.textureBytes, firstMs };
  releaseScope(plain.mem);
  releaseScope(small.mem);
  check(small.mem.parent!.textureBytes === 0, 'texture bytes are left after the release');
  report.push(held);
  return report;
}

/** Sides that are not whole blocks: kept as they are, or whole blocks where the tier shrinks the picture anyway. */
async function sides(device: Device): Promise<void> {
  const image = picture(250, 128, (x, y) => [x, y, 90]);
  const desc = resolveTexture({ name: 'odd', usage: 'color', image, compress: true }, 0);
  const kept = await device.upload([desc], 4096), shrunk = await device.upload([desc], 100);
  check(kept.formats[0] === 'rgba8unorm-srgb' && kept.sizes[0].join() === '250,128', `odd sides: ${kept.formats[0]} at ${kept.sizes[0].join(' × ')}`);
  check(shrunk.formats[0].endsWith('unorm-srgb') && shrunk.formats[0] !== 'rgba8unorm-srgb' && shrunk.sizes[0].join() === '100,52', `shrunk: ${shrunk.formats[0]} at ${shrunk.sizes[0].join(' × ')}`);
  releaseScope(kept.mem);
  releaseScope(shrunk.mem);
}

/** Hides the other block families from engines created after it, as on a device that has `family` alone. */
function hideOtherFamilies(): void {
  if (backend === 'webgpu') {
    const other = family === 'bc' ? /^texture-compression-(astc|etc2)/ : /^texture-compression-(bc|etc2)/;
    const features = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'features')!.get!;
    Object.defineProperty(GPUAdapter.prototype, 'features', {
      configurable: true, get(this: GPUAdapter) { return new Set([...features.call(this) as Iterable<string>].filter((f) => !other.test(f))); },
    });
    return;
  }
  const other = family === 'bc' ? /_(astc|etc)$/ : /texture_compression_(bptc|rgtc)$|_etc$/, get = WebGL2RenderingContext.prototype.getExtension;
  WebGL2RenderingContext.prototype.getExtension = function (this: WebGL2RenderingContext, name: string) {
    return other.test(name) ? null : (get as (name: string) => unknown).call(this, name);
  } as typeof get;
  const names = WebGL2RenderingContext.prototype.getSupportedExtensions;
  WebGL2RenderingContext.prototype.getSupportedExtensions = function (this: WebGL2RenderingContext) {
    return names.call(this)?.filter((name) => !other.test(name)) ?? null;
  };
}

const [WIDE, HIGH] = [480, 270];
/** Draws the lit panel in an engine of its own and returns the last frame's pixels. */
async function drawPanel(how: 'plain' | 'scene' | 'edit'): Promise<{ pixels: Uint8ClampedArray; textureBytes: number }> {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => { failures.push(`engine: ${m}`); } });
  engine.resize(WIDE, HIGH, 1);
  check(engine.caps[family] && !engine.caps[family === 'bc' ? 'astc' : 'bc'], `the engine does not sample ${family} alone`);
  const panel = buildMesh({ name: 'panel', positions: [-1.6, -0.9, 0, 1.6, -0.9, 0, 1.6, 0.9, 0, -1.6, 0.9, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1.125, 2, 1.125, 2, 0, 0, 0] });
  const pictures: TextureDesc[] = [{ name: 'bricks', usage: 'color', image: bricks(SIZE) }, { name: 'bumps', usage: 'normal', image: normals(SIZE) }, { name: 'orm', usage: 'orm', image: orm(SIZE) }];
  const compressed = pictures.map((t) => ({ ...t, compress: true }));
  const material = (first: number): object => ({ name: `panel ${first}`, colorTexture: first, normalTexture: first + 1, ormTexture: first + 2 });
  const content: SceneContent = {
    meshes: [panel], textures: how === 'edit' ? [] : how === 'scene' ? compressed : pictures, statics: how === 'edit' ? [] : [{ mesh: 0 }],
    materials: [how === 'edit' ? { name: 'bare' } : material(0)], lights: [{ kind: 'directional', direction: [-0.6, -0.5, -0.62], intensity: 3 }],
  };
  const scene = await engine.createScene(content, { editable: true }), camera = engine.createCamera();
  lookAt(camera, 0, 0, 1.55, 0, 0, 0);
  let now = 0;
  if (how === 'edit') {
    const edit = scene.edit(), first = edit.addTextures(compressed), painted = edit.addMaterials([material(first)]);
    edit.addStatics([{ mesh: 0, materials: [painted] }]);
    const done = edit.commit();
    for (let k = 0; k < 600 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
      engine.frame(scene, camera, now += 1000 / 60);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await done;
  }
  for (let k = 0; k < 8; k++) engine.frame(scene, camera, now += 1000 / 60);
  // Read through an OffscreenCanvas (readCanvas): Chrome on Linux draws a WebGPU canvas into a 2D canvas of the page black.
  const pixels = readCanvas(canvas), shown = document.createElement('canvas');
  shown.width = canvas.width;
  shown.height = canvas.height;
  shown.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), shown.width, shown.height), 0, 0);
  canvas.replaceWith(shown);
  const { textureBytes } = engine.stats;
  engine.destroy();
  return { pixels, textureBytes };
}

/** The lit panel three ways, as mean and largest differences in 1/255. */
async function draw(): Promise<Record<string, unknown>> {
  hideOtherFamilies();
  const plain = await drawPanel('plain'), scene = await drawPanel('scene'), edit = await drawPanel('edit');
  const apart = (a: Uint8ClampedArray, b: Uint8ClampedArray): { mean: number; most: number } => {
    let sum = 0, most = 0;
    for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); sum += d; most = Math.max(most, d); }
    return { mean: Math.round((sum / a.length) * 1000) / 1000, most };
  };
  const loss = apart(scene.pixels, plain.pixels), same = apart(edit.pixels, scene.pixels);
  let light = 0;
  for (let i = 0; i < plain.pixels.length; i += 4) light += plain.pixels[i];
  check(light / (plain.pixels.length / 4) > 30, 'the panel is dark: the comparison would show nothing');
  check(loss.mean > 0 && loss.mean < 1.5, `the compressed panel differs from the plain one by ${loss.mean} on average`);
  check(same.most === 0, `an edit's compressed pictures draw another frame than the scene's (up to ${same.most})`);
  return { loss, same, textureBytes: [plain.textureBytes, scene.textureBytes, edit.textureBytes] };
}

/** Milliseconds from the call to the GPU's last command, and the bytes held, for sets of three pictures. */
async function time(device: Device, sets: number, size: number): Promise<Record<string, unknown>> {
  const options: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const [colour, normal, data] = await Promise.all([bricks(size), normals(size), orm(size)].map(({ data: d }) =>
    createImageBitmap(new ImageData(new Uint8ClampedArray(d), size, size), options)));
  const descs: TextureDesc[] = [];
  for (let k = 0; k < sets; k++) descs.push({ usage: 'color', image: colour }, { usage: 'normal', image: normal }, { usage: 'orm', image: data });
  const run = async (compress: boolean): Promise<{ ms: number; megabytes: number }> => {
    await device.done();
    const t0 = performance.now();
    const up = await device.upload(descs.map((d, i) => resolveTexture({ ...d, compress }, i)), 8192);
    await device.done();
    const ms = performance.now() - t0, megabytes = up.mem.textureBytes / 2 ** 20;
    releaseScope(up.mem);
    await device.done();
    return { ms: Math.round(ms * 10) / 10, megabytes: Math.round(megabytes * 10) / 10 };
  };
  await run(true); // compiles the pipelines and warms the driver's memory
  const runs = { plain: [] as { ms: number; megabytes: number }[], compressed: [] as { ms: number; megabytes: number }[] };
  for (let k = 0; k < 3; k++) { runs.plain.push(await run(false)); runs.compressed.push(await run(true)); }
  return { textures: descs.length, size, ...runs };
}

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const device = backend === 'webgpu' ? await startWebGpu(canvas) : startWebGl2(canvas);
  const t0 = performance.now();
  const pictures = await compare(device);
  await sides(device);
  // An engine cannot draw with a family its device does not sample.
  const drawn = device.samples ? await draw() : null;
  const sets = Number(params.get('time') ?? 0);
  const timed = sets > 0 ? await time(device, sets, Number(params.get('size') ?? 2048)) : null;
  await device.done();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const gpuError = device.errors();
  if (gpuError !== null) failures.push(gpuError);
  harness.stats = { ...device.describe, seconds: Math.round((performance.now() - t0) / 100) / 10, decoded: device.samples ? 'device' : 'packer', pictures, drawn, ...(timed === null ? {} : { timed }) };
  if (failures.length > 0) throw new Error(`${failures.length} checks failed: ${failures.slice(0, 12).join('; ')}`);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.message : String(e);
  console.error(e);
}).finally(() => {
  harness.ready = true;
  // The harness waits for frames to advance.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
