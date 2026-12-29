// analyzeAsset's reading of a GLB (and of glTF JSON, assembled into one by glbFromGltf). It reads the glTF structure
// itself and never runs the packer, so a file the packer refuses can still be described. Every range is checked and
// every allocation charged to the file's budget, as when packing (glb.ts).
//
// Reference: glTF 2.0 specification (buffers, accessors, meshes, node transforms), KHR_texture_transform,
// EXT_mesh_gpu_instancing, EXT_ and KHR_meshopt_compression, KHR_draco_mesh_compression; KTX 2.0 (header fields).

import { vertexStrideOf, UINT16_MAX_VERTICES } from '../asset/pack-format.ts';
import {
  canonicalJson, complete, duplicates, finding, fullMipLevels, gpuEstimate, triangleAreas, uniqueNames, TexelDensity,
  INSTANCING_MIN_PLACEMENTS,
  type AnalysisAnimation, type AnalysisBytes, type AnalysisFinding, type AnalysisGeometry, type AnalysisMaterial, type AnalysisMesh,
  type AnalysisTexture, type AnalysisVariant, type AssetAnalysis,
} from './analysis.ts';
import {
  AUTHORED_EXTENSIONS, SUPPORTED_EXTENSIONS, GlbError, bufferViewBytes, chargeBytes, chargeSteps, parseGlb, readFloatAccessor, readUintAccessor,
  type Glb, type GltfJson,
} from './glb.ts';
import { INSTANCING_EXTENSION } from './instancing.ts';
import { isKtx2 } from './basis-ktx2.ts';
import { sniffImage } from './materials.ts';
import { readMaterialVariants } from './material-variants.ts';
import { mat4Det3, mat4FromArray, mat4FromTRS, mat4Mul, quatNormalized, type Mat4 } from './math.ts';
import { MAX_PNG_SIDE } from './limits.ts';
import { MESHOPT_EXTENSIONS } from './meshopt.ts';
import { sha256Hex } from './sha256.ts';

const DRACO = 'KHR_draco_mesh_compression';
const VARIANTS = 'KHR_materials_variants';
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

/** What glTF JSON added to the GLB it was assembled into: the source text and the bytes of its side files. */
export interface GltfSource {
  /** Bytes of the JSON text. */
  readonly textBytes: number;
  /** Characters of data URIs within that text, and the bytes they decode to. */
  readonly dataChars: number;
  readonly dataBytes: number;
  /** Bytes of every file the resolver returned, each URI once. */
  readonly externalBytes: number;
  /** The buffers that are side files, with where each starts in the assembled buffer. */
  readonly buffers: readonly { readonly uri: string; readonly offset: number; readonly length: number }[];
  /** Per image, its URI when it is a side file, else null. */
  readonly images: readonly (string | null)[];
}

/**
 * Glbs assembled from glTF JSON hold a copy of a side file for every buffer and image that names it. This gives the
 * offset in the assembled buffer to count such a byte at: one place for all the copies, past every real offset.
 */
function countedOnce(r: Reader, source: GltfSource | null): (offset: number) => number {
  if (!source) return (offset) => offset;
  const copies = new Map<string, { from: number; length: number }[]>();
  const add = (uri: string, from: number, length: number): void => {
    let list = copies.get(uri);
    if (!list) copies.set(uri, list = []);
    list.push({ from, length });
  };
  for (const b of source.buffers) add(b.uri, b.offset, b.length);
  list(r.json, 'images').forEach((def, i) => {
    const uri = source.images[i], view = list(r.json, 'bufferViews')[def?.bufferView];
    if (uri !== null && view !== undefined) add(uri, view.byteOffset ?? 0, view.byteLength);
  });
  const shared: { from: number; length: number; at: number }[] = [];
  let resource = 0;
  for (const places of copies.values()) {
    if (places.length < 2) continue;
    resource++;
    for (const { from, length } of places) shared.push({ from, length, at: resource * 2 ** 32 });
  }
  shared.sort((a, b) => a.from - b.from);
  return (offset) => {
    // The last copy that starts at or before the offset.
    let low = 0, high = shared.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (shared[mid].from <= offset) low = mid + 1;
      else high = mid;
    }
    const copy = shared[low - 1];
    return copy !== undefined && offset < copy.from + copy.length ? copy.at + offset - copy.from : offset;
  };
}

interface Accessor {
  readonly def: GltfJson;
  readonly index: number;
  readonly count: number;
  readonly elementBytes: number;
}

interface Primitive {
  readonly def: GltfJson;
  /** Its vertex and morph accessors and their bytes. */
  readonly streams: readonly (readonly [accessor: number, bytes: number])[];
  readonly mode: number;
  readonly material: number;
  readonly vertices: number;
  readonly indexCount: number;
  readonly indexWidth: number;
  readonly triangles: number;
}

interface MeshRecord {
  readonly name: string;
  readonly primitives: Primitive[];
  readonly report: AnalysisMesh;
  /** Content hash of the geometry, materials left out. */
  hash: string;
  /** Nodes of the scene that place it, plain ones. */
  readonly nodes: string[];
}

interface Placement {
  readonly node: number;
  readonly world: Mat4;
}

const list = (json: GltfJson, key: string): any[] => (Array.isArray(json[key]) ? json[key] : []);
const isObject = (v: unknown): v is GltfJson => typeof v === 'object' && v !== null && !Array.isArray(v);

class Reader {
  readonly glb: Glb;
  readonly json: GltfJson;
  private readonly hashes = new Map<number, string>();
  private readonly viewHashes = new Map<number, string>();

  constructor(glb: Glb) {
    this.glb = glb;
    this.json = glb.json;
  }

  fail(message: string): never {
    throw new GlbError(`${this.glb.file}: ${message}`);
  }

  accessor(index: unknown, what: string): Accessor {
    const def = list(this.json, 'accessors')[index as number];
    if (!Number.isInteger(index) || !isObject(def)) this.fail(`${what} refers to missing accessor ${String(index)}`);
    const size = Object.hasOwn(COMPONENT_BYTES, def.componentType) ? COMPONENT_BYTES[def.componentType] : 0;
    const components = typeof def.type === 'string' && Object.hasOwn(TYPE_COUNTS, def.type) ? TYPE_COUNTS[def.type] : 0;
    if (!size || !components) this.fail(`accessors[${index}] (${what}) has an unknown component type or type`);
    if (!Number.isSafeInteger(def.count) || def.count < 1 || def.count > 1 << 26) this.fail(`accessors[${index}] (${what}) has invalid count ${String(def.count)}`);
    return { def, index: index as number, count: def.count, elementBytes: size * components };
  }

  viewHash(view: unknown, what: string): string {
    let h = this.viewHashes.get(view as number);
    if (h === undefined) {
      const bytes = bufferViewBytes(this.glb, view, what);
      chargeBytes(this.glb, bytes.length, `hashing ${what}`);
      h = sha256Hex(bytes);
      this.viewHashes.set(view as number, h);
    }
    return h;
  }

  /** Hash of an accessor's elements, packed tightly, so the same data at another stride or offset compares equal. */
  accessorHash(index: unknown, what: string): string {
    const a = this.accessor(index, what);
    let h = this.hashes.get(a.index);
    if (h !== undefined) return h;
    const { def, count, elementBytes } = a;
    const format = `${def.componentType}:${def.type}:${def.normalized === true}:${count}`;
    let data = '';
    if (def.bufferView !== undefined) {
      const view = bufferViewBytes(this.glb, def.bufferView, what);
      const stride = list(this.json, 'bufferViews')[def.bufferView].byteStride ?? elementBytes;
      const offset = def.byteOffset ?? 0;
      if (!Number.isSafeInteger(stride) || stride < elementBytes || !Number.isSafeInteger(offset) || offset < 0 ||
          offset + stride * (count - 1) + elementBytes > view.length) {
        this.fail(`accessors[${a.index}] (${what}) does not fit its bufferView`);
      }
      chargeBytes(this.glb, count * elementBytes, `hashing accessors[${a.index}]`);
      chargeSteps(this.glb, count, `hashing accessors[${a.index}]`);
      const tight = new Uint8Array(count * elementBytes);
      for (let i = 0; i < count; i++) tight.set(view.subarray(offset + i * stride, offset + i * stride + elementBytes), i * elementBytes);
      data = sha256Hex(tight);
    }
    if (def.sparse !== undefined) {
      data += this.viewHash(def.sparse?.indices?.bufferView, `${what} sparse indices`) +
        this.viewHash(def.sparse?.values?.bufferView, `${what} sparse values`) +
        canonicalJson([def.sparse.count, def.sparse.indices?.byteOffset, def.sparse.values?.byteOffset, def.sparse.indices?.componentType]);
    }
    h = `${format}:${data}`;
    this.hashes.set(a.index, h);
    return h;
  }
}

function triangleCount(mode: number, n: number): number {
  return mode === 4 ? Math.floor(n / 3) : mode === 5 || mode === 6 ? Math.max(0, n - 2) : 0;
}

function readMeshes(r: Reader, materialNames: readonly string[]): MeshRecord[] {
  const defs = list(r.json, 'meshes');
  const names = uniqueNames(defs.map((m) => m?.name), 'mesh');
  return defs.map((mesh, i) => {
    if (!Array.isArray(mesh?.primitives)) r.fail(`meshes[${i}] has no primitives array`);
    const counted = new Map<number, { name: string; bytes: number }>();
    const indexSeen = new Set<number>();
    const materials = new Set<string>();
    let indexBytes = 0, indexWidth = 0, vertices = 0, triangles = 0;
    const positions = new Set<number>();
    const hashed: unknown[] = [];
    const primitives: Primitive[] = mesh.primitives.map((p: unknown, k: number): Primitive => {
      const what = `meshes[${i}].primitives[${k}]`;
      if (!isObject(p) || !isObject(p.attributes)) r.fail(`${what} has no attributes`);
      chargeSteps(r.glb, 1, what);
      const position = r.accessor(p.attributes.POSITION, `${what} POSITION`);
      const streams: [number, number][] = [];
      const add = (name: string, index: unknown): void => {
        const a = r.accessor(index, `${what} ${name}`);
        streams.push([a.index, a.count * a.elementBytes]);
        if (!counted.has(a.index)) counted.set(a.index, { name, bytes: a.count * a.elementBytes });
      };
      for (const [name, index] of Object.entries(p.attributes)) add(name, index);
      for (const target of Array.isArray(p.targets) ? p.targets : []) {
        for (const [name, index] of Object.entries(isObject(target) ? target : {})) add(`morph ${name}`, index);
      }
      if (!positions.has(position.index)) { positions.add(position.index); vertices += position.count; }
      const mode = p.mode ?? 4;
      let indexCount = position.count, width = 0;
      if (p.indices !== undefined) {
        const a = r.accessor(p.indices, `${what} indices`);
        indexCount = a.count;
        width = a.elementBytes;
        indexWidth = Math.max(indexWidth, width);
        if (!indexSeen.has(a.index)) { indexSeen.add(a.index); indexBytes += a.count * width; }
      }
      const material = Number.isInteger(p.material) && materialNames[p.material as number] !== undefined ? p.material as number : -1;
      if (material >= 0) materials.add(materialNames[material]);
      const n = triangleCount(mode, indexCount);
      triangles += n;
      const draco = p.extensions?.[DRACO];
      // Draco accessors have no bytes of their own: the compressed stream stands for them.
      const hashOf = (index: unknown): string => r.accessorHash(index, what);
      hashed.push([
        mode, draco === undefined ? null : [r.viewHash(draco.bufferView, `${what} ${DRACO}`), draco.attributes],
        Object.entries(p.attributes).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, index]) => [name, hashOf(index)]),
        p.indices === undefined ? null : hashOf(p.indices),
        (Array.isArray(p.targets) ? p.targets : []).map((t: GltfJson) => Object.entries(isObject(t) ? t : {}).map(([name, index]) => [name, hashOf(index)])),
      ]);
      return { def: p, streams, mode, material, vertices: position.count, indexCount, indexWidth: width, triangles: n };
    });
    const attributes = new Map<string, number>();
    for (const { name, bytes } of counted.values()) attributes.set(name, (attributes.get(name) ?? 0) + bytes);
    return {
      name: names[i],
      primitives,
      hash: sha256Hex(new TextEncoder().encode(JSON.stringify(hashed))),
      nodes: [],
      report: {
        name: names[i], triangles, vertices,
        streamBytes: [...attributes.values()].reduce((a, b) => a + b, 0), indexBytes, indexWidth, placements: 0,
        attributes: [...attributes].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes),
        materials: [...materials],
      },
    };
  });
}

/** The geometry of some primitives, an accessor they share counted once. */
function geometryOf(primitives: readonly Primitive[]): AnalysisGeometry {
  const seen = new Set<number>(), positions = new Set<number>(), indices = new Set<number>();
  const out = { triangles: 0, vertices: 0, streamBytes: 0, indexBytes: 0, indexWidth: 0 };
  for (const p of primitives) {
    out.triangles += p.triangles;
    const position: number = p.def.attributes.POSITION;
    if (!positions.has(position)) { positions.add(position); out.vertices += p.vertices; }
    for (const [accessor, bytes] of p.streams) if (!seen.has(accessor)) { seen.add(accessor); out.streamBytes += bytes; }
    if (p.indexWidth > 0 && !indices.has(p.def.indices)) {
      indices.add(p.def.indices);
      out.indexBytes += p.indexCount * p.indexWidth;
      out.indexWidth = Math.max(out.indexWidth, p.indexWidth);
    }
  }
  return out;
}

function localMatrix(r: Reader, node: GltfJson): Mat4 {
  const vec = (v: unknown, n: number, fallback: number[]): number[] => {
    if (v === undefined) return fallback;
    if (!Array.isArray(v) || v.length !== n || !v.every((x) => Number.isFinite(x))) r.fail(`a node transform needs ${n} finite numbers`);
    return v;
  };
  if (node.matrix !== undefined) return mat4FromArray(vec(node.matrix, 16, []));
  const q = quatNormalized(vec(node.rotation, 4, [0, 0, 0, 1])) ?? r.fail('a node rotation is a zero quaternion');
  return mat4FromTRS(vec(node.translation, 3, [0, 0, 0]), q, vec(node.scale, 3, [1, 1, 1]));
}

/** The nodes of the default scene with their world matrices; each node once, so a cycle ends. */
function sceneNodes(r: Reader): Placement[] {
  const nodes = list(r.json, 'nodes');
  const scene = list(r.json, 'scenes')[r.json.scene ?? 0];
  let roots: unknown[] = Array.isArray(scene?.nodes) ? scene.nodes : [];
  if (!scene) {
    const children = new Set(nodes.flatMap((n) => (Array.isArray(n?.children) ? n.children : [])));
    roots = nodes.map((_, i) => i).filter((i) => !children.has(i));
  }
  const out: Placement[] = [];
  const seen = new Set<number>();
  const stack: { node: unknown; parent: Mat4 | null }[] = roots.map((node) => ({ node, parent: null })).reverse();
  while (stack.length > 0) {
    const { node, parent } = stack.pop()!;
    if (!Number.isInteger(node) || !isObject(nodes[node as number])) r.fail(`the scene refers to missing node ${String(node)}`);
    const i = node as number;
    if (seen.has(i)) continue;
    seen.add(i);
    chargeSteps(r.glb, 1, 'walking the scene');
    const local = localMatrix(r, nodes[i]);
    const world = parent ? mat4Mul(parent, local) : local;
    out.push({ node: i, world });
    const children = Array.isArray(nodes[i].children) ? nodes[i].children : [];
    for (let k = children.length - 1; k >= 0; k--) stack.push({ node: children[k], parent: world });
  }
  return out;
}

/** Every texture reference of a material, by slot name. */
function textureRefs(material: GltfJson): [slot: string, info: GltfJson][] {
  const out: [string, GltfJson][] = [];
  const walk = (value: unknown, depth: number): void => {
    if (!isObject(value) || depth > 4) return;
    for (const [key, v] of Object.entries(value)) {
      if (key.endsWith('Texture') && isObject(v) && Number.isInteger(v.index)) out.push([key.slice(0, -'Texture'.length), v]);
      else if (key !== 'extras') walk(v, depth + 1);
    }
  };
  walk(material, 0);
  return out;
}

const imageOf = (json: GltfJson, texture: unknown): number => {
  const t = list(json, 'textures')[texture as number];
  const source = t?.extensions?.EXT_texture_avif?.source ?? t?.extensions?.EXT_texture_webp?.source ?? t?.source ?? t?.extensions?.KHR_texture_basisu?.source;
  return Number.isInteger(source) && list(json, 'images')[source] !== undefined ? source : -1;
};

interface ImageRecord {
  readonly index: number;
  readonly report: AnalysisTexture;
  hash: string | null;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly gpuBytes: AnalysisTexture['gpuBytes'];
}

function readImages(r: Reader, findings: AnalysisFinding[]): ImageRecord[] {
  const defs = list(r.json, 'images');
  const names = uniqueNames(defs.map((d) => d?.name), 'image');
  const usages = defs.map(() => new Set<string>());
  const mipmapped = new Set<number>();
  for (const material of list(r.json, 'materials')) {
    for (const [slot, info] of textureRefs(isObject(material) ? material : {})) {
      const image = imageOf(r.json, info.index);
      if (image < 0) continue;
      usages[image].add(slot);
      const texture = list(r.json, 'textures')[info.index];
      const min = list(r.json, 'samplers')[texture.sampler]?.minFilter;
      if (min !== 9728 && min !== 9729) mipmapped.add(image);
    }
  }
  return defs.map((def, i): ImageRecord => {
    const name = names[i];
    let bytes: Uint8Array | null = null;
    if (def?.bufferView !== undefined) bytes = bufferViewBytes(r.glb, def.bufferView, `images[${i}]`);
    else findings.push(finding('unsupported-image', `image '${name}' is not embedded, which the packer refuses`, `images[${i}] has a URI`, [name], 'embed the image in the GLB'));
    const ktx2 = bytes !== null && isKtx2(bytes) && bytes.length >= 48;
    const header = ktx2 ? new DataView(bytes!.buffer, bytes!.byteOffset, bytes!.byteLength) : null;
    const sniffed = header ? { mimeType: 'image/ktx2', width: header.getUint32(20, true), height: header.getUint32(24, true) } : bytes ? sniffImage(bytes) : null;
    if (bytes && !sniffed) {
      findings.push(finding('unsupported-image', `image '${name}' is not PNG, JPEG, WebP, AVIF or KTX2, which the packer refuses`, `its first bytes match none of them`, [name], 'open the image and convert it to PNG'));
    }
    // A header's size is the file's word: past what a GPU takes it says nothing about memory.
    const sane = (n: number): number => (n <= MAX_PNG_SIDE ? n : 0);
    const width = sane(sniffed?.width ?? 0), height = sane(sniffed?.height ?? 0);
    let mips: AnalysisTexture['mips'] = 'generated';
    let mipLevels = fullMipLevels(width, height);
    if (header) {
      const stored = Math.max(1, header.getUint32(40, true));
      if (stored < mipLevels && mipmapped.has(i)) {
        findings.push(finding(
          'missing-mips', `KTX2 image '${name}' stores an incomplete mip chain`,
          `${stored} of ${mipLevels} levels for ${width}×${height}; the packer decodes it and makes the levels, a viewer that samples the KTX2 as it is has none below`,
          [name], `run ktxinfo on the image and look at levelCount`,
        ));
      }
      if ((width & (width - 1)) !== 0 || (height & (height - 1)) !== 0) {
        findings.push(finding('npot-compressed', `compressed image '${name}' is not a power of two`, `${width}×${height}`, [name], 'run ktxinfo on the image and look at pixelWidth and pixelHeight'));
      }
    } else if (!mipmapped.has(i)) {
      mips = 'none';
      mipLevels = 1;
    }
    // Colour type 0 or 2 without tRNS, and JPEG, have no alpha.
    const alpha = sniffed?.mimeType !== 'image/jpeg' && !(sniffed?.mimeType === 'image/png' && bytes && (bytes[25] === 0 || bytes[25] === 2));
    const gpuBytes = gpuEstimate(width, height, mipLevels, !alpha && ![...usages[i]].some((u) => u.toLowerCase().endsWith('normal')));
    if (bytes) chargeBytes(r.glb, bytes.length, `hashing images[${i}]`);
    return {
      index: i, name, width, height, gpuBytes,
      hash: bytes ? sha256Hex(bytes) : null,
      report: {
        name, format: sniffed?.mimeType ?? 'unknown', width, height, storedBytes: bytes?.length ?? 0, mipLevels, mips,
        decodedBytes: width * height * 4, gpuBytes, variants: [], usages: [...usages[i]],
      },
    };
  });
}

/** Instances of a node with EXT_mesh_gpu_instancing: their count, attribute bytes and largest scale factor on area. */
function instancesOf(r: Reader, node: GltfJson, what: string): { count: number; bytes: number; areaScale: number } | null {
  const attributes = node.extensions?.[INSTANCING_EXTENSION]?.attributes;
  if (!isObject(attributes) || Object.keys(attributes).length === 0) return null;
  let count = 0, bytes = 0, areaScale = 1;
  for (const [name, index] of Object.entries(attributes)) {
    const a = r.accessor(index, `${what} ${name}`);
    count = a.count;
    bytes += a.count * a.elementBytes;
    if (name === 'SCALE') {
      const s = readFloatAccessor(r.glb, index, `${what} SCALE`, ['VEC3']).data;
      areaScale = 0;
      for (let i = 0; i < s.length; i += 3) areaScale = Math.max(areaScale, Math.abs(s[i] * s[i + 1] * s[i + 2]) ** (2 / 3));
    }
  }
  return { count, bytes, areaScale };
}

/** Bytes of a primitive's geometry in the pack's vertex layout, before welding: an estimate of what one copy costs. */
function packedBytes(mesh: MeshRecord): number {
  let n = 0;
  for (const p of mesh.primitives) {
    if (p.triangles === 0) continue;
    n += p.vertices * vertexStrideOf('static') + p.triangles * 3 * (p.vertices <= UINT16_MAX_VERTICES ? 2 : 4);
  }
  return n;
}

/**
 * Where the BIN bytes go: each buffer view belongs to the first thing that reads it, and overlapping ranges count
 * once, so the items add up to the bytes of the resources.
 */
function attribute(
  r: Reader, meshes: readonly MeshRecord[], images: readonly ImageRecord[], animations: readonly AnalysisAnimation[], place: (offset: number) => number,
): {
  items: AnalysisBytes[]; attributed: number; unused: { view: number; bytes: number }[];
} {
  const owners = new Map<number, AnalysisBytes>();
  const items: AnalysisBytes[] = [];
  const item = (name: string, category: AnalysisBytes['category']): AnalysisBytes => {
    const b = { name, category, bytes: 0 };
    items.push(b);
    return b;
  };
  const own = (view: unknown, to: AnalysisBytes): void => {
    if (Number.isInteger(view) && !owners.has(view as number)) owners.set(view as number, to);
  };
  const accessors = list(r.json, 'accessors');
  const ownAccessor = (index: unknown, to: AnalysisBytes): void => {
    const a = accessors[index as number];
    if (!isObject(a)) return;
    own(a.bufferView, to);
    own(a.sparse?.indices?.bufferView, to);
    own(a.sparse?.values?.bufferView, to);
  };
  for (const mesh of meshes) {
    const to = item(`mesh ${mesh.name}`, 'geometry');
    for (const { def } of mesh.primitives) {
      own(def.extensions?.[DRACO]?.bufferView, to);
      for (const index of Object.values(def.attributes)) ownAccessor(index, to);
      ownAccessor(def.indices, to);
      for (const target of Array.isArray(def.targets) ? def.targets : []) for (const index of Object.values(isObject(target) ? target : {})) ownAccessor(index, to);
    }
  }
  list(r.json, 'images').forEach((def, i) => own(def?.bufferView, item(`texture ${images[i].name}`, 'texture')));
  list(r.json, 'animations').forEach((def, i) => {
    const to = item(`animation ${animations[i].name}`, 'animation');
    for (const s of Array.isArray(def?.samplers) ? def.samplers : []) { ownAccessor(s?.input, to); ownAccessor(s?.output, to); }
  });
  const skins = item('skins', 'skeleton');
  for (const skin of list(r.json, 'skins')) ownAccessor(skin?.inverseBindMatrices, skins);
  const instancing = item('instance attributes', 'instancing');
  for (const node of list(r.json, 'nodes')) for (const index of Object.values(node?.extensions?.[INSTANCING_EXTENSION]?.attributes ?? {})) ownAccessor(index, instancing);

  const unusedItem = item('unreferenced buffer views', 'unused');
  const unused: { view: number; bytes: number }[] = [];
  const ranges: { offset: number; end: number; view: number }[] = [];
  list(r.json, 'bufferViews').forEach((v, i) => {
    const meshopt = MESHOPT_EXTENSIONS.map((name) => v?.extensions?.[name]).find((e) => e !== undefined);
    const source = meshopt ?? v;
    if (!source || r.glb.fallback?.has(source.buffer)) return;
    const offset = source.byteOffset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(source.byteLength) || source.byteLength < 0 ||
        offset + source.byteLength > (r.glb.buffers[source.buffer]?.length ?? -1)) {
      r.fail(`bufferViews[${i}] is outside its buffer`);
    }
    const at = place(offset);
    ranges.push({ offset: at, end: at + source.byteLength, view: i });
  });
  // A used view before an unused one over the same bytes, so shared bytes count as used.
  ranges.sort((a, b) => a.offset - b.offset || Number(!owners.has(a.view)) - Number(!owners.has(b.view)));
  let cursor = 0, attributed = 0;
  for (const range of ranges) {
    const bytes = Math.max(0, range.end - Math.max(cursor, range.offset));
    cursor = Math.max(cursor, range.end);
    attributed += bytes;
    const to = owners.get(range.view) ?? unusedItem;
    to.bytes += bytes;
    if (to === unusedItem && bytes > 0) unused.push({ view: range.view, bytes });
  }
  return { items, attributed, unused };
}

function extensionFindings(r: Reader): AnalysisFinding[] {
  const names = (key: string): string[] => {
    const v = r.json[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((n) => typeof n === 'string' && n !== '')) r.fail(`${key} must be an array of extension names`);
    return v;
  };
  const required = new Set(names('extensionsRequired'));
  const out: AnalysisFinding[] = [];
  const check = `pack the file with zorzajs pack and read its messages`;
  for (const name of new Set([...required, ...names('extensionsUsed')])) {
    if (SUPPORTED_EXTENSIONS.has(name) || name === VARIANTS) continue;
    const authored = AUTHORED_EXTENSIONS.has(name);
    const refused = required.has(name) && !authored;
    out.push(finding(
      'unsupported-extension',
      authored ? `${name} is read only when the file is packed with --authored`
        : refused ? `Zorza refuses this file: it requires ${name}` : `Zorza ignores ${name}`,
      `${name} is in ${required.has(name) ? 'extensionsRequired' : 'extensionsUsed'}`,
      [name], check,
    ));
  }
  return out;
}

export function analyzeGlb(bytes: Uint8Array, file: string, source: GltfSource | null): AssetAnalysis {
  const glb = parseGlb(bytes, file, { allowUnsupported: true });
  const r = new Reader(glb);
  const findings: AnalysisFinding[] = extensionFindings(r);
  const notes: string[] = [];
  const materialDefs = list(r.json, 'materials');
  const materialNames = uniqueNames(materialDefs.map((m) => m?.name), 'material');
  const meshes = readMeshes(r, materialNames);
  const images = readImages(r, findings);
  const nodeDefs = list(r.json, 'nodes');
  const nodeNames = uniqueNames(nodeDefs.map((n) => n?.name), 'node');

  // Placements, expanded instancing and texel density.
  const density = new TexelDensity();
  const measured = new Map<object, Map<number, { surface: number; uv: number } | null>>();
  const areasOf = (p: Primitive, set: number): { surface: number; uv: number } | null => {
    let sets = measured.get(p.def);
    if (!sets) measured.set(p.def, sets = new Map());
    let a = sets.get(set);
    if (a !== undefined) return a;
    a = null;
    const uv = p.def.attributes[`TEXCOORD_${set}`];
    // Draco data is not decoded here, and strips and fans are rare enough to leave unjudged.
    if (uv !== undefined && p.mode === 4 && p.def.extensions?.[DRACO] === undefined) {
      const positions = readFloatAccessor(glb, p.def.attributes.POSITION, 'POSITION', ['VEC3']);
      const uvs = readFloatAccessor(glb, uv, `TEXCOORD_${set}`, ['VEC2']);
      let indices: Uint32Array;
      if (p.def.indices !== undefined) indices = readUintAccessor(glb, p.def.indices, 'indices', ['SCALAR']).data;
      else {
        chargeBytes(glb, positions.count * 4, 'listing vertices');
        indices = Uint32Array.from({ length: positions.count }, (_, i) => i);
      }
      if (uvs.count !== positions.count || indices.some((i) => i >= positions.count)) r.fail('a primitive has indices or UVs outside its vertices');
      a = triangleAreas(indices, positions.data, uvs.data);
    }
    sets.set(set, a);
    return a;
  };
  const expanded: { node: string; mesh: string; count: number; before: number; after: number }[] = [];
  for (const { node, world } of sceneNodes(r)) {
    const def = nodeDefs[node];
    if (def.mesh === undefined) continue;
    const mesh = meshes[def.mesh] ?? r.fail(`nodes[${node}] refers to missing mesh ${String(def.mesh)}`);
    const instances = instancesOf(r, def, `nodes[${node}]`);
    mesh.report.placements += instances?.count ?? 1;
    if (instances) {
      const one = packedBytes(mesh);
      expanded.push({ node: nodeNames[node], mesh: mesh.name, count: instances.count, before: one + instances.bytes, after: one * instances.count });
    } else if (def.skin === undefined) mesh.nodes.push(nodeNames[node]);
    const areaScale = Math.abs(mat4Det3(world)) ** (2 / 3) * (instances?.areaScale ?? 1);
    for (const p of mesh.primitives) {
      chargeSteps(glb, 1, 'measuring texel density');
      if (p.material < 0 || p.triangles === 0) continue;
      for (const [, info] of textureRefs(materialDefs[p.material])) {
        const image = imageOf(r.json, info.index);
        if (image < 0) continue;
        const tt = info.extensions?.KHR_texture_transform;
        const areas = def.skin === undefined ? areasOf(p, tt?.texCoord ?? info.texCoord ?? 0) : null;
        if (!areas) { density.skip(image); continue; }
        const scale = Array.isArray(tt?.scale) ? Math.abs(tt.scale[0] * tt.scale[1]) : 1;
        density.use(image, areas.uv * scale, areas.surface * areaScale, images[image].width * images[image].height, `${mesh.name} at node ${nodeNames[node]}`);
      }
    }
  }

  // Variants.
  const variantSource = readMaterialVariants(glb);
  const remapped: Primitive[][] = (variantSource?.names ?? []).map(() => []);
  const remaps: Set<string>[] = remapped.map(() => new Set());
  const variantMaterials = new Set<number>();
  for (const mesh of meshes) {
    for (const p of mesh.primitives) {
      for (const mapping of variantSource?.byPrimitive.get(p.def)?.mappings ?? []) {
        variantMaterials.add(mapping.material);
        for (const v of mapping.variants) {
          chargeSteps(glb, 1, VARIANTS);
          remapped[v].push(p);
          remaps[v].add(materialNames[mapping.material]);
        }
      }
    }
  }

  const variants: AnalysisVariant[] = remapped.map((primitives, v) => ({
    name: variantSource!.names[v], primitives: primitives.length, ...geometryOf(primitives), materials: [...remaps[v]],
  }));
  // One pass over the primitives, so many materials and many meshes do not multiply.
  const byMaterial: { primitives: Primitive[]; meshes: Set<string> }[] = materialDefs.map(() => ({ primitives: [], meshes: new Set() }));
  for (const mesh of meshes) {
    for (const p of mesh.primitives) {
      if (p.material < 0) continue;
      byMaterial[p.material].primitives.push(p);
      byMaterial[p.material].meshes.add(mesh.name);
    }
  }
  const materials: AnalysisMaterial[] = materialDefs.map((m, i): AnalysisMaterial => ({
    name: materialNames[i],
    ...geometryOf(byMaterial[i].primitives),
    meshes: [...byMaterial[i].meshes],
    textures: [...new Set(textureRefs(isObject(m) ? m : {}).map(([, info]) => imageOf(r.json, info.index)).filter((k) => k >= 0).map((k) => images[k].name))],
  }));

  const animations: AnalysisAnimation[] = [];
  const animationNames = uniqueNames(list(r.json, 'animations').map((a) => a?.name), 'animation');
  list(r.json, 'animations').forEach((def, i) => {
    const seen = new Set<number>();
    let total = 0;
    for (const s of Array.isArray(def?.samplers) ? def.samplers : []) {
      for (const index of [s?.input, s?.output]) {
        const a = r.accessor(index, `animations[${i}]`);
        if (!seen.has(a.index)) { seen.add(a.index); total += a.count * a.elementBytes; }
      }
    }
    animations.push({ name: animationNames[i], bytes: total, channels: Array.isArray(def?.channels) ? def.channels.length : 0 });
  });

  // Duplicates and instancing.
  // Images of one side file are one resource: nothing of it is repeated, and its bytes count once.
  const resource = (i: ImageRecord): string | number => source?.images[i.index] ?? i.index;
  for (const group of duplicates(images, (i) => i.hash)) {
    const stored = new Set(group.map(resource)).size;
    if (stored < 2) continue;
    findings.push(finding(
      'duplicate-image', `${group.length} images hold the same bytes`,
      `SHA-256 ${group[0].hash!.slice(0, 16)}, ${group[0].report.storedBytes} bytes each, ${group[0].report.storedBytes * (stored - 1)} bytes repeated in the file (the packer stores one copy)`,
      group.map((i) => i.name), 'extract the images and compare their sha256sum',
    ));
  }
  for (const group of duplicates(meshes, (m) => m.hash)) {
    const size = group[0].report.streamBytes + group[0].report.indexBytes;
    const same = group.every((m) => canonicalJson(m.primitives.map((p) => p.material)) === canonicalJson(group[0].primitives.map((p) => p.material)));
    findings.push(finding(
      'duplicate-mesh', `${group.length} meshes have identical geometry`,
      `content hash ${group[0].hash.slice(0, 16)}, ${size} bytes of streams and indices each, ${same ? 'with the same materials' : 'with different materials'}`,
      group.map((m) => m.name), 'compare the meshes in a modelling tool, or their accessor data byte for byte',
    ));
  }
  const geometry = new Map<string, MeshRecord[]>();
  for (const m of meshes) {
    const key = `${m.hash}:${canonicalJson(m.primitives.map((p) => p.material))}`;
    const found = geometry.get(key);
    if (found) found.push(m);
    else geometry.set(key, [m]);
  }
  for (const group of geometry.values()) {
    const nodes = group.flatMap((m) => m.nodes);
    if (nodes.length < INSTANCING_MIN_PLACEMENTS || group[0].report.triangles === 0) continue;
    const one = packedBytes(group[0]);
    findings.push(finding(
      'instancing-candidate', `mesh '${group[0].name}' is placed by ${nodes.length} nodes and could be instanced`,
      `the packer bakes every node into the static mesh: about ${one * nodes.length} bytes for ${nodes.length} copies of about ${one} bytes (estimate, before welding). Nodes: ${nodes.slice(0, 10).join(', ')}`,
      group.map((m) => m.name), 'pack the mesh as its own model, spawn it once per node transform and compare pack size and draws in a capture',
    ));
  }
  for (const e of expanded) {
    findings.push(finding(
      'instancing-expanded', `the packer expands ${INSTANCING_EXTENSION} on node '${e.node}' into ${e.count} baked copies`,
      `about ${e.before} bytes as instanced data (one mesh and its instance attributes), about ${e.after} bytes of vertices and indices expanded (estimate in the pack's static layout)`,
      [e.node, e.mesh], 'pack with --stats and read the instancing line, or spawn the mesh per instance from the game',
    ));
  }
  const signature = (m: unknown): string | null => {
    if (!isObject(m)) return null;
    const { name: _, ...rest } = m;
    // Texture indices are replaced by what they sample, so two textures of one image and sampler are one.
    return canonicalJson(rest).replace(/"index":(\d+)/g, (all, i) => {
      const image = imageOf(r.json, Number(i));
      return image < 0 ? all : `"index":${canonicalJson([images[image].hash, list(r.json, 'samplers')[list(r.json, 'textures')[Number(i)].sampler] ?? null])}`;
    });
  };
  for (const group of duplicates(materialDefs.map((m, i) => ({ m, i })), ({ m }) => signature(m))) {
    findings.push(finding(
      'duplicate-material', `${group.length} materials differ only in name`,
      'every other property is equal, so their draws are split for no visible difference',
      group.map(({ i }) => materialNames[i]), 'compare the material records in the JSON; merge them and check the draw count in a capture',
    ));
  }
  findings.push(...density.findings(images));

  // Where the bytes go, and what nothing uses.
  const { items, attributed, unused } = attribute(r, meshes, images, animations, countedOnce(r, source));
  const unusedParts: string[] = [];
  const unusedNames: string[] = [];
  const note = (what: string, names: string[]): void => {
    if (names.length === 0) return;
    unusedParts.push(`${names.length} ${what}`);
    for (const name of names) unusedNames.push(name);
  };
  const usedMaterials = new Set([...meshes.flatMap((m) => m.primitives.map((p) => p.material)), ...variantMaterials]);
  const sampled = new Set(materialDefs.flatMap((m, i) => (usedMaterials.has(i) && isObject(m) ? textureRefs(m).map(([, info]) => imageOf(r.json, info.index)) : [])));
  note('meshes no node of the scene draws', meshes.filter((m) => m.report.placements === 0).map((m) => m.name));
  note('materials no primitive uses', materialNames.filter((_, i) => !usedMaterials.has(i)));
  note('images no used material samples', images.filter((i) => !sampled.has(i.index)).map((i) => i.name));
  const usedAccessors = new Set<unknown>();
  for (const m of meshes) {
    for (const { def } of m.primitives) {
      for (const index of [def.indices, ...Object.values(def.attributes), ...(Array.isArray(def.targets) ? def.targets.flatMap((t: object) => Object.values(t ?? {})) : [])]) usedAccessors.add(index);
    }
  }
  for (const a of list(r.json, 'animations')) for (const s of Array.isArray(a?.samplers) ? a.samplers : []) { usedAccessors.add(s?.input); usedAccessors.add(s?.output); }
  for (const s of list(r.json, 'skins')) usedAccessors.add(s?.inverseBindMatrices);
  for (const n of nodeDefs) for (const index of Object.values(n?.extensions?.[INSTANCING_EXTENSION]?.attributes ?? {})) usedAccessors.add(index);
  note('accessors nothing reads', list(r.json, 'accessors').map((_, i) => i).filter((i) => !usedAccessors.has(i)).map((i) => `accessor${i}`));
  note(`buffer views nothing reads (${unused.reduce((n, u) => n + u.bytes, 0)} bytes)`, unused.map((u) => `bufferView${u.view}`));
  if (unusedParts.length > 0) {
    findings.push(finding(
      'unused-data', 'the file holds data nothing uses', unusedParts.join(', '), unusedNames,
      'search the JSON for references to the listed entries, then export again without them',
    ));
  }

  // The rest of the input: JSON, container and whatever no view covers.
  const resources = source ? source.externalBytes + source.dataBytes : bytes.length;
  const fileBytes = source ? source.textBytes + source.externalBytes : bytes.length;
  if (source) {
    items.push({ name: 'glTF JSON', category: 'metadata', bytes: source.textBytes - source.dataChars });
    items.push({ name: 'data URI encoding', category: 'metadata', bytes: source.dataChars - source.dataBytes });
    items.push({ name: 'bytes of buffers no view covers', category: 'unused', bytes: resources - attributed });
  } else {
    const jsonBytes = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
    items.push({ name: 'glTF JSON', category: 'metadata', bytes: jsonBytes });
    items.push({ name: 'container headers, padding and bytes no view covers', category: 'metadata', bytes: resources - jsonBytes - attributed });
  }
  if ((r.json.accessors ?? []).length > 0 && meshes.some((m) => m.primitives.some((p) => p.def.extensions?.[DRACO] !== undefined))) {
    notes.push('Draco primitives are not decoded: their stream bytes are decoded sizes, and their textures are not judged for size.');
  }
  notes.push('Stream bytes are tightly packed source data; a pack quantises and welds vertices, so its sizes differ. Analyse the pack for them.');
  notes.push('Texel density is not judged for skinned meshes.');

  const asset = {
    name: file,
    ...geometryOf(meshes.flatMap((m) => m.primitives)),
    textureBytes: [...new Map(images.map((i) => [resource(i), i.report.storedBytes])).values()].reduce((n, b) => n + b, 0),
    animationBytes: animations.reduce((n, a) => n + a.bytes, 0),
  };
  return complete({
    file, kind: source ? 'gltf' : 'glb', fileBytes, breakdown: items, assets: [asset], meshes: meshes.map((m) => m.report), materials, variants,
    textures: images.map((i) => i.report), animations, findings, notes,
  });
}
