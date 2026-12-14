// GPU check of a pack's block-compressed textures (plan-0.6.0 row "GPU-compressed textures in packs", 0.7.2 ASTC and
// ETC2/EAC) on a real device, one family at a time (family=bc|astc|etc2). The device starts with that family alone:
// WebGPU without the other families' features (GpuOptions.disableFeatures), WebGL 2 without their extensions, and the
// page fails at once, saying so, when the device does not sample the family. The family's pack is loaded by the pack
// reader as the device samples it (packLevel with the device's compression) and uploaded by the engine:
// texture-upload.ts on WebGPU; decodeTextures and createGlCompressedTexture (block-textures-gl.ts) on WebGL 2, as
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
// GPU errors are read after the work is done and one more upload is drawn and read, since WebGPU reports them late.
// Run with
//   node tools/build.ts && node bench/gen/compressed-check.ts dist/examples/compressed-check
//   node tools/shot.ts --page examples/compressed-check/index.html --url-params "backend=webgpu&family=astc"
// backend=webgpu|webgl2; family=bc (default), astc or etc2; fallback=1 starts the device without any block family, so
// the reader loads the images. pack=<file>&expected=<file>&limit=<n> check another pack of the family against its own
// expectations, its variants within n/255 (a bench cross-check of a file another encoder wrote, whose decode is not
// known exactly). A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import { openPack, packLevel, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { acquireGl, createGl, type Gl } from '../../src/gpu/gl.ts';
import { createGpu } from '../../src/gpu/gpu.ts';
import { createMipGenerator, type MipGenerator } from '../../src/gpu/mipmaps.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createGlCompressedTexture, glBlockSupport } from '../../src/gpu/block-textures-gl.ts';
import { createGlTexture, createMemory, mipCount, releaseScope, type GpuMemory } from '../../src/gpu/resources.ts';
import { resolveTexture, type ResolvedTexture } from '../../src/render/content-defaults.ts';
import { decodeTextures } from '../../src/render/texture-decode.ts';
import { isCompressed, isPixels, texelBytes } from '../../src/render/texture-sources.ts';
import { uploadTextures } from '../../src/render/texture-upload.ts';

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
interface Uploaded { readonly read: Read; readonly mem: GpuMemory; release(): void }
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
      const read: Read = async (i, level, width, height) => {
        const format: GPUTextureFormat = descs[i].colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
        const p = pipeline(format);
        const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        const group = device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: textures[i].createView({ baseMipLevel: level, mipLevelCount: 1 }) }] });
        const row = Math.ceil((width * 4) / 256) * 256;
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
        const mapped = new Uint8Array(buffer.getMappedRange()), out = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) out.set(mapped.subarray(y * row, y * row + width * 4), y * width * 4);
        buffer.unmap();
        buffer.destroy();
        target.destroy();
        return out;
      };
      return { read, mem, release: () => releaseScope(mem) };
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
      const { sources, formats, samples } = await decodeTextures(descs, maxSize, caps.maxTextureSize, glBlockSupport(caps));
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
      const read: Read = async (i, level, width, height) => {
        const target = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, target);
        gl.texStorage2D(gl.TEXTURE_2D, 1, descs[i].colorSpace === 'srgb' ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height);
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
        const out = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fb);
        gl.deleteTexture(target);
        return out;
      };
      return { read, mem, release: () => releaseScope(mem) };
    },
  };
}

function fail(message: string): never {
  throw new Error(message);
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
  harness.stats = { backend, family, device: device.describe, fallback, compression: device.compression, textures, truncated, checks: failures.length === 0 ? 'pass' : failures };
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
