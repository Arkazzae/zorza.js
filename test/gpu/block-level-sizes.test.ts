// Level sizes of every block format, over a grid of texture sizes, against formulas written here from the
// specifications (WebGPU "Packed formats" and "Validating linear texture data" / "Validating texture copy range";
// WEBGL_compressed_texture_astc, WEBGL_compressed_texture_etc, EXT_texture_compression_bptc / _rgtc constant values;
// vk.xml numbers for KTX2), not from the engine's table: what the uploader expects per level, what WebGPU's
// writeTexture receives (bytes per row, rows per image, the copy extent), what WebGL 2's texStorage2D and
// compressedTexSubImage2D receive, and what the KTX2 reader and the pack TOC validator expect per level.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BLOCK_FORMATS, BLOCK_FORMAT_INFO, blockLevelBytes, checkCompressedLevels, fitCompressedLevels,
} from '../../src/gpu/block-formats.ts';
import { createCompressedTexture } from '../../src/gpu/block-textures-webgpu.ts';
import { createGlCompressedTexture } from '../../src/gpu/block-textures-gl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { textureLevelBytes as tocLevelBytes, textureVariantFormat } from '../../src/asset/pack-format.ts';
import { readKtx2 } from '../../src/pack/ktx2.ts';
import type { BlockFormat, CompressedLevels } from '../../src/gpu/texture-levels.ts';

const g = globalThis as Record<string, unknown>;
g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

// ---- The specifications, written out here ----

interface SpecRow {
  readonly bw: number; readonly bh: number; readonly bytes: number; readonly feature: string; readonly srgb: boolean;
  readonly channels: number; readonly glExtension: string; readonly glName: string; readonly glValue: number; readonly vk: number;
}
const ASTC = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];
const SPEC: Record<string, SpecRow> = {
  'bc7-rgba-unorm': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-bc', srgb: false, channels: 4, glExtension: 'EXT_texture_compression_bptc', glName: 'COMPRESSED_RGBA_BPTC_UNORM_EXT', glValue: 0x8e8c, vk: 145 },
  'bc7-rgba-unorm-srgb': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-bc', srgb: true, channels: 4, glExtension: 'EXT_texture_compression_bptc', glName: 'COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT', glValue: 0x8e8d, vk: 146 },
  'bc5-rg-unorm': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-bc', srgb: false, channels: 2, glExtension: 'EXT_texture_compression_rgtc', glName: 'COMPRESSED_RED_GREEN_RGTC2_EXT', glValue: 0x8dbd, vk: 141 },
  'etc2-rgb8unorm': { bw: 4, bh: 4, bytes: 8, feature: 'texture-compression-etc2', srgb: false, channels: 3, glExtension: 'WEBGL_compressed_texture_etc', glName: 'COMPRESSED_RGB8_ETC2', glValue: 0x9274, vk: 147 },
  'etc2-rgb8unorm-srgb': { bw: 4, bh: 4, bytes: 8, feature: 'texture-compression-etc2', srgb: true, channels: 3, glExtension: 'WEBGL_compressed_texture_etc', glName: 'COMPRESSED_SRGB8_ETC2', glValue: 0x9275, vk: 148 },
  'etc2-rgba8unorm': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-etc2', srgb: false, channels: 4, glExtension: 'WEBGL_compressed_texture_etc', glName: 'COMPRESSED_RGBA8_ETC2_EAC', glValue: 0x9278, vk: 151 },
  'etc2-rgba8unorm-srgb': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-etc2', srgb: true, channels: 4, glExtension: 'WEBGL_compressed_texture_etc', glName: 'COMPRESSED_SRGB8_ALPHA8_ETC2_EAC', glValue: 0x9279, vk: 152 },
  'eac-rg11unorm': { bw: 4, bh: 4, bytes: 16, feature: 'texture-compression-etc2', srgb: false, channels: 2, glExtension: 'WEBGL_compressed_texture_etc', glName: 'COMPRESSED_RG11_EAC', glValue: 0x9272, vk: 155 },
};
ASTC.forEach((fp, i) => {
  const [bw, bh] = fp.split('x').map(Number);
  SPEC[`astc-${fp}-unorm`] = { bw, bh, bytes: 16, feature: 'texture-compression-astc', srgb: false, channels: 4, glExtension: 'WEBGL_compressed_texture_astc', glName: `COMPRESSED_RGBA_ASTC_${fp}_KHR`, glValue: 0x93b0 + i, vk: 157 + 2 * i };
  SPEC[`astc-${fp}-unorm-srgb`] = { bw, bh, bytes: 16, feature: 'texture-compression-astc', srgb: true, channels: 4, glExtension: 'WEBGL_compressed_texture_astc', glName: `COMPRESSED_SRGB8_ALPHA8_ASTC_${fp}_KHR`, glValue: 0x93d0 + i, vk: 158 + 2 * i };
});
/** Every name each WebGL extension defines, with its value (the extension texts). */
const GL_EXTENSION_ENUMS: Record<string, Record<string, number>> = {
  EXT_texture_compression_bptc: { COMPRESSED_RGBA_BPTC_UNORM_EXT: 0x8e8c, COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT: 0x8e8d, COMPRESSED_RGB_BPTC_SIGNED_FLOAT_EXT: 0x8e8e, COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT: 0x8e8f },
  EXT_texture_compression_rgtc: { COMPRESSED_RED_RGTC1_EXT: 0x8dbb, COMPRESSED_SIGNED_RED_RGTC1_EXT: 0x8dbc, COMPRESSED_RED_GREEN_RGTC2_EXT: 0x8dbd, COMPRESSED_SIGNED_RED_GREEN_RGTC2_EXT: 0x8dbe },
  WEBGL_compressed_texture_etc: {
    COMPRESSED_R11_EAC: 0x9270, COMPRESSED_SIGNED_R11_EAC: 0x9271, COMPRESSED_RG11_EAC: 0x9272, COMPRESSED_SIGNED_RG11_EAC: 0x9273,
    COMPRESSED_RGB8_ETC2: 0x9274, COMPRESSED_SRGB8_ETC2: 0x9275, COMPRESSED_RGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9276,
    COMPRESSED_SRGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9277, COMPRESSED_RGBA8_ETC2_EAC: 0x9278, COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: 0x9279,
  },
  WEBGL_compressed_texture_astc: Object.fromEntries(ASTC.flatMap((fp, i) => [[`COMPRESSED_RGBA_ASTC_${fp}_KHR`, 0x93b0 + i], [`COMPRESSED_SRGB8_ALPHA8_ASTC_${fp}_KHR`, 0x93d0 + i]])),
};
const BY_GL_VALUE = new Map(Object.values(SPEC).map((r) => [r.glValue, r]));

/** Level k of a w × h texture (mipmap size rule: floor, at least 1). */
const levelSize = (w: number, h: number, k: number): [number, number] => [Math.max(1, Math.floor(w / 2 ** k)), Math.max(1, Math.floor(h / 2 ** k))];
const levelBytes = (row: SpecRow, w: number, h: number): number => Math.ceil(w / row.bw) * Math.ceil(h / row.bh) * row.bytes;
const maxLevels = (w: number, h: number): number => Math.floor(Math.log2(Math.max(w, h))) + 1;

/** The sizes of the grid: whole blocks of the format in level 0, from one block to non-square and non-power-of-two counts. */
function grid(row: SpecRow): [number, number][] {
  const counts = [1, 2, 3, 5, 7, 8, 13, 16, 37, 64];
  const out: [number, number][] = [];
  for (const a of counts) for (const b of counts) out.push([a * row.bw, b * row.bh]);
  return out;
}

function chainOf(format: BlockFormat, w: number, h: number, count = maxLevels(w, h)): CompressedLevels {
  const row = SPEC[format];
  return { format, width: w, height: h, levels: Array.from({ length: count }, (_, k) => new Uint8Array(levelBytes(row, ...levelSize(w, h, k)))) };
}

// ---- A validating WebGPU device and WebGL 2 context ----

/** WebGPU's checks of createTexture and writeTexture for a block-compressed format, from the specification. */
function validatingDevice(features: readonly string[]): { device: GPUDevice; errors: string[] } {
  const errors: string[] = [];
  const device = {
    features: new Set(features),
    createTexture(d: GPUTextureDescriptor) {
      const row = SPEC[d.format];
      const [w, h] = d.size as number[];
      if (!row) errors.push(`createTexture: ${d.format} is no format of this test`);
      else {
        if (!features.includes(row.feature)) errors.push(`createTexture: ${d.format} needs ${row.feature}`);
        if (w % row.bw !== 0 || h % row.bh !== 0) errors.push(`createTexture: ${w} × ${h} is not whole ${row.bw} × ${row.bh} blocks`);
        if ((d.mipLevelCount ?? 1) > maxLevels(w, h)) errors.push(`createTexture: ${d.mipLevelCount} levels for ${w} × ${h}`);
        if ((d.usage & 16) !== 0) errors.push('createTexture: a compressed format cannot be RENDER_ATTACHMENT');
      }
      return { format: d.format, width: w, height: h, mipLevelCount: d.mipLevelCount ?? 1, destroy() {} };
    },
    queue: {
      writeTexture(dst: { texture: { format: string; width: number; height: number; mipLevelCount: number }; mipLevel?: number; origin?: unknown },
        data: Uint8Array, layout: GPUTexelCopyBufferLayout, size: number[]) {
        const t = dst.texture, row = SPEC[t.format], k = dst.mipLevel ?? 0;
        if (k >= t.mipLevelCount) { errors.push(`writeTexture: level ${k} of ${t.mipLevelCount}`); return; }
        const [lw, lh] = levelSize(t.width, t.height, k);
        // The physical miplevel-specific texture extent: the logical size rounded up to whole blocks.
        const pw = Math.ceil(lw / row.bw) * row.bw, ph = Math.ceil(lh / row.bh) * row.bh;
        const [cw, ch] = size;
        if (cw % row.bw !== 0 || ch % row.bh !== 0) errors.push(`writeTexture level ${k}: copy ${cw} × ${ch} is not whole blocks`);
        if (cw > pw || ch > ph) errors.push(`writeTexture level ${k}: copy ${cw} × ${ch} past the physical ${pw} × ${ph}`);
        if (cw !== pw || ch !== ph) errors.push(`writeTexture level ${k}: copy ${cw} × ${ch} does not cover the level (${pw} × ${ph})`);
        const across = cw / row.bw, down = ch / row.bh, lastRow = across * row.bytes;
        if (down > 1 && layout.bytesPerRow === undefined) errors.push(`writeTexture level ${k}: no bytesPerRow`);
        const bpr = layout.bytesPerRow ?? lastRow;
        if (bpr < lastRow) errors.push(`writeTexture level ${k}: bytesPerRow ${bpr} < ${lastRow}`);
        if (layout.rowsPerImage !== undefined && layout.rowsPerImage < down) errors.push(`writeTexture level ${k}: rowsPerImage ${layout.rowsPerImage} < ${down}`);
        const required = bpr * (down - 1) + lastRow;
        if ((layout.offset ?? 0) + required > data.byteLength) errors.push(`writeTexture level ${k}: needs ${required} bytes, given ${data.byteLength}`);
        if (data.byteLength !== levelBytes(row, lw, lh)) errors.push(`writeTexture level ${k}: data ${data.byteLength} is not the level's ${levelBytes(row, lw, lh)}`);
      },
    },
  } as unknown as GPUDevice;
  return { device, errors };
}

/** WebGL 2 with the given extensions, whose objects answer the names their texts define, by value; sizes checked. */
function validatingGl(extensions: readonly string[]): { gl: WebGL2RenderingContext; errors: string[]; calls: unknown[][] } {
  const errors: string[] = [], calls: unknown[][] = [];
  let storage: { value: number; w: number; h: number; levels: number } | null = null;
  const gl = {
    TEXTURE_2D: 0x0de1,
    getExtension: (name: string) => (extensions.includes(name) ? { ...GL_EXTENSION_ENUMS[name] } : null),
    createTexture: () => ({}),
    bindTexture: () => {},
    deleteTexture: () => {},
    texStorage2D(_target: number, levels: number, value: number, w: number, h: number) {
      calls.push(['texStorage2D', levels, value, w, h]);
      const row = BY_GL_VALUE.get(value);
      if (!row) errors.push(`texStorage2D: internal format 0x${value?.toString(16)} is no format of this test`);
      if (levels > maxLevels(w, h)) errors.push(`texStorage2D: ${levels} levels for ${w} × ${h}`);
      storage = { value, w, h, levels };
    },
    compressedTexSubImage2D(_target: number, level: number, x: number, y: number, w: number, h: number, value: number, data: Uint8Array) {
      calls.push(['compressedTexSubImage2D', level, x, y, w, h, value, data.byteLength]);
      const s = storage!, row = BY_GL_VALUE.get(value)!;
      if (value !== s.value) errors.push(`compressedTexSubImage2D: format 0x${value.toString(16)} is not the storage's`);
      if (level >= s.levels) errors.push(`compressedTexSubImage2D: level ${level} of ${s.levels}`);
      const [lw, lh] = levelSize(s.w, s.h, level);
      // The extensions: offsets on block boundaries; a width or height a multiple of the block or reaching the level's edge.
      if (x % row.bw !== 0 || y % row.bh !== 0) errors.push(`compressedTexSubImage2D level ${level}: offset ${x}, ${y}`);
      if (!(w % row.bw === 0 || x + w === lw) || !(h % row.bh === 0 || y + h === lh)) errors.push(`compressedTexSubImage2D level ${level}: ${w} × ${h} of a ${lw} × ${lh} level`);
      if (x + w > lw || y + h > lh) errors.push(`compressedTexSubImage2D level ${level}: ${w} × ${h} past the ${lw} × ${lh} level`);
      if (w !== lw || h !== lh) errors.push(`compressedTexSubImage2D level ${level}: ${w} × ${h} is not the whole ${lw} × ${lh} level`);
      if (data.byteLength !== levelBytes(row, w, h)) errors.push(`compressedTexSubImage2D level ${level}: ${data.byteLength} bytes; the extension needs ${levelBytes(row, w, h)}`);
    },
  } as unknown as WebGL2RenderingContext;
  return { gl, errors, calls };
}

// ---- Tests ----

test('the format table matches the specifications row by row: block, bytes, family, colour space, channels served', () => {
  assert.deepEqual([...BLOCK_FORMATS].sort(), Object.keys(SPEC).sort());
  for (const [name, row] of Object.entries(SPEC)) {
    const f = BLOCK_FORMAT_INFO[name as BlockFormat];
    assert.deepEqual([f.blockWidth, f.blockHeight, f.blockBytes, `texture-compression-${f.family}`, f.srgb], [row.bw, row.bh, row.bytes, row.feature, row.srgb], name);
    // A normal map's X and Y in R and G: a two-channel format serves only normals, a four-channel linear ASTC also.
    if (row.channels === 2) assert.deepEqual(f.uses, ['normal'], name);
    if (row.srgb) assert.deepEqual(f.uses, ['srgb'], name);
    // The name-derived rule of the reader (pack-format.ts textureVariantFormat) agrees.
    const v = textureVariantFormat(name)!;
    assert.deepEqual([v.blockWidth, v.blockHeight, v.blockBytes, v.family, v.srgb, [...v.uses]], [row.bw, row.bh, row.bytes, f.family, row.srgb, [...f.uses]], name);
  }
});

test('every level of every format over the size grid: bytes, WebGPU writeTexture, WebGL 2 uploads, TOC and KTX2 expectations', async () => {
  const { encodeTestKtx2 } = await import('../pack/ktx2-encode.ts');
  let cases = 0;
  for (const [name, row] of Object.entries(SPEC)) {
    const format = name as BlockFormat;
    for (const [w, h] of grid(row)) {
      cases++;
      // Bytes per level: the engine's table, the TOC validator's name rule, and this test's formula.
      for (let k = 0; k < maxLevels(w, h); k++) {
        const [lw, lh] = levelSize(w, h, k), want = levelBytes(row, lw, lh);
        assert.equal(blockLevelBytes(format, lw, lh), want, `${name} ${w}×${h} level ${k}`);
        assert.equal(tocLevelBytes(format, lw, lh), want, `${name} ${w}×${h} level ${k} (TOC)`);
      }
      const src = chainOf(format, w, h);
      checkCompressedLevels(`${name} ${w}×${h}`, src);
      // WebGPU.
      const gpu = validatingDevice([row.feature]);
      createCompressedTexture(gpu.device, createMemory(), name, src, 'rgba8unorm');
      assert.deepEqual(gpu.errors, [], `${name} ${w}×${h} WebGPU`);
      // WebGL 2.
      const gl = validatingGl([row.glExtension]);
      createGlCompressedTexture({ gl: gl.gl, lost: false }, createMemory(), name, src);
      assert.deepEqual(gl.errors, [], `${name} ${w}×${h} WebGL 2`);
      assert.equal(gl.calls[0][2], row.glValue, `${name}: ${row.glName}`);
      assert.equal(gl.calls.length, 1 + src.levels.length);
      // The KTX2 reader takes the same chain from vkFormat.
      if (w * h <= 64 * 64 * 4) {
        const k = readKtx2(encodeTestKtx2({ vkFormat: row.vk, width: w, height: h, levels: [...src.levels] }), 'grid.ktx2');
        assert.deepEqual([k.format, k.width, k.height, k.levels.map((l) => l.length)], [name, w, h, src.levels.map((l) => l.length)], `${name} ${w}×${h} KTX2`);
      }
    }
  }
  assert.ok(cases > 3000, `${cases} cases`);
});

test('the validators bite: the 0.7.1 geometry (4 × 4 blocks of 16 bytes) on ASTC 8 × 8 and ETC2 RGB8, and a 4 × 4 enum for ASTC 6 × 6', () => {
  const gpu = validatingDevice(['texture-compression-astc', 'texture-compression-etc2']);
  const astc = gpu.device.createTexture({ size: [24, 16], format: 'astc-8x8-unorm', mipLevelCount: 1, usage: 6 } as GPUTextureDescriptor);
  gpu.device.queue.writeTexture({ texture: astc }, new Uint8Array(96), { bytesPerRow: 6 * 16, rowsPerImage: 4 }, [24, 16]);
  const etc = gpu.device.createTexture({ size: [16, 8], format: 'etc2-rgb8unorm', mipLevelCount: 1, usage: 6 } as GPUTextureDescriptor);
  gpu.device.queue.writeTexture({ texture: etc }, new Uint8Array(64), { bytesPerRow: 4 * 16, rowsPerImage: 2 }, [16, 8]);
  assert.ok(gpu.errors.length >= 2, gpu.errors.join('\n'));
  const gl = validatingGl(['WEBGL_compressed_texture_astc']);
  gl.gl.texStorage2D(0x0de1, 1, 0x93b0, 12, 12);
  gl.gl.compressedTexSubImage2D(0x0de1, 0, 0, 0, 12, 12, 0x93b0, new Uint8Array(64));
  assert.ok(gl.errors.length >= 1, 'GL');
});

test('level 0 that is not whole blocks is refused by the engine, the KTX2 reader and the TOC rule, for every footprint', async () => {
  const { encodeTestKtx2 } = await import('../pack/ktx2-encode.ts');
  for (const [name, row] of Object.entries(SPEC)) {
    for (const [w, h] of [[row.bw + 1, row.bh], [row.bw, row.bh + 1], [row.bw * 3 - 1, row.bh * 2], [row.bw - 1, row.bh], [1, 1], [2, 2]] as [number, number][]) {
      if (w % row.bw === 0 && h % row.bh === 0) continue;
      const levels = Array.from({ length: maxLevels(w, h) }, (_, k) => new Uint8Array(levelBytes(row, ...levelSize(w, h, k))));
      assert.throws(() => checkCompressedLevels('t', { format: name as BlockFormat, width: w, height: h, levels }), /whole number of/, `${name} ${w}×${h}`);
      assert.throws(() => readKtx2(encodeTestKtx2({ vkFormat: row.vk, width: w, height: h, levels }), 'x.ktx2'), /not a whole number of/, `${name} ${w}×${h} KTX2`);
    }
  }
});

test('the chain cut to a tier\'s size uploads valid copies on WebGPU and WebGL 2 for every footprint', () => {
  for (const [name, row] of Object.entries(SPEC)) {
    for (const [w, h] of [[row.bw * 16, row.bh * 8], [row.bw * 12, row.bh * 4], [row.bw * 8, row.bh * 8]] as [number, number][]) {
      const src = chainOf(name as BlockFormat, w, h);
      for (const max of [1, 4, 16, 33, 64, 1000]) {
        const fit = fitCompressedLevels(src, max);
        checkCompressedLevels(`${name} fit`, fit);
        const gpu = validatingDevice([row.feature]);
        createCompressedTexture(gpu.device, createMemory(), name, fit);
        assert.deepEqual(gpu.errors, [], `${name} ${w}×${h} fit ${max}`);
        const gl = validatingGl([row.glExtension]);
        createGlCompressedTexture({ gl: gl.gl, lost: false }, createMemory(), name, fit);
        assert.deepEqual(gl.errors, [], `${name} ${w}×${h} fit ${max} GL`);
      }
    }
  }
});
