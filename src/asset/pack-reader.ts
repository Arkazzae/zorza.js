// Runtime pack reader. No node: imports and no DOM beyond fetch and
// DecompressionStream, so it also runs under Node for tests and tools.
//
// Two modes (ARCHITECTURE.md §8; a host may not honour HTTP range requests):
//   openPack(buffer)        a complete file in memory
//   openPackStream(stream)  a sequential ReadableStream: the header and TOC are
//                           parsed from the first bytes, then each section is
//                           checked, decompressed and handed out as soon as all
//                           of its bytes have arrived; only the section being
//                           received is buffered, never the whole file
// Bulk data is never parsed: vertex, index and image sections come back as the
// exact bytes the GPU (or the image decoder) needs, zero-copy when stored raw
// in buffer mode.

import { parseBaseToc, tocFields } from './pack-toc-check.ts';
import { placeMesh } from './place-copies.ts';
import {
  CLIP_ENCODING_REDUCED_Q16,
  CLIP_ENCODING_SAMPLED_F32,
  CLIP_PATH_TEXTURE_OFFSET,
  CLIP_PATH_TEXTURE_SCALE,
  CLIP_PATH_PROPERTY,
  CLIP_PATH_WEIGHTS,
  PACK_HEADER_BYTES,
  PackError,
  REDUCED_KIND_CONSTANT,
  REDUCED_KIND_STEP,
  UNORM16_MAX,
  clipPathFloats,
  clipSectionLayout,
  crc32,
  decodePackHeader,
  decodeReducedClipSection,
  dequantizeQuat48,
  dequantizeUnorm16,
  packFileLength,
  skeletonSectionLayout,
  textureVariantFormat,
  tocEndOf,
} from './pack-format.ts';
import type {
  PackHeader, PackToc, ReducedClipFields, TextureVariantFormat, TocClearcoat, TocMaterial, TocSection, TocSheen, TocDiffuseRoughness, TocIridescence, TocAnisotropy, TocSpecular, TocTargetSlot, TocTexture,
  TocAuthoredScene, TocTextureRef, TocTextureVariant,
} from './pack-format.ts';
import { normalFrameTurns, placeMaterialUv, slotRefs, type UvPlacement, type UvSlot } from './texture-transform.ts';
import { isDefaultSampler, placeMaterialSampler } from './texture-sampler.ts';
import type {
  ColorSpace,
  TextureSlot,
  MaterialClearcoat,
  MaterialSheen,
  MaterialDiffuseRoughness,
  MaterialIridescence,
  MaterialAnisotropy,
  MaterialDesc,
  MaterialSpecular,
  MeshDesc,
  SecondaryUvSlot,
  StaticInstanceDesc,
  SubmeshDesc,
  TextureDesc,
  TextureUsage,
  VertexAttributeDesc,
} from '../scene-contract/content-types.ts';

export { PackError } from './pack-format.ts';

// ---------------------------------------------------------------------------
// Decompression

/** Inflates deflate-raw data into a buffer of exactly `rawLength` bytes. */
async function inflate(stored: Uint8Array, rawLength: number, what: string): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const writing = writer.write(stored as Uint8Array<ArrayBuffer>).then(() => writer.close());
  writing.catch(() => {}); // the read side reports the same failure
  // DEFLATE gives at most 1032 bytes for one, so a claim past twice that reserves no more and fails below.
  const out = new Uint8Array(Math.min(rawLength, stored.length * 2e3));
  let pos = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (pos + value.length > rawLength) throw new PackError(`pack: ${what} inflates to more than ${rawLength} bytes`);
      out.set(value, pos);
      pos += value.length;
    }
    await writing;
  } catch (e) {
    reader.cancel().catch(() => {});
    if (e instanceof PackError) throw e;
    throw new PackError(`pack: ${what} is not valid deflate-raw data (${(e as Error).message})`);
  }
  if (pos !== rawLength) throw new PackError(`pack: ${what} inflates to ${pos} bytes, expected ${rawLength}`);
  return out;
}

function assertLittleEndian(): void {
  if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
    throw new PackError('pack: big-endian platforms are not supported (sections are little-endian typed arrays)');
  }
}

/** The optional parts of the reader, one module for one dynamic import. */
const authored = () => import('./pack-toc-authored.ts');

async function readToc(header: PackHeader, stored: Uint8Array): Promise<PackToc> {
  if (crc32(stored) !== header.tocCrc32) throw new PackError('pack: TOC checksum mismatch (the TOC is corrupt)');
  const toc = parseBaseToc(stored, tocEndOf(header));
  if (toc.models.some(m => m.authored !== undefined || m.materialVariants !== undefined) || toc.meshes.some(m => 'placements' in m)) {
    (await authored()).checkAuthoredScenes(tocFields, toc);
  }
  return toc;
}

async function decodeSection(s: TocSection, stored: Uint8Array, verify: boolean): Promise<Uint8Array> {
  if (verify && crc32(stored) !== s.crc32) throw new PackError(`pack: section '${s.name}' checksum mismatch (corrupt data)`);
  if (s.codec === 'raw') return stored;
  return inflate(stored, s.rawLength, `section '${s.name}'`);
}

/** Restore adjacent-slice R8 differences, reusing the input only when the caller owns it. */
function restoreDensity(source: Uint8Array, slice: number, owned: boolean): Uint8Array {
  const density = owned ? source : new Uint8Array(source.length);
  if (!owned) density.set(source.subarray(0, slice));
  if (slice % 4 === 0 && source.byteOffset % 4 === 0 && source.length % 4 === 0) {
    const words = new Uint32Array(density.buffer, density.byteOffset, density.length / 4);
    const deltas = owned ? words : new Uint32Array(source.buffer, source.byteOffset, words.length);
    const step = slice / 4, low = 0x7f7f7f7f, high = 0x80808080;
    for (let i = step; i < words.length; i++) {
      const delta = deltas[i], previous = words[i - step];
      // The low seven bits can only carry into their own byte's high bit.
      words[i] = ((delta & low) + (previous & low)) ^ ((delta ^ previous) & high);
    }
  } else {
    for (let i = slice; i < density.length; i++) density[i] = source[i] + density[i - slice];
  }
  return density;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Marked handled: a failure nobody waits for must not become an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Opening

export interface OpenPackOptions {
  /** Check the CRC-32 of every section (default true). The header and TOC are always checked. */
  verify?: boolean;
}

export interface StreamPackOptions extends OpenPackOptions {
  /**
   * Called once per section when it has arrived and been decoded. Sections
   * arrive in file order but finish decoding in any order (raw ones first).
   */
  onSection?: (index: number, bytes: Uint8Array) => void;
  /** Bytes received so far and the pack's total length (known from the TOC). */
  onProgress?: (loaded: number, total: number) => void;
}

/** Opens a pack held completely in memory. */
export async function openPack(buffer: ArrayBuffer | Uint8Array, options: OpenPackOptions = {}): Promise<Pack> {
  assertLittleEndian();
  let bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // Sections are 8-aligned in the file; keep that true in memory for typed-array views.
  if (bytes.byteOffset % 8 !== 0) bytes = Uint8Array.from(bytes);
  const header = decodePackHeader(bytes);
  if (bytes.length < tocEndOf(header)) {
    throw new PackError(`pack: file is ${bytes.length} bytes but its TOC ends at ${tocEndOf(header)} (truncated)`);
  }
  const toc = await readToc(header, bytes.subarray(header.tocOffset, tocEndOf(header)));
  const expected = packFileLength(header, toc);
  if (bytes.length !== expected) {
    throw new PackError(`pack: file is ${bytes.length} bytes, its TOC describes ${expected} bytes (${bytes.length < expected ? 'truncated' : 'trailing data'})`);
  }
  const verify = options.verify !== false;
  const load = (i: number): Promise<Uint8Array> => {
    const s = toc.sections[i];
    return decodeSection(s, bytes.subarray(s.offset, s.offset + s.length), verify);
  };
  // A predicted section is always compressed. In buffer mode this decode owns
  // its inflated allocation, so it can reverse the predictor without a copy.
  return new Pack(header, toc, load, () => {}, Promise.resolve(), verify,
    async (index, slice) => {
      const owned = toc.sections[index].codec === 'deflate-raw';
      const data = await load(index);
      return restoreDensity(data, slice, owned);
    });
}

/**
 * Opens a pack from a sequential stream (e.g. `(await fetch(url)).body`).
 * Resolves once the header and TOC are parsed; sections become available in
 * file order while the rest of the stream is still arriving. `pack.done`
 * settles when the stream has been consumed completely.
 */
export async function openPackStream(stream: ReadableStream<Uint8Array>, options: StreamPackOptions = {}): Promise<Pack> {
  assertLittleEndian();
  const verify = options.verify !== false;
  const reader = stream.getReader();
  const opened = deferred<Pack>();
  const finished = deferred<void>();
  let sections: Deferred<Uint8Array>[] = [];
  const released = new Set<number>();
  let completeSections = 0; // sections whose bytes are complete settle through their own decode

  const pump = async (): Promise<void> => {
    let received = 0;
    // Header and TOC: collected into small buffers, across any chunk boundaries.
    const head = new Uint8Array(PACK_HEADER_BYTES);
    let header: PackHeader | null = null;
    let tocBytes: Uint8Array | null = null;
    let toc: PackToc | null = null;
    let total = 0;
    let current = 0; // next section to fill
    let buf = null as Uint8Array | null; // bytes of section `current`
    let filled = 0;
    const decodes: Promise<unknown>[] = [];
    const finishSection = (i: number, stored: Uint8Array): void => {
      const s = (toc as PackToc).sections[i];
      completeSections = i + 1;
      const p = decodeSection(s, stored, verify).then(
        (bytes) => {
          if (!released.has(i)) sections[i].resolve(bytes);
          options.onSection?.(i, bytes);
        },
        (e: unknown) => {
          sections[i].reject(e);
          throw e;
        },
      );
      p.catch(() => {}); // reported through `done` once the stream ends
      decodes.push(p);
    };
    // Starts every zero-length section at the cursor and prepares the next buffer.
    const advance = (): void => {
      const list = (toc as PackToc).sections;
      while (current < list.length && list[current].length === 0) finishSection(current++, new Uint8Array(0));
      buf = current < list.length ? new Uint8Array(list[current].length) : null;
      filled = 0;
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let chunk = value;
      let at = received; // file position of chunk[0]
      received += chunk.length;
      while (chunk.length > 0) {
        if (!header) {
          const take = Math.min(PACK_HEADER_BYTES - at, chunk.length);
          head.set(chunk.subarray(0, take), at);
          chunk = chunk.subarray(take);
          at += take;
          if (at === PACK_HEADER_BYTES) {
            header = decodePackHeader(head);
            tocBytes = new Uint8Array(header.tocLength);
          }
          continue;
        }
        if (!toc) {
          const t = tocBytes as Uint8Array;
          const pos = at - PACK_HEADER_BYTES;
          const take = Math.min(t.length - pos, chunk.length);
          t.set(chunk.subarray(0, take), pos);
          chunk = chunk.subarray(take);
          at += take;
          if (pos + take === t.length) {
            const h = header as PackHeader;
            toc = await readToc(h, t);
            total = packFileLength(h, toc);
            const list = toc.sections;
            sections = list.map(() => deferred<Uint8Array>());
            const load = (i: number): Promise<Uint8Array> =>
              released.has(i) ? Promise.reject(new PackError(`pack: section '${list[i].name}' was released`)) : sections[i].promise;
            const drop = (i: number): void => {
              if (released.has(i)) return;
              released.add(i);
              sections[i] = deferred<Uint8Array>(); // drops the reference to the decoded bytes
            };
            opened.resolve(new Pack(h, toc, load, drop, finished.promise, verify));
            advance();
          }
          continue;
        }
        const list = toc.sections;
        if (current >= list.length) {
          // Only TOC padding may follow when the pack has no sections.
          if (at + chunk.length > total) throw new PackError(`pack: stream has data past the end of the pack (${total} bytes)`);
          break;
        }
        const s = list[current];
        if (at < s.offset) {
          // Alignment padding before the section.
          const skip = Math.min(s.offset - at, chunk.length);
          chunk = chunk.subarray(skip);
          at += skip;
          continue;
        }
        const b = buf as Uint8Array;
        const take = Math.min(b.length - filled, chunk.length);
        b.set(chunk.subarray(0, take), filled);
        filled += take;
        chunk = chunk.subarray(take);
        at += take;
        if (filled === b.length) {
          finishSection(current++, b);
          advance();
        }
      }
      if (toc) options.onProgress?.(Math.min(received, total), total);
    }
    if (!header || !toc) throw new PackError(`pack: stream ended after ${received} bytes, before the header and TOC were complete`);
    if (current < toc.sections.length) {
      const s = toc.sections[current];
      throw new PackError(
        `pack: stream ended after ${received} of ${total} bytes; section '${s.name}' needs bytes ${s.offset}–${s.offset + s.length}`,
      );
    }
    if (received > total) throw new PackError(`pack: stream has ${received - total} bytes past the end of the pack`);
    await Promise.all(decodes);
  };

  pump().then(
    () => finished.resolve(),
    (e: unknown) => {
      reader.cancel().catch(() => {});
      for (let i = completeSections; i < sections.length; i++) sections[i].reject(e);
      opened.reject(e);
      finished.reject(e);
    },
  );
  return opened.promise;
}

/** Downloads a pack and opens it as a stream (sections usable as they arrive). */
export async function fetchPackStream(url: string, options: StreamPackOptions & { init?: RequestInit } = {}): Promise<Pack> {
  const res = await fetch(url, options.init);
  if (!res.ok) throw new PackError(`pack: GET ${url} failed with HTTP ${res.status}`);
  if (!res.body) return openPack(await res.arrayBuffer(), options);
  return openPackStream(res.body, options);
}

// ---------------------------------------------------------------------------
// Pack

/** Skeleton data for the animation system (not part of the renderer's content types). */
export interface SkeletonData {
  readonly name: string;
  readonly jointCount: number;
  /** Parents first. */
  readonly names: readonly string[];
  /** Parent joint, −1 for roots; always smaller than the joint's own index. */
  readonly parents: Int16Array;
  /** Column-major world transform of the roots' non-joint ancestors (usually identity). */
  readonly rootMatrix: Float32Array;
  /** 16 floats per joint, column-major. */
  readonly inverseBind: Float32Array;
  /** Rest pose, 3 / 4 (xyzw) / 3 floats per joint. */
  readonly restTranslation: Float32Array;
  readonly restRotation: Float32Array;
  readonly restScale: Float32Array;
  /** Rest value of each morph weight its clips animate (TocSkeleton.morphWeights); absent when there are none. */
  readonly morphWeights?: Float32Array;
}

/**
 * A sampled clip ('sampled-f32'): per channel, keyCount times from its track
 * and keyCount values (×3 for cubicspline: in-tangent, value, out-tangent).
 */
export interface ClipData {
  readonly name: string;
  readonly skeleton: number;
  readonly duration: number;
  /** Per track: key count and first time (float index into `data`). */
  readonly trackKeyCount: Uint32Array;
  readonly trackFirstTime: Uint32Array;
  /**
   * Per channel. path: 0 translation, 1 rotation, 2 scale, 3 morph weights (CLIP_PATH_WEIGHTS: channelJoint is
   * then the first morph weight of the skeleton and channelWeights[k] how many it drives); interpolation: 0 step,
   * 1 linear, 2 cubicspline.
   */
  readonly channelJoint: Uint16Array;
  readonly channelPath: Uint8Array;
  readonly channelInterpolation: Uint8Array;
  readonly channelTrack: Uint32Array;
  readonly channelFirstValue: Uint32Array;
  /** Times and values. */
  readonly data: Float32Array;
  /** Per channel, the number of morph weights a weights channel drives (0 for joint channels); absent when the clip has none. */
  readonly channelWeights?: Uint16Array;
  /**
   * Linear rotations interpolate with nlerp instead of slerp: set on clips
   * dequantised from 'reduced-q16', whose error was measured with nlerp.
   */
  readonly rotationNlerp?: boolean;
  /**
   * What its material channels move (paths CLIP_PATH_TEXTURE_*, whose channelJoint indexes this; ARCHITECTURE §8,
   * Material animation); absent when the clip has none. src/anim/material-tracks.ts samples them.
   */
  readonly targets?: readonly ClipTarget[];
}

/** A texture slot a clip's material channels move (TocClip.targets), with the transform the file gives it. */
export interface ClipTarget {
  /** Index into the model's materials (TocModel.materials; PackContent's model entry `materials` maps it to content). */
  readonly material: number;
  /** The renderer's slot (both specular textures are 'specular': one placement serves them). */
  readonly slot: TextureSlot;
  /** The slot's KHR_texture_transform in the file, what a property no channel moves keeps: [offsetU, offsetV, rotation, scaleU, scaleV]. */
  readonly rest: readonly number[];
}

/**
 * A keyframe-reduced, quantised clip ('reduced-q16') as stored: the runtime
 * samples it directly (src/anim/clip.ts). Joints without a channel keep their
 * rest pose.
 */
export interface ReducedClipData extends ReducedClipFields {
  readonly name: string;
  readonly skeleton: number;
  readonly duration: number;
}

/** Dequantises a reduced clip into the sampled form: one linear or step track per channel. */
export function reducedToSampled(r: ReducedClipData): ClipData {
  const c = r.channelJoint.length;
  let floats = 0;
  for (let i = 0; i < c; i++) floats += Math.max(1, r.channelKeyCount[i]) * (r.channelPath[i] === 1 ? 5 : 4);
  const data = new Float32Array(floats);
  const trackKeyCount = new Uint32Array(c);
  const trackFirstTime = new Uint32Array(c);
  const channelFirstValue = new Uint32Array(c);
  const channelInterpolation = new Uint8Array(c);
  const channelTrack = new Uint32Array(c);
  const q = [0, 0, 0, 0];
  let f = 0;
  for (let i = 0; i < c; i++) {
    const n = r.channelKeyCount[i], first = r.channelFirstKey[i];
    trackFirstTime[i] = f;
    channelTrack[i] = i;
    channelInterpolation[i] = r.channelKind[i] === REDUCED_KIND_STEP ? 0 : 1;
    if (r.channelKind[i] === REDUCED_KIND_CONSTANT) {
      // One key at time 0 holding the stored value.
      trackKeyCount[i] = 1;
      data[f++] = 0;
      channelFirstValue[i] = f;
      for (let a = 0; a < (r.channelPath[i] === 1 ? 4 : 3); a++) data[f++] = r.channelRange[i * 6 + a];
      continue;
    }
    trackKeyCount[i] = n;
    for (let k = 0; k < n; k++) data[f++] = r.keyFrames[first + k] / r.frameRate;
    channelFirstValue[i] = f;
    for (let k = 0; k < n; k++) {
      const v = (first + k) * 3;
      if (r.channelPath[i] === 1) {
        dequantizeQuat48(r.keyValues[v], r.keyValues[v + 1], r.keyValues[v + 2], q, 0);
        data[f++] = q[0]; data[f++] = q[1]; data[f++] = q[2]; data[f++] = q[3];
      } else {
        for (let a = 0; a < 3; a++) data[f++] = dequantizeUnorm16(r.keyValues[v + a], r.channelRange[i * 6 + a], r.channelRange[i * 6 + 3 + a]);
      }
    }
  }
  return {
    name: r.name,
    skeleton: r.skeleton,
    duration: r.duration,
    trackKeyCount,
    trackFirstTime,
    channelJoint: Uint16Array.from(r.channelJoint),
    channelPath: Uint8Array.from(r.channelPath),
    channelInterpolation,
    channelTrack,
    channelFirstValue,
    data,
    rotationNlerp: true,
  };
}

/** How Pack.content loads textures. */
export interface PackContentOptions {
  /**
   * The block-compressed families the device samples, as engine.caps reports them. A texture with a variant in one
   * loads its levels (TextureDesc.compressed), kept compressed in GPU memory; one without loads its image. Default
   * none: every texture loads its image.
   */
  readonly compression?: TextureCompression;
  /**
   * Textures the game writes to after load (texture writes in a scene edit), by TOC name or index (an index settles a
   * name two textures share). Each loads its image whatever `compression` offers, as RGBA8 whose mip chain the engine
   * generates, as it does for the levels a write redraws. Loading fails when one was packed without its image or is
   * used only as a normal map.
   */
  readonly editable?: readonly (string | number)[];
}

/** A set of models turned into the renderer's content records (indices are local to this object). */
export interface PackContent {
  readonly meshes: MeshDesc[];
  readonly textures: TextureDesc[];
  readonly materials: MaterialDesc[];
  /** Per texture, the pack texture (TocTexture index) it was made from: one image can give a texture per use. */
  readonly textureSources: number[];
  /**
   * Per loaded model: its meshes as indices into `meshes`, and its materials (TocModel.materials order) as indices into
   * `materials`, −1 for one no mesh draws with (createMaterialTracks maps a clip's targets through it).
   */
  readonly models: Map<string, { meshes: number[]; skeleton: number; clips: number[]; materials: number[]; authored?: TocAuthoredScene }>;
  /** Material features the renderer's MaterialDesc cannot express, and what was done instead. */
  readonly warnings: string[];
}

/**
 * The block-compressed texture families a device samples, as engine.caps reports them: `bc` for BC7 and BC5, `astc`
 * for ASTC, `etc2` for ETC2 and EAC. Those left out count as absent.
 */
export interface TextureCompression {
  readonly bc?: boolean;
  readonly astc?: boolean;
  readonly etc2?: boolean;
}

/** What a texture is sampled as: sRGB colour (base colour, emissive, specular), linear data (ORM and the like), or a normal map's X and Y. */
export type TextureUse = TextureVariantFormat['uses'][number];

/**
 * The variant of `texture` to load for `use` on a device that samples `compression`, or null when none serves: then
 * the image is loaded (or, in a pack stored without one, the texture cannot be). Families are tried in the order
 * bc, astc, etc2, and in a family the variant whose format serves the use (one at most: validatePackToc): BC7 sRGB,
 * ASTC sRGB or ETC2 sRGB for sRGB colour; BC7, ASTC or ETC2 linear for data; BC5, ASTC linear or EAC RG11 for a normal
 * map. A variant's family and uses come from its format's name (textureVariantFormat); one no format names serves none.
 */
export function chooseTextureVariant(texture: TocTexture, use: TextureUse, compression: TextureCompression): TocTextureVariant | null {
  for (const family of ['bc', 'astc', 'etc2'] as const) {
    if (compression[family] !== true) continue;
    const v = texture.variants?.find((variant) => {
      const f = textureVariantFormat(variant.format);
      return f !== null && f.family === family && f.uses.includes(use);
    });
    if (v !== undefined) return v;
  }
  return null;
}

/** The formats `texture` has variants in, for a message about a texture no device format serves. */
function variantFormats(texture: TocTexture): string {
  return (texture.variants ?? []).map((v) => v.format).join(', ');
}

/** The families a device must sample for `texture`'s variants, quoted, for the same message. */
function variantFamilies(texture: TocTexture): string {
  const families = new Set<string>();
  for (const v of texture.variants ?? []) families.add(`'${textureVariantFormat(v.format)?.family}'`);
  return [...families].join(' or ');
}

/** The TOC textures `editable` names (PackContentOptions.editable), by index. */
function editableTextures(toc: PackToc, editable: readonly (string | number)[]): Set<number> {
  const out = new Set<number>();
  for (const ref of editable) {
    let index: number;
    if (typeof ref === 'number') {
      if (!Number.isInteger(ref) || ref < 0 || ref >= toc.textures.length) {
        throw new PackError(`pack: no texture #${ref} to load editable (the pack has ${toc.textures.length})`);
      }
      index = ref;
    } else {
      const named = toc.textures.flatMap((t, i) => (t.name === ref ? [i] : []));
      if (named.length === 0) {
        throw new PackError(`pack: no texture '${ref}' to load editable (have ${toc.textures.map((t) => t.name).join(', ') || 'none'})`);
      }
      if (named.length > 1) {
        throw new PackError(`pack: texture name '${ref}' is shared by textures ${named.join(' and ')}; mark one editable by its index`);
      }
      index = named[0];
    }
    const t = toc.textures[index];
    if (t.section < 0) {
      throw new PackError(`pack: texture '${t.name}' is marked editable but was packed without its image (only as ${variantFormats(t)}); repack it without --no-image-fallback`);
    }
    if (t.usages.every((u) => u === 'normal')) throw new PackError(`pack: texture '${t.name}' is marked editable but is used only as a normal map`);
    out.add(index);
  }
  return out;
}

/** A model's points or lines (Pack.lines): the description to draw or pick them with. */
export interface PackLines {
  readonly name: string;
  readonly kind: 'points' | 'segments' | 'strip';
  /** Model-space x, y, z per vertex. */
  readonly positions: Float32Array;
  /** Linear r, g, b, a per vertex, or null. */
  readonly colors: Float32Array | null;
  /** Vertex indices, or null for the vertices in order. */
  readonly indices: Uint32Array | null;
}

/** The floats of a section, viewed in place: every section the reader hands out starts on a 4-byte boundary. */
function f32Of(bytes: Uint8Array): Float32Array {
  return f32View(bytes, 0, bytes.byteLength >> 2);
}

function u32Of(bytes: Uint8Array): Uint32Array {
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
}

function f32View(bytes: Uint8Array, byteOffset: number, count: number): Float32Array {
  return new Float32Array(bytes.buffer, bytes.byteOffset + byteOffset, count);
}

/** @experimental */
export interface PackedVolumeDensity {
  readonly size: { width: number; height: number; depth: number };
  readonly density: Uint8Array;
}

export class Pack {
  readonly header: PackHeader;
  readonly toc: PackToc;
  /** Total file length. */
  readonly byteLength: number;
  /** Settles when the whole pack has been received (immediately in buffer mode); rejects on truncation or corruption. */
  readonly done: Promise<void>;
  /** Section CRCs and index ranges are checked when content is read. */
  readonly verify: boolean;
  private readonly load: (index: number) => Promise<Uint8Array>;
  private readonly drop: (index: number) => void;
  private readonly loadPredictedVolume?: (index: number, slice: number) => Promise<Uint8Array>;

  constructor(
    header: PackHeader,
    toc: PackToc,
    load: (index: number) => Promise<Uint8Array>,
    drop: (index: number) => void,
    done: Promise<void>,
    verify: boolean,
    loadPredictedVolume?: (index: number, slice: number) => Promise<Uint8Array>,
  ) {
    this.header = header;
    this.toc = toc;
    this.byteLength = packFileLength(header, toc);
    this.load = load;
    this.drop = drop;
    this.loadPredictedVolume = loadPredictedVolume;
    this.done = done;
    this.verify = verify;
  }

  /**
   * Stream mode keeps every decoded section until it is released; release
   * what has been uploaded so it can be garbage-collected. No-op in buffer mode.
   */
  release(indices?: readonly number[]): void {
    const list = indices ?? this.toc.sections.map((_, i) => i);
    for (const i of list) this.drop(i);
  }

  // -- lookup ---------------------------------------------------------------

  modelIndex(name: string): number {
    const i = this.toc.models.findIndex((m) => m.name === name);
    if (i < 0) throw new PackError(`pack: no model '${name}' (have ${this.toc.models.map((m) => m.name).join(', ')})`);
    return i;
  }

  meshIndex(name: string): number {
    const i = this.toc.meshes.findIndex((m) => m.name === name);
    if (i < 0) throw new PackError(`pack: no mesh '${name}'`);
    return i;
  }

  /**
   * Load a named grid as the size and R8 bytes accepted by SceneOptions.volumes.
   * @experimental Volumetric media are unqualified in 0.7.0.
   */
  async volume(name: string): Promise<PackedVolumeDensity> {
    const v = this.toc.volumes?.find((entry) => entry.name === name);
    if (v === undefined) throw new PackError(`pack: no volume '${name}'`);
    let density: Uint8Array;
    if (v.predictor === 'z-delta') {
      const slice = v.width * v.height;
      // Streaming holds a shared decoded copy for section(); preserve its predicted bytes.
      density = this.loadPredictedVolume ? await this.loadPredictedVolume(v.section, slice)
        : restoreDensity(await this.section(v.section), slice, false);
    } else {
      density = await this.section(v.section);
    }
    return { size: { width: v.width, height: v.height, depth: v.depth }, density };
  }

  /**
   * Decoded bytes of one section, CRC- and length-checked. In buffer mode raw
   * sections are zero-copy views; in stream mode this waits for the section's
   * bytes and resolves with the one decoded copy.
   */
  section(index: number): Promise<Uint8Array> {
    if (!Number.isInteger(index) || index < 0 || index >= this.toc.sections.length) {
      return Promise.reject(new PackError(`pack: no section ${index}`));
    }
    return this.load(index);
  }

  /**
   * The blocks of each mip level of a texture variant (TocTexture.variants), largest first: views on its section,
   * which is read, decoded and checked as every section is.
   */
  async textureLevels(variant: TocTextureVariant): Promise<Uint8Array[]> {
    const bytes = await this.section(variant.section);
    return variant.levels.map((l) => bytes.subarray(l.offset, l.offset + l.length));
  }

  /**
   * A model's points and lines (TocModel.lines), each as the description a scene draws (scene.createLines; the
   * renderer's LinesDesc) and point and line picking takes: kind, model-space positions, linear colours or none,
   * indices or none. Index ranges are checked when the pack verifies.
   */
  async lines(model: string | number): Promise<PackLines[]> {
    const index = typeof model === 'string' ? this.modelIndex(model) : model;
    const m = this.toc.models[index];
    if (m === undefined) throw new PackError(`pack: no model ${model}`);
    return Promise.all((m.lines ?? []).map(async (l): Promise<PackLines> => {
      const [p, c, i] = await Promise.all([
        this.section(l.positions), l.colors >= 0 ? this.section(l.colors) : null, l.indices >= 0 ? this.section(l.indices) : null,
      ]);
      const indices = i === null ? null : u32Of(i);
      if (this.verify && indices !== null) {
        for (let k = 0; k < indices.length; k++) {
          if (indices[k] >= l.vertexCount) throw new PackError(`pack: lines '${l.name}' index ${k} = ${indices[k]} is out of range (${l.vertexCount} vertices)`);
        }
      }
      return { name: l.name, kind: l.kind, positions: f32Of(p), colors: c === null ? null : f32Of(c), indices };
    }));
  }

  // -- content ----------------------------------------------------------------

  /** One mesh as the renderer's MeshDesc, with its vertex attributes; submesh materials are pack material indices. */
  async mesh(ref: number | string): Promise<MeshDesc> {
    const index = typeof ref === 'string' ? this.meshIndex(ref) : ref;
    const m = this.toc.meshes[index];
    if (!m) throw new PackError(`pack: no mesh ${ref}`);
    const [vertices, indices, deltas, secondaryUv, ...attributeBytes] = await Promise.all([
      this.section(m.vertices), this.section(m.indices), m.morph ? this.section(m.morph.section) : null,
      m.secondaryUv === undefined ? null : this.section(m.secondaryUv),
      ...(m.attributes ?? []).map((a) => this.section(a.section)),
    ]);
    // The TOC check made sure each section holds `size` float32 for every vertex.
    const attributes = (m.attributes ?? []).map((a, k): VertexAttributeDesc => ({ name: a.name, size: a.size as VertexAttributeDesc['size'], data: attributeBytes[k] as Uint8Array }));
    if (this.verify) {
      const n = m.indexCount;
      const view = m.indexFormat === 'uint16'
        ? new Uint16Array(indices.buffer, indices.byteOffset, n)
        : new Uint32Array(indices.buffer, indices.byteOffset, n);
      for (let i = 0; i < n; i++) {
        if (view[i] >= m.vertexCount) {
          throw new PackError(`pack: mesh '${m.name}' index ${i} = ${view[i]} is out of range (${m.vertexCount} vertices)`);
        }
      }
    }
    const copies = m.placements === undefined ? undefined : (await authored()).readMeshPlacements(tocFields, await this.section(m.placements), m.name);
    const submeshes: SubmeshDesc[] = m.submeshes.map((s) => ({ firstIndex: s.firstIndex, indexCount: s.indexCount, material: s.material }));
    const instanceSources = m.parts.flatMap((p) => p.node === undefined ? []
      : [{ firstIndex: p.firstIndex, indexCount: p.indexCount, node: p.node, instance: p.instance! }]);
    const aabbMax = [
      m.positionOffset[0] + m.positionScale[0],
      m.positionOffset[1] + m.positionScale[1],
      m.positionOffset[2] + m.positionScale[2],
    ];
    // The mesh's own bounds matter to culling only where they leave the dequantisation box: a skinned
    // mesh whose clips carry it out of its bind pose. Then the renderer gets the two boxes together.
    // "Leave" means by more than half a step of the position grid: the bounds of a mesh at rest are
    // taken before quantisation and can sit a rounding error outside the box that was made from them.
    const reach = Math.max(m.positionScale[0], m.positionScale[1], m.positionScale[2]) / (2 * UNORM16_MAX);
    let leaves = false;
    for (let k = 0; k < 3; k++) if (m.boundsMin[k] < m.positionOffset[k] - reach || m.boundsMax[k] > aabbMax[k] + reach) leaves = true;
    return {
      name: m.name,
      layout: m.layout,
      vertexCount: m.vertexCount,
      vertices,
      indices,
      indexFormat: m.indexFormat,
      aabbMin: m.positionOffset,
      aabbMax,
      ...(leaves ? {
        boundsMin: [0, 1, 2].map((k) => Math.min(m.boundsMin[k], m.positionOffset[k])),
        boundsMax: [0, 1, 2].map((k) => Math.max(m.boundsMax[k], aabbMax[k])),
      } : {}),
      uvMin: m.uv0Offset,
      uvMax: [m.uv0Offset[0] + m.uv0Scale[0], m.uv0Offset[1] + m.uv0Scale[1]],
      ...(m.vertexColors ? { vertexColors: true } : {}),
      ...(secondaryUv ? { secondaryUv } : {}),
      ...(attributes.length > 0 ? { attributes } : {}),
      // The deltas as the GPU reads them (the TOC check made sure the section has targets × vertices entries).
      ...(m.morph && deltas ? {
        morph: { targetCount: m.morph.targets, attributes: m.morph.attributes, deltas, scales: m.morph.scales, weights: m.morph.weights },
      } : {}),
      submeshes,
      ...(instanceSources.length > 0 ? { instanceSources } : {}),
      ...copies,
      ...(this.verify ? { indicesChecked: true } : {}),
    };
  }

  async skeleton(index: number): Promise<SkeletonData> {
    const s = this.toc.skeletons[index];
    if (!s) throw new PackError(`pack: no skeleton ${index}`);
    const bytes = await this.section(s.section);
    const l = skeletonSectionLayout(s.jointCount);
    const all = f32View(bytes, 0, l.floatCount);
    for (let i = 0; i < all.length; i++) {
      if (!Number.isFinite(all[i])) throw new PackError(`pack: skeleton '${s.name}' has a non-finite value`);
    }
    return {
      name: s.name,
      jointCount: s.jointCount,
      names: s.names,
      parents: Int16Array.from(s.parents),
      rootMatrix: all.subarray(l.rootMatrix, l.rootMatrix + 16),
      inverseBind: all.subarray(l.inverseBind, l.inverseBind + 16 * s.jointCount),
      restTranslation: all.subarray(l.restTranslation, l.restTranslation + 3 * s.jointCount),
      restRotation: all.subarray(l.restRotation, l.restRotation + 4 * s.jointCount),
      restScale: all.subarray(l.restScale, l.restScale + 3 * s.jointCount),
      ...(s.morphWeights ? { morphWeights: Float32Array.from(s.morphWeights) } : {}),
    };
  }

  /**
   * A 'reduced-q16' clip as stored (zero-copy views in buffer mode). The
   * animation runtime samples this form directly; `clip()` dequantises it.
   */
  async reducedClip(index: number): Promise<ReducedClipData> {
    const c = this.toc.clips[index];
    if (!c) throw new PackError(`pack: no clip ${index}`);
    if (c.encoding !== CLIP_ENCODING_REDUCED_Q16) {
      throw new PackError(`pack: clip '${c.name}' uses encoding '${c.encoding}'; reducedClip() reads '${CLIP_ENCODING_REDUCED_Q16}' (use clip())`);
    }
    const bytes = await this.section(c.section);
    const fields = decodeReducedClipSection(bytes, this.toc.skeletons[c.skeleton].jointCount, `clip '${c.name}'`);
    if (fields.channelJoint.length !== c.channelCount) throw new PackError(`pack: clip '${c.name}': channel count disagrees with the TOC`);
    return { ...fields, name: c.name, skeleton: c.skeleton, duration: c.duration };
  }

  /**
   * Every clip as sampled tracks. 'sampled-f32' clips come back as stored;
   * 'reduced-q16' clips are dequantised into one track per stored channel.
   */
  async clip(index: number): Promise<ClipData> {
    const c = this.toc.clips[index];
    if (!c) throw new PackError(`pack: no clip ${index}`);
    if (c.encoding === CLIP_ENCODING_REDUCED_Q16) return reducedToSampled(await this.reducedClip(index));
    if (c.encoding !== CLIP_ENCODING_SAMPLED_F32) {
      throw new PackError(`pack: clip '${c.name}' uses encoding '${c.encoding}', which this reader does not support`);
    }
    const bytes = await this.section(c.section);
    const fail = (msg: string): never => {
      throw new PackError(`pack: clip '${c.name}': ${msg}`);
    };
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4));
    if (words.length < 2) fail('section too short');
    const trackCount = words[0];
    const channelCount = words[1];
    if (trackCount !== c.trackCount || channelCount !== c.channelCount) fail('table counts disagree with the TOC');
    const l = clipSectionLayout(trackCount, channelCount);
    if (bytes.length < l.dataByteOffset || (bytes.length - l.dataByteOffset) % 4 !== 0) fail('section length does not fit its tables');
    const data = f32View(bytes, l.dataByteOffset, (bytes.length - l.dataByteOffset) / 4);
    // A clip that moves only materials has no skeleton (−1).
    const skeleton = c.skeleton >= 0 ? this.toc.skeletons[c.skeleton] : null;
    const jointCount = skeleton?.jointCount ?? 0;
    const weightCount = skeleton?.morphWeights?.length ?? 0;
    const targetCount = c.targets?.length ?? 0;
    const trackKeyCount = new Uint32Array(trackCount);
    const trackFirstTime = new Uint32Array(trackCount);
    for (let t = 0; t < trackCount; t++) {
      const keys = words[l.tracks + t * 2];
      const first = words[l.tracks + t * 2 + 1];
      if (first + keys > data.length) fail(`track ${t} runs past the data`);
      for (let k = 1; k < keys; k++) if (!(data[first + k] >= data[first + k - 1])) fail(`track ${t} times decrease`);
      trackKeyCount[t] = keys;
      trackFirstTime[t] = first;
    }
    const channelJoint = new Uint16Array(channelCount);
    const channelPath = new Uint8Array(channelCount);
    const channelInterpolation = new Uint8Array(channelCount);
    const channelTrack = new Uint32Array(channelCount);
    const channelFirstValue = new Uint32Array(channelCount);
    // Morph-weight channels (CLIP_PATH_WEIGHTS) carry their weight count in bits 16–31 of the path word.
    let channelWeights: Uint16Array | null = null;
    for (let k = 0; k < channelCount; k++) {
      const w = l.channels + k * 4;
      const joint = words[w];
      const path = words[w + 1] & 0xff;
      const interp = (words[w + 1] >>> 8) & 0xff;
      const n = words[w + 1] >>> 16;
      const track = words[w + 2];
      const first = words[w + 3];
      if (path > (c.properties ? CLIP_PATH_PROPERTY : CLIP_PATH_TEXTURE_SCALE) || interp > 2) fail(`channel ${k} has an invalid path or interpolation code`);
      // A property channel (CLIP_PATH_PROPERTY, the other code that is 3 modulo 4) carries its float count as a weights
      // channel does; what it names is checked where it is played (src/anim/property-tracks.ts).
      if (path % 4 === CLIP_PATH_WEIGHTS) {
        if (path === CLIP_PATH_WEIGHTS && (n < 1 || joint + n > weightCount)) fail(`channel ${k} drives morph weights ${joint} to ${joint + n - 1} of ${weightCount}`);
        channelWeights ??= new Uint16Array(channelCount);
        channelWeights[k] = n;
      } else {
        if (path >= CLIP_PATH_TEXTURE_OFFSET) {
          if (joint >= targetCount) fail(`channel ${k} moves target ${joint} of ${targetCount}`);
        } else if (joint >= jointCount) fail(`channel ${k} targets joint ${joint} of ${jointCount}`);
        if (n !== 0) fail(`channel ${k} has an invalid path word`);
      }
      if (track >= trackCount) fail(`channel ${k} refers to missing track ${track}`);
      const count = trackKeyCount[track] * clipPathFloats(path, n) * (interp === 2 ? 3 : 1);
      if (first + count > data.length) fail(`channel ${k} values run past the data`);
      channelJoint[k] = joint;
      channelPath[k] = path;
      channelInterpolation[k] = interp;
      channelTrack[k] = track;
      channelFirstValue[k] = first;
    }
    for (let i = 0; i < data.length; i++) if (!Number.isFinite(data[i])) fail('has a non-finite value');
    return {
      name: c.name,
      skeleton: c.skeleton,
      duration: c.duration,
      trackKeyCount,
      trackFirstTime,
      channelJoint,
      channelPath,
      channelInterpolation,
      channelTrack,
      channelFirstValue,
      data,
      ...(channelWeights ? { channelWeights } : {}),
      ...(c.targets ? { targets: this.clipTargets(c.model, c.targets) } : {}),
    };
  }

  /** TocClip.targets with each slot's transform as the file gives it (identity where it has none). */
  private clipTargets(model: number, targets: readonly { material: number; slot: TocTargetSlot }[]): ClipTarget[] {
    return targets.map((t) => {
      const m = this.toc.materials[this.toc.models[model].materials[t.material]];
      const tr = slotRefs(m)[t.slot]?.transform ?? null;
      return {
        material: t.material,
        slot: rendererSlot(t.slot),
        rest: tr === null ? [0, 0, 0, 1, 1] : [tr.offset[0], tr.offset[1], tr.rotation, tr.scale[0], tr.scale[1]],
      };
    });
  }

  /**
   * Builds the renderer's content records for the given models (all by
   * default). Mesh submesh materials and material texture slots are remapped
   * to indices into the returned arrays. A texture loads the variant the device
   * samples (options.compression), else its image (PackContentOptions).
   */
  async content(modelNames?: readonly string[], options: PackContentOptions = {}): Promise<PackContent> {
    const t = this.toc;
    const models = (modelNames ?? t.models.map((m) => m.name)).map((n) => this.modelIndex(n));
    const compression = options.compression ?? {};
    const editable = editableTextures(t, options.editable ?? []);
    const warnings: string[] = [];
    const materialOf = new Map<number, number>();
    const textureOf = new Map<string, number>();
    const meshes: MeshDesc[] = [];
    const materials: MaterialDesc[] = [];
    const textureJobs: { pack: number; usage: TextureUsage; colorSpace: ColorSpace; mipmaps: boolean }[] = [];
    const modelMap: PackContent['models'] = new Map();
    // The texture slots the loaded models' clips move, per pack material (KHR_animation_pointer; MaterialDesc.animatedUv).
    const animated = new Map<number, Set<TocTargetSlot>>();
    for (const mi of models) {
      const model = t.models[mi];
      for (const ci of model.clips) {
        for (const target of t.clips[ci].targets ?? []) {
          const pm = model.materials[target.material];
          let slots = animated.get(pm);
          if (slots === undefined) animated.set(pm, slots = new Set());
          slots.add(target.slot);
        }
      }
    }

    const textureIndex = (ref: TocTextureRef, usage: TextureUsage): number => {
      const colorSpace: ColorSpace = usage === 'color' || usage === 'emissive' || usage === 'specular' ? 'srgb' : 'linear';
      // A normal map needs RG8; preserve RGB as well when the image feeds other linear data slots.
      const key = `${ref.texture}:${usage === 'normal' ? 'normal' : colorSpace}`;
      let i = textureOf.get(key);
      if (i === undefined) {
        i = textureJobs.length;
        textureJobs.push({ pack: ref.texture, usage, colorSpace, mipmaps: ref.sampler.mipmaps });
        textureOf.set(key, i);
      } else if (ref.sampler.mipmaps) {
        // Mipmapped when any of its references asks; one that does not samples the full-size level through its sampler.
        textureJobs[i].mipmaps = true;
      }
      return i;
    };

    const materialIndex = (pm: number): number => {
      let i = materialOf.get(pm);
      if (i !== undefined) return i;
      const m = t.materials[pm];
      const desc = toMaterialDesc(m, textureIndex, (w) => warnings.push(`material '${m.name}': ${w}`), animated.get(pm) ?? null);
      i = materials.length;
      materials.push(desc);
      materialOf.set(pm, i);
      return i;
    };

    const meshPromises: Promise<MeshDesc>[] = [];
    for (const mi of models) {
      const model = t.models[mi];
      const local: number[] = [];
      for (const meshIndex of model.meshes) {
        local.push(meshPromises.length);
        meshPromises.push(this.mesh(meshIndex));
      }
      const entry = { meshes: local, skeleton: model.skeleton, clips: model.clips, materials: [] };
      if (model.authored) {
        const index = new Map(model.meshes.map((id, i) => [id, local[i]]));
        const nodes = model.authored.nodes.map((n) => n.meshes ? { ...n, meshes: n.meshes.map((id) => index.get(id)!) } : n);
        modelMap.set(model.name, { ...entry, authored: { ...model.authored, nodes } });
      } else modelMap.set(model.name, entry);
    }
    for (const desc of await Promise.all(meshPromises)) {
      meshes.push({ ...desc, submeshes: desc.submeshes.map((s) => ({ ...s, material: materialIndex(s.material) })) });
    }
    for (const mi of models) {
      const model = t.models[mi];
      modelMap.get(model.name)!.materials.push(...model.materials.map((pm) => materialOf.get(pm) ?? -1));
    }
    const textures = await Promise.all(
      textureJobs.map(async (job): Promise<TextureDesc> => {
        const tex = t.textures[job.pack];
        // An editable texture loads its image, in every use.
        const variant = editable.has(job.pack) ? null : chooseTextureVariant(tex, job.usage === 'normal' ? 'normal' : job.colorSpace, compression);
        if (variant !== null) {
          const levels = await this.textureLevels(variant);
          return {
            name: tex.name,
            usage: job.usage,
            colorSpace: job.colorSpace,
            compressed: { format: variant.format, width: variant.width, height: variant.height, levels },
            mipmaps: job.mipmaps,
          };
        }
        if (tex.section < 0) {
          throw new PackError(
            `pack: texture '${tex.name}' was packed without its image, only as ${variantFormats(tex)}, which a device samples with ` +
              `texture compression ${variantFamilies(tex)}; this one does not (load it where engine.caps offers it, or repack it without --no-image-fallback)`,
          );
        }
        return {
          name: tex.name,
          usage: job.usage,
          colorSpace: job.colorSpace,
          bytes: await this.section(tex.section),
          mime: tex.mimeType,
          mipmaps: job.mipmaps,
        };
      }),
    );
    return { meshes, textures, materials, textureSources: textureJobs.map((j) => j.pack), models: modelMap, warnings };
  }
}

/**
 * Maps a pack material onto the renderer's MaterialDesc. MaterialDesc has one
 * ORM slot read as R occlusion, G roughness, B metallic, and one sampler.
 * The packer records an independent UV stream when the material uses two sets.
 * Texture transforms (KHR_texture_transform) are placed by placeMaterialUv:
 * what the packer baked is in uv0, a scale and offset go to the instance
 * record, and a texture placed differently from the first one gets a
 * transform of its own in the shader. The sampler is that of the first
 * textured slot (placeMaterialSampler), left out when it is the default.
 */
function toMaterialDesc(
  m: TocMaterial,
  textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
  warn: (message: string) => void,
  animated: ReadonlySet<TocTargetSlot> | null = null,
): MaterialDesc {
  let occlusionStrength = m.occlusionStrength;
  let orm: TocTextureRef | null = null;
  const mr = m.roughness ?? m.metallic;
  if (m.ormPacked && mr) {
    orm = mr;
    if (!m.occlusion) occlusionStrength = 0; // R of a metallic-roughness image is undefined
  } else if (m.ormPacked && m.occlusion) {
    // Occlusion only: its G and B would scale roughness and metallic, so skip it.
    warn('occlusion texture without metallic-roughness cannot use the ORM slot; occlusion dropped');
  } else if (mr) {
    orm = mr;
    occlusionStrength = 0;
    warn('occlusion and metallic-roughness are separate images; bound metallic-roughness as ORM, occlusion dropped');
  }
  const uv = placeMaterialUv(m, animated);
  for (const note of uv.notes) warn(note);
  // KHR_materials_unlit: base colour, vertex colour and alpha only; its other slots are fallbacks for viewers without it.
  const lit = !m.unlit;
  // KHR_materials_clearcoat: the coat's factors, textures and one placement (toMaterialClearcoat), over transmission too;
  // its slots take no second UV set here.
  const coated = m.clearcoat !== undefined && lit;
  const lobes = lobeTextureSet(m, uv, warn);
  const secondary = lit ? rendererSecondary(uv) : [];
  const animatedUv = animatedSlotsOf(m, animated, orm, lit, warn);
  const sampler = placeMaterialSampler(m);
  for (const note of sampler.notes) warn(note);
  const s = m.emissiveStrength;
  return {
    name: m.name,
    color: [m.baseColorFactor[0], m.baseColorFactor[1], m.baseColorFactor[2]],
    alpha: m.baseColorFactor[3],
    emissive: [m.emissiveFactor[0] * s, m.emissiveFactor[1] * s, m.emissiveFactor[2] * s],
    roughness: m.roughnessFactor,
    metallic: m.metallicFactor,
    normalScale: m.normalScale,
    occlusionStrength,
    alphaMode: m.alphaMode,
    alphaCutoff: m.alphaCutoff,
    doubleSided: m.doubleSided,
    ...(m.unlit ? { unlit: true } : {}),
    ...(m.baseColorTexture ? { colorTexture: textureIndex(m.baseColorTexture, 'color') } : {}),
    ...(m.normalTexture && lit ? { normalTexture: textureIndex(m.normalTexture, 'normal') } : {}),
    ...(orm && lit ? { ormTexture: textureIndex(orm, 'orm') } : {}),
    ...(m.emissiveTexture && lit ? { emissiveTexture: textureIndex(m.emissiveTexture, 'emissive') } : {}),
    ...(sampler.state && !isDefaultSampler(sampler.state) ? { sampler: sampler.state } : {}),
    ...(uv.fold ? { uvScaleOffset: uv.fold } : {}),
    ...(secondary.length > 0 ? { secondaryUv: secondary } : {}),
    ...(uv.residual.normal && lit ? { normalUv: uv.residual.normal } : {}),
    ...(uv.residual.orm && orm && lit ? { ormUv: uv.residual.orm } : {}),
    ...(uv.residual.emissive && lit ? { emissiveUv: uv.residual.emissive } : {}),
    ...(m.specular && lit ? { specular: toMaterialSpecular(m.specular, uv, secondary.length > 0, textureIndex, warn) } : {}),
    ...(coated ? { clearcoat: toMaterialClearcoat(m.clearcoat!, uv, textureIndex, warn) } : {}),
    ...(m.sheen !== undefined && lit ? { sheen: toMaterialSheen(m.sheen, lobes, textureIndex) } : {}),
    ...(m.iridescence !== undefined && lit ? { iridescence: toMaterialIridescence(m.iridescence, lobes, textureIndex) } : {}),
    ...(m.anisotropy !== undefined && lit ? { anisotropy: toMaterialAnisotropy(m.anisotropy, lobes, textureIndex) } : {}),
    ...(m.diffuseRoughness !== undefined && lit ? { diffuseRoughness: toMaterialDiffuseRoughness(m.diffuseRoughness, lobes, textureIndex) } : {}),
    ...(m.ior !== undefined && lit ? { ior: m.ior } : {}),
    ...(m.glass && lit ? { glass: {
      transmission: m.glass.transmissionFactor,
      thickness: m.glass.thicknessFactor,
      ...(m.glass.dispersion !== undefined ? { dispersion: m.glass.dispersion } : {}),
      ...(m.glass.thicknessScale ? { thicknessScale: m.glass.thicknessScale } : {}),
      attenuationDistance: m.glass.attenuationDistance,
      attenuationColor: m.glass.attenuationColor,
      ...(m.glass.transmissionTexture ? { transmissionTexture: textureIndex(m.glass.transmissionTexture, 'transmission') } : {}),
      ...(m.glass.thicknessTexture ? { thicknessTexture: textureIndex(m.glass.thicknessTexture, 'thickness') } : {}),
      ...(uv.residual.transmission ? { transmissionUv: uv.residual.transmission } : {}),
      ...(uv.residual.thickness ? { thicknessUv: uv.residual.thickness } : {}),
    } } : {}),
    ...(m.uvBake ? { uvBaked: [...m.uvBake.matrix, m.uvBake.texCoord] } : {}),
    ...(animatedUv.length > 0 ? { animatedUv } : {}),
    ...(animatedUv.includes('color') && uv.residual.baseColor ? { colorUv: uv.residual.baseColor } : {}),
  };
}

/** The lobe textures of a material that the renderer takes, and the one placement they are all sampled at. */
interface LobeTextureSet {
  readonly has: (slot: UvSlot) => boolean;
  /** `{ uv }` for a lobe with one of these slots' textures, where the placement is not the identity. */
  readonly place: (...slots: UvSlot[]) => { uv?: NonNullable<UvPlacement['residual'][UvSlot]> };
}

/** One placement serves the textures of all lobes (MaterialDesc): the first one's. */
function lobeTextureSet(m: TocMaterial, uv: UvPlacement, warn: (message: string) => void): LobeTextureSet {
  const slots: readonly (readonly [keyof UvPlacement['residual'], TocTextureRef | null | undefined])[] = [
    ['sheenColor', m.sheen?.colorTexture], ['sheenRoughness', m.sheen?.roughnessTexture], ['diffuseRoughness', m.diffuseRoughness?.texture],
    ['iridescence', m.iridescence?.texture], ['iridescenceThickness', m.iridescence?.thicknessTexture], ['anisotropy', m.anisotropy?.texture],
  ];
  const kept = slots.filter(([slot, ref]) => {
    if (ref === null || ref === undefined) return false;
    if (slot === 'baseColor' || !uv.secondary.includes(slot)) return true;
    warn(`${slot}Texture samples the second UV set, which a lobe does not read yet; left out`);
    return false;
  });
  const first = kept.length > 0 ? uv.residual[kept[0][0]] : null;
  for (const [slot] of kept.slice(1)) {
    if (JSON.stringify(uv.residual[slot]) !== JSON.stringify(first)) warn(`${slot}Texture is placed differently from ${kept[0][0]}Texture, and one placement serves them; sampled at ${kept[0][0]}Texture's`);
  }
  const has = (slot: UvSlot): boolean => kept.some(([s]) => s === slot);
  return { has, place: (...of) => (first && of.some(has) ? { uv: first } : {}) };
}

/**
 * KHR_materials_sheen of a pack material. The colour comes from the sRGB texture of its image and the roughness from
 * the A of a linear one, or of the colour's texture when both name one image (sRGB leaves A linear).
 */
function toMaterialSheen(
  s: TocSheen, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialSheen {
  const { has } = lobes;
  const color = has('sheenColor') ? textureIndex(s.colorTexture!, 'color') : undefined;
  const shared = color !== undefined && s.roughnessTexture?.texture === s.colorTexture?.texture;
  return {
    color: s.colorFactor,
    roughness: s.roughnessFactor,
    ...(color !== undefined ? { colorTexture: color } : {}),
    ...(has('sheenRoughness') ? { roughnessTexture: shared ? color : textureIndex(s.roughnessTexture!, 'orm') } : {}),
    ...lobes.place('sheenColor', 'sheenRoughness'),
  };
}

/** KHR_materials_iridescence of a pack material: its factors, and its two textures (linear) with their placement. */
function toMaterialIridescence(
  f: TocIridescence, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialIridescence {
  const { has } = lobes;
  return {
    strength: f.factor, ior: f.ior, thicknessMinimum: f.thicknessMinimum, thicknessMaximum: f.thicknessMaximum,
    ...(has('iridescence') ? { strengthTexture: textureIndex(f.texture!, 'orm') } : {}),
    ...(has('iridescenceThickness') ? { thicknessTexture: textureIndex(f.thicknessTexture!, 'orm') } : {}),
    ...lobes.place('iridescence', 'iridescenceThickness'),
  };
}

/** KHR_materials_anisotropy of a pack material: its factors, and its texture (linear) with its placement. */
function toMaterialAnisotropy(
  a: TocAnisotropy, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialAnisotropy {
  return {
    strength: a.strength, rotation: a.rotation,
    ...(lobes.has('anisotropy') ? { texture: textureIndex(a.texture!, 'orm') } : {}),
    ...lobes.place('anisotropy'),
  };
}

/** KHR_materials_diffuse_roughness of a pack material: its factor, and its texture (linear, R) with its placement. */
function toMaterialDiffuseRoughness(
  d: TocDiffuseRoughness, lobes: LobeTextureSet, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
): MaterialDiffuseRoughness {
  const { has } = lobes;
  return { roughness: d.factor, ...(has('diffuseRoughness') ? { texture: textureIndex(d.texture!, 'orm') } : {}), ...lobes.place('diffuseRoughness') };
}

/** The renderer's slot (MaterialDesc.animatedUv) of a pack file's slot: the file says 'baseColor', and one slot serves both specular textures. */
function rendererSlot(s: TocTargetSlot): TextureSlot {
  return s === 'baseColor' ? 'color' : s === 'specularColor' ? 'specular' : s;
}

/** The slots of a placement's second UV set that the renderer samples (MaterialDesc.secondaryUv): not the coat's. */
function rendererSecondary(uv: UvPlacement): SecondaryUvSlot[] {
  return uv.secondary.filter((s): s is SecondaryUvSlot => s !== 'clearcoat' && s !== 'clearcoatRoughness' && s !== 'clearcoatNormal'
    && s !== 'sheenColor' && s !== 'sheenRoughness' && s !== 'diffuseRoughness' && s !== 'iridescence' && s !== 'iridescenceThickness' && s !== 'anisotropy');
}

/**
 * The renderer slots of `animated` that the material's MaterialDesc samples (MaterialDesc.animatedUv); a track on any
 * other is dropped with a warning: an unlit material samples base colour only, and the ORM slot is the
 * metallic-roughness image. A mask material whose base colour is animated alpha-tests its shadow at its mesh's UVs,
 * without the placement, and the warning says so.
 */
function animatedSlotsOf(
  m: TocMaterial, animated: ReadonlySet<TocTargetSlot> | null, orm: TocTextureRef | null, lit: boolean, warn: (message: string) => void,
): TextureSlot[] {
  if (animated === null) return [];
  const out: TextureSlot[] = [];
  const refs = slotRefs(m);
  for (const s of animated) {
    const slot = rendererSlot(s);
    const sampled = s === 'baseColor' ? refs.baseColor !== null : !lit ? false : s === 'orm' ? orm !== null : refs[s] !== null;
    if (!sampled) {
      warn(`a clip moves the texture transform of ${s}, which this material does not sample; left out`);
      continue;
    }
    if (!out.includes(slot)) out.push(slot);
  }
  if (out.includes('color') && m.alphaMode === 'mask') {
    warn('its base colour placement is animated, and its shadow alpha-tests the base colour at the mesh UVs, without the placement');
  }
  return out;
}

/**
 * KHR_materials_clearcoat of a pack material. The strength and roughness images are linear data (one image holding
 * both, R and G, is one texture), the normal map a normal map. One placement serves the three: the first coat texture's
 * (strength, roughness, normal); one placed otherwise, one on the second UV set and a normal map whose placement turns
 * its tangent frame are each said in a warning.
 */
function toMaterialClearcoat(
  c: TocClearcoat, uv: UvPlacement, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number, warn: (message: string) => void,
): MaterialClearcoat {
  const slots = [['clearcoat', c.texture], ['clearcoatRoughness', c.roughnessTexture], ['clearcoatNormal', c.normalTexture]] as const;
  const kept = slots.filter(([slot, ref]) => {
    if (ref === null) return false;
    if (!uv.secondary.includes(slot)) return true;
    warn(`${slot}Texture samples the second UV set, which the coat does not read yet; left out`);
    return false;
  });
  const place = kept.length > 0 ? uv.residual[kept[0][0]] : null;
  for (const [slot] of kept.slice(1)) {
    if (JSON.stringify(uv.residual[slot]) !== JSON.stringify(place)) warn(`${slot}Texture is placed differently from the coat's other textures, and one placement serves them; sampled at ${kept[0][0]}Texture's`);
  }
  const has = (slot: string): boolean => kept.some(([s]) => s === slot);
  if (has('clearcoatNormal') && normalFrameTurns(uv, 'clearcoatNormal')) warn('clearcoatNormalTexture is placed with a rotation or mirror, which the coat\'s tangent frame does not follow yet');
  return {
    strength: c.factor,
    roughness: c.roughnessFactor,
    ...(has('clearcoat') ? { strengthTexture: textureIndex(c.texture!, 'orm') } : {}),
    ...(has('clearcoatRoughness') ? { roughnessTexture: textureIndex(c.roughnessTexture!, 'orm') } : {}),
    ...(has('clearcoatNormal') ? { normalTexture: textureIndex(c.normalTexture!, 'normal'), normalScale: c.normalScale } : {}),
    ...(place ? { uv: place } : {}),
  };
}

/**
 * KHR_materials_specular of a pack material. Both of its textures come from the sRGB texture of their image (the
 * weight is A, which sRGB leaves linear), so one image that holds both is one texture. A mixed-UV material (`mixed`:
 * the renderer samples a second UV set for it, MaterialDesc.secondaryUv) can place the two textures independently.
 * Older packs use the colour texture's placement for both.
 */
function toMaterialSpecular(
  s: TocSpecular, uv: UvPlacement, mixed: boolean, textureIndex: (ref: TocTextureRef, usage: TextureUsage) => number,
  warn: (message: string) => void,
): MaterialSpecular {
  const weight = uv.residual.specular, color = uv.residual.specularColor;
  const separate = mixed && s.texture !== null && s.colorTexture !== null;
  if (!separate && s.texture && s.colorTexture && JSON.stringify(weight) !== JSON.stringify(color)) {
    warn('specularTexture is placed differently from specularColorTexture, and one placement serves both; sampled at specularColorTexture\'s');
  }
  const place = separate || !s.colorTexture ? weight : color;
  return {
    strength: s.factor,
    color: s.colorFactor,
    ...(s.texture ? { strengthTexture: textureIndex(s.texture, 'specular') } : {}),
    ...(s.colorTexture ? { colorTexture: textureIndex(s.colorTexture, 'specular') } : {}),
    ...(place ? { uv: place } : {}),
    ...(mixed && s.colorTexture ? { colorUv: color ?? [1, 0, 0, 1, 0, 0] } : {}),
  };
}

/** A model of a pack placed in a level of a streamed region. */
export interface PackPlacement {
  readonly model: string;
  readonly position: ArrayLike<number>;
  /** Unit quaternion [x, y, z, w] (default identity). */
  readonly rotation?: ArrayLike<number>;
  readonly scale?: number | ArrayLike<number>;
}

/** One level of a streamed region as scene records, with indices into its own lists (streaming's StreamLevelContent). */
export interface PackLevel {
  readonly textures: TextureDesc[];
  readonly materials: MaterialDesc[];
  readonly meshes: MeshDesc[];
  readonly statics: StaticInstanceDesc[];
  /**
   * Per texture, the key it is shared by: every texture made the same way from the same image (its content hash, the
   * use, the colour space, the mipmapping, and the block format of the variant loaded or the image's type) has the same
   * key, in any pack and any region.
   */
  readonly textureKeys: string[];
  /**
   * Per texture, the bytes it takes on the GPU at full size: the levels of the variant loaded, or the image's texels
   * (RGBA8, R and G only for a normal map) with the mip chain the engine makes for it (0 when the pack has no size for
   * the image). A streamed region's upload budget counts these (EditStreamTarget.uploadBytes).
   */
  readonly textureBytes: number[];
}

/** Bytes of a `width` × `height` image of `texel` bytes a texel, and of the mip chain below it when `mipmaps`. */
function imageBytes(width: number, height: number, texel: number, mipmaps: boolean): number {
  let bytes = 0;
  for (let w = width, h = height; w > 0 && h > 0; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    bytes += w * h * texel;
    if (!mipmaps || (w === 1 && h === 1)) break;
  }
  return bytes;
}

/**
 * The models of `placements` from `pack` as one level of a streamed region (src/scene/streaming.ts): their content,
 * their static meshes placed (placeModel), and a sharing key per texture so that regions and levels drawing the same
 * image keep one texture between them. `options` load the content as content() does (compressed variants, editable
 * textures). Skinned meshes are not placed: a game spawns them itself.
 */
export async function packLevel(pack: Pack, placements: readonly PackPlacement[], options: PackContentOptions = {}): Promise<PackLevel> {
  if (!Array.isArray(placements)) throw new PackError('pack: packLevel needs an array of placements');
  const models = [...new Set(placements.map((p) => p.model))];
  const content = await pack.content(models, options);
  const statics = placements.flatMap((p) => placeSharedModel(content, p.model, p.position, p.rotation, p.scale));
  const textureKeys = content.textures.map((d, i) => {
    const t = pack.toc.textures[content.textureSources[i]];
    return `${t.hash}/${d.usage}/${d.colorSpace ?? ''}/${d.mipmaps === false ? 'base' : 'mips'}/${d.compressed?.format ?? d.mime ?? ''}`;
  });
  const textureBytes = content.textures.map((d, i) => {
    const mipmaps = d.mipmaps !== false;
    if (d.compressed !== undefined) return mipmaps ? d.compressed.levels.reduce((n, l) => n + l.byteLength, 0) : d.compressed.levels[0].byteLength;
    const t = pack.toc.textures[content.textureSources[i]];
    // A normal map's image is uploaded as R and G (rg8unorm), any other as RGBA8.
    return imageBytes(t.width, t.height, d.usage === 'normal' ? 2 : 4, mipmaps);
  });
  return { textures: content.textures, materials: content.materials, meshes: content.meshes, statics, textureKeys, textureBytes };
}

/**
 * Static placements for every static mesh of a loaded model (skinned meshes are skipped). `scale` is a number or three
 * (per axis, negative for a mirror; StaticInstanceDesc.scale). For a model packed with `sharedGeometry`, use
 * placeSharedModel.
 * @throws {PackError} For an unknown model, and for one with a mesh kept once (MeshDesc.placements).
 */
export function placeModel(
  content: PackContent,
  model: string,
  position: ArrayLike<number>,
  rotation: ArrayLike<number> = [0, 0, 0, 1],
  scale: number | ArrayLike<number> = 1,
): StaticInstanceDesc[] {
  const entry = content.models.get(model);
  if (!entry) throw new PackError(`pack: model '${model}' is not in this content`);
  return entry.meshes
    .filter((i) => content.meshes[i].layout === 'static')
    .map((mesh) => {
      if (content.meshes[mesh].placements) throw new PackError(`pack: model '${model}' has shared geometry; place it with placeSharedModel`);
      return { mesh, position, rotation, scale };
    });
}
/**
 * placeModel for a model packed with `sharedGeometry` (PackInput.sharedGeometry): static placements for every static
 * mesh, one per copy for a mesh kept once, each with its source. It places any other model as placeModel does, and
 * content that came from a worker like content read here.
 * @throws {PackError} For an unknown model, and for a scale per axis that would shear a turned copy.
 */
export function placeSharedModel(
  content: PackContent,
  model: string,
  position: ArrayLike<number>,
  rotation: ArrayLike<number> = [0, 0, 0, 1],
  scale: number | ArrayLike<number> = 1,
): StaticInstanceDesc[] {
  const entry = content.models.get(model);
  if (!entry) throw new PackError(`pack: model '${model}' is not in this content`);
  return entry.meshes
    .filter((i) => content.meshes[i].layout === 'static')
    .flatMap((mesh) => placeMesh(mesh, content.meshes[mesh], position, rotation, scale, (message) => { throw new PackError(`pack: ${message}`); }));
}

export type { PackHeader, PackToc, ReducedClipFields, TocModelNode, TocTexture, TocTextureVariant } from './pack-format.ts';
export type { TocAuthoredScene, TocAuthoredNode, TocAuthoredLight, TocAuthoredCamera, TocAuthoredExtras } from './pack-format.ts';
export { authoredCameras } from './authored-view.ts';
