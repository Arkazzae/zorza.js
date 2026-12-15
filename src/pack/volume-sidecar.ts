import { PACK_MAX_SECTION_BYTES, type SectionCodec, type TocVolume } from '../asset/pack-format.ts';
import { requireCodec, type PackCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';
import { decodePngPixels, type RgbaPixels } from './png-pixels.ts';
import { SECTION_DEFLATE, type SectionInput } from './writer.ts';

export interface VolumeSidecarInput {
  readonly name: string;
  readonly file: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly codec?: SectionCodec;
}

/** Raw R8, or an opaque grayscale PNG tiled left-to-right and then top-to-bottom (decoded with the inflate codec). */
export function volumeSidecar(input: VolumeSidecarInput, codecs: PackCodecs = {}): Uint8Array {
  const { file, width, height, depth, bytes } = input;
  const count = width * height * depth;
  if (!([width, height, depth].every(n => Number.isSafeInteger(n) && n > 0) && count <= PACK_MAX_SECTION_BYTES)) {
    throw new GlbError(`${file}: volume dimensions must describe a nonempty grid within the pack section limit`);
  }
  if (!/\.png$/i.test(file)) {
    if (bytes.length !== count) throw new GlbError(`${file}: expected ${count} raw R8 bytes, got ${bytes.length}`);
    return bytes;
  }
  if (bytes.length < 24) throw new GlbError(`${file}: the PNG density sheet is truncated`);
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sheetWidth = header.getUint32(16), sheetHeight = header.getUint32(20);
  const columns = sheetWidth / width, rows = sheetHeight / height;
  if (!(Number.isInteger(columns) && columns > 0 && rows === Math.ceil(depth / columns)
    && sheetWidth * sheetHeight <= PACK_MAX_SECTION_BYTES / 4)) {
    throw new GlbError(`${file}: slice sheet size does not match the volume dimensions`);
  }
  const inflate = requireCodec(codecs, 'inflate', `${file}: a PNG density sheet`);
  let sheet: RgbaPixels;
  try {
    sheet = decodePngPixels(bytes, inflate);
  } catch (e) {
    // The decoder names what is wrong in the PNG, not which file it is.
    throw e instanceof GlbError ? new GlbError(`${file}: ${e.message}`) : e;
  }
  if (sheet.width !== sheetWidth || sheet.height !== sheetHeight) throw new GlbError(`${file}: inconsistent PNG density sheet dimensions`);
  const density = new Uint8Array(count);
  let i = 0;
  for (let z = 0; z < depth; z++) {
    const left = (z % columns) * width, top = Math.floor(z / columns) * height;
    for (let y = 0; y < height; y++) {
      let src = ((top + y) * sheetWidth + left) * 4;
      for (let x = 0; x < width; x++, src += 4) {
        const d = sheet.rgba[src];
        if (d !== sheet.rgba[src + 1] || d !== sheet.rgba[src + 2] || sheet.rgba[src + 3] !== 255) {
          throw new GlbError(`${file}: density tiles must be opaque grayscale`);
        }
        density[i++] = d;
      }
    }
  }
  return density;
}


/**
 * Raw sections retain their original bytes. Try a slice predictor only when it can reduce a compressed section; without
 * the deflateRaw codec nothing is compressed, so a volume without an explicit codec is stored raw.
 */
export function prepareVolumeSection(input: VolumeSidecarInput, codecs: PackCodecs = {}): { section: SectionInput; predictor?: TocVolume['predictor'] } {
  const { name, codec, width, height, depth } = input;
  const bytes = volumeSidecar(input, codecs);
  const section: SectionInput = { name, kind: 'volume', bytes, compressible: true, codec };
  if (codec === 'raw' || depth < 2 || (codec === undefined && codecs.deflateRaw === undefined)) return { section };
  const deflateRaw = requireCodec(codecs, 'deflateRaw', `${input.file}: volume '${name}', stored as deflate-raw,`);
  const predicted = Uint8Array.from(bytes), slice = width * height;
  for (let i = slice; i < bytes.length; i++) predicted[i] = bytes[i] - bytes[i - slice];
  const size = deflateRaw(predicted, SECTION_DEFLATE).length;
  // Include space for the TOC's predictor field; preserve the writer's raw fallback on incompressible inputs.
  if ((codec === undefined && (size + 32 > bytes.length || size > bytes.length * 0.99))
    || size + 32 > deflateRaw(bytes, SECTION_DEFLATE).length) return { section };
  return { section: { ...section, bytes: predicted, codec: 'deflate-raw' }, predictor: 'z-delta' };
}
