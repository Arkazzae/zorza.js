// PLY (G. Turk, "The PLY Polygon File Format"): ASCII, binary little and big endian. The header declares elements
// and their properties; `vertex` and `face` are read, everything else is skipped and listed.

import { fail } from '../core/assert.ts';
import { linearToSrgb, srgbToLinear } from '../core/math/color.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import {
  checkInput, checkTriangles, checkVertices, limitsOf, Lines, Losses, pacer, PACE_ITEMS, spaceOf, tokens,
  type ExchangeLoss, type ExportContent, type ExportOptions, type ImportOptions, type ImportResult, type Limits,
} from './common.ts';
import { buildRaw } from './content.ts';
import { readMeshes } from './mesh-data.ts';
import { earBudget, polygonCost, triangulatePolygon } from './polygon.ts';

/** @experimental */
export interface PlyImportOptions extends ImportOptions {
  /**
   * How the file's vertex colours are encoded. Default: `'srgb'` for integer properties, `'linear'` for float ones,
   * which is what common writers do.
   */
  readonly colorSpace?: 'srgb' | 'linear';
}

type Type = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'f32' | 'f64';

/** A Map, not an object: the key is a word of the file, and an object also has `constructor` and `toString`. */
const TYPES: ReadonlyMap<string, Type> = new Map<string, Type>(Object.entries({
  char: 'i8', int8: 'i8', uchar: 'u8', uint8: 'u8', short: 'i16', int16: 'i16', ushort: 'u16', uint16: 'u16',
  int: 'i32', int32: 'i32', uint: 'u32', uint32: 'u32', float: 'f32', float32: 'f32', double: 'f64', float64: 'f64',
} satisfies Record<string, Type>));
const SIZE: Readonly<Record<Type, number>> = { i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, f32: 4, f64: 8 };

interface Property { readonly name: string; readonly type: Type; /** The type of a list's length; null for a scalar. */ readonly count: Type | null }
interface Element { readonly name: string; readonly count: number; readonly properties: Property[] }
interface Header {
  readonly format: 'ascii' | 'le' | 'be';
  readonly elements: readonly Element[];
  /** First byte of the data, and the header's lines. */
  readonly body: number;
  readonly lines: number;
  /** The files that `comment TextureFile` lines name (MeshLab). */
  readonly textures: readonly string[];
}

const MAX_HEADER = 65536;

function readHeader(fn: string, input: Uint8Array | string): Header {
  // One byte more, so that a CR LF across the limit is still seen as one line end.
  const head = typeof input === 'string' ? input.slice(0, MAX_HEADER + 1) : new TextDecoder('latin1').decode(input.subarray(0, MAX_HEADER + 1));
  const lines = new Lines(head);
  const bad = (what: string): never => fail(`${fn}: line ${lines.line}: ${what}`);
  if (lines.next()?.trim() !== 'ply') fail(`${fn}: line 1: not a PLY file (no 'ply')`);
  // Lines that end in a lone CR (the original specification's): an LF after `end_header`'s is data then.
  const bareCr = head.charCodeAt(lines.offset - 1) === 13;
  let format: Header['format'] | null = null;
  const textures: string[] = [];
  const elements: Element[] = [];
  let body = 0;
  for (let line = lines.next(); ; line = lines.next()) {
    if (line === null) bad(`no 'end_header' in the first ${MAX_HEADER} bytes`);
    const t = tokens(line!);
    if (t[0] === 'comment' && t[1] === 'TextureFile') textures.push(line!.slice(line!.indexOf('TextureFile') + 11).trim().slice(0, 200));
    if (t.length === 0 || t[0] === 'comment' || t[0] === 'obj_info') continue;
    if (t[0] === 'end_header') {
      body = lines.offset;
      if (bareCr && head.startsWith('\r\n', body - 2)) body--;
      break;
    }
    if (t[0] === 'format') {
      if (t.length === 1) bad('the format line names no format');
      format = t[1] === 'ascii' ? 'ascii' : t[1] === 'binary_little_endian' ? 'le' : t[1] === 'binary_big_endian' ? 'be' : bad(`unknown format '${t[1]}'`);
    } else if (t[0] === 'element') {
      const count = Number(t[2]);
      if (t.length !== 3 || !/^\d+$/.test(t[2]) || !Number.isSafeInteger(count)) bad(`element needs a name and a count`);
      if (elements.some((e) => e.name === t[1])) bad(`element '${t[1]}' is declared twice`);
      if (elements.length >= 64) bad('more than 64 elements');
      elements.push({ name: t[1], count, properties: [] });
    } else if (t[0] === 'property') {
      const element = elements[elements.length - 1] ?? bad('a property before any element');
      const list = t[1] === 'list';
      if (t.length !== (list ? 5 : 3)) bad('a property needs a type and a name');
      const type = TYPES.get(t[list ? 3 : 1]) ?? bad(`unknown type '${t[list ? 3 : 1]}'`);
      const count = list ? TYPES.get(t[2]) ?? bad(`unknown type '${t[2]}'`) : null;
      if (count === 'f32' || count === 'f64') bad('the length of a list has a floating type');
      const name = t[list ? 4 : 2];
      if (element.properties.some((p) => p.name === name)) bad(`property '${name}' is declared twice`);
      if (element.properties.length >= 256) bad('more than 256 properties');
      element.properties.push({ name, type, count });
    } else bad(`unknown header line '${t[0].slice(0, 40)}'`);
  }
  if (format === null) bad('no format line');
  return { format: format!, elements, body, lines: lines.line, textures };
}

/** The values of the data after the header, one at a time, with where they were for messages. */
interface Source {
  read(type: Type): number;
  /** Passes over values without reading them: what is skipped may hold `nan` or any other word. */
  pass(type: Type, values: number): void;
  /** A place to come back to with `seek`, for an element that is read after a later one. */
  mark(): readonly [number, number];
  seek(mark: readonly [number, number]): void;
  where(): string;
  /** What is left, in bytes or characters. */
  left(): number;
  /** The least space a value takes. */
  least(type: Type): number;
}

function binarySource(fn: string, bytes: Uint8Array, at: number, little: boolean): Source {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    read(type) {
      if (at + SIZE[type] > bytes.length) fail(`${fn}: byte ${at}: the file ends inside the data`);
      let v: number;
      switch (type) {
        case 'i8': v = view.getInt8(at); break;
        case 'u8': v = view.getUint8(at); break;
        case 'i16': v = view.getInt16(at, little); break;
        case 'u16': v = view.getUint16(at, little); break;
        case 'i32': v = view.getInt32(at, little); break;
        case 'u32': v = view.getUint32(at, little); break;
        case 'f32': v = view.getFloat32(at, little); break;
        default: v = view.getFloat64(at, little);
      }
      at += SIZE[type];
      return v;
    },
    pass(type, values) {
      if (at + SIZE[type] * values > bytes.length) fail(`${fn}: byte ${at}: the file ends inside the data`);
      at += SIZE[type] * values;
    },
    mark: () => [at, 0],
    seek: (mark) => { at = mark[0]; },
    where: () => `byte ${at}`,
    left: () => bytes.length - at,
    least: (type) => SIZE[type],
  };
}

/** ASCII data: numbers separated by spaces and line ends. */
function asciiSource(fn: string, text: string, line: number): Source {
  let at = 0;
  /** The next word; `at` is left on what ends it. */
  const word = (): string => {
    let c = text.charCodeAt(at);
    while (c <= 32) {
      // LF, or a CR that no LF follows.
      if (c === 10 || (c === 13 && text.charCodeAt(at + 1) !== 10)) line++;
      c = text.charCodeAt(++at);
    }
    if (at >= text.length) fail(`${fn}: line ${line + 1}: the file ends inside the data`);
    const start = at;
    while (c > 32) c = text.charCodeAt(++at);
    return text.slice(start, at);
  };
  return {
    read(type) {
      const w = word();
      const v = Number(w);
      const float = type === 'f32' || type === 'f64';
      if (Number.isNaN(v) || (!float && !Number.isInteger(v))) fail(`${fn}: line ${line + 1}: '${w.slice(0, 40)}' is not ${float ? 'a number' : 'an integer'}`);
      return v;
    },
    pass(_type, values) {
      for (let i = 0; i < values; i++) word();
    },
    mark: () => [at, line],
    seek: (mark) => { [at, line] = mark; },
    where: () => `line ${line + 1}`,
    left: () => text.length - at,
    least: () => 2,
  };
}

const UV_NAMES = [['u', 'v'], ['s', 't'], ['texture_u', 'texture_v'], ['texture_s', 'texture_t']] as const;
const COLOR_NAMES = [['red', 'green', 'blue', 'alpha'], ['diffuse_red', 'diffuse_green', 'diffuse_blue', 'diffuse_alpha']] as const;

interface Vertices {
  count: number;
  positions: Float32Array;
  normals: Float32Array | undefined;
  uvs: Float32Array | undefined;
  colors: Float32Array | undefined;
}

/** Refuses an element whose records cannot fit in what is left, before anything is allocated for them. */
function checkRoom(fn: string, element: Element, src: Source): void {
  let least = 0;
  for (const p of element.properties) least += src.least(p.count ?? p.type);
  // The last ASCII value needs no separator.
  if (element.count * least > src.left() + 1) {
    fail(`${fn}: ${src.where()}: element '${element.name}' has ${element.count} records of at least ${least} bytes, more than the ${src.left()} left`);
  }
}

function skip(fn: string, p: Property, src: Source): void {
  if (p.count === null) { src.pass(p.type, 1); return; }
  const n = src.read(p.count);
  if (n < 0 || n * src.least(p.type) > src.left() + 1) fail(`${fn}: ${src.where()}: a list of ${n} values does not fit in the file`);
  src.pass(p.type, n);
}

async function readVertices(
  fn: string, element: Element, src: Source, options: PlyImportOptions, pace: () => Promise<void> | null, losses: Losses,
): Promise<Vertices> {
  const { count, properties } = element;
  const at = (name: string): number => properties.findIndex((p) => p.name === name && p.count === null);
  const used = new Set<number>();
  const group = (names: readonly string[]): number[] | null => {
    const found = names.map(at);
    if (found.some((i) => i < 0)) return null;
    for (const i of found) used.add(i);
    return found;
  };
  const xyz = group(['x', 'y', 'z']) ?? fail(`${fn}: element 'vertex' has no x, y and z`);
  const nxyz = group(['nx', 'ny', 'nz']);
  let uv: number[] | null = null;
  for (const names of UV_NAMES) if (uv === null) uv = group(names);
  let rgb: number[] | null = null, alpha = -1;
  for (const names of COLOR_NAMES) {
    if (rgb !== null) continue;
    rgb = group(names.slice(0, 3));
    if (rgb !== null) { alpha = at(names[3]); if (alpha >= 0) used.add(alpha); }
  }
  properties.forEach((p, i) => { if (!used.has(i)) losses.add(`vertex.${p.name}`, 'property not read'); });

  // Where each property's value goes: an array, the offset in a vertex, the stride, and the divisor. `wide` is the
  // name of a 32-bit integer colour.
  const positions = new Float32Array(count * 3);
  const normals = nxyz ? new Float32Array(count * 3) : undefined;
  const uvs = uv ? new Float32Array(count * 2) : undefined;
  const colors = rgb ? new Float32Array(count * 4).fill(1) : undefined;
  const target: ({ to: Float32Array; stride: number; offset: number; divide: number; srgb: boolean; wide: string | null } | null)[] = properties.map(() => null);
  const set = (i: number, to: Float32Array, stride: number, offset: number, divide = 1, srgb = false, wide: string | null = null): void => { target[i] = { to, stride, offset, divide, srgb, wide }; };
  xyz.forEach((i, c) => set(i, positions, 3, c));
  nxyz?.forEach((i, c) => set(i, normals!, 3, c));
  uv?.forEach((i, c) => set(i, uvs!, 2, c));
  if (rgb) {
    [...rgb, alpha].forEach((i, c) => {
      if (i < 0) return;
      const type = properties[i].type;
      // `int` and `uint` colours hold 0 to 255: scripts that write their default integer type give such values, and
      // nothing writes colours over the whole 32-bit range.
      const wide = type === 'u32' || type === 'i32';
      const divide = type === 'u8' || type === 'i8' || wide ? 255 : type === 'u16' || type === 'i16' ? 65535 : 1;
      const space = options.colorSpace ?? (type === 'f32' || type === 'f64' ? 'linear' : 'srgb');
      set(i, colors!, 4, c, divide, c < 3 && space === 'srgb', wide ? properties[i].name : null);
    });
  }
  for (let start = 0; start < count; start += PACE_ITEMS) {
    const end = Math.min(count, start + PACE_ITEMS);
    for (let v = start; v < end; v++) {
      for (let i = 0; i < properties.length; i++) {
        const to = target[i];
        if (to === null) { skip(fn, properties[i], src); continue; }
        let value = src.read(properties[i].type);
        if (!Number.isFinite(Math.fround(value))) fail(`${fn}: ${src.where()}: vertex ${v}: '${properties[i].name}' is not a finite number`);
        if (to.to === colors) {
          if (to.wide !== null && value > 255) losses.add(`vertex.${to.wide}`, 'a 32-bit integer colour is read as 0 to 255; a value above 255 was taken as 255');
          value = Math.min(1, Math.max(0, value / to.divide));
          if (to.srgb) value = srgbToLinear(value);
        }
        to.to[v * to.stride + to.offset] = value;
      }
    }
    const wait = pace();
    if (wait) await wait;
  }
  // PLY UVs start at the bottom left, the engine's at the top left.
  if (uvs) for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
  return { count, positions, normals, uvs, colors };
}

async function readFaces(
  fn: string, element: Element, src: Source, vertices: Vertices, limits: Limits, pace: () => Promise<void> | null, losses: Losses,
): Promise<Uint32Array> {
  const list = element.properties.findIndex((p) => p.count !== null && (p.name === 'vertex_indices' || p.name === 'vertex_index'));
  if (list < 0) fail(`${fn}: element 'face' has no list 'vertex_indices'`);
  const type = element.properties[list].type;
  if (type === 'f32' || type === 'f64') fail(`${fn}: element 'face': vertex indices have a floating type`);
  element.properties.forEach((p, i) => { if (i !== list) losses.add(`face.${p.name}`, 'property not read'); });
  let indices = new Uint32Array(Math.min(element.count, limits.triangles) * 3);
  let used = 0;
  const corners: number[] = [], triangles: number[] = [];
  const corner = (): number => {
    const v = src.read(type);
    if (!(v >= 0 && v < vertices.count)) fail(`${fn}: ${src.where()}: vertex index ${v}, of ${vertices.count} vertices`);
    return v;
  };
  const room = (more: number): void => {
    checkTriangles(fn, used / 3 + more, limits, src.where());
    if (used + more * 3 <= indices.length) return;
    const bigger = new Uint32Array(Math.max(indices.length * 2, used + more * 3));
    bigger.set(indices);
    indices = bigger;
  };
  const ears = earBudget();
  // Faces, and the cost of the large ones, since the last call of the pacer.
  let due = 0;
  for (let f = 0; f < element.count;) {
    for (; f < element.count && due < PACE_ITEMS; f++, due++) {
      for (let i = 0; i < element.properties.length; i++) {
        const p = element.properties[i];
        if (i !== list) { skip(fn, p, src); continue; }
        const n = src.read(p.count!);
        if (n === 3) {
          room(1);
          indices[used++] = corner(); indices[used++] = corner(); indices[used++] = corner();
          continue;
        }
        if (n < 0 || n * src.least(type) > src.left() + 1) fail(`${fn}: ${src.where()}: a face of ${n} corners does not fit in the file`);
        if (n < 3) {
          for (let k = 0; k < n; k++) corner();
          losses.add('face', 'a face with fewer than three corners was dropped');
          continue;
        }
        room(n - 2);
        corners.length = 0;
        triangles.length = 0;
        for (let k = 0; k < n; k++) corners.push(corner());
        const fanned = triangulatePolygon(vertices.positions, corners, triangles, ears);
        if (fanned !== null) losses.add('face', fanned);
        due += polygonCost(n);
        for (const k of triangles) indices[used++] = corners[k];
      }
    }
    due = 0;
    const wait = pace();
    if (wait) await wait;
  }
  return indices.subarray(0, used);
}

/** @internal The parse alone, before any mesh is built (for measurements). */
export async function readPly(input: Uint8Array | string, options: PlyImportOptions, losses: Losses): Promise<{ vertices: Vertices; indices: Uint32Array } | null> {
  const fn = 'importPly';
  const limits = limitsOf(fn, options.limits);
  checkInput(fn, input, limits);
  const pace = pacer(options.signal);
  const header = readHeader(fn, input);
  let src: Source;
  if (header.format === 'ascii') {
    const text = typeof input === 'string' ? input : new TextDecoder('latin1').decode(input);
    src = asciiSource(fn, text.slice(header.body), header.lines);
  } else {
    if (typeof input === 'string') fail(`${fn}: a binary PLY needs the bytes, not a string`);
    // The header was decoded one byte per character, so its length is the offset of the data.
    src = binarySource(fn, input as Uint8Array, header.body, header.format === 'le');
  }
  let vertices: Vertices | null = null;
  let indices = new Uint32Array(0);
  for (const name of header.textures) losses.add(`comment TextureFile ${name}`, 'the texture is not loaded');
  const skipElement = async (element: Element): Promise<void> => {
    for (let r = 0; r < element.count; r++) {
      for (const p of element.properties) skip(fn, p, src);
      if (r % PACE_ITEMS === 0) {
        const wait = pace();
        if (wait) await wait;
      }
    }
  };
  // A `face` element declared before `vertex` is passed over and read once the vertices are known.
  let early: { element: Element; mark: readonly [number, number] } | null = null;
  for (const element of header.elements) {
    if (element.name === 'vertex') checkVertices(fn, element.count, limits, `element 'vertex'`);
    if (element.name === 'face') checkTriangles(fn, element.count, limits, `element 'face'`);
    if (element.properties.length === 0) {
      if (element.count > 0) fail(`${fn}: element '${element.name}' has records but no properties`);
      continue;
    }
    checkRoom(fn, element, src);
    if (element.name === 'vertex') vertices = await readVertices(fn, element, src, options, pace, losses);
    else if (element.name === 'face') {
      if (vertices === null) {
        if (!header.elements.some((e) => e.name === 'vertex' && e.properties.length > 0)) fail(`${fn}: element 'face' without an element 'vertex'`);
        early = { element, mark: src.mark() };
        await skipElement(element);
      } else indices = await readFaces(fn, element, src, vertices, limits, pace, losses) as Uint32Array<ArrayBuffer>;
    } else {
      losses.add(`element ${element.name}`, 'element not read');
      await skipElement(element);
    }
  }
  if (early !== null) {
    const end = src.mark();
    src.seek(early.mark);
    indices = await readFaces(fn, early.element, src, vertices!, limits, pace, losses) as Uint32Array<ArrayBuffer>;
    src.seek(end);
  }
  if (header.format !== 'ascii' && src.left() > 0) fail(`${fn}: ${src.where()}: ${src.left()} bytes after the last element`);
  return vertices === null ? null : { vertices, indices };
}

/**
 * Reads a PLY mesh: positions, normals, UVs (`u`/`v`, `s`/`t`, `texture_u`/`texture_v`), vertex colours and faces.
 * Throws EngineError naming the line or byte of malformed input. A file without faces gives no mesh.
 * @experimental
 */
export async function importPly(input: Uint8Array | string, options: PlyImportOptions = {}): Promise<ImportResult> {
  const fn = 'importPly';
  const space = spaceOf(fn, options.unit, options.up);
  const losses = new Losses();
  const read = await readPly(input, options, losses);
  options.signal?.throwIfAborted();
  const meshes: MeshDesc[] = [];
  let blended = false;
  if (read === null || read.indices.length === 0) {
    losses.add('element vertex', 'a file without faces (a point cloud) gives no mesh');
  } else {
    const { vertices: v, indices } = read;
    if (v.colors) for (let i = 3; i < v.colors.length && !blended; i += 4) blended = v.colors[i] < 1;
    meshes.push(buildRaw(fn, {
      name: options.name ?? 'ply', positions: v.positions, indices,
      ...(v.normals ? { normals: v.normals } : {}), ...(v.uvs ? { uvs: v.uvs } : {}), ...(v.colors ? { colors: v.colors } : {}),
      submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }],
    }, space, losses));
  }
  return { meshes, materials: [{ name: 'default', ...(blended ? { alphaMode: 'blend' as const } : {}) }], textures: [], losses: losses.list() };
}

/**
 * Writes the meshes as one binary little-endian PLY: positions, normals, UVs, vertex colours (uchar, sRGB) and
 * triangles.
 * @experimental
 */
export function exportPly(content: ExportContent, options: ExportOptions = {}): { bytes: Uint8Array; losses: ExchangeLoss[] } {
  const fn = 'exportPly';
  const losses = new Losses();
  const meshes = readMeshes(fn, content, spaceOf(fn, options.unit, options.up), losses);
  let vertexCount = 0, faceCount = 0;
  for (const mesh of meshes) {
    vertexCount += mesh.count;
    for (const part of mesh.parts) faceCount += part.indices.length / 3;
  }
  const hasUv = meshes.some((m) => m.uvs), hasColor = meshes.some((m) => m.colors);
  const header = [
    'ply', 'format binary_little_endian 1.0', 'comment written by zorzajs', `element vertex ${vertexCount}`,
    ...['x', 'y', 'z', 'nx', 'ny', 'nz', ...(hasUv ? ['s', 't'] : [])].map((n) => `property float ${n}`),
    ...(hasColor ? ['red', 'green', 'blue', 'alpha'].map((n) => `property uchar ${n}`) : []),
    `element face ${faceCount}`, 'property list uchar uint vertex_indices', 'end_header', '',
  ].join('\n');
  const head = new TextEncoder().encode(header);
  const stride = 24 + (hasUv ? 8 : 0) + (hasColor ? 4 : 0);
  const bytes = new Uint8Array(head.length + vertexCount * stride + faceCount * 13);
  bytes.set(head);
  const view = new DataView(bytes.buffer);
  let at = head.length;
  const float = (v: number): void => { view.setFloat32(at, v, true); at += 4; };
  for (const mesh of meshes) {
    for (let v = 0; v < mesh.count; v++) {
      for (let c = 0; c < 3; c++) float(mesh.positions[v * 3 + c]);
      for (let c = 0; c < 3; c++) float(mesh.normals[v * 3 + c]);
      if (hasUv) {
        float(mesh.uvs ? mesh.uvs[v * 2] : 0);
        float(mesh.uvs ? 1 - mesh.uvs[v * 2 + 1] : 0);
      }
      if (hasColor) {
        for (let c = 0; c < 4; c++) {
          const linear = mesh.colors ? mesh.colors[v * 4 + c] : 1;
          bytes[at++] = Math.round((c < 3 ? linearToSrgb(linear) : linear) * 255);
        }
      }
    }
  }
  let base = 0;
  for (const mesh of meshes) {
    for (const part of mesh.parts) {
      for (let t = 0; t < part.indices.length; t += 3) {
        bytes[at++] = 3;
        for (let k = 0; k < 3; k++) { view.setUint32(at, base + part.indices[t + k], true); at += 4; }
      }
    }
    base += mesh.count;
  }
  if (meshes.length > 1) losses.add('meshes', 'all meshes were written as one');
  if (content.materials?.length) losses.add('materials', 'PLY holds no materials');
  return { bytes, losses: losses.list() };
}
