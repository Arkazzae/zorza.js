// The size of an AVIF image (AV1 Image File Format over HEIF, ISO/IEC 23008-12, in the box structure of ISO/IEC
// 14496-12). The packer never decodes AV1: it stores the bytes as it stores WebP and the browser decodes them, so
// all it reads is what the container states about the primary item: `ispe` (its size) through `pitm` and `ipma`,
// turned by `irot` where it has one.

interface Box { type: string; start: number; end: number }

const u16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];
const u32 = (b: Uint8Array, o: number): number => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const tag = (b: Uint8Array, o: number): string => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** The boxes from `at` to `end`, up to the first that does not fit (a truncated file). */
function boxes(b: Uint8Array, at: number, end: number): Box[] {
  const out: Box[] = [];
  while (at + 8 <= end) {
    let size = u32(b, at), header = 8;
    if (size === 1 && at + 16 <= end) { size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12); header = 16; }
    else if (size === 0) size = end - at;
    if (size < header || at + size > end) break;
    out.push({ type: tag(b, at + 4), start: at + header, end: at + size });
    at += size;
  }
  return out;
}

/** Whether the file's `ftyp` names an AVIF brand, as a still image ('avif') or a sequence ('avis'). */
export function isAvif(b: Uint8Array): boolean {
  if (b.length < 16 || tag(b, 4) !== 'ftyp') return false;
  const end = Math.min(u32(b, 0), b.length);
  // The major brand, then after the minor version the compatible brands.
  for (let at = 8; at + 4 <= end; at += at === 8 ? 8 : 4) if (tag(b, at) === 'avif' || tag(b, at) === 'avis') return true;
  return false;
}

/** The primary item's width and height in pixels, or 0 × 0 when the container does not state them. */
export function avifSize(b: Uint8Array): { width: number; height: number } {
  const none = { width: 0, height: 0 };
  const meta = boxes(b, 0, b.length).find((x) => x.type === 'meta');
  if (!meta) return none;
  // meta, pitm and ipma are full boxes: a version byte and three flag bytes come first.
  const inside = boxes(b, meta.start + 4, meta.end);
  const pitm = inside.find((x) => x.type === 'pitm'), iprp = inside.find((x) => x.type === 'iprp');
  if (!pitm || !iprp) return none;
  const primary = b[pitm.start] === 0 ? u16(b, pitm.start + 4) : u32(b, pitm.start + 4);
  const parts = boxes(b, iprp.start, iprp.end);
  const ipco = parts.find((x) => x.type === 'ipco');
  if (!ipco) return none;
  const properties = boxes(b, ipco.start, ipco.end);
  let width = 0, height = 0, turned = false;
  for (const ipma of parts.filter((x) => x.type === 'ipma')) {
    const version = b[ipma.start], wide = (b[ipma.start + 3] & 1) === 1;
    let at = ipma.start + 8;
    for (let entries = u32(b, ipma.start + 4); entries > 0 && at < ipma.end; entries--) {
      const id = version === 0 ? u16(b, at) : u32(b, at);
      at += version === 0 ? 2 : 4;
      for (let n = b[at++]; n > 0 && at < ipma.end; n--) {
        // The top bit marks an essential property; the rest is its 1-based place in ipco.
        const index = wide ? u16(b, at) & 0x7fff : b[at] & 0x7f;
        at += wide ? 2 : 1;
        const p = id === primary ? properties[index - 1] : undefined;
        if (p?.type === 'ispe' && p.end - p.start >= 12) { width = u32(b, p.start + 4); height = u32(b, p.start + 8); }
        else if (p?.type === 'irot' && p.end > p.start) turned = (b[p.start] & 1) === 1;
      }
    }
  }
  return turned ? { width: height, height: width } : { width, height };
}
