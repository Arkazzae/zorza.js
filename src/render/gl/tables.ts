// Tables of the WebGL 2 renderer: what the WebGPU path keeps in storage buffers (instance records, transform
// slots, draw order, joints, material parameters), kept here in 2-D data textures read with texelFetch, since
// WebGL 2 has no storage buffers and its uniform blocks are a few kilobytes.
//
// One texel holds one vec4 (RGBA32F or RGBA32UI, 16 bytes) or one u32 (R32UI, 4 bytes). Element i of a table
// sits at texel (i & TABLE_MASK, i >> TABLE_SHIFT): rows of TABLE_WIDTH texels, as many rows as the capacity
// needs. GLSL finds it with tableCoord (shaders/gl/common.glsl.ts).
//
// A table is written as WebGPU's queue.writeBuffer writes a buffer: a byte range of the CPU copy, which holds
// the same bytes at the same offsets. The range is cut at row ends into at most three rectangles (the end of
// the first row, whole rows, the start of the last row), each one texSubImage2D from a view of the CPU copy at
// the range's offset, so a write allocates nothing. The view is remade only when the CPU copy itself is new
// (its owner grew it). Records mix f32 and u32 words: they go up as RGBA32UI from a Uint32Array view and the
// shader reads floats back with uintBitsToFloat, so no bit pattern passes through a float conversion.

import { fail } from '../../core/assert.ts';
import { release, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';

export const TABLE_SHIFT = 10;
export const TABLE_WIDTH = 1 << TABLE_SHIFT;
export const TABLE_MASK = TABLE_WIDTH - 1;

/** 'float': RGBA32F texels; 'uint': RGBA32UI texels; 'word': R32UI texels (one u32 each). */
export type TableKind = 'float' | 'uint' | 'word';

export interface GlTable {
  readonly label: string;
  readonly kind: TableKind;
  /** Bytes per texel: 16, or 4 for 'word'. */
  readonly texelBytes: number;
  /** texSubImage2D's format and type for the kind (kept here: a frame's writes look them up without allocating). */
  readonly format: GLenum;
  readonly type: GLenum;
  texture: GlTexture;
  /** Texels the texture holds (rows × TABLE_WIDTH). */
  capacity: number;
  /** Bumped every time the texture is replaced, for holders of the old handle. */
  generation: number;
  /** The CPU copy `view` looks at, and the view (Float32Array for 'float', Uint32Array otherwise). */
  source: ArrayBufferLike | null;
  view: Float32Array | Uint32Array | null;
}

function formatOf(gl: WebGL2RenderingContext, kind: TableKind): [internal: GLenum, format: GLenum, type: GLenum] {
  if (kind === 'float') return [gl.RGBA32F, gl.RGBA, gl.FLOAT];
  if (kind === 'uint') return [gl.RGBA32UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT];
  return [gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT];
}

function makeTexture(owner: GlOwner, mem: GpuMemory, label: string, kind: TableKind, texels: number, maxSize: number): GlTexture {
  const gl = owner.gl;
  const rows = Math.max(1, Math.ceil(texels / TABLE_WIDTH));
  if (rows > maxSize) fail(`${label}: ${texels} table entries need ${rows} texture rows; this WebGL 2 context allows ${maxSize}`);
  const texture = createGlTexture(owner, mem, {
    label, width: TABLE_WIDTH, height: rows, internalFormat: formatOf(gl, kind)[0], bytesPerTexel: kind === 'word' ? 4 : 16,
  }, 'buffer');
  // Integer and 32-bit float textures are not filterable: texelFetch only, and NEAREST so the texture is complete.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return texture;
}

/** A table of at least `texels` entries (rounded up to whole rows). Its contents are undefined until written. */
export function createGlTable(owner: GlOwner, mem: GpuMemory, label: string, kind: TableKind, texels: number, maxSize: number): GlTable {
  const texture = makeTexture(owner, mem, label, kind, texels, maxSize);
  const [, format, type] = formatOf(owner.gl, kind);
  return {
    label, kind, texelBytes: kind === 'word' ? 4 : 16, format, type, texture, capacity: texture.height * TABLE_WIDTH, generation: 0,
    source: null, view: null,
  };
}

/**
 * Makes room for `texels` entries: a larger texture in place of the old one (released from `mem`), contents
 * undefined, as replaceBuffer leaves a WebGPU buffer; the caller writes back what it keeps. Does nothing when
 * the table is already large enough.
 */
export function growGlTable(owner: GlOwner, mem: GpuMemory, table: GlTable, texels: number, maxSize: number): void {
  if (texels <= table.capacity) return;
  const next = makeTexture(owner, mem, table.label, table.kind, texels, maxSize);
  release(mem, table.texture);
  table.texture = next;
  table.capacity = next.height * TABLE_WIDTH;
  table.generation++;
}

/**
 * Writes `bytes` bytes of `data` from byte `dataOffset` into the table at byte `byteOffset`: queue.writeBuffer's
 * arguments. Both offsets and the size must be whole texels. Leaves the table's texture bound to TEXTURE_2D on
 * the active unit. Returns the number of texSubImage2D calls (1–3).
 */
export function writeGlTable(gl: WebGL2RenderingContext, table: GlTable, byteOffset: number, data: ArrayBufferLike, dataOffset: number, bytes: number): number {
  if (bytes <= 0) return 0;
  const tb = table.texelBytes;
  if (table.source !== data) {
    table.source = data;
    table.view = table.kind === 'float' ? new Float32Array(data) : new Uint32Array(data);
  }
  const view = table.view!, format = table.format, type = table.type;
  // Words per texel in the view: 4 for vec4 texels, 1 for 'word'.
  const wpt = tb >> 2;
  let first = byteOffset / tb, count = bytes / tb, src = dataOffset >> 2, calls = 0;
  gl.bindTexture(gl.TEXTURE_2D, table.texture.handle);
  // The end of the first row.
  const x = first & TABLE_MASK;
  if (x !== 0) {
    const n = Math.min(count, TABLE_WIDTH - x);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, first >> TABLE_SHIFT, n, 1, format, type, view, src);
    first += n; count -= n; src += n * wpt; calls++;
  }
  // Whole rows.
  const rows = count >> TABLE_SHIFT;
  if (rows > 0) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first >> TABLE_SHIFT, TABLE_WIDTH, rows, format, type, view, src);
    const n = rows << TABLE_SHIFT;
    first += n; count -= n; src += n * wpt; calls++;
  }
  // The start of the last row.
  if (count > 0) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first >> TABLE_SHIFT, count, 1, format, type, view, src);
    calls++;
  }
  return calls;
}
