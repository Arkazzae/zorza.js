// GLB reader for the packer. Treats every file as untrusted: chunk, buffer
// view and accessor ranges are bounds-checked before any byte is read, and
// unsupported features fail with an error naming the file and the feature.

import { PackError } from '../asset/pack-format.ts';
import { mat4FromArray, mat4FromTRS, mat4Mul, quatNormalized } from './math.ts';
import type { Mat4 } from './math.ts';
import { MESHOPT_EXTENSIONS, decodeMeshopt } from './meshopt.ts';
import { DT_INT16, DT_INT32, DT_INT8, DT_UINT16, DT_UINT32, DT_UINT8, decodeDraco } from './draco.ts';
import type { DracoAttribute, DracoMesh } from './draco.ts';

const separator = ' or ';

/** Loosely typed glTF JSON; fields are validated where they are read. */
export type GltfJson = Record<string, any>;

export interface Glb {
  file: string;
  json: GltfJson;
  /** Resolved buffers: buffer 0 is the GLB BIN chunk; a meshopt fallback buffer is empty here. */
  buffers: Uint8Array[];
  /** Indices of meshopt fallback buffers: placeholders without bytes, only the parents of compressed views. */
  fallback?: ReadonlySet<number>;
  warnings: string[];
  /** What packing this file may still cost (chargeBytes, chargeSteps). */
  budget: GlbBudget;
}

/**
 * Limits on what packing one input file may cost beyond reading its own bytes (BuildOptions.budget): `bytes` of
 * arrays whose sizes come from counts the file declares, `steps` of loops whose lengths it sets. Absent fields take
 * the defaults for the file's size (defaultBudget).
 * @experimental
 */
export interface PackBudget {
  readonly bytes?: number;
  readonly steps?: number;
}

/** One parsed file's limits and what it has been charged so far, cumulatively (the counters only grow). */
export interface GlbBudget {
  readonly maxBytes: number;
  readonly maxSteps: number;
  bytes: number;
  steps: number;
}

/** Charges `bytes` about to be allocated for `what` (a short noun phrase) to the file's budget; refuses the file past it. */
export function chargeBytes(glb: Glb, bytes: number, what: string): void {
  const budget = glb.budget, total = budget.bytes + bytes;
  // A NaN or negative amount is a fault in the caller's arithmetic, never a free pass.
  if (!(bytes >= 0 && total <= budget.maxBytes)) {
    throw new GlbError(`${glb.file}: ${what} needs ${bytes} bytes, bringing the file's total to ${total}, over its budget of ${budget.maxBytes} bytes (PackBuildOptions.budget.bytes)`);
  }
  budget.bytes = total;
}

/** Charges `steps` of a loop about to run for `what` (a short noun phrase) to the file's budget; refuses the file past it. */
export function chargeSteps(glb: Glb, steps: number, what: string): void {
  const budget = glb.budget, total = budget.steps + steps;
  if (!(steps >= 0 && total <= budget.maxSteps)) {
    throw new GlbError(`${glb.file}: ${what} needs ${steps} steps, bringing the file's total to ${total}, over its budget of ${budget.maxSteps} steps (PackBuildOptions.budget.steps)`);
  }
  budget.steps = total;
}

/**
 * What the packer refuses in its input: a PackError (ARCHITECTURE §1), whose message names the file and the problem.
 * @experimental
 */
export class GlbError extends PackError {
  constructor(message: string) {
    super(message);
    this.name = 'GlbError';
  }
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/** Extensions the packer understands when they are required. */
export const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([
  'KHR_texture_transform',
  'KHR_materials_emissive_strength',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_volume',
  'KHR_materials_ior',
  'KHR_materials_dispersion',
  'KHR_materials_clearcoat',
  'KHR_materials_unlit',
  'KHR_mesh_quantization',
  'EXT_texture_webp',
  // Expanded into baked placements when packing (instancing.ts).
  'EXT_mesh_gpu_instancing',
  // Texture transform tracks become material channels of their clips (pointer.ts); other pointers are left out.
  'KHR_animation_pointer',
  // Compressed buffer views are decoded when read (meshopt.ts, bufferViewBytes below).
  ...MESHOPT_EXTENSIONS,
  // KTX2 images of Basis Universal data are decoded to pixels and stored as PNG (basis.ts, materials.ts).
  'KHR_texture_basisu',
  'KHR_draco_mesh_compression',
]);

export const REJECTED_EXTENSIONS: Readonly<Record<string, string>> = {
};

/**
 * The budget of a file of `inputBytes` (with its sidecars): clamp(floor, ratio × bytes, cap) for bytes and for steps.
 * The ratios stand above the most any legitimate model needed per byte of its file, the floors let a small file decode
 * one large image, and the caps keep a large file from asking for more than a page can give.
 */
export function defaultBudget(inputBytes: number): { bytes: number; steps: number } {
  const clamp = (floor: number, value: number, cap: number): number => Math.min(cap, Math.max(floor, Math.ceil(value)));
  return {
    bytes: clamp(BUDGET_BYTES_FLOOR, BUDGET_BYTES_PER_BYTE * inputBytes, BUDGET_BYTES_CAP),
    steps: clamp(BUDGET_STEPS_FLOOR, BUDGET_STEPS_PER_BYTE * inputBytes, BUDGET_STEPS_CAP),
  };
}

export const BUDGET_BYTES_PER_BYTE = 1024;
export const BUDGET_BYTES_FLOOR = 256 * 2 ** 20;
export const BUDGET_BYTES_CAP = 2 * 2 ** 30;
export const BUDGET_STEPS_PER_BYTE = 1024;
export const BUDGET_STEPS_FLOOR = 2 ** 23;
export const BUDGET_STEPS_CAP = 2 ** 30;

/** Parses a GLB; `budget` limits what packing it may cost (default: defaultBudget of its length). */
export function parseGlb(bytes: Uint8Array, file: string, options: { budget?: { bytes: number; steps: number } } = {}): Glb {
  const fail = (msg: string): never => {
    throw new GlbError(`${file}: ${msg}`);
  };
  if (bytes.length < 20) fail(`not a GLB (only ${bytes.length} bytes)`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) fail("not a GLB (missing 'glTF' magic)");
  const version = dv.getUint32(4, true);
  if (version !== 2) fail(`unsupported GLB container version ${version}`);
  const total = dv.getUint32(8, true);
  if (total > bytes.length) fail(`GLB header says ${total} bytes but the file has ${bytes.length} (truncated)`);
  if (total < 20) fail(`GLB header length ${total} is too small`);

  let json: GltfJson | null = null;
  let bin: Uint8Array | null = null;
  let pos = 12;
  let chunkIndex = 0;
  while (pos < total) {
    if (pos + 8 > total) fail(`chunk header at byte ${pos} runs past the end of the file`);
    const len = dv.getUint32(pos, true);
    const type = dv.getUint32(pos + 4, true);
    const start = pos + 8;
    if (len > total - start) fail(`chunk ${chunkIndex} (${len} bytes at ${start}) runs past the end of the file`);
    const data = bytes.subarray(start, start + len);
    if (chunkIndex === 0) {
      if (type !== CHUNK_JSON) fail('first chunk is not JSON');
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
      } catch (e) {
        fail(`JSON chunk is not valid UTF-8 JSON (${(e as Error).message})`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail('JSON chunk is not an object');
      json = parsed as GltfJson;
    } else if (type === CHUNK_BIN) {
      if (bin) fail('more than one BIN chunk');
      bin = data;
    }
    // Unknown chunk types are skipped, as the spec requires.
    pos = start + len;
    pos = (pos + 3) & ~3;
    chunkIndex++;
  }
  if (!json) fail('missing JSON chunk');
  const j = json as GltfJson;

  const asset = j.asset;
  if (typeof asset !== 'object' || asset === null || typeof asset.version !== 'string') fail('missing asset.version');
  if (!/^2\.\d+$/.test(asset.version)) fail(`unsupported glTF version ${asset.version}`);
  if (asset.minVersion !== undefined && asset.minVersion !== '2.0') fail(`requires glTF minVersion ${asset.minVersion}`);

  const warnings: string[] = [];
  const required: unknown[] = Array.isArray(j.extensionsRequired) ? j.extensionsRequired : [];
  const used: unknown[] = Array.isArray(j.extensionsUsed) ? j.extensionsUsed : [];
  for (const ext of required) {
    const name = String(ext);
    if (Object.hasOwn(REJECTED_EXTENSIONS, name)) fail(`requires ${name} (${REJECTED_EXTENSIONS[name]}), which the packer does not support`);
    if (!SUPPORTED_EXTENSIONS.has(name)) fail(`requires extension ${name}, which the packer does not support`);
  }
  for (const ext of used) {
    const name = String(ext);
    if (!SUPPORTED_EXTENSIONS.has(name)) warnings.push(`${file}: ignores extension ${name}`);
  }

  for (const key of ['nodes', 'meshes', 'accessors', 'bufferViews', 'buffers', 'materials', 'textures', 'images',
    'samplers', 'skins', 'animations', 'scenes']) {
    if (j[key] !== undefined && !Array.isArray(j[key])) fail(`'${key}' is not an array`);
  }

  const buffers: Uint8Array[] = [];
  const fallback = new Set<number>();
  const bufferDefs: any[] = j.buffers ?? [];
  const meshoptRequired = MESHOPT_EXTENSIONS.some((name) => required.includes(name));
  for (let i = 0; i < bufferDefs.length; i++) {
    const b = bufferDefs[i];
    if (typeof b !== 'object' || b === null) fail(`buffers[${i}] is not an object`);
    if (b.uri !== undefined) {
      fail(`buffers[${i}] references '${String(b.uri).slice(0, 40)}': external and data URIs are not supported (embed buffers in the GLB)`);
    }
    // A meshopt fallback buffer: tagged `fallback: true`, or untagged where the extension is required. Never read.
    if (i !== 0 && (meshoptRequired || MESHOPT_EXTENSIONS.some((name) => b.extensions?.[name]?.fallback === true))) {
      if (!Number.isSafeInteger(b.byteLength) || b.byteLength < 0) fail(`buffers[${i}].byteLength ${b.byteLength} is not a length`);
      fallback.add(i);
      buffers.push(new Uint8Array(0));
      continue;
    }
    if (i !== 0) fail(`buffers[${i}] has no URI; only buffer 0 may refer to the GLB BIN chunk`);
    if (!bin) throw new GlbError(`${file}: buffers[0] refers to the BIN chunk but the file has none`);
    const byteLength = b.byteLength;
    if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > bin.length) {
      fail(`buffers[0].byteLength ${byteLength} exceeds the BIN chunk (${bin.length} bytes)`);
    }
    buffers.push(bin.subarray(0, byteLength));
  }
  const limits = options.budget ?? defaultBudget(bytes.length);
  const budget: GlbBudget = { maxBytes: limits.bytes, maxSteps: limits.steps, bytes: 0, steps: 0 };
  return { file, json: j, buffers, ...(fallback.size > 0 ? { fallback } : {}), warnings, budget };
}

// ---------------------------------------------------------------------------
// Buffer views and accessors

// The tables below are looked up with values from the file only through their own keys (Object.hasOwn): an inherited
// name such as 'constructor' must find nothing, as an unknown value does.
const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
/** No accessor in a prepared asset comes close; guards allocations from hostile counts. */
const MAX_ACCESSOR_COUNT = 1 << 26;

function glbFail(glb: Glb, msg: string): never {
  throw new GlbError(`${glb.file}: ${msg}`);
}

export function bufferViewBytes(glb: Glb, index: unknown, what: string): Uint8Array {
  const views: any[] = glb.json.bufferViews ?? [];
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= views.length) {
    glbFail(glb, `${what} refers to missing bufferView ${String(index)}`);
  }
  const v = views[index as number];
  if (typeof v !== 'object' || v === null) glbFail(glb, `bufferViews[${index}] is not an object`);
  const buf = glb.buffers[v.buffer];
  if (!Number.isInteger(v.buffer) || !buf) glbFail(glb, `bufferViews[${index}] refers to missing buffer ${v.buffer}`);
  const placeholder = glb.fallback?.has(v.buffer) === true;
  const size: number = placeholder ? glb.json.buffers[v.buffer].byteLength : buf.length;
  const off = v.byteOffset ?? 0;
  const len = v.byteLength;
  if (!Number.isInteger(off) || off < 0 || !Number.isInteger(len) || len < 0 || off + len > size) {
    glbFail(glb, `bufferViews[${index}] (offset ${off}, length ${len}) is outside buffer ${v.buffer} (${size} bytes)`);
  }
  const decoded = meshoptViewBytes(glb, index as number, v);
  if (decoded) return decoded;
  if (placeholder) glbFail(glb, `bufferViews[${index}] reads buffers[${v.buffer}], a meshopt fallback buffer without bytes, but is not compressed`);
  return buf.subarray(off, off + len);
}

/**
 * Decoded meshopt streams of each parsed file, by the stream's range and the parameters it is decoded with: a view read
 * by several accessors, and every view that names the same stream the same way, is decoded and charged once.
 */
const decodedViews = new WeakMap<Glb, Map<string, Uint8Array>>();

/**
 * The decoded bytes of a view compressed with EXT_ or KHR_meshopt_compression, null for any other view. The
 * stream comes from the extension's own buffer range; meshopt.ts checks and decodes it.
 */
function meshoptViewBytes(glb: Glb, index: number, v: any): Uint8Array | null {
  const names = MESHOPT_EXTENSIONS.filter((name) => v.extensions?.[name] !== undefined);
  if (names.length === 0) return null;
  const where = `bufferViews[${index}]`;
  if (names.length > 1) glbFail(glb, `${where} uses both EXT_meshopt_compression and KHR_meshopt_compression`);
  const name = names[0];
  const ext = v.extensions[name];
  if (typeof ext !== 'object' || ext === null) glbFail(glb, `${where} ${name} is not an object`);
  const source = glb.buffers[ext.buffer];
  if (!Number.isInteger(ext.buffer) || !source) glbFail(glb, `${where} ${name} refers to missing buffer ${ext.buffer}`);
  if (glb.fallback?.has(ext.buffer)) glbFail(glb, `${where} ${name} reads buffers[${ext.buffer}], a fallback buffer without bytes`);
  const off = ext.byteOffset ?? 0;
  const len = ext.byteLength;
  if (!Number.isInteger(off) || off < 0 || !Number.isInteger(len) || len < 0 || off + len > source.length) {
    glbFail(glb, `${where} ${name} (offset ${off}, length ${len}) is outside buffer ${ext.buffer} (${source.length} bytes)`);
  }
  let cache = decodedViews.get(glb);
  if (!cache) decodedViews.set(glb, (cache = new Map()));
  // The view's own length and stride are in the key: a view that differs from the stream's is checked by the decoder.
  const key = JSON.stringify([name, ext.buffer, off, len, ext.count, ext.byteStride, ext.mode, ext.filter, v.byteLength, v.byteStride]);
  const cached = cache.get(key);
  if (cached) return cached;
  // The view's byteLength (an integer, checked by bufferViewBytes) is what the decoder allocates, or it refuses.
  chargeBytes(glb, v.byteLength, `${where} (${name})`);
  const bytes = decodeMeshopt({
    extension: name,
    data: source.subarray(off, off + len),
    count: ext.count,
    byteStride: ext.byteStride,
    mode: ext.mode,
    filter: ext.filter,
    viewByteLength: v.byteLength,
    viewByteStride: v.byteStride,
  }, (msg) => glbFail(glb, `${where} (${name}): ${msg}`));
  cache.set(key, bytes);
  return bytes;
}

interface AccessorInfo {
  componentType: number;
  components: number;
  count: number;
  normalized: boolean;
  /** null when the accessor has no bufferView (all zeros). */
  view: DataView | null;
  byteOffset: number;
  stride: number;
  /** Elements the accessor's sparse storage replaces, ascending, and their values (tightly packed); null without. */
  sparse: { indices: Uint32Array; values: DataView; valuesOffset: number } | null;
}

export interface AccessorReadOptions {
  /**
   * Accept an accessor without bufferView and without sparse storage as all zeros. Only where its count is
   * checked against a real vertex count right after (morph targets), so a tiny file cannot ask for a huge array.
   */
  implicitZeros?: boolean;
  /**
   * A Draco primitive's decoded accessors (dracoAccessors): an accessor found here takes these bytes, tightly packed
   * in its own component type, in place of its bufferView, as KHR_draco_mesh_compression requires.
   */
  draco?: ReadonlyMap<number, Uint8Array>;
}

/** glTF sparse storage: `count` elements whose indices and values come from their own buffer views. */
function sparseInfo(glb: Glb, a: any, where: string, count: number, elementSize: number): AccessorInfo['sparse'] {
  const s = a.sparse;
  if (typeof s !== 'object' || s === null) glbFail(glb, `${where} has a sparse property that is not an object`);
  const n = s.count;
  if (!Number.isInteger(n) || n < 1 || n > count) glbFail(glb, `${where} has sparse count ${n} for ${count} elements`);
  const idx = s.indices, val = s.values;
  if (typeof idx !== 'object' || idx === null || typeof val !== 'object' || val === null) {
    glbFail(glb, `${where} sparse storage needs indices and values`);
  }
  const indexSize = idx.componentType === 5121 ? 1 : idx.componentType === 5123 ? 2 : idx.componentType === 5125 ? 4 : 0;
  if (indexSize === 0) glbFail(glb, `${where} sparse indices have componentType ${idx.componentType}; glTF allows unsigned byte, short or int`);
  const indexBytes = bufferViewBytes(glb, idx.bufferView, `${where} sparse indices`);
  const indexOffset = idx.byteOffset ?? 0;
  if (!Number.isInteger(indexOffset) || indexOffset < 0 || indexOffset + n * indexSize > indexBytes.length) {
    glbFail(glb, `${where} sparse indices need ${n * indexSize} bytes at offset ${indexOffset} of a ${indexBytes.length}-byte bufferView`);
  }
  const iv = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
  const indices = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const p = indexOffset + i * indexSize;
    const k = indexSize === 1 ? iv.getUint8(p) : indexSize === 2 ? iv.getUint16(p, true) : iv.getUint32(p, true);
    if (k >= count) glbFail(glb, `${where} sparse index ${k} at ${i} is out of range (${count} elements)`);
    if (i > 0 && k <= indices[i - 1]) glbFail(glb, `${where} sparse indices do not strictly increase at ${i}`);
    indices[i] = k;
  }
  const valueBytes = bufferViewBytes(glb, val.bufferView, `${where} sparse values`);
  const valuesOffset = val.byteOffset ?? 0;
  if (!Number.isInteger(valuesOffset) || valuesOffset < 0 || valuesOffset + n * elementSize > valueBytes.length) {
    glbFail(glb, `${where} sparse values need ${n * elementSize} bytes at offset ${valuesOffset} of a ${valueBytes.length}-byte bufferView`);
  }
  return { indices, values: new DataView(valueBytes.buffer, valueBytes.byteOffset, valueBytes.byteLength), valuesOffset };
}

function accessorInfo(glb: Glb, index: unknown, what: string, options: AccessorReadOptions = {}): AccessorInfo {
  const accessors: any[] = glb.json.accessors ?? [];
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= accessors.length) {
    glbFail(glb, `${what} refers to missing accessor ${String(index)}`);
  }
  const a = accessors[index as number];
  const where = `accessors[${index}] (${what})`;
  if (typeof a !== 'object' || a === null) glbFail(glb, `${where} is not an object`);
  // A component type is a number: the string '5121' is not one, though it names a key of the table.
  const size = typeof a.componentType === 'number' && Object.hasOwn(COMPONENT_SIZE, a.componentType) ? COMPONENT_SIZE[a.componentType] : 0;
  if (!size) glbFail(glb, `${where} has unknown componentType ${a.componentType}`);
  const components = typeof a.type === 'string' && Object.hasOwn(TYPE_COMPONENTS, a.type) ? TYPE_COMPONENTS[a.type] : 0;
  if (!components) glbFail(glb, `${where} has unknown type ${a.type}`);
  if (a.type.startsWith('MAT') && a.componentType !== 5126) {
    glbFail(glb, `${where} is a ${a.type} with non-float components, which the packer does not support`);
  }
  const count = a.count;
  if (!Number.isInteger(count) || count < 1 || count > MAX_ACCESSOR_COUNT) glbFail(glb, `${where} has invalid count ${count}`);
  const normalized = a.normalized === true;
  if (normalized && (a.componentType === 5125 || a.componentType === 5126)) {
    glbFail(glb, `${where} is normalized with componentType ${a.componentType}, which glTF forbids`);
  }
  const elementSize = size * components;
  const sparse = a.sparse === undefined ? null : sparseInfo(glb, a, where, count, elementSize);
  const decoded = options.draco?.get(index as number);
  if (decoded) {
    const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    return { componentType: a.componentType, components, count, normalized, view, byteOffset: 0, stride: elementSize, sparse };
  }
  if (a.bufferView === undefined) {
    // Implicit zeros are a sparse base or a morph target's unmoved attribute; anywhere else they would only
    // let a tiny file request a huge allocation.
    if (!sparse && !options.implicitZeros) glbFail(glb, `${where} has no bufferView (implicit zeros), which the packer does not support`);
    return { componentType: a.componentType, components, count, normalized, view: null, byteOffset: 0, stride: elementSize, sparse };
  }
  const bytes = bufferViewBytes(glb, a.bufferView, where);
  const bv = glb.json.bufferViews[a.bufferView];
  let stride = elementSize;
  if (bv.byteStride !== undefined) {
    const s = bv.byteStride;
    if (!Number.isInteger(s) || s < 4 || s > 252 || s % 4 !== 0) glbFail(glb, `bufferViews[${a.bufferView}].byteStride ${s} is invalid`);
    if (s < elementSize) glbFail(glb, `${where}: byteStride ${s} is smaller than the element size ${elementSize}`);
    stride = s;
  }
  const off = a.byteOffset ?? 0;
  if (!Number.isInteger(off) || off < 0) glbFail(glb, `${where} has invalid byteOffset ${off}`);
  const end = off + stride * (count - 1) + elementSize;
  if (end > bytes.length) {
    glbFail(glb, `${where} needs ${end} bytes but bufferView ${a.bufferView} has ${bytes.length}`);
  }
  return {
    componentType: a.componentType,
    components,
    count,
    normalized,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    byteOffset: off,
    stride,
    sparse,
  };
}

function readComponent(view: DataView, pos: number, type: number): number {
  switch (type) {
    case 5120: return view.getInt8(pos);
    case 5121: return view.getUint8(pos);
    case 5122: return view.getInt16(pos, true);
    case 5123: return view.getUint16(pos, true);
    case 5125: return view.getUint32(pos, true);
    default: return view.getFloat32(pos, true);
  }
}

function normalizeComponent(v: number, type: number): number {
  switch (type) {
    case 5120: return Math.max(v / 127, -1);
    case 5121: return v / 255;
    case 5122: return Math.max(v / 32767, -1);
    case 5123: return v / 65535;
    default: return v;
  }
}

export interface FloatAccessor {
  data: Float32Array;
  count: number;
  components: number;
}

/**
 * Reads any accessor as floats: normalised integers map to [0, 1] / [−1, 1]
 * as glTF specifies, other integers keep their value (KHR_mesh_quantization).
 * `types` lists the accepted accessor types. Always returns a fresh array, so
 * accessors shared between primitives are never mutated through each other.
 */
export function readFloatAccessor(glb: Glb, index: unknown, what: string, types: readonly string[], options: AccessorReadOptions = {}): FloatAccessor {
  const info = accessorInfo(glb, index, what, options);
  const type = glb.json.accessors[index as number].type;
  if (!types.includes(type)) glbFail(glb, `accessors[${index}] (${what}) is ${type}, expected ${types.join(separator)}`);
  const n = info.components;
  chargeAccessor(glb, info, index, what);
  const out = new Float32Array(info.count * n);
  const size = COMPONENT_SIZE[info.componentType];
  const read = (view: DataView, base: number, at: number): void => {
    for (let c = 0; c < n; c++) {
      let v = readComponent(view, base + c * size, info.componentType);
      if (info.normalized) v = normalizeComponent(v, info.componentType);
      out[at + c] = v;
    }
  };
  if (info.view) for (let i = 0; i < info.count; i++) read(info.view, info.byteOffset + i * info.stride, i * n);
  const sp = info.sparse;
  if (sp) for (let i = 0; i < sp.indices.length; i++) read(sp.values, sp.valuesOffset + i * n * size, sp.indices[i] * n);
  return { data: out, count: info.count, components: n };
}

/**
 * An accessor read into 4-byte elements: its count is the file's word, backed by bytes or not (sparse storage over
 * implicit zeros, zero-filled targets), and every read is a fresh array.
 */
function chargeAccessor(glb: Glb, info: AccessorInfo, index: unknown, what: string): void {
  chargeBytes(glb, info.count * info.components * 4, `accessors[${index}] (${what})`);
  chargeSteps(glb, info.count, `accessors[${index}] (${what})`);
}

/** Reads an unsigned-integer accessor (indices, joints). */
export function readUintAccessor(
  glb: Glb, index: unknown, what: string, types: readonly string[], options: AccessorReadOptions = {},
): { data: Uint32Array; count: number; components: number } {
  const info = accessorInfo(glb, index, what, options);
  const acc = glb.json.accessors[index as number];
  if (!types.includes(acc.type)) glbFail(glb, `accessors[${index}] (${what}) is ${acc.type}, expected ${types.join(separator)}`);
  if (info.componentType !== 5121 && info.componentType !== 5123 && info.componentType !== 5125) {
    glbFail(glb, `accessors[${index}] (${what}) has componentType ${info.componentType}, expected an unsigned integer type`);
  }
  if (info.normalized) glbFail(glb, `accessors[${index}] (${what}) must not be normalized`);
  const n = info.components;
  chargeAccessor(glb, info, index, what);
  const out = new Uint32Array(info.count * n);
  const size = COMPONENT_SIZE[info.componentType];
  if (info.view) {
    for (let i = 0; i < info.count; i++) {
      const base = info.byteOffset + i * info.stride;
      for (let c = 0; c < n; c++) out[i * n + c] = readComponent(info.view, base + c * size, info.componentType);
    }
  }
  const sp = info.sparse;
  if (sp) {
    for (let i = 0; i < sp.indices.length; i++) {
      for (let c = 0; c < n; c++) out[sp.indices[i] * n + c] = readComponent(sp.values, sp.valuesOffset + (i * n + c) * size, info.componentType);
    }
  }
  return { data: out, count: info.count, components: n };
}

/** componentType and normalized flag of an accessor (validated by the readers above). */
export function accessorFormat(glb: Glb, index: number): { componentType: number; normalized: boolean } {
  const a = glb.json.accessors[index];
  return { componentType: a.componentType, normalized: a.normalized === true };
}

// ---------------------------------------------------------------------------
// Draco primitives

const DRACO = 'KHR_draco_mesh_compression';

/** Decoded Draco streams of each parsed file, by the extension's bufferView, so primitives sharing one decode it once. */
const decodedDraco = new WeakMap<Glb, Map<number, DracoMesh>>();
/** Each Draco primitive's accessor bytes, made once however many nodes place the primitive. */
const dracoPrimitives = new WeakMap<object, ReadonlyMap<number, Uint8Array>>();

/** Smallest and largest value of each glTF integer component type. */
const COMPONENT_RANGE: Record<number, [number, number]> = {
  5120: [-128, 127], 5121: [0, 255], 5122: [-32768, 32767], 5123: [0, 65535], 5125: [0, 0xffffffff],
};
/** The largest value of each Draco integer data type, which a normalized attribute divides by. */
const DRACO_NORMALIZE: Record<number, number> = {
  [DT_INT8]: 127, [DT_UINT8]: 255, [DT_INT16]: 32767, [DT_UINT16]: 65535, [DT_INT32]: 2147483647, [DT_UINT32]: 0xffffffff,
};

/**
 * For a primitive with KHR_draco_mesh_compression: its indices and the attributes the extension names, decoded and
 * written tightly in each accessor's own component type, keyed by accessor index, for AccessorReadOptions.draco on
 * every read of the primitive. null for a primitive without the extension. Attributes the extension does not name
 * are read from their own buffer views, as the extension says.
 *
 * The extension allows TRIANGLES and TRIANGLE_STRIP ("the mesh data will be decoded accordingly") and requires the
 * accessors to "match the decompressed data". A Draco stream holds faces only, so the decompressed data is a
 * triangle list under either mode: the indices accessor holds 3 × faces indices, and they are drawn as triangles
 * (primitives.ts). A strip reading would make 3 × faces − 2 triangles that no stream encodes.
 */
export function dracoAccessors(glb: Glb, prim: any, where: string): ReadonlyMap<number, Uint8Array> | null {
  const ext = prim.extensions?.[DRACO];
  if (ext === undefined) return null;
  const known = dracoPrimitives.get(prim);
  if (known) return known;
  const fail = (msg: string): never => glbFail(glb, `${where} (${DRACO}): ${msg}`);
  if (typeof ext !== 'object' || ext === null) fail('is not an object');
  const mode = prim.mode ?? 4;
  if (mode !== 4 && mode !== 5) fail(`is on a primitive of mode ${mode}; the extension allows TRIANGLES (4) and TRIANGLE_STRIP (5)`);
  const names = ext.attributes;
  if (typeof names !== 'object' || names === null || Array.isArray(names)) fail('has no attributes object');
  const attrs = typeof prim.attributes === 'object' && prim.attributes !== null ? prim.attributes : {};
  const accessors: any[] = glb.json.accessors ?? [];
  const accessorOf = (index: unknown, what: string): any => {
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= accessors.length) fail(`${what} refers to missing accessor ${String(index)}`);
    const a = accessors[index as number];
    const at = `accessors[${index}] (${what})`;
    if (typeof a !== 'object' || a === null) fail(`${at} is not an object`);
    if (typeof a.componentType !== 'number' || !Object.hasOwn(COMPONENT_SIZE, a.componentType)) fail(`${at} has unknown componentType ${a.componentType}`);
    if (typeof a.type !== 'string' || !Object.hasOwn(TYPE_COMPONENTS, a.type)) fail(`${at} has unknown type ${a.type}`);
    if (!Number.isInteger(a.count) || a.count < 1 || a.count > MAX_ACCESSOR_COUNT) fail(`${at} has invalid count ${a.count}`);
    return a;
  };
  if (prim.indices === undefined) fail('is on a primitive without indices; the extension decodes indexed triangles, and their count comes from the indices accessor');
  const indices = accessorOf(prim.indices, 'indices');
  if (indices.count % 3 !== 0) fail(`needs whole triangles, but the indices accessor has ${indices.count} elements`);
  const entries = Object.entries(names);
  if (entries.length === 0) fail('names no attributes');
  let points = 0;
  for (const [name, id] of entries) {
    if (!Number.isInteger(id) || (id as number) < 0) fail(`gives attribute ${name} the id ${String(id)}, not a non-negative integer`);
    if (!Object.hasOwn(attrs, name)) fail(`names attribute ${name}, which the primitive does not have`);
    const a = accessorOf(attrs[name], name);
    if (points === 0) points = a.count;
    else if (a.count !== points) fail(`attribute ${name} has ${a.count} elements but ${entries[0][0]} has ${points}`);
  }
  const mesh = decodedMesh(glb, ext.bufferView, indices.count / 3, points, where, fail);
  // The accessors' own copies count too: each primitive on a shared stream makes its own.
  let copies = indices.count * COMPONENT_SIZE[indices.componentType], values = indices.count;
  for (const [name] of entries) {
    const a = accessors[attrs[name]];
    copies += a.count * TYPE_COMPONENTS[a.type] * COMPONENT_SIZE[a.componentType];
    values += a.count * TYPE_COMPONENTS[a.type];
  }
  chargeBytes(glb, copies, `${where} (${DRACO}) accessors`);
  chargeSteps(glb, values, `${where} (${DRACO}) accessors`);
  const out = new Map<number, Uint8Array>();
  out.set(prim.indices, writeIndices(mesh.indices, indices.componentType, fail));
  for (const [name, id] of entries) {
    const index = attrs[name] as number;
    if (out.has(index)) fail(`attribute ${name} uses accessors[${index}], which already holds other decoded data`);
    const a = mesh.attributes.find((x) => x.uniqueId === id);
    if (!a) fail(`gives attribute ${name} the id ${id}, which the decoded mesh does not have (it has ${mesh.attributes.map((x) => x.uniqueId).join(', ') || 'none'})`);
    out.set(index, writeAttribute(a as DracoAttribute, accessors[index], `attribute ${name} (accessors[${index}])`, fail));
  }
  dracoPrimitives.set(prim, out);
  return out;
}

/** The decoded stream of a bufferView, decoded once per file; every primitive that shares it must agree on its counts. */
function decodedMesh(glb: Glb, view: unknown, faces: number, points: number, where: string, fail: (msg: string) => never): DracoMesh {
  let cache = decodedDraco.get(glb);
  if (!cache) decodedDraco.set(glb, (cache = new Map()));
  let mesh = cache.get(view as number);
  if (!mesh) {
    const bytes = bufferViewBytes(glb, view, `${where} ${DRACO}`);
    const at = `${where} (${DRACO})`;
    mesh = decodeDraco(bytes, { faces, points }, fail, {
      bytes: (n, what) => chargeBytes(glb, n, `${at} ${what}`),
      steps: (n, what) => chargeSteps(glb, n, `${at} ${what}`),
    });
    cache.set(view as number, mesh);
  }
  if (mesh.indices.length !== faces * 3) fail(`decodes to ${mesh.indices.length / 3} triangles, but the indices accessor has ${faces}`);
  if (mesh.points !== points) fail(`decodes to ${mesh.points} points, but the attribute accessors have ${points}`);
  return mesh;
}

/** Decoded indices in the indices accessor's unsigned type. */
function writeIndices(indices: Uint32Array, componentType: number, fail: (msg: string) => never): Uint8Array {
  const size = componentType === 5121 ? 1 : componentType === 5123 ? 2 : componentType === 5125 ? 4 : 0;
  if (size === 0) fail(`needs an indices accessor of unsigned byte, short or int, not componentType ${componentType}`);
  const max = COMPONENT_RANGE[componentType][1];
  const out = new Uint8Array(indices.length * size);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (v > max) fail(`decodes index ${v}, which the indices accessor's componentType ${componentType} cannot hold`);
    if (size === 1) out[i] = v;
    else if (size === 2) dv.setUint16(i * 2, v, true);
    else dv.setUint32(i * 4, v, true);
  }
  return out;
}

/**
 * A decoded attribute in its accessor's component type. Floats (quantized, normal and generic attributes) go to a
 * float accessor as they are, or to a normalized integer one rounded to its grid; integers go to an integer accessor
 * as they are, if they fit it, or to a float accessor as their value, divided by the Draco type's largest value when
 * the attribute is normalized.
 */
function writeAttribute(a: DracoAttribute, acc: any, what: string, fail: (msg: string) => never): Uint8Array {
  const components = TYPE_COMPONENTS[acc.type];
  if (components !== a.components) fail(`${what} is ${acc.type}, but the decoded attribute has ${a.components} components`);
  const ct = acc.componentType;
  const values = a.values;
  const floats = values instanceof Float32Array;
  const out = new Uint8Array(values.length * COMPONENT_SIZE[ct]);
  const dv = new DataView(out.buffer);
  if (ct === 5126) {
    const unsigned = a.dataType === DT_UINT32;
    const scale = !floats && a.normalized ? DRACO_NORMALIZE[a.dataType] : 1;
    if (!floats && scale === undefined) fail(`${what}: the decoded attribute is normalized data type ${a.dataType}, which has no integer range`);
    for (let k = 0; k < values.length; k++) {
      let v = floats || !unsigned ? values[k] : values[k] >>> 0;
      if (!floats && a.normalized) v = Math.max(v / scale, -1);
      dv.setFloat32(k * 4, v, true);
    }
    return out;
  }
  const [lo, hi] = COMPONENT_RANGE[ct];
  if (floats && acc.normalized !== true) fail(`${what} has componentType ${ct} without normalized, but the decoded attribute holds floats`);
  for (let k = 0; k < values.length; k++) {
    let v: number;
    if (floats) {
      v = Math.round(Math.min(1, Math.max(lo < 0 ? -1 : 0, values[k])) * hi);
    } else {
      v = a.dataType === DT_UINT32 ? values[k] >>> 0 : values[k];
      if (v < lo || v > hi) fail(`${what} has componentType ${ct}, which cannot hold the decoded value ${v}`);
    }
    if (ct === 5120) dv.setInt8(k, v);
    else if (ct === 5121) dv.setUint8(k, v);
    else if (ct === 5122) dv.setInt16(k * 2, v, true);
    else if (ct === 5123) dv.setUint16(k * 2, v, true);
    else dv.setUint32(k * 4, v, true);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Node hierarchy

export interface NodeInfo {
  /** Parent node index or −1. */
  parent: Int32Array;
  /** Local matrix per node. */
  local: Mat4[];
  /** World matrix per node (rest pose), for nodes reachable from the scene. */
  world: (Mat4 | null)[];
  /** Nodes reachable from the scene, parents before children, in document order. */
  order: number[];
  /** Local TRS per node (decomposed later when only a matrix is given). */
  trs: ({ t: number[]; r: number[]; s: number[] } | null)[];
}

function finiteArray(v: unknown, n: number): v is number[] {
  return Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

export function readNodes(glb: Glb): NodeInfo {
  const nodes: any[] = glb.json.nodes ?? [];
  const n = nodes.length;
  const parent = new Int32Array(n).fill(-1);
  const local: Mat4[] = [];
  const trs: ({ t: number[]; r: number[]; s: number[] } | null)[] = [];
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    if (typeof node !== 'object' || node === null) glbFail(glb, `nodes[${i}] is not an object`);
    const children = node.children ?? [];
    if (!Array.isArray(children)) glbFail(glb, `nodes[${i}].children is not an array`);
    for (const c of children) {
      if (!Number.isInteger(c) || c < 0 || c >= n) glbFail(glb, `nodes[${i}] has missing child ${c}`);
      if (c === i) glbFail(glb, `nodes[${i}] is its own child`);
      if (parent[c] !== -1) glbFail(glb, `nodes[${c}] has more than one parent (${parent[c]} and ${i})`);
      parent[c] = i;
    }
    if (node.matrix !== undefined) {
      if (!finiteArray(node.matrix, 16)) glbFail(glb, `nodes[${i}].matrix is not 16 finite numbers`);
      local.push(mat4FromArray(node.matrix));
      trs.push(null);
    } else {
      const t = node.translation ?? [0, 0, 0];
      const r = node.rotation ?? [0, 0, 0, 1];
      const s = node.scale ?? [1, 1, 1];
      if (!finiteArray(t, 3)) glbFail(glb, `nodes[${i}].translation is not 3 finite numbers`);
      if (!finiteArray(r, 4)) glbFail(glb, `nodes[${i}].rotation is not 4 finite numbers`);
      if (!finiteArray(s, 3)) glbFail(glb, `nodes[${i}].scale is not 3 finite numbers`);
      const rn = quatNormalized(r);
      if (!rn) glbFail(glb, `nodes[${i}].rotation is a zero quaternion`);
      local.push(mat4FromTRS(t, rn, s));
      trs.push({ t: [...t], r: rn, s: [...s] });
    }
  }
  // Cycle check: walking up from any node must reach a root. Each node is walked once (1 on the current walk, 2 once
  // it is known to reach a root), so a chain costs its length and not its length squared.
  chargeSteps(glb, n, `the hierarchy of ${n} nodes`);
  const state = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let p = i;
    while (p !== -1 && state[p] === 0) { state[p] = 1; p = parent[p]; }
    if (p !== -1 && state[p] === 1) glbFail(glb, `node hierarchy has a cycle through nodes[${i}]`);
    for (let q = i; q !== -1 && state[q] === 1; q = parent[q]) state[q] = 2;
  }

  const scenes: any[] = glb.json.scenes ?? [];
  let roots: number[];
  if (scenes.length > 0) {
    const si = glb.json.scene ?? 0;
    if (!Number.isInteger(si) || si < 0 || si >= scenes.length) glbFail(glb, `scene ${si} does not exist`);
    if (typeof scenes[si] !== 'object' || scenes[si] === null) glbFail(glb, `scenes[${si}] is not an object`);
    roots = scenes[si].nodes ?? [];
    if (!Array.isArray(roots)) glbFail(glb, `scenes[${si}].nodes is not an array`);
    for (const r of roots) {
      if (!Number.isInteger(r) || r < 0 || r >= n) glbFail(glb, `scenes[${si}] refers to missing node ${r}`);
      if (parent[r] !== -1) glbFail(glb, `scenes[${si}] lists nodes[${r}], which is not a root`);
    }
  } else {
    roots = [];
    for (let i = 0; i < n; i++) if (parent[i] === -1) roots.push(i);
  }

  const world: (Mat4 | null)[] = new Array(n).fill(null);
  const order: number[] = [];
  const stack: number[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  while (stack.length > 0) {
    const i = stack.pop() as number;
    if (world[i]) glbFail(glb, `nodes[${i}] is reachable twice from the scene`);
    world[i] = parent[i] === -1 ? local[i] : mat4Mul(world[parent[i]] as Mat4, local[i]);
    order.push(i);
    const children: number[] = nodes[i].children ?? [];
    for (let c = children.length - 1; c >= 0; c--) stack.push(children[c]);
  }
  return { parent, local, world, order, trs };
}
