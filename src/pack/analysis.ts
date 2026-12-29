// The report of analyzeAsset (analyze.ts) and what its GLB and pack readers share: the schema, texture memory
// estimates, texel density, duplicate grouping and the ordering of the lists. Pure: no node: imports, no DOM.
//
// Texture memory is arithmetic on the block sizes of the formats (src/gpu/block-formats.ts), not a measurement: a
// driver can pad or align an allocation.

import { textureLevelBytes } from '../asset/texture-variant-formats.ts';

type BlockFormat = Parameters<typeof textureLevelBytes>[0];

export const ANALYSIS_SCHEMA = 'zorza-asset-analysis';
export const ANALYSIS_VERSION = 1;

/**
 * Texels per metre of surface a texture needs at most: a 1 m surface then spans more texels than a 4K screen is wide.
 * A texture is reported when halving it keeps at least this density, so from twice this.
 */
export const OVERSIZED_TEXELS_PER_METRE = 4096;
/** Textures whose larger side is below this are not reported as oversized: there is too little to save. */
export const OVERSIZED_MIN_SIDE = 512;
/** Placements of one mesh from which instancing it is suggested. */
export const INSTANCING_MIN_PLACEMENTS = 3;
/** Names listed per finding; the evidence gives the full count. */
const MAX_AFFECTED = 50;

/** Estimated bytes a texture takes in GPU memory, mip chain included, per compression family. */
export interface GpuByteEstimate {
  /** Uncompressed RGBA8, what a PNG, JPEG or WebP image takes without block-compressed variants. */
  rgba8: number;
  bc: number;
  astc: number;
  etc2: number;
}

export interface AnalysisBytes {
  name: string;
  category: 'geometry' | 'texture' | 'animation' | 'skeleton' | 'instancing' | 'volume' | 'metadata' | 'unused';
  /** Bytes of the input this item takes. The items add up to AssetAnalysis.fileBytes. */
  bytes: number;
}

/** The geometry of a mesh, a material, a variant or a model. */
export interface AnalysisGeometry {
  triangles: number;
  vertices: number;
  /** Vertex attribute and morph target bytes, tightly packed and uncompressed. */
  streamBytes: number;
  indexBytes: number;
  /** Bytes per index, the widest; 0 without indices. */
  indexWidth: number;
}

/** A GLB or glTF file is one asset; a pack has one per model. */
export interface AnalysisAsset extends AnalysisGeometry {
  name: string;
  /** Stored bytes of the textures its materials sample; a texture two models share counts in both. */
  textureBytes: number;
  animationBytes: number;
}

/** Each mesh once, however often it is placed. */
export interface AnalysisMesh extends AnalysisGeometry {
  name: string;
  /** How often the scene draws it (nodes and instances); in a pack 1 for a mesh whose placements are baked into it. */
  placements: number;
  attributes: { name: string; bytes: number }[];
  materials: string[];
}

/** The geometry drawn with it, each mesh counted once. */
export interface AnalysisMaterial extends AnalysisGeometry {
  name: string;
  meshes: string[];
  textures: string[];
}

/** The geometry the variant remaps. */
export interface AnalysisVariant extends AnalysisGeometry {
  name: string;
  /** Primitives (GLB) or parts (pack) the variant remaps. */
  primitives: number;
  materials: string[];
}

export interface AnalysisTexture {
  name: string;
  /** MIME type of the stored image, or 'block variants only'. */
  format: string;
  width: number;
  height: number;
  /** Bytes in the file: the encoded image and its block variants. */
  storedBytes: number;
  mipLevels: number;
  /** 'stored' in the file, 'generated' from the image when it loads, or 'none'. */
  mips: 'stored' | 'generated' | 'none';
  /** Estimate: level 0 decoded to RGBA8. */
  decodedBytes: number;
  /** Estimate. */
  gpuBytes: GpuByteEstimate;
  /** Block-compressed copies stored in a pack, with their exact bytes. */
  variants: { format: string; bytes: number; levels: number }[];
  usages: string[];
}

export interface AnalysisAnimation {
  name: string;
  bytes: number;
  channels: number;
}

export interface AnalysisFinding {
  id: 'duplicate-image' | 'duplicate-mesh' | 'instancing-candidate' | 'instancing-expanded' | 'duplicate-material'
    | 'oversized-texture' | 'missing-mips' | 'npot-compressed' | 'unused-data' | 'unsupported-extension' | 'unsupported-image';
  message: string;
  evidence: string;
  affected: string[];
  /** How the reader can confirm it. */
  check: string;
}

export interface AssetAnalysis {
  schema: typeof ANALYSIS_SCHEMA;
  version: typeof ANALYSIS_VERSION;
  file: string;
  kind: 'glb' | 'gltf' | 'pack';
  /** Bytes analysed: the file, and for glTF JSON every side file it names. */
  fileBytes: number;
  totals: {
    triangles: number;
    /** Triangles times placements. */
    placedTriangles: number;
    vertices: number;
    streamBytes: number;
    indexBytes: number;
    textureBytes: number;
    animationBytes: number;
    gpuBytes: GpuByteEstimate;
  };
  /** Where the bytes go, largest first. */
  breakdown: AnalysisBytes[];
  assets: AnalysisAsset[];
  meshes: AnalysisMesh[];
  materials: AnalysisMaterial[];
  variants: AnalysisVariant[];
  textures: AnalysisTexture[];
  animations: AnalysisAnimation[];
  findings: AnalysisFinding[];
  /** Limits of the analysis. */
  notes: string[];
}

export function finding(
  id: AnalysisFinding['id'], message: string, evidence: string, affected: readonly string[], check: string,
): AnalysisFinding {
  return { id, message, evidence, affected: affected.slice(0, MAX_AFFECTED), check };
}

export const fullMipLevels = (width: number, height: number): number => Math.floor(Math.log2(Math.max(width, height, 1))) + 1;

/** Bytes of `levels` mip levels of a `width` × `height` texture in a block format, or in RGBA8 without one. */
function chainBytes(format: BlockFormat | null, width: number, height: number, levels: number): number {
  let n = 0;
  for (let i = 0; i < levels; i++) {
    const w = Math.max(1, width >> i), h = Math.max(1, height >> i);
    n += format === null ? w * h * 4 : textureLevelBytes(format, w, h);
  }
  return n;
}

/** `opaqueColor`: no alpha and not a normal map, which ETC2 stores in half the bytes. */
export function gpuEstimate(width: number, height: number, levels: number, opaqueColor: boolean): GpuByteEstimate {
  if (width <= 0 || height <= 0) return { rgba8: 0, bc: 0, astc: 0, etc2: 0 };
  return {
    rgba8: chainBytes(null, width, height, levels),
    bc: chainBytes('bc7-rgba-unorm', width, height, levels),
    astc: chainBytes('astc-4x4-unorm', width, height, levels),
    etc2: chainBytes(opaqueColor ? 'etc2-rgb8unorm' : 'etc2-rgba8unorm', width, height, levels),
  };
}

// ---------------------------------------------------------------------------
// Texel density

/** Area of a triangle list in position space and in UV space. */
export function triangleAreas(
  indices: ArrayLike<number>, positions: ArrayLike<number>, uvs: ArrayLike<number>,
): { surface: number; uv: number } {
  let surface = 0, uv = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    const ax = positions[b * 3] - positions[a * 3], ay = positions[b * 3 + 1] - positions[a * 3 + 1], az = positions[b * 3 + 2] - positions[a * 3 + 2];
    const bx = positions[c * 3] - positions[a * 3], by = positions[c * 3 + 1] - positions[a * 3 + 1], bz = positions[c * 3 + 2] - positions[a * 3 + 2];
    const s = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
    const t = Math.abs((uvs[b * 2] - uvs[a * 2]) * (uvs[c * 2 + 1] - uvs[a * 2 + 1]) - (uvs[c * 2] - uvs[a * 2]) * (uvs[b * 2 + 1] - uvs[a * 2 + 1])) / 2;
    if (Number.isFinite(s) && Number.isFinite(t)) { surface += s; uv += t; }
  }
  return { surface, uv };
}

/**
 * The sparsest use of each texture. A texture is as large as its least dense surface needs, so only that one says
 * whether it is too large; a use that could not be measured leaves the texture unjudged.
 */
export class TexelDensity {
  private readonly least = new Map<number, { density: number; surface: number; where: string }>();
  private readonly unknown = new Set<number>();

  use(texture: number, uvArea: number, surface: number, texels: number, where: string): void {
    if (!(uvArea > 0) || !(surface > 0) || !(texels > 0)) return;
    const density = Math.sqrt(uvArea * texels / surface);
    const found = this.least.get(texture);
    if (!found || density < found.density) this.least.set(texture, { density, surface, where });
  }

  skip(texture: number): void {
    this.unknown.add(texture);
  }

  findings(textures: readonly { index: number; name: string; width: number; height: number; gpuBytes: GpuByteEstimate }[]): AnalysisFinding[] {
    const out: AnalysisFinding[] = [];
    for (const t of textures) {
      const u = this.least.get(t.index);
      const side = Math.max(t.width, t.height);
      if (!u || this.unknown.has(t.index) || side < OVERSIZED_MIN_SIDE || u.density <= OVERSIZED_TEXELS_PER_METRE * 2) continue;
      // Whole halvings that keep the density at or above the threshold.
      const halvings = Math.floor(Math.log2(u.density / OVERSIZED_TEXELS_PER_METRE));
      const w = Math.max(1, t.width >> halvings), h = Math.max(1, t.height >> halvings);
      out.push(finding(
        'oversized-texture',
        `texture '${t.name}' has more texels than its surfaces use at ${OVERSIZED_TEXELS_PER_METRE} texels per metre (estimate)`,
        `${t.width}×${t.height} on at least ${u.surface.toPrecision(3)} m² (least dense use: ${u.where}) is about ${Math.round(u.density)} texels per metre; ` +
          `${w}×${h} would keep at least ${OVERSIZED_TEXELS_PER_METRE}. Assumes glTF units are metres and the camera does not come closer than that`,
        [t.name],
        `resize the image to ${w}×${h} and compare the closest view of '${u.where}' in the game`,
      ));
    }
    return out;
  }
}

/** Items by key, groups of two or more, in order of first appearance. */
export function duplicates<T>(items: readonly T[], keyOf: (item: T) => string | null): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/** JSON with object keys in order, so equal records compare equal however they were written. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

/** Display names: the given name, with #index where names repeat or are missing. */
export function uniqueNames(names: readonly unknown[], kind: string): string[] {
  const given = names.map((n) => (typeof n === 'string' ? n : ''));
  const count = new Map<string, number>();
  for (const n of given) count.set(n, (count.get(n) ?? 0) + 1);
  return given.map((n, i) => (n === '' ? `${kind}${i}` : (count.get(n) as number) > 1 ? `${n}#${i}` : n));
}

/** Sums the report's totals and orders every list, largest first. */
export function complete(report: Omit<AssetAnalysis, 'schema' | 'version' | 'totals'>): AssetAnalysis {
  const { meshes, textures, animations } = report;
  const gpuBytes: GpuByteEstimate = { rgba8: 0, bc: 0, astc: 0, etc2: 0 };
  for (const t of textures) for (const k of ['rgba8', 'bc', 'astc', 'etc2'] as const) gpuBytes[k] += t.gpuBytes[k];
  const sum = <T>(list: readonly T[], of: (item: T) => number): number => list.reduce((n, item) => n + of(item), 0);
  return {
    schema: ANALYSIS_SCHEMA,
    version: ANALYSIS_VERSION,
    file: report.file,
    kind: report.kind,
    fileBytes: report.fileBytes,
    totals: {
      triangles: sum(meshes, (m) => m.triangles),
      placedTriangles: sum(meshes, (m) => m.triangles * m.placements),
      vertices: sum(meshes, (m) => m.vertices),
      streamBytes: sum(meshes, (m) => m.streamBytes),
      indexBytes: sum(meshes, (m) => m.indexBytes),
      textureBytes: sum(textures, (t) => t.storedBytes),
      animationBytes: sum(animations, (a) => a.bytes),
      gpuBytes,
    },
    breakdown: report.breakdown.filter((b) => b.bytes > 0).sort((a, b) => b.bytes - a.bytes),
    assets: report.assets,
    meshes: [...meshes].sort((a, b) => b.streamBytes + b.indexBytes - (a.streamBytes + a.indexBytes)),
    materials: [...report.materials].sort((a, b) => b.triangles - a.triangles),
    variants: report.variants,
    textures: [...textures].sort((a, b) => b.gpuBytes.rgba8 - a.gpuBytes.rgba8 || b.storedBytes - a.storedBytes),
    animations: [...animations].sort((a, b) => b.bytes - a.bytes),
    findings: report.findings,
    notes: ['Static analysis of the file: it does not know which textures, mip levels or draws a frame uses. Confirm actual use and batch splits in a captured scene.', ...report.notes],
  };
}
