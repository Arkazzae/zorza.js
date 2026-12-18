// GPU check of a pack's block-compressed textures (plan-0.6.0 row "GPU-compressed textures in packs", 0.7.2 ASTC and
// ETC2/EAC) on a real device, one family at a time (family=bc|astc|etc2). The device starts with that family alone:
// WebGPU without the other families' features (GpuOptions.disableFeatures), WebGL 2 without their extensions, and the
// page fails at once, saying so, when the device does not sample the family. The family's pack is loaded by the pack
// reader as the device samples it (packLevel with the device's compression) and uploaded by the engine:
// texture-upload.ts on WebGPU; decodeTextures and createGlCompressedTexture (texture-blocks.ts) on WebGL 2, as
// gl/texture-upload.ts does. Every level is then read back texel by texel and compared with
// bench/gen/compressed-check.ts's expectations:
//   - bc: the example pack's masked leaf sheet (BC7 sRGB) and normal map (BC5), each level against the reference
//     decoder's (src/pack/bc-decode.ts): BC7 within 1/255, BC5 within 2/255 (a device interpolates BC5 with its own
//     weights);
//   - astc, etc2: textures of blocks built by hand from the specification (bench/gen/handmade-blocks.ts), every block
//     of every level a flat colour of its own, known by construction: within 1/255. ASTC in the 4 × 4, 8 × 8 and
//     12 × 10 footprints (sRGB and linear); ETC2 RGB8 (8-byte blocks), RGBA8 and EAC RG11 (16-byte);
//   - an image's levels (fallback=1) against the packer's source mips: the base level within 1/255, the mips the
//     engine generates within MIP_LIMIT;
//   - the resident bytes against PackLevel.textureBytes, and none left once the textures are released;
//   - a variant uploaded under a size limit (128 texels for bc, 16 for the hand-built packs): its chain starts at the
//     level that fits, whose texels are those of the full chain's level there.
// For astc and etc2 the device then judges our own decoders and encoders (judge.ts says how each value is compared;
// every level is read back through a 32-bit float target):
//   - every block of the decoders' test vectors in a texture of its format and footprint: each texel of a valid block
//     must be what the decoder gives. ETC2 RGB8 and RGBA8 in both colour spaces and EAC RG11; ASTC in every footprint,
//     sRGB and linear. The ASTC linear decode mode is found from the valid blocks and reported (stats.judged); an HDR
//     or illegal ASTC block must give magenta in sRGB, and in linear is reported, not held;
//   - the example pack's leaf sheet and normal map packed by our encoders (ASTC 4 × 4 and 8 × 8, ETC2 and EAC), loaded
//     by the pack reader and uploaded by the engine: every level must be what our decoder reads from the same blocks;
//     its distance from the source level is reported.
// GPU errors are read after the work is done and one more upload is drawn and read, since WebGPU reports them late.
// Run with
//   node tools/build.ts && node bench/gen/compressed-check.ts dist/examples/compressed-check
//   node tools/shot.ts --page examples/compressed-check/index.html --url-params "backend=webgpu&family=astc"
// backend=webgpu|webgl2; family=bc (default), astc or etc2; fallback=1 starts the device without any block family, so
// the reader loads the images. pack=<file>&expected=<file>&limit=<n> check another pack of the family against its own
// expectations, its variants within n/255 (a bench cross-check of a file another encoder wrote, whose decode is not
// known exactly). A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import { openPack, packLevel, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { createGl, type Gl } from '../../src/gpu/gl.ts';
import { acquireGl } from '../../src/gpu/gl-context.ts';
import { createGpu } from '../../src/gpu/gpu.ts';
import { createMipGenerator, type MipGenerator } from '../../src/gpu/mipmaps.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createGlCompressedTexture, glBlockKit } from '../../src/render/texture-blocks.ts';
import { createMemory, mipCount, releaseScope, type GpuMemory } from '../../src/gpu/resources.ts';
import { createGlTexture } from '../../src/gpu/resources-gl.ts';
import { resolveTexture, type ResolvedTexture } from '../../src/render/content-defaults.ts';
import { decodeTextures } from '../../src/render/texture-decode.ts';
import { isCompressed, isPixels, texelBytes } from '../../src/render/texture-sources.ts';
import { uploadTextures } from '../../src/render/texture-upload.ts';
import type { TextureBlockFormat } from '../../src/asset/pack-format.ts';
import type { TextureUsage } from '../../src/scene-contract/content-types.ts';
import { ASTC_LINEAR_MODES, astcLinearMisses, blockOutcome, judge, unitChannels, type AstcLinearMode, type DecodedUnit } from './judge.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const fallback = params.get('fallback') === '1';
type Family = 'bc' | 'astc' | 'etc2';
const FAMILIES: readonly Family[] = ['bc', 'astc', 'etc2'];
const family = (params.get('family') ?? 'bc') as Family;
const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend, family };
Object.assign(globalThis, { __zorza: harness });

/** What a device needs to sample each family: WebGPU's feature, WebGL 2's extensions. */
const FEATURE: Readonly<Record<Family, GPUFeatureName>> = { bc: 'texture-compression-bc', astc: 'texture-compression-astc', etc2: 'texture-compression-etc2' };
const EXTENSIONS: Readonly<Record<Family, readonly string[]>> = {
  bc: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'], astc: ['WEBGL_compressed_texture_astc'], etc2: ['WEBGL_compressed_texture_etc'],
};
/** The families the device starts without: every other one, and its own too with fallback=1. */
const LEFT_OUT = FAMILIES.filter((f) => f !== family || fallback);
/** The files bench/gen/compressed-check.ts writes for each family (CHECK_FILES). */
const FILES: Readonly<Record<Family, readonly [pack: string, expected: string]>> = {
  bc: ['foliage.bin', 'expected.bin'], astc: ['astc.bin', 'astc-expected.bin'], etc2: ['etc2.bin', 'etc2-expected.bin'],
};
/** Another pack and its expectations (pack=, expected=), and how far its variants may be from them (limit=). */
const files = params.get('pack') === null ? FILES[family] : [params.get('pack')!, params.get('expected') ?? ''] as const;
const limit = params.get('limit') === null ? null : Number(params.get('limit'));
/** How far a variant's texels may be from what its blocks decode to, by format: BC5 as above, the rest within 1. */
const decodedLimit = (format: string): number => limit ?? (format === 'bc5-rg-unorm' ? 2 : 1);

/**
 * How far a generated mip may be from the packer's: both filter 2 × 2 in linear light, and their rounding differs (at
 * most 3 measured on Apple M5, Metal, on both backends).
 */
const MIP_LIMIT = 4;
/** The size limit a variant is uploaded under once more: below every hand-built texture's level 0, at a level whose sides stay whole blocks. */
const TRUNCATED = family === 'bc' ? 128 : 16;

interface ExpectedLevel { width: number; height: number; decoded: [number, number]; source: [number, number] }
interface Expected { textures: { name: string; format: string; levels: ExpectedLevel[] }[] }

/** Level `level` of uploaded texture `texture` as RGBA8 rows, top row first; an sRGB texture stays sRGB-encoded. */
type Read = (texture: number, level: number, width: number, height: number) => Promise<Uint8Array>;
/** The same level as 32-bit float RGBA samples: an sRGB texture's colour in linear light. */
type ReadFloat = (texture: number, level: number, width: number, height: number) => Promise<Float32Array>;
interface Uploaded { readonly read: Read; readonly readFloat: ReadFloat; readonly mem: GpuMemory; release(): void }
interface Device {
  readonly compression: TextureCompression;
  /** What the device is: WebGPU's adapter, or the WebGL 2 context's renderer string. */
  readonly describe: Record<string, unknown>;
  upload(descs: readonly ResolvedTexture[], maxSize: number): Promise<Uploaded>;
  /** GPU or GL errors so far. */
  errors(): string | null;
  /** Waits for the GPU to finish what was submitted and for two frames, so that late errors have been reported. */
  settle(): Promise<void>;
}

/** The next animation frame. */
const frame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

const failures: string[] = [];
const check = (ok: boolean, message: string): void => {
  if (!ok) failures.push(message);
};

async function fetchBytes(file: string): Promise<Uint8Array> {
  const r = await fetch(file);
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status} (write it with node bench/gen/compressed-check.ts dist/examples/compressed-check)`);
  return new Uint8Array(await r.arrayBuffer());
}

function parseExpected(bytes: Uint8Array): { index: Expected; data: Uint8Array } {
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  const index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n))) as Expected;
  return { index, data: bytes.subarray(4 + n + ((4 - (n % 4)) % 4)) };
}

/** Largest and mean difference over the first `channels` channels of each texel (`got` is RGBA). */
function diff(got: Uint8Array, want: Uint8Array, stride: number, channels: number): { max: number; mean: number } {
  let max = 0, sum = 0;
  const texels = got.length / 4;
  for (let i = 0; i < texels; i++) {
    for (let c = 0; c < channels; c++) {
      const e = Math.abs(got[i * 4 + c] - want[i * stride + c]);
      if (e > max) max = e;
      sum += e;
    }
  }
  return { max, mean: Math.round((sum / (texels * channels)) * 1000) / 1000 };
}

const FULLSCREEN_WGSL = /* wgsl */ `
@group(0) @binding(0) var t: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return textureLoad(t, vec2i(p.xy), 0);
}`;

async function startWebGpu(canvas: HTMLCanvasElement): Promise<Device> {
  const gpu = await createGpu(canvas, { disableFeatures: LEFT_OUT.map((f) => FEATURE[f]), onError: (m) => console.error(m) });
  const device = gpu.device, mips: MipGenerator = await createMipGenerator(createPipelineCache(device));
  const module = device.createShaderModule({ code: FULLSCREEN_WGSL, label: 'level read' });
  const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  const pipeline = (format: GPUTextureFormat): GPURenderPipeline => {
    let p = pipelines.get(format);
    if (p === undefined) {
      p = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] } });
      pipelines.set(format, p);
    }
    return p;
  };
  const info = gpu.adapter.info;
  return {
    compression: { bc: gpu.caps.bc, astc: gpu.caps.astc, etc2: gpu.caps.etc2 },
    describe: { vendor: info.vendor, architecture: info.architecture, description: info.description, fallback: info.isFallbackAdapter ?? false },
    errors: () => (gpu.errorCount > 0 ? gpu.lastError : null),
    async settle() {
      await device.queue.onSubmittedWorkDone();
      await frame();
      await frame();
    },
    async upload(descs, maxSize) {
      const mem = createMemory();
      const textures = await uploadTextures(device, mem, mips, descs, maxSize);
      // Level `level` of texture `i` drawn into a target of `format` (`texel` bytes a texel), its rows packed.
      const readAs = async (i: number, level: number, width: number, height: number, format: GPUTextureFormat, texel: number): Promise<Uint8Array> => {
        const p = pipeline(format);
        const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        const group = device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: textures[i].createView({ baseMipLevel: level, mipLevelCount: 1 }) }] });
        const row = Math.ceil((width * texel) / 256) * 256;
        const buffer = device.createBuffer({ size: row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
        pass.setPipeline(p);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: row }, [width, height]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(buffer.getMappedRange()), out = new Uint8Array(width * height * texel);
        for (let y = 0; y < height; y++) out.set(mapped.subarray(y * row, y * row + width * texel), y * width * texel);
        buffer.unmap();
        buffer.destroy();
        target.destroy();
        return out;
      };
      const read: Read = (i, level, width, height) => readAs(i, level, width, height, descs[i].colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm', 4);
      const readFloat: ReadFloat = async (i, level, width, height) => new Float32Array((await readAs(i, level, width, height, 'rgba32float', 16)).buffer);
      return { read, readFloat, mem, release: () => releaseScope(mem) };
    },
  };
}

const VS_GLSL = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const FS_GLSL = `#version 300 es
precision highp float;
uniform highp sampler2D t;
uniform int level;
out vec4 color;
void main() { color = texelFetch(t, ivec2(gl_FragCoord.xy), level); }`;

function startWebGl2(canvas: HTMLCanvasElement): Device {
  const context = acquireGl(canvas, { antialias: false, alpha: false }) ?? fail('no WebGL 2 context');
  const record: Gl = createGl(canvas, context, {
    disableExtensions: LEFT_OUT.flatMap((f) => EXTENSIONS[f]),
    onError: (m) => console.error(m),
  });
  const gl = record.gl, caps = record.caps;
  // Float targets for reading samples back unrounded.
  const floatTargets = gl.getExtension('EXT_color_buffer_float') !== null;
  const shader = (type: GLenum, source: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail(`shader: ${gl.getShaderInfoLog(s)}`);
    return s;
  };
  const program = gl.createProgram()!;
  gl.attachShader(program, shader(gl.VERTEX_SHADER, VS_GLSL));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FS_GLSL));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) fail(`program: ${gl.getProgramInfoLog(program)}`);
  const vao = gl.createVertexArray();
  let glError: string | null = null;
  const errors = (): string | null => {
    const e = gl.getError();
    if (e !== gl.NO_ERROR && glError === null) glError = `GL error 0x${e.toString(16)}`;
    return glError ?? (record.errorCount > 0 ? record.lastError : null);
  };
  return {
    // As the WebGL 2 renderer reports it (engine.caps): BC7 and BC5 both for bc.
    compression: { bc: caps.bptc && caps.rgtc, astc: caps.astc, etc2: caps.etc2 },
    describe: { vendor: caps.vendor, renderer: caps.renderer, software: caps.isSoftware },
    errors,
    async settle() {
      gl.finish();
      await frame();
      await frame();
    },
    async upload(descs, maxSize) {
      const mem = createMemory();
      const { sources, formats, samples } = await decodeTextures(descs, maxSize, caps.maxTextureSize, glBlockKit(caps));
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      const textures = descs.map((t, i) => {
        const source = sources[i], format = formats[i];
        if (isCompressed(source)) return createGlCompressedTexture(record, mem, t.name, source, samples[i]);
        // An image, as gl/scene.ts uploads it: its base level, then the mips the driver generates.
        const [internal, upload, bytes] = format === 'rg8unorm' ? [gl.RG8, gl.RG, 2] : format === 'rgba8unorm-srgb' ? [gl.SRGB8_ALPHA8, gl.RGBA, 4] : [gl.RGBA8, gl.RGBA, 4];
        const levels = t.mipmaps === false ? 1 : mipCount(source.width, source.height);
        const texture = createGlTexture(record, mem, { label: t.name, width: source.width, height: source.height, internalFormat: internal, bytesPerTexel: bytes, levels });
        if (isPixels(source)) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, source.width, source.height, upload, gl.UNSIGNED_BYTE, texelBytes(source, format));
        else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, upload, gl.UNSIGNED_BYTE, source);
        if (levels > 1) gl.generateMipmap(gl.TEXTURE_2D);
        return texture;
      });
      for (const s of sources) if (!isPixels(s) && !isCompressed(s)) s.close();
      // Level `level` of texture `i` drawn into a target of `internal` format, then read as `type`.
      const readAs = <T extends Uint8Array | Float32Array>(i: number, level: number, width: number, height: number, internal: GLenum, type: GLenum, out: T): T => {
        const target = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, target);
        gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height);
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
        gl.viewport(0, 0, width, height);
        gl.disable(gl.BLEND);
        gl.useProgram(program);
        gl.bindVertexArray(vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindSampler(0, null);
        gl.bindTexture(gl.TEXTURE_2D, textures[i].handle);
        gl.uniform1i(gl.getUniformLocation(program, 't'), 0);
        gl.uniform1i(gl.getUniformLocation(program, 'level'), level);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // Framebuffer row y is texel row y (gl_FragCoord from the bottom, texel rows from the first uploaded): the
        // rows come back in the texture's order, top row first.
        gl.readPixels(0, 0, width, height, gl.RGBA, type, out);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fb);
        gl.deleteTexture(target);
        return out;
      };
      const read: Read = async (i, level, width, height) =>
        readAs(i, level, width, height, descs[i].colorSpace === 'srgb' ? gl.SRGB8_ALPHA8 : gl.RGBA8, gl.UNSIGNED_BYTE, new Uint8Array(width * height * 4));
      const readFloat: ReadFloat = async (i, level, width, height) => {
        if (!floatTargets) fail('webgl2: EXT_color_buffer_float is missing, so samples cannot be read back unrounded');
        return readAs(i, level, width, height, gl.RGBA32F, gl.FLOAT, new Float32Array(width * height * 4));
      };
      return { read, readFloat, mem, release: () => releaseScope(mem) };
    },
  };
}

function fail(message: string): never {
  throw new Error(message);
}

/** The decoders' vectors and our encoders' packs the device judges, by family (bench/gen/compressed-check.ts JUDGE_FILES). */
const JUDGE: Readonly<Record<'astc' | 'etc2', { vectors: string; encoded: readonly { label: string; pack: string; expected: string }[] }>> = {
  astc: {
    vectors: 'astc-vectors.bin',
    encoded: [
      { label: 'astc 4x4', pack: 'astc-encoded-4x4.bin', expected: 'astc-encoded-4x4-expected.bin' },
      { label: 'astc 8x8', pack: 'astc-encoded-8x8.bin', expected: 'astc-encoded-8x8-expected.bin' },
    ],
  },
  etc2: { vectors: 'etc2-vectors.bin', encoded: [{ label: 'etc2', pack: 'etc2-encoded.bin', expected: 'etc2-encoded-expected.bin' }] },
};

/** One format's vectors in a row of blocks (bench/gen/compressed-check.ts VectorTexture). */
interface VectorTexture {
  name: string;
  format: TextureBlockFormat;
  unit: DecodedUnit;
  usage: TextureUsage;
  width: number;
  height: number;
  blocks: [number, number];
  decoded: [number, number];
  vectors: { name: string; kind: 'ldr' | 'hdr' | 'illegal'; x: number }[];
}
/** A texture our encoder made, each level as our decoder reads it (bench/gen/compressed-check.ts EncodedIndex). */
interface EncodedTexture { name: string; format: TextureBlockFormat; unit: DecodedUnit; levels: ExpectedLevel[] }

/** A range of the data as its unit's values: bytes, or 16-bit words (the ranges start at multiples of 4). */
function valuesOf(data: Uint8Array, range: readonly [number, number], unit: DecodedUnit): Uint8Array | Uint16Array {
  return unit === 'rg11' || unit === 'unorm16' ? new Uint16Array(data.buffer, data.byteOffset + range[0], range[1] / 2) : data.subarray(range[0], range[0] + range[1]);
}

/**
 * Every vector block uploaded in a texture of its format and read back: valid blocks must be what the decoder gives,
 * HDR and illegal ASTC blocks magenta in sRGB. Returns the ASTC linear decode mode the valid linear blocks show (null
 * without any) and a report per texture.
 */
async function judgeVectors(device: Device, file: Uint8Array): Promise<{ mode: AstcLinearMode | null; modes: Record<string, number>; report: Record<string, unknown>[] }> {
  const { index, data } = parseExpected(file) as unknown as { index: { textures: VectorTexture[] }; data: Uint8Array };
  const descs = index.textures.map((t, i) => resolveTexture({
    name: t.name, usage: t.usage, mipmaps: false,
    compressed: { format: t.format, width: t.width, height: t.height, levels: [data.subarray(t.blocks[0], t.blocks[0] + t.blocks[1])] },
  }, i));
  const up = await device.upload(descs, 4096);
  const got: Float32Array[] = [];
  for (let i = 0; i < descs.length; i++) got.push(await up.readFloat(i, 0, index.textures[i].width, index.textures[i].height));
  up.release();
  // A vector's block: the columns from its x, one footprint wide.
  const blockWidth = (t: VectorTexture): number => t.width / t.vectors.length;
  const inBlock = (t: VectorTexture, x0: number) => (texel: number): boolean => texel % t.width >= x0 && texel % t.width < x0 + blockWidth(t);
  // The ASTC linear decode mode: the one that accounts for every value of every valid block.
  const misses = ASTC_LINEAR_MODES.map(() => 0);
  let linearValues = 0;
  index.textures.forEach((t, i) => {
    if (t.unit !== 'unorm16') return;
    for (const v of t.vectors.filter((v) => v.kind === 'ldr')) {
      astcLinearMisses(got[i], valuesOf(data, t.decoded, t.unit) as Uint16Array, t.width * t.height, inBlock(t, v.x)).forEach((m, k) => { misses[k] += m; });
      linearValues += blockWidth(t) * t.height * 4;
    }
  });
  let mode: AstcLinearMode | null = null;
  if (linearValues > 0) {
    const k = misses.indexOf(Math.min(...misses));
    mode = ASTC_LINEAR_MODES[k];
    check(misses[k] === 0, `${backend}: no ASTC linear decode mode accounts for every valid block's values (misses of ${ASTC_LINEAR_MODES.map((m, j) => `${m} ${misses[j]}`).join(', ')} of ${linearValues})`);
  }
  const report = index.textures.map((t, i) => {
    const want = valuesOf(data, t.decoded, t.unit), bw = blockWidth(t);
    let values = 0, differing = 0, worst = 0;
    const others: Record<string, string> = {};
    for (const v of t.vectors) {
      const j = judge(t.unit, got[i], want, t.width * t.height, mode ?? 'float16', inBlock(t, v.x));
      // A valid block, and any block in sRGB, where the specification fixes the error colour (magenta), as the decoder gives it.
      if (v.kind === 'ldr' || t.unit === 'srgb8') {
        values += j.values;
        differing += j.differing;
        worst = Math.max(worst, j.worst);
        check(j.differing === 0, `${t.format} '${v.name}': ${j.differing} of ${j.values} values differ from the decoder's (worst ${j.worst}); texel ${j.first?.texel}: device ${JSON.stringify(j.first?.device)}, decoder ${JSON.stringify(j.first?.decoder)}`);
      }
      if (v.kind !== 'ldr') {
        // What the device made of an HDR or illegal block: reported (in linear a device may run in HDR mode, or give NaNs).
        const texels: number[] = [];
        for (let y = 0; y < t.height; y++) for (let x = v.x; x < v.x + bw; x++) texels.push(y * t.width + x);
        const outcome = blockOutcome(got[i], texels, j.differing === 0);
        others[v.name] = outcome === 'other' ? `other: first texel ${JSON.stringify(Array.from(got[i].subarray(texels[0] * 4, texels[0] * 4 + 4)))}` : outcome;
      }
    }
    return { format: t.format, unit: t.unit, blocks: t.vectors.length, valid: t.vectors.filter((v) => v.kind === 'ldr').length, values, differing, worst, ...(Object.keys(others).length > 0 ? { others } : {}) };
  });
  // How many of the valid blocks' linear values each mode misses, of how many.
  const modes: Record<string, number> = linearValues === 0 ? {} : { values: linearValues, ...Object.fromEntries(ASTC_LINEAR_MODES.map((m, k) => [m, misses[k]])) };
  return { mode, modes, report };
}

/**
 * A pack of the example pack's textures made by our encoder, loaded as the device samples it and uploaded by the
 * engine: every level must be what our decoder reads from the same blocks (in ASTC linear `mode`).
 */
async function judgeEncoded(device: Device, label: string, packBytes: Uint8Array, file: Uint8Array, mode: AstcLinearMode): Promise<Record<string, unknown>[]> {
  const { index, data } = parseExpected(file) as unknown as { index: { textures: EncodedTexture[] }; data: Uint8Array };
  const pack = await openPack(packBytes);
  const level = await packLevel(pack, pack.toc.models.map((m) => ({ model: m.name, position: [0, 0, 0] })), { compression: device.compression });
  const descs = level.textures.map((t, i) => resolveTexture(t, i));
  const up = await device.upload(descs, 4096);
  const report: Record<string, unknown>[] = [];
  for (let i = 0; i < descs.length; i++) {
    const t = descs[i], want = index.textures.find((e) => e.name === t.name) ?? fail(`${label}: no expectations for ${t.name}`);
    check(t.compressed?.format === want.format, `${label} ${t.name}: loaded as ${t.compressed?.format ?? t.mime}, not ${want.format}`);
    const normal = t.usage === 'normal', levels: Record<string, number | string>[] = [];
    for (let l = 0; l < want.levels.length; l++) {
      const e = want.levels[l], got = await up.readFloat(i, l, e.width, e.height);
      const j = judge(want.unit, got, valuesOf(data, e.decoded, want.unit), e.width * e.height, mode);
      check(j.differing === 0, `${label} ${t.name} level ${l}: ${j.differing} of ${j.values} values differ from the decoder's (worst ${j.worst}); texel ${j.first?.texel}: device ${JSON.stringify(j.first?.device)}, decoder ${JSON.stringify(j.first?.decoder)}`);
      // How far the encoder's level is from its source, in bytes (reported, not held).
      const source = data.subarray(e.source[0], e.source[0] + e.source[1]), bytes = new Uint8Array(e.width * e.height * 4);
      const srgb = want.unit === 'srgb8';
      for (let k = 0; k < bytes.length; k++) {
        const v = got[k], c = k % 4;
        bytes[k] = Math.round(255 * (srgb && c < 3 ? (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) : v));
      }
      const fromSource = diff(bytes, source, 4, normal ? 2 : unitChannels(want.unit));
      levels.push({ size: `${e.width}x${e.height}`, differing: j.differing, worst: j.worst, sourceMax: fromSource.max, sourceMean: fromSource.mean });
    }
    report.push({ pack: label, name: t.name, format: want.format, levels });
  }
  up.release();
  return report;
}

async function main(): Promise<void> {
  if (!FAMILIES.includes(family)) fail(`family=${family} is not one of ${FAMILIES.join(', ')}`);
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const [packBytes, expectedBytes] = await Promise.all(files.map(fetchBytes));
  const { index, data } = parseExpected(expectedBytes);
  const at = (range: [number, number]): Uint8Array => data.subarray(range[0], range[0] + range[1]);
  const device = backend === 'webgl2' ? startWebGl2(canvas) : await startWebGpu(canvas);
  const needs = backend === 'webgpu' ? FEATURE[family] : EXTENSIONS[family].join(' and ');
  if (!fallback && device.compression[family] !== true) {
    fail(`${backend}: this device does not sample ${family} textures (it lacks ${needs}); run family=${family} on a device that has it, or with fallback=1`);
  }
  // The other families are off, so every texture loads this family's variant or its image.
  for (const f of LEFT_OUT) check(device.compression[f] !== true, `${backend}: ${f} is still on after starting without it`);

  const pack = await openPack(packBytes);
  const level = await packLevel(pack, pack.toc.models.map((m) => ({ model: m.name, position: [0, 0, 0] })), { compression: device.compression });
  const descs = level.textures.map((t, i) => resolveTexture(t, i));
  const loadedAs = descs.map((t) => t.compressed?.format ?? t.mime ?? 'pixels');
  const textures: Record<string, unknown>[] = [];
  const full = await device.upload(descs, 4096);
  check(full.mem.textureBytes === level.textureBytes.reduce((n, b) => n + b, 0),
    `resident ${full.mem.textureBytes} B, PackLevel.textureBytes ${level.textureBytes.join(' + ')} B`);
  for (let i = 0; i < descs.length; i++) {
    const t = descs[i], want = index.textures.find((e) => e.name === t.name) ?? fail(`no expectations for ${t.name}`);
    check(loadedAs[i] === (fallback ? 'image/png' : want.format), `${t.name}: loaded as ${loadedAs[i]}`);
    const normal = t.usage === 'normal', levels: Record<string, number | string>[] = [];
    for (let l = 0; l < want.levels.length; l++) {
      const e = want.levels[l], got = await full.read(i, l, e.width, e.height);
      const source = diff(got, at(e.source), 4, normal ? 2 : 4);
      const entry: Record<string, number | string> = { size: `${e.width}x${e.height}`, sourceMax: source.max, sourceMean: source.mean };
      if (!fallback) {
        const decoded = diff(got, at(e.decoded), normal ? 2 : 4, normal ? 2 : 4);
        entry.decodedMax = decoded.max;
        check(decoded.max <= decodedLimit(want.format), `${t.name} level ${l}: ${decoded.max} from what its blocks decode to`);
      } else {
        check(source.max <= (l === 0 ? 1 : MIP_LIMIT), `${t.name} level ${l}: ${source.max} from the source mip`);
      }
      levels.push(entry);
    }
    textures.push({ name: t.name, usage: t.usage, loadedAs: loadedAs[i], bytes: level.textureBytes[i], levels });
  }
  full.release();
  check(full.mem.textureBytes === 0, `${full.mem.textureBytes} B left after the release`);

  // Under the size limit a variant's chain starts at the level that fits.
  const truncated: Record<string, unknown>[] = [];
  if (!fallback) {
    const small = await device.upload(descs, TRUNCATED);
    for (let i = 0; i < descs.length; i++) {
      const t = descs[i], want = index.textures.find((e) => e.name === t.name)!, normal = t.usage === 'normal';
      const skip = want.levels.findIndex((e) => e.width <= TRUNCATED && e.height <= TRUNCATED);
      let max = 0;
      for (let l = skip; l < want.levels.length; l++) {
        const e = want.levels[l], got = await small.read(i, l - skip, e.width, e.height);
        max = Math.max(max, diff(got, at(e.decoded), normal ? 2 : 4, normal ? 2 : 4).max);
      }
      check(max <= decodedLimit(want.format), `${t.name} under ${TRUNCATED} texels: ${max} from what its blocks decode to`);
      truncated.push({ name: t.name, firstLevel: skip, levels: want.levels.length - skip, decodedMax: max });
    }
    small.release();
  }

  // The device judges our decoders (their vectors) and encoders (the example pack's textures).
  let judged: Record<string, unknown> | null = null;
  if (!fallback && params.get('pack') === null && family !== 'bc') {
    const files = JUDGE[family];
    const vectors = await judgeVectors(device, await fetchBytes(files.vectors));
    const encoded: Record<string, unknown>[] = [];
    for (const e of files.encoded) {
      const [p, x] = await Promise.all([fetchBytes(e.pack), fetchBytes(e.expected)]);
      encoded.push(...await judgeEncoded(device, e.label, p, x, vectors.mode ?? 'float16'));
    }
    judged = { astcLinearMode: vectors.mode, astcLinearMisses: vectors.modes, vectors: vectors.report, encoded };
  }

  // Errors are read once the GPU is done, after one more upload is drawn and read back: WebGPU reports them late.
  await device.settle();
  const again = await device.upload(descs, 4096);
  const first = index.textures.find((e) => e.name === descs[0].name)!.levels[0];
  await again.read(0, 0, first.width, first.height);
  await device.settle();
  again.release();
  const errors = device.errors();
  check(errors === null, `${backend}: ${errors}`);
  check(device.describe.software !== true && device.describe.fallback !== true, `${backend}: a software device (${JSON.stringify(device.describe)})`);
  harness.stats = {
    backend, family, device: device.describe, fallback, compression: device.compression, textures, truncated, ...(judged === null ? {} : { judged }),
    checks: failures.length === 0 ? 'pass' : failures,
  };
  if (failures.length > 0) harness.error = failures.join('; ');
  harness.ready = true;
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  harness.ready = true;
}).finally(() => {
  // The harness waits for frames to advance.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
