// Reads a pack by byte range: the TOC and every section except the texture variants, then only the tail levels of
// each variant; finer levels later, one request a texture. The host must honour Range requests (ARCHITECTURE §8 says
// many do not), and the pack must store its variants raw: a deflated section cannot be entered in the middle.
//
// The pack format has one checksum for a section, which a part of it cannot be checked against, so the experiment
// carries one CRC-32 per level beside the pack (LevelChecksums). Adoption would need those in the TOC.

import { crc32, decodePackHeader, packFileLength, tocEndOf, PACK_HEADER_BYTES, PACK_FLAG_DEFLATE_TOC } from '../../src/asset/pack-codec.ts';
import { unpackToc } from '../../src/asset/pack-inflate.ts';
import { parsePackToc } from '../../src/asset/pack-format.ts';
import { openPack, type Pack, type TocTextureVariant } from '../../src/asset/pack-reader.ts';

/** Bytes between two sections that are only their alignment. */
const MAX_PADDING = 7;

/** CRC-32 of each level of each variant section, by section index. */
export type LevelChecksums = Readonly<Record<number, readonly number[]>>;

/** Bytes [start, end) of the pack. Rejects on any failure, and on a host that sends something else. */
export type FetchRange = (start: number, end: number, signal: AbortSignal) => Promise<Uint8Array>;

export function httpRange(url: string): FetchRange {
  return async (start, end, signal) => {
    // no-store: Chrome holds back a request while another for the same URL may still fill the cache, which made the
    // ranges of one pack arrive one after another, a round trip each. It also means the ranges are never cached.
    const res = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${start}-${end - 1}` }, signal });
    if (res.status !== 206) {
      await res.body?.cancel();
      throw new Error(`GET ${url} bytes ${start}-${end - 1}: HTTP ${res.status}, a range needs 206`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== end - start) throw new Error(`GET ${url}: ${bytes.length} bytes for a range of ${end - start}`);
    return bytes;
  };
}

/** Runs `jobs` over the items, in order of starting. */
export async function bounded<T>(items: readonly T[], jobs: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
}

/** The level of a variant at which its longer side is at most `side` and still whole 4 × 4 blocks. */
export function coarseLevel(variant: Pick<TocTextureVariant, 'width' | 'height' | 'levels'>, side: number): number {
  let level = 0;
  while (level + 1 < variant.levels.length && Math.max(variant.width, variant.height) >> level > side
    && (variant.width >> (level + 1)) % 4 === 0 && (variant.height >> (level + 1)) % 4 === 0) level++;
  return level;
}

export interface CoarsePack {
  readonly pack: Pack;
  /** Bytes requested for the first frame, header and TOC included. */
  readonly bytes: number;
  /**
   * The blocks of levels [from, to) of a variant, each checked against its CRC-32. Rejects, naming the section, on a
   * failed request or checksum.
   */
  levels(variant: TocTextureVariant, from: number, to: number, signal: AbortSignal): Promise<Uint8Array[]>;
}

/**
 * The pack with its texture variants filled from their `coarseSide` level down; the finer levels of those sections
 * are zeros until a caller asks `levels` for them, and must not be uploaded from `pack`. A tail that cannot be had
 * fails the whole load: there is nothing to draw in its place.
 */
export async function openCoarsePack(
  fetchRange: FetchRange, checksums: LevelChecksums, coarseSide: number, jobs: number, signal: AbortSignal,
): Promise<CoarsePack> {
  const head = await fetchRange(0, PACK_HEADER_BYTES, signal);
  const header = decodePackHeader(head);
  const end = tocEndOf(header);
  const start = await fetchRange(0, end, signal);
  const stored = start.subarray(header.tocOffset, end);
  const toc = parsePackToc(header.flags & PACK_FLAG_DEFLATE_TOC ? await unpackToc(stored) : stored, end);
  const file = new Uint8Array(packFileLength(header, toc));
  file.set(start);
  let bytes = head.length + start.length;

  const variants = new Map<number, TocTextureVariant>();
  for (const t of toc.textures) for (const v of t.variants ?? []) variants.set(v.section, v);
  const check = (section: number, level: number, data: Uint8Array): void => {
    if (crc32(data) !== checksums[section]?.[level]) {
      throw new Error(`pack: section '${toc.sections[section].name}' level ${level} checksum mismatch`);
    }
  };
  const wanted: { section: number; from: number; to: number; variant: TocTextureVariant | null }[] = [];
  toc.sections.forEach((s, section) => {
    const variant = variants.get(section) ?? null;
    if (variant === null) {
      // Images are not fetched: a device that takes the variants never reads them.
      if (s.kind !== 'image') wanted.push({ section, from: s.offset, to: s.offset + s.length, variant });
      return;
    }
    if (s.codec !== 'raw') throw new Error(`pack: section '${s.name}' is deflated; its levels cannot be read by range`);
    wanted.push({ section, from: s.offset + variant.levels[coarseLevel(variant, coarseSide)].offset, to: s.offset + s.length, variant });
  });
  // Sections that touch but for their padding are one request: a request a section costs a round trip each.
  wanted.sort((a, b) => a.from - b.from);
  const spans: { from: number; to: number; parts: typeof wanted }[] = [];
  for (const w of wanted) {
    const span = spans[spans.length - 1];
    if (span !== undefined && w.from - span.to <= MAX_PADDING) {
      span.parts.push(w);
      span.to = w.to;
    } else spans.push({ from: w.from, to: w.to, parts: [w] });
  }
  await bounded(spans, jobs, async (span) => {
    const data = await fetchRange(span.from, span.to, signal);
    for (const w of span.parts) {
      const s = toc.sections[w.section];
      if (w.variant === null) {
        if (crc32(data, w.from - span.from, w.to - span.from) !== s.crc32) throw new Error(`pack: section '${s.name}' checksum mismatch`);
      } else {
        for (let level = coarseLevel(w.variant, coarseSide); level < w.variant.levels.length; level++) {
          const l = w.variant.levels[level], at = s.offset + l.offset - span.from;
          check(w.section, level, data.subarray(at, at + l.length));
        }
      }
    }
    file.set(data, span.from);
    bytes += data.length;
  });

  // verify: false, as the parts not fetched would fail; every part fetched was checked above.
  const pack = await openPack(file, { verify: false });
  return {
    pack,
    bytes,
    async levels(variant, from, to, abort) {
      const s = toc.sections[variant.section], first = variant.levels[from], last = variant.levels[to - 1];
      const data = await fetchRange(s.offset + first.offset, s.offset + last.offset + last.length, abort);
      return variant.levels.slice(from, to).map((l, i) => {
        const part = data.subarray(l.offset - first.offset, l.offset - first.offset + l.length);
        check(variant.section, from + i, part);
        return part;
      });
    },
  };
}
