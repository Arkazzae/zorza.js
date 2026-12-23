// The asset analyzer (zorzajs analyze, tools/analyze.ts): what a GLB, a glTF JSON document or a ZRZ1 pack holds,
// where its bytes go and what looks wasteful. Which of the three it is comes from the content, not the file name.
// Pure: the caller reads the bytes and, for glTF, resolves side files. It is the entry zorzajs/pack/analyze, apart
// from zorzajs/pack so that a game which packs at run time does not carry the report's text.

import type { AssetAnalysis } from './analysis.ts';
import { analyzeGlb, type GltfSource } from './analyze-gltf.ts';
import { analyzePack } from './analyze-pack.ts';
import { decodePercentBytes, glbFromGltf, type GltfOptions } from './gltf.ts';
import { GlbError } from './limits.ts';

export { formatAnalysis } from './analysis-text.ts';
export {
  ANALYSIS_SCHEMA, ANALYSIS_VERSION, INSTANCING_MIN_PLACEMENTS, OVERSIZED_MIN_SIDE, OVERSIZED_TEXELS_PER_METRE,
} from './analysis.ts';
export type {
  AnalysisAnimation, AnalysisAsset, AnalysisBytes, AnalysisFinding, AnalysisGeometry, AnalysisMaterial, AnalysisMesh, AnalysisTexture, AnalysisVariant,
  AssetAnalysis, GpuByteEstimate,
} from './analysis.ts';

/** Largest input analyzeAsset takes by default, side files included. */
export const ANALYSIS_MAX_BYTES = 512 * 2 ** 20;

/** Options of analyzeAsset. @experimental */
export interface AnalyzeOptions {
  /** Name shown in the report and in errors. @default 'asset' */
  readonly file?: string;
  /** Side files of glTF JSON (GltfOptions.resolve). */
  readonly resolve?: GltfOptions['resolve'];
  /** Largest input, side files included. @default ANALYSIS_MAX_BYTES */
  readonly maxBytes?: number;
}

const isJson = (b: Uint8Array): boolean => {
  let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (i < b.length && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i++;
  return b[i] === 0x7b; // '{'
};

/** Characters and decoded bytes of the data URIs that glbFromGltf will decode: those of buffers and images. */
function dataUris(json: unknown, max: number): { dataChars: number; dataBytes: number } {
  let dataChars = 0, dataBytes = 0;
  const document = json as { buffers?: unknown; images?: unknown } | null;
  for (const list of [document?.buffers, document?.images]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const uri: unknown = entry?.uri;
      if (typeof uri !== 'string' || !/^data:/i.test(uri)) continue;
      const comma = uri.indexOf(',');
      const body = uri.slice(comma + 1);
      dataChars += uri.length;
      if (/;base64$/i.test(uri.slice(0, comma))) {
        const digits = body.replace(/%3d/gi, '=').replace(/\s|%20|%0a|%0d|%09/gi, '');
        dataBytes += Math.floor((digits.length - (digits.endsWith('==') ? 2 : digits.endsWith('=') ? 1 : 0)) * 3 / 4);
      } else dataBytes += decodePercentBytes(body, max, 'data URI').length;
    }
  }
  return { dataChars, dataBytes };
}

/** The side files of the buffers and images, and where glbFromGltf puts each buffer: one after another, 4-aligned. */
function sideUris(json: unknown): Pick<GltfSource, 'buffers' | 'images'> {
  const document = json as { buffers?: { uri?: unknown; byteLength: number }[]; images?: ({ uri?: unknown } | null)[] };
  const side = (uri: unknown): string | null => (typeof uri === 'string' && !/^data:/i.test(uri) ? uri : null);
  const buffers: GltfSource['buffers'][number][] = [];
  let end = 0;
  for (const { uri, byteLength } of document.buffers ?? []) {
    // A buffer without a URI is a meshopt fallback, which takes no place.
    if (uri === undefined) continue;
    const offset = Math.ceil(end / 4) * 4, path = side(uri);
    end = offset + byteLength;
    if (path !== null) buffers.push({ uri: path, offset, length: byteLength });
  }
  return { buffers, images: (document.images ?? []).map((image) => side(image?.uri)) };
}

/**
 * Describes a GLB, a glTF JSON document or a ZRZ1 pack and lists findings. Sizes of textures in memory are estimates,
 * and nothing here says what a frame costs. Rejects with a PackError for input it cannot read.
 * @experimental
 */
export async function analyzeAsset(input: Uint8Array, options: AnalyzeOptions = {}): Promise<AssetAnalysis> {
  // A plain view of the same bytes: a Node Buffer's slice() is a view too, and its .buffer is then the whole file.
  const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const { file = 'asset', resolve, maxBytes = ANALYSIS_MAX_BYTES } = options;
  const fail = (message: string): never => {
    throw new GlbError(`${file}: ${message}`);
  };
  const limit = (size: number): void => {
    if (size > maxBytes) fail(`${size} bytes is more than the limit of ${maxBytes}`);
  };
  limit(bytes.length);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  try {
    if (magic === 'ZRZ1') return await analyzePack(bytes, file, maxBytes);
    if (magic === 'glTF') return analyzeGlb(bytes, file, null);
    if (!isJson(bytes)) return fail('not a GLB, a glTF JSON document or a ZRZ1 pack');
    const text = new TextDecoder().decode(bytes);
    let externalBytes = 0;
    const read = new Set<string>();
    const glb = await glbFromGltf(text, {
      maxBytes: Math.max(1, Math.min(maxBytes, 2 ** 31)),
      ...(resolve ? {
        resolve: async (uri: string, signal?: AbortSignal) => {
          const found = await resolve(uri, signal);
          if (!read.has(uri)) externalBytes += found.length;
          read.add(uri);
          limit(bytes.length + externalBytes);
          return found;
        },
      } : {}),
    });
    const document: unknown = JSON.parse(text);
    const source: GltfSource = { textBytes: bytes.length, externalBytes, ...dataUris(document, maxBytes), ...sideUris(document) };
    return analyzeGlb(glb, file, source);
  } catch (error) {
    // Anything a hostile file can still provoke (a nesting too deep to walk, an array too long to make) is a refusal too.
    if (error instanceof RangeError || error instanceof TypeError) return fail(`cannot be read (${error.message})`);
    throw error;
  }
}
