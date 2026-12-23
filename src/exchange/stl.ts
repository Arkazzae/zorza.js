// STL (3D Systems' stereolithography interface specification), binary and ASCII. A triangle list with a normal
// per triangle and nothing else: no units, no up axis, no shared vertices.

import { fail } from '../core/assert.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import {
  checkInput, checkTriangles, checkVertices, limitsOf, Lines, Losses, pacer, PACE_ITEMS, spaceOf, textOf, tokens,
  type ExchangeLoss, type ExportContent, type ExportOptions, type ImportOptions, type ImportResult, type Limits,
} from './common.ts';
import { buildRaw, faceNormal, uniqueName } from './content.ts';
import { readMeshes } from './mesh-data.ts';

/** @experimental */
export interface StlImportOptions extends ImportOptions {
  /**
   * Merge vertices by position: `true` for equal positions, a distance in file units to snap them to a grid of that
   * size first. Welded meshes are shaded smooth, from normals computed over the shared vertices; without welding
   * every triangle keeps its own three vertices and the file's normal. @default false
   */
  readonly weld?: boolean | number;
}

const HEADER = 84, RECORD = 50;

interface Solid { name: string; positions: Float32Array; normals: Float32Array }

/**
 * Binary or ASCII. A binary file is one whose length is what its triangle count says, whatever its header starts
 * with; an ASCII file starts with `solid`, is text and has a facet or an end.
 */
function isBinary(fn: string, bytes: Uint8Array): boolean {
  const n = bytes.length >= HEADER ? new DataView(bytes.buffer, bytes.byteOffset).getUint32(80, true) : -1;
  if (n >= 0 && HEADER + RECORD * n === bytes.length) return true;
  const head = bytes.subarray(0, 4096);
  if (!head.includes(0)) {
    const text = new TextDecoder().decode(head).trimStart();
    if (text.startsWith('solid') && /\b(facet|endsolid)\b/.test(text)) return false;
  }
  if (n < 0) fail(`${fn}: binary STL: the file has ${bytes.length} bytes, fewer than the ${HEADER} of a header`);
  return fail(`${fn}: binary STL: byte 80: ${n} triangles need ${HEADER + RECORD * n} bytes, the file has ${bytes.length}`);
}

/** Fills in the facet normals a file left at zero, from the winding; +Y for a triangle without area. */
function fillNormals(solid: Solid): void {
  const { positions: p, normals: n } = solid;
  const out = [0, 0, 0];
  for (let t = 0; t < p.length / 9; t++) {
    const o = t * 9;
    let x = n[o], y = n[o + 1], z = n[o + 2];
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) > 1e-6) continue;
    faceNormal(p, t * 3, t * 3 + 1, t * 3 + 2, out);
    const l = Math.hypot(out[0], out[1], out[2]);
    x = l > 0 ? out[0] / l : 0;
    y = l > 0 ? out[1] / l : 1;
    z = l > 0 ? out[2] / l : 0;
    for (let k = 0; k < 3; k++) { n[o + k * 3] = x; n[o + k * 3 + 1] = y; n[o + k * 3 + 2] = z; }
  }
}

async function readBinary(fn: string, bytes: Uint8Array, name: string, limits: Limits, pace: () => Promise<void> | null, losses: Losses): Promise<Solid[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  // Materialise Magics puts `COLOR=` and four bytes, the colour of the whole solid, into the free text.
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 80)).includes('COLOR=')) {
    losses.add('header COLOR=', 'the colour of the solid that Magics writes into the header is not read');
  }
  if (count === 0) return [];
  checkTriangles(fn, count, limits, 'byte 80');
  checkVertices(fn, count * 3, limits, 'byte 80');
  const positions = new Float32Array(count * 9), normals = new Float32Array(count * 9);
  let coloured = 0;
  for (let start = 0; start < count; start += PACE_ITEMS) {
    const end = Math.min(count, start + PACE_ITEMS);
    for (let t = start; t < end; t++) {
      const at = HEADER + t * RECORD;
      const nx = view.getFloat32(at, true), ny = view.getFloat32(at + 4, true), nz = view.getFloat32(at + 8, true);
      const good = Number.isFinite(nx + ny + nz);
      for (let k = 0; k < 3; k++) {
        const o = t * 9 + k * 3;
        if (good) { normals[o] = nx; normals[o + 1] = ny; normals[o + 2] = nz; }
        for (let c = 0; c < 3; c++) {
          const v = view.getFloat32(at + 12 + k * 12 + c * 4, true);
          if (!Number.isFinite(v)) fail(`${fn}: binary STL: byte ${at + 12 + k * 12 + c * 4}: a coordinate is not a finite number`);
          positions[o + c] = v;
        }
      }
      if (view.getUint16(at + 48, true) !== 0) coloured++;
    }
    const wait = pace();
    if (wait) await wait;
  }
  if (coloured > 0) losses.add('attribute byte count', 'the per-triangle attribute bytes (colours in some programs) are not read', coloured);
  return [{ name, positions, normals }];
}

async function readAscii(fn: string, text: string, fallback: string, limits: Limits, pace: () => Promise<void> | null): Promise<Solid[]> {
  const lines = new Lines(text);
  const solids: Solid[] = [];
  let triangles = 0, seen = 0;
  const next = (): string[] | null => {
    for (let line = lines.next(); line !== null; line = lines.next()) {
      const t = tokens(line);
      if (t.length > 0) return t;
    }
    return null;
  };
  const bad = (what: string): never => fail(`${fn}: ASCII STL: line ${lines.line}: ${what}`);
  const need = (...words: string[]): string[] => {
    const t = next();
    if (t === null) return bad(`the file ends where '${words.join(' ')}' was expected`);
    if (words.some((w, i) => t[i] !== w)) return bad(`expected '${words.join(' ')}', found '${t.join(' ').slice(0, 60)}'`);
    return t;
  };
  const three = (t: string[], from: number, out: number[]): void => {
    if (t.length !== from + 3) bad(`expected three numbers, found ${t.length - from}`);
    for (let c = 0; c < 3; c++) {
      const v = Number(t[from + c]);
      if (!Number.isFinite(Math.fround(v))) bad(`'${t[from + c]}' is not a finite number`);
      out.push(v);
    }
  };
  for (let head = next(); head !== null; head = next()) {
    if (head[0] !== 'solid') bad(`expected 'solid', found '${head[0].slice(0, 60)}'`);
    const name = head.slice(1).join(' ') || fallback;
    const positions: number[] = [], normals: number[] = [];
    for (;;) {
      const t = next();
      if (t === null) bad(`the file ends inside solid '${name}'`);
      if (t![0] === 'endsolid') break;
      if (t![0] !== 'facet' || t![1] !== 'normal') bad(`expected 'facet normal' or 'endsolid', found '${t!.join(' ').slice(0, 60)}'`);
      checkTriangles(fn, ++triangles, limits, `line ${lines.line}`);
      checkVertices(fn, triangles * 3, limits, `line ${lines.line}`);
      const normal: number[] = [];
      // Some writers put nan in the normal of a triangle without area: the winding gives it then.
      if (t!.slice(2).every((v) => Number.isFinite(Number(v))) && t!.length === 5) three(t!, 2, normal);
      else normal.push(0, 0, 0);
      need('outer', 'loop');
      for (let k = 0; k < 3; k++) {
        three(need('vertex'), 1, positions);
        normals.push(...normal);
      }
      need('endloop');
      need('endfacet');
      if (++seen % PACE_ITEMS === 0) {
        const wait = pace();
        if (wait) await wait;
      }
    }
    if (positions.length > 0) solids.push({ name, positions: Float32Array.from(positions), normals: Float32Array.from(normals) });
  }
  return solids;
}

/** Merges equal (or, with `grid`, equally snapped) positions. Keeps the first of each in order of first use. */
function weld(positions: Float32Array, grid: number): { positions: Float32Array; indices: Uint32Array } {
  const n = positions.length / 3;
  const keys = new Float64Array(positions.length);
  // Adding 0 turns -0 into 0, so that both hash alike.
  for (let i = 0; i < positions.length; i++) keys[i] = (grid > 0 ? Math.round(positions[i] / grid) : positions[i]) + 0;
  const words = new Int32Array(keys.buffer);
  let size = 16;
  while (size < n * 2) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const out = new Float32Array(positions.length);
  const source = new Uint32Array(n);
  const indices = new Uint32Array(n);
  let count = 0;
  for (let v = 0; v < n; v++) {
    let h = 0;
    for (let k = v * 6; k < v * 6 + 6; k++) h = Math.imul(h ^ words[k], 0x9e3779b1) ^ (h >>> 15);
    let slot = (h ^ (h >>> 16)) & (size - 1);
    for (;;) {
      const found = table[slot];
      if (found < 0) {
        table[slot] = count;
        source[count] = v;
        out[count * 3] = positions[v * 3];
        out[count * 3 + 1] = positions[v * 3 + 1];
        out[count * 3 + 2] = positions[v * 3 + 2];
        indices[v] = count++;
        break;
      }
      const s = source[found] * 3;
      if (keys[s] === keys[v * 3] && keys[s + 1] === keys[v * 3 + 1] && keys[s + 2] === keys[v * 3 + 2]) {
        indices[v] = found;
        break;
      }
      slot = (slot + 1) & (size - 1);
    }
  }
  return { positions: out.slice(0, count * 3), indices };
}

/** @internal The parse alone, before any mesh is built (for measurements). */
export async function readStl(input: Uint8Array | string, options: StlImportOptions, losses: Losses): Promise<Solid[]> {
  const fn = 'importStl';
  const limits = limitsOf(fn, options.limits);
  checkInput(fn, input, limits);
  const pace = pacer(options.signal);
  const name = options.name ?? 'stl';
  if (typeof input !== 'string' && isBinary(fn, input)) return readBinary(fn, input, name, limits, pace, losses);
  return readAscii(fn, textOf(input), name, limits, pace);
}

/**
 * Reads a binary or ASCII STL into one mesh per solid, with one material. Throws EngineError naming the line or
 * byte of malformed input.
 * @experimental
 */
export async function importStl(input: Uint8Array | string, options: StlImportOptions = {}): Promise<ImportResult> {
  const fn = 'importStl';
  const space = spaceOf(fn, options.unit, options.up);
  const grid = typeof options.weld === 'number' ? options.weld : 0;
  if (!(Number.isFinite(grid) && grid >= 0)) fail(`${fn}: weld is ${grid}, not a boolean or a distance`);
  const losses = new Losses();
  const solids = await readStl(input, options, losses);
  const names = new Set<string>();
  const meshes: MeshDesc[] = [];
  for (const solid of solids) {
    options.signal?.throwIfAborted();
    const name = uniqueName(solid.name, names);
    let positions = solid.positions, normals: Float32Array | undefined;
    let indices: Uint32Array;
    if (options.weld === true || grid > 0) {
      ({ positions, indices } = weld(solid.positions, grid));
      losses.add('facet normals', 'welded vertices take smooth normals computed from the triangles');
    } else {
      fillNormals(solid);
      normals = solid.normals;
      indices = new Uint32Array(positions.length / 3);
      for (let i = 0; i < indices.length; i++) indices[i] = i;
    }
    meshes.push(buildRaw(fn, { name, positions, ...(normals ? { normals } : {}), indices, submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }] }, space, losses));
  }
  return { meshes, materials: [{ name: 'default' }], textures: [], losses: losses.list() };
}

/**
 * Writes the meshes as one binary STL. Each triangle's normal comes from its winding.
 * @experimental
 */
export function exportStl(content: ExportContent, options: ExportOptions = {}): { bytes: Uint8Array; losses: ExchangeLoss[] } {
  const fn = 'exportStl';
  const losses = new Losses();
  const meshes = readMeshes(fn, content, spaceOf(fn, options.unit, options.up), losses);
  let count = 0;
  for (const mesh of meshes) for (const part of mesh.parts) count += part.indices.length / 3;
  const bytes = new Uint8Array(HEADER + count * RECORD);
  bytes.set(new TextEncoder().encode('binary STL written by zorzajs'));
  const view = new DataView(bytes.buffer);
  view.setUint32(80, count, true);
  let at = HEADER;
  const normal = [0, 0, 0];
  for (const mesh of meshes) {
    const p = mesh.positions;
    for (const part of mesh.parts) {
      for (let t = 0; t < part.indices.length; t += 3) {
        faceNormal(p, part.indices[t], part.indices[t + 1], part.indices[t + 2], normal);
        const l = Math.hypot(normal[0], normal[1], normal[2]) || 1;
        for (let c = 0; c < 3; c++) view.setFloat32(at + c * 4, normal[c] / l, true);
        for (let k = 0; k < 3; k++) {
          for (let c = 0; c < 3; c++) view.setFloat32(at + 12 + k * 12 + c * 4, p[part.indices[t + k] * 3 + c], true);
        }
        at += RECORD;
      }
    }
    if (mesh.uvs) losses.add(`mesh '${mesh.name}'.uvs`, 'STL holds no UVs');
    if (mesh.colors) losses.add(`mesh '${mesh.name}'.colors`, 'STL holds no vertex colours');
  }
  if (meshes.length > 0) losses.add('vertex normals', 'STL holds one normal per triangle, taken from the winding');
  if (meshes.length > 1) losses.add('meshes', 'all meshes were written as one solid');
  if (content.materials?.length) losses.add('materials', 'STL holds no materials');
  return { bytes, losses: losses.list() };
}
