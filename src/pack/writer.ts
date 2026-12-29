// Writes the pack container: 32-byte header, UTF-8 JSON TOC (zero-padded to 8 bytes),
// then sections in the order given (the caller decides loading priority),
// each 8-aligned, deflate-raw where it saves space and never for encoded
// images. A TOC of DEFLATE_TOC_FROM bytes or more is stored compressed too. Deterministic: fixed compression settings, no timestamps. Without
// the deflateRaw codec every section is stored raw.

import {
  PACK_FLAG_DEFLATE_TOC,
  PACK_HEADER_BYTES,
  PACK_MAX_TOC_BYTES,
  PACK_SECTION_ALIGN,
  PACK_VERSION,
  PackError,
  alignUp,
  crc32,
  encodePackHeader,
  mostTocBytes,
  validatePackToc,
} from '../asset/pack-format.ts';
import type { PackToc, SectionCodec, SectionKind, TocSection } from '../asset/pack-format.ts';
import { requireCodec, type DeflateSettings, type PackCodecs } from './codecs.ts';

export interface SectionInput {
  name: string;
  kind: SectionKind;
  bytes: Uint8Array;
  /** False for payloads that are already compressed (encoded images). */
  compressible: boolean;
  /** Explicit codec when an opt-in asset declares how it is stored. */
  codec?: SectionCodec;
}

export interface WrittenPack {
  bytes: Uint8Array;
  sections: TocSection[];
  toc: PackToc;
  /** The TOC's JSON in bytes. */
  tocLength: number;
  /** The bytes it takes in the file: smaller than tocLength when it is stored compressed. */
  tocStoredLength: number;
}

/**
 * A TOC whose JSON is at least this long is stored compressed. A shorter one saves a few hundred bytes at most, and
 * plain it stays readable by 0.8.
 */
export const DEFLATE_TOC_FROM = 4096;

/** The settings sections are compressed with (BuildOptions.codecs.deflateRaw). */
export const SECTION_DEFLATE: DeflateSettings = { level: 9, memLevel: 9 };

/** Keep the compressed form only when it saves at least 1% and 32 bytes. */
function worthIt(raw: number, compressed: number): boolean {
  return compressed + 32 <= raw && compressed <= raw * 0.99;
}

export function encodeSection(input: SectionInput, codecs: PackCodecs = {}): { stored: Uint8Array; codec: SectionCodec } {
  if (input.codec === 'deflate-raw') {
    const deflateRaw = requireCodec(codecs, 'deflateRaw', `section '${input.name}', stored as deflate-raw,`);
    return { stored: deflateRaw(input.bytes, SECTION_DEFLATE), codec: 'deflate-raw' };
  }
  if (input.codec === 'raw') return { stored: input.bytes, codec: 'raw' };
  if (input.compressible && input.bytes.length > 0 && codecs.deflateRaw !== undefined) {
    const d = codecs.deflateRaw(input.bytes, SECTION_DEFLATE);
    if (worthIt(input.bytes.length, d.length)) return { stored: d, codec: 'deflate-raw' };
  }
  return { stored: input.bytes, codec: 'raw' };
}

/** The TOC as the file holds it when compressed, or null when it is to stay plain. */
function deflatedToc(json: Uint8Array, codecs: PackCodecs): Uint8Array | null {
  if (json.length < DEFLATE_TOC_FROM || codecs.deflateRaw === undefined) return null;
  const data = codecs.deflateRaw(json, SECTION_DEFLATE);
  if (data.length + 4 >= json.length) return null;
  const stored = new Uint8Array(data.length + 4);
  // A reader refuses one that shrinks further than this: it is stored plain.
  if (json.length > mostTocBytes(stored.length)) return null;
  new DataView(stored.buffer).setUint32(0, json.length, true);
  stored.set(data, 4);
  return stored;
}

/**
 * `body.sections` is ignored; sections are written from `inputs`, in that order. `compressToc: false` keeps the TOC
 * plain at any size, for a pack that readers before 0.9.0 open.
 */
export function writePack(
  inputs: SectionInput[], body: Omit<PackToc, 'sections'>, codecs: PackCodecs = {}, options: { compressToc?: boolean } = {},
): WrittenPack {
  const encoded = inputs.map((input) => encodeSection(input, codecs));

  // Section offsets depend on the TOC length and the TOC lists the offsets:
  // grow the data start until the TOC fits in front of it. It only
  // grows, so this ends after a few rounds; leftover space is zero padding.
  let dataStart = PACK_HEADER_BYTES + PACK_SECTION_ALIGN;
  for (;;) {
    const sections: TocSection[] = [];
    let pos = dataStart;
    for (let i = 0; i < inputs.length; i++) {
      pos = alignUp(pos, PACK_SECTION_ALIGN);
      sections.push({
        name: inputs[i].name,
        kind: inputs[i].kind,
        offset: pos,
        length: encoded[i].stored.length,
        rawLength: inputs[i].bytes.length,
        codec: encoded[i].codec,
        crc32: crc32(encoded[i].stored),
      });
      pos += encoded[i].stored.length;
    }
    // Fixed key order: format fields, sections, then the body.
    const toc: PackToc = {
      format: body.format,
      version: body.version,
      generator: body.generator,
      sections,
      models: body.models,
      meshes: body.meshes,
      materials: body.materials,
      textures: body.textures,
      skeletons: body.skeletons,
      clips: body.clips,
      ...(body.volumes === undefined ? {} : { volumes: body.volumes }),
      ...(body.library === undefined ? {} : { library: body.library }),
      nodes: body.nodes,
      lights: body.lights,
      probes: body.probes,
    };
    const json = new TextEncoder().encode(JSON.stringify(toc));
    // A reader's limit, which the check of the entries below does not see.
    if (json.length > PACK_MAX_TOC_BYTES) {
      throw new PackError(`pack: the directory takes ${json.length} bytes, and a reader opens at most ${PACK_MAX_TOC_BYTES}: split the input over several packs; with authored, sharedGeometry keeps a repeated mesh once`);
    }
    const deflated = options.compressToc === false ? null : deflatedToc(json, codecs);
    const toStore = deflated ?? json;
    const needed = alignUp(PACK_HEADER_BYTES + toStore.length, PACK_SECTION_ALIGN);
    if (needed > dataStart) {
      dataStart = needed;
      continue;
    }
    // Self-check: never write a pack the reader would reject.
    validatePackToc(JSON.parse(new TextDecoder().decode(json)), PACK_HEADER_BYTES + toStore.length);
    const total = sections.length ? pos : dataStart;
    const out = new Uint8Array(total);
    out.set(
      encodePackHeader({
        version: PACK_VERSION, tocOffset: PACK_HEADER_BYTES, tocLength: toStore.length,
        flags: deflated === null ? 0 : PACK_FLAG_DEFLATE_TOC, tocCrc32: crc32(toStore),
      }),
      0,
    );
    out.set(toStore, PACK_HEADER_BYTES);
    for (let i = 0; i < sections.length; i++) out.set(encoded[i].stored, sections[i].offset);
    return { bytes: out, sections, toc, tocLength: json.length, tocStoredLength: toStore.length };
  }
}
