// Layout and common fields of every pack. Only use parseBaseToc directly in the reader,
// which awaits the optional authored scene checks before exposing any TOC or section.
import { mul } from '../core/math/mat4.ts';
import { positionStepProblem } from './position-grid.ts';
import {
  alignUp, MORPH_WORDS, PACK_MAX_SECTION_BYTES, PACK_SECTION_ALIGN, PACK_VERSION, PackError, UINT16_MAX_VERTICES, vertexStrideOf,
} from './pack-codec.ts';
import {
  CLIP_ENCODING_SAMPLED_F32, clipSectionLayout, skeletonSectionLayout, TEXTURE_USAGES, textureLevelBytes, textureLevelCount,
  textureVariantFormat, TOC_TARGET_SLOTS, vertexAttributeListProblem,
} from './pack-toc.ts';
import { CLIP_ENCODING_REDUCED_Q16, reducedClipSectionLayout } from './pack-clip-codec.ts';
import type {
  AddressMode, FilterMode, PackToc, SectionKind, TextureBlockFormat, TocMaterial, TocSection, TocSkeleton, TocSubmesh,
} from './pack-toc.ts';

// ---------------------------------------------------------------------------
// TOC validation: every index and range the reader will trust is checked here.

function fail(path: string, message: string): never {
  throw new PackError(`pack: TOC ${path}: ${message}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) fail(path, 'expected an array');
  return v;
}

function obj(v: unknown, path: string): Record<string, unknown> {
  if (!isObj(v)) fail(path, 'expected an object');
  return v;
}

/** A value for a message: a list or an object by its kind, since a damaged one can be megabytes long. */
function shown(v: unknown): string {
  return typeof v === 'object' && v !== null ? (Array.isArray(v) ? 'a list' : 'an object') : String(JSON.stringify(v)).slice(0, 80);
}

function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    fail(path, `expected an integer in [${min}, ${max}], got ${shown(v)}`);
  }
  return v;
}

function fin(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, `expected a finite number, got ${shown(v)}`);
  return v;
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'expected a string');
  return v;
}

function oneOf<T extends string>(v: unknown, path: string, options: readonly T[]): T {
  if (typeof v !== 'string' || !(options as readonly string[]).includes(v)) {
    fail(path, `expected one of ${options.join(', ')}, got ${shown(v)}`);
  }
  return v as T;
}

function vec(v: unknown, path: string, n: number): void {
  const a = arr(v, path);
  if (a.length !== n) fail(path, `expected ${n} numbers`);
  for (let i = 0; i < n; i++) fin(a[i], `${path}[${i}]`);
}

function bool(v: unknown, path: string): void {
  if (typeof v !== 'boolean') fail(path, 'expected a boolean');
}

function idxOrNone(v: unknown, path: string, count: number): void {
  int(v, path, -1, count - 1);
}

function validateTextureRef(v: unknown, path: string, textureCount: number, channel: boolean): void {
  if (v === null) return;
  const r = obj(v, path);
  int(r.texture, `${path}.texture`, 0, textureCount - 1);
  int(r.texCoord, `${path}.texCoord`, 0, 1);
  const s = obj(r.sampler, `${path}.sampler`);
  const modes: readonly AddressMode[] = ['repeat', 'clamp-to-edge', 'mirror-repeat'];
  const filters: readonly FilterMode[] = ['linear', 'nearest'];
  oneOf(s.addressModeU, `${path}.sampler.addressModeU`, modes);
  oneOf(s.addressModeV, `${path}.sampler.addressModeV`, modes);
  oneOf(s.magFilter, `${path}.sampler.magFilter`, filters);
  oneOf(s.minFilter, `${path}.sampler.minFilter`, filters);
  oneOf(s.mipmapFilter, `${path}.sampler.mipmapFilter`, filters);
  bool(s.mipmaps, `${path}.sampler.mipmaps`);
  if (r.transform !== null) {
    const t = obj(r.transform, `${path}.transform`);
    vec(t.offset, `${path}.transform.offset`, 2);
    vec(t.scale, `${path}.transform.scale`, 2);
    fin(t.rotation, `${path}.transform.rotation`);
  }
  if (channel) oneOf(r.channel, `${path}.channel`, ['r', 'g', 'b', 'a'] as const);
}

/**
 * Validates a parsed TOC against itself and the file layout. Sections must
 * start after the stored TOC (`tocEnd`), be 8-aligned, ascend in file order
 * and must not overlap; the streaming reader relies on that order.
 */
export function validateBaseToc(value: unknown, tocEnd: number): PackToc {
  const toc = obj(value, 'root');
  if (toc.format !== 'zorza-pack') fail('format', `expected 'zorza-pack', got ${shown(toc.format)}`);
  int(toc.version, 'version', PACK_VERSION, PACK_VERSION);
  str(toc.generator, 'generator');

  const sections = arr(toc.sections, 'sections');
  const kinds: readonly SectionKind[] = ['vertices', 'indices', 'image', 'skeleton', 'clip', 'morph', 'volume'];
  let previousEnd = tocEnd;
  for (let i = 0; i < sections.length; i++) {
    const p = `sections[${i}]`;
    const s = obj(sections[i], p);
    const name = str(s.name, `${p}.name`);
    oneOf(s.kind, `${p}.kind`, kinds);
    const offset = int(s.offset, `${p}.offset`, tocEnd, Number.MAX_SAFE_INTEGER - PACK_MAX_SECTION_BYTES);
    const length = int(s.length, `${p}.length`, 0, PACK_MAX_SECTION_BYTES);
    const rawLength = int(s.rawLength, `${p}.rawLength`, 0, PACK_MAX_SECTION_BYTES);
    const codec = oneOf(s.codec, `${p}.codec`, ['raw', 'deflate-raw'] as const);
    int(s.crc32, `${p}.crc32`, 0, 0xffffffff);
    if (offset % PACK_SECTION_ALIGN !== 0) fail(p, `section '${name}' offset ${offset} is not 8-aligned`);
    if (offset < previousEnd) fail(p, `section '${name}' overlaps the TOC or the previous section`);
    if (codec === 'raw' && rawLength !== length) fail(p, `raw section '${name}' has length ${length} ≠ rawLength ${rawLength}`);
    previousEnd = offset + length;
  }
  const sectionCount = sections.length;
  const sectionKind = (i: unknown, path: string, kind: SectionKind): TocSection => {
    const s = sections[int(i, path, 0, sectionCount - 1)] as TocSection;
    if (s.kind !== kind) fail(path, `section ${String(i)} is '${s.kind}', expected '${kind}'`);
    return s;
  };

  const models = arr(toc.models, 'models');
  const meshes = arr(toc.meshes, 'meshes');
  const materials = arr(toc.materials, 'materials');
  const textures = arr(toc.textures, 'textures');
  const skeletons = arr(toc.skeletons, 'skeletons');
  const clips = arr(toc.clips, 'clips');
  if (toc.volumes !== undefined) {
    const names = new Set<string>();
    for (const [i, value] of arr(toc.volumes, 'volumes').entries()) {
      const p = `volumes[${i}]`, v = obj(value, p);
      const name = str(v.name, `${p}.name`);
      if (name.length === 0 || names.has(name)) fail(`${p}.name`, 'must be nonempty and unique');
      names.add(name);
      int(v.model, `${p}.model`, 0, models.length - 1);
      const section = sectionKind(v.section, `${p}.section`, 'volume');
      const width = int(v.width, `${p}.width`, 1, PACK_MAX_SECTION_BYTES);
      const height = int(v.height, `${p}.height`, 1, Math.floor(PACK_MAX_SECTION_BYTES / width));
      const depth = int(v.depth, `${p}.depth`, 1, Math.floor(PACK_MAX_SECTION_BYTES / (width * height)));
      if (v.predictor !== undefined && (v.predictor !== 'z-delta' || section.codec !== 'deflate-raw' || depth < 2)) {
        fail(`${p}.predictor`, 'must be z-delta on a DEFLATE volume with more than one slice');
      }
      if (section.rawLength !== width * height * depth) fail(`${p}.section`, `holds ${section.rawLength} bytes for a ${width} × ${height} × ${depth} R8 grid`);
    }
  }
  arr(toc.nodes, 'nodes');
  arr(toc.lights, 'lights');
  arr(toc.probes, 'probes');

  for (let i = 0; i < models.length; i++) {
    const p = `models[${i}]`;
    const m = obj(models[i], p);
    str(m.name, `${p}.name`);
    str(m.source, `${p}.source`);
    arr(m.meshes, `${p}.meshes`).forEach((v, j) => int(v, `${p}.meshes[${j}]`, 0, meshes.length - 1));
    arr(m.materials, `${p}.materials`).forEach((v, j) => int(v, `${p}.materials[${j}]`, 0, materials.length - 1));
    arr(m.clips, `${p}.clips`).forEach((v, j) => int(v, `${p}.clips[${j}]`, 0, clips.length - 1));
    idxOrNone(m.skeleton, `${p}.skeleton`, skeletons.length);
    vec(m.boundsMin, `${p}.boundsMin`, 3);
    vec(m.boundsMax, `${p}.boundsMax`, 3);
    if (m.impostor !== undefined) {
      const pi = `${p}.impostor`, im = obj(m.impostor, pi);
      oneOf(im.kind, `${pi}.kind`, ['sphere', 'hemisphere'] as const);
      int(im.grid, `${pi}.grid`, 1, 64);
      const tile = int(im.tile, `${pi}.tile`, 4, 512);
      if ((tile & (tile - 1)) !== 0) fail(`${pi}.tile`, `${tile} is not a power of two`);
      for (const [key, usage] of [['color', 'impostorColor'], ['normal', 'impostorNormal']] as const) {
        const t = int(im[key], `${pi}.${key}`, 0, textures.length - 1);
        const used = (textures[t] as { usages?: unknown })?.usages;
        // The textures are checked below. A list longer than there are uses is refused here: every model would read it.
        if (!Array.isArray(used) || used.length > TEXTURE_USAGES.length || !used.includes(usage)) fail(`${pi}.${key}`, `texture ${t} is not used as ${usage}`);
      }
      vec(im.center, `${pi}.center`, 3);
      if (!(fin(im.radius, `${pi}.radius`) > 0)) fail(`${pi}.radius`, 'expected a positive radius');
    }
  }

  for (let i = 0; i < meshes.length; i++) {
    const p = `meshes[${i}]`;
    const m = obj(meshes[i], p);
    str(m.name, `${p}.name`);
    int(m.model, `${p}.model`, 0, models.length - 1);
    const layout = oneOf(m.layout, `${p}.layout`, ['static', 'skinned'] as const);
    const stride = int(m.vertexStride, `${p}.vertexStride`, vertexStrideOf(layout), vertexStrideOf(layout));
    const vertexCount = int(m.vertexCount, `${p}.vertexCount`, 0, PACK_MAX_SECTION_BYTES / stride);
    const indexFormat = oneOf(m.indexFormat, `${p}.indexFormat`, ['uint16', 'uint32'] as const);
    const indexSize = indexFormat === 'uint16' ? 2 : 4;
    const indexCount = int(m.indexCount, `${p}.indexCount`, 0, PACK_MAX_SECTION_BYTES / indexSize);
    if (indexCount % 3 !== 0) fail(`${p}.indexCount`, 'not a multiple of 3 (triangle lists only)');
    const vs = sectionKind(m.vertices, `${p}.vertices`, 'vertices');
    if (vs.rawLength !== vertexCount * stride) {
      fail(`${p}.vertices`, `section holds ${vs.rawLength} bytes, expected ${vertexCount} × ${stride}`);
    }
    if (m.secondaryUv !== undefined) {
      const uv = sectionKind(m.secondaryUv, `${p}.secondaryUv`, 'vertices');
      if (uv.rawLength !== vertexCount * 8) fail(`${p}.secondaryUv`, `section holds ${uv.rawLength} bytes, expected ${vertexCount} × 8`);
    }
    if (m.attributes !== undefined) {
      const list = arr(m.attributes, `${p}.attributes`).map((v, j) => {
        const pa = `${p}.attributes[${j}]`, a = obj(v, pa);
        const name = str(a.name, `${pa}.name`), size = int(a.size, `${pa}.size`, 1, 4);
        const section = sectionKind(a.section, `${pa}.section`, 'vertices');
        // A compact format's bytes are checked with the optional parts (pack-toc-authored.ts).
        if (a.format === undefined && section.rawLength !== vertexCount * size * 4) fail(`${pa}.section`, `holds ${section.rawLength} bytes, expected ${vertexCount} × ${size * 4}`);
        return { name, size };
      });
      if (list.length === 0) fail(`${p}.attributes`, 'is empty (written only for a mesh with attributes)');
      const problem = vertexAttributeListProblem(list);
      if (problem !== null) fail(`${p}.attributes`, problem);
    }
    const is = sectionKind(m.indices, `${p}.indices`, 'indices');
    if (is.rawLength !== alignUp(indexCount * indexSize, 4)) {
      fail(`${p}.indices`, `section holds ${is.rawLength} bytes, expected ${indexCount} × ${indexSize} padded to 4`);
    }
    vec(m.positionOffset, `${p}.positionOffset`, 3);
    vec(m.positionScale, `${p}.positionScale`, 3);
    if (m.positionStep !== undefined) {
      const problem = positionStepProblem(m.positionStep);
      if (problem !== null) fail(`${p}.positionStep`, problem);
      for (let c = 0; c < 3; c++) if ((m.positionScale as number[])[c] !== 65535 * (m.positionStep as number)) fail(`${p}.positionScale`, `not 65,535 steps of ${String(m.positionStep)}`);
    }
    if (indexFormat === 'uint16' && vertexCount > UINT16_MAX_VERTICES) {
      fail(`${p}.indexFormat`, `uint16 with ${vertexCount} vertices`);
    }
    vec(m.uv0Offset, `${p}.uv0Offset`, 2);
    vec(m.uv0Scale, `${p}.uv0Scale`, 2);
    bool(m.hasUv0, `${p}.hasUv0`);
    bool(m.hasUv1, `${p}.hasUv1`);
    if (m.vertexColors !== undefined) {
      bool(m.vertexColors, `${p}.vertexColors`);
      if (m.vertexColors && m.hasUv1) fail(`${p}.vertexColors`, 'vertex colours and a lightmap UV share uv.zw; hasUv1 must be false');
    }
    vec(m.boundsMin, `${p}.boundsMin`, 3);
    vec(m.boundsMax, `${p}.boundsMax`, 3);
    if (layout === 'skinned') int(m.skeleton, `${p}.skeleton`, 0, skeletons.length - 1);
    else int(m.skeleton, `${p}.skeleton`, -1, -1);
    const subs = arr(m.submeshes, `${p}.submeshes`);
    for (let j = 0; j < subs.length; j++) {
      const sp = `${p}.submeshes[${j}]`;
      const s = obj(subs[j], sp);
      const material = int(s.material, `${sp}.material`, 0, materials.length - 1);
      if (m.secondaryUv === undefined && (materials[material] as TocMaterial | null)?.secondaryUv === true) {
        fail(`${p}.secondaryUv`, `required by submesh ${j}'s material`);
      }
      const first = int(s.firstIndex, `${sp}.firstIndex`, 0, indexCount);
      const count = int(s.indexCount, `${sp}.indexCount`, 0, indexCount - first);
      if (first % 3 !== 0 || count % 3 !== 0) fail(sp, 'index range is not whole triangles');
      vec(s.boundsMin, `${sp}.boundsMin`, 3);
      vec(s.boundsMax, `${sp}.boundsMax`, 3);
    }
    const parts = arr(m.parts, `${p}.parts`);
    for (let j = 0; j < parts.length; j++) {
      const pp = `${p}.parts[${j}]`;
      const part = obj(parts[j], pp);
      str(part.name, `${pp}.name`);
      const sm = subs[int(part.submesh, `${pp}.submesh`, 0, subs.length - 1)] as TocSubmesh;
      const first = int(part.firstIndex, `${pp}.firstIndex`, sm.firstIndex, sm.firstIndex + sm.indexCount);
      int(part.indexCount, `${pp}.indexCount`, 0, sm.firstIndex + sm.indexCount - first);
      if (part.node !== undefined || part.instance !== undefined) {
        int(part.node, `${pp}.node`, 0, 0x7fffffff);
        int(part.instance, `${pp}.instance`, 0, 0x7fffffff);
      }
    }
    if (m.morph !== undefined) {
      const mp = `${p}.morph`;
      const mo = obj(m.morph, mp);
      const targets = int(mo.targets, `${mp}.targets`, 1, 1 << 16);
      const attributes = int(mo.attributes, `${mp}.attributes`, 1, 3);
      const sec = sectionKind(mo.section, `${mp}.section`, 'morph');
      const expected = targets * vertexCount * MORPH_WORDS[attributes] * 4;
      if (sec.rawLength !== expected) fail(`${mp}.section`, `holds ${sec.rawLength} bytes, expected ${targets} × ${vertexCount} × ${MORPH_WORDS[attributes]} words`);
      vec(mo.scales, `${mp}.scales`, 3 * targets);
      vec(mo.weights, `${mp}.weights`, targets);
      if (mo.names !== undefined) {
        const names = arr(mo.names, `${mp}.names`);
        if (names.length !== targets) fail(`${mp}.names`, `has ${names.length} names for ${targets} targets`);
        names.forEach((n, j) => str(n, `${mp}.names[${j}]`));
      }
      const sk = int(mo.skeleton, `${mp}.skeleton`, -1, skeletons.length - 1);
      if (sk >= 0) {
        const weights = (skeletons[sk] as { morphWeights?: unknown } | null)?.morphWeights;
        const count = Array.isArray(weights) ? weights.length : 0;
        if (count < targets) fail(`${mp}.skeleton`, `skeleton ${sk} has ${count} morph weights for ${targets} targets`);
        int(mo.firstWeight, `${mp}.firstWeight`, 0, count - targets);
      } else {
        int(mo.firstWeight, `${mp}.firstWeight`, 0, 0);
      }
    }
  }

  for (let i = 0; i < textures.length; i++) {
    const p = `textures[${i}]`;
    const t = obj(textures[i], p);
    str(t.name, `${p}.name`);
    oneOf(t.mimeType, `${p}.mimeType`, ['image/png', 'image/jpeg', 'image/webp', 'image/avif'] as const);
    const variants = t.variants === undefined ? [] : arr(t.variants, `${p}.variants`);
    if (t.section === -1) {
      if (variants.length === 0 && !toc.library) fail(`${p}.section`, 'is −1 (no image) but the texture has no variants');
    } else sectionKind(t.section, `${p}.section`, 'image');
    int(t.width, `${p}.width`, 0, 1 << 16);
    int(t.height, `${p}.height`, 0, 1 << 16);
    const colorSpace = oneOf(t.colorSpace, `${p}.colorSpace`, ['srgb', 'linear', 'both'] as const);
    const used = arr(t.usages, `${p}.usages`).map((u, j) => oneOf(u, `${p}.usages[${j}]`, TEXTURE_USAGES));
    str(t.hash, `${p}.hash`);
    const formats = new Set<string>();
    // Per family and use, the variant that serves it.
    const serving = new Map<string, string>();
    for (let j = 0; j < variants.length; j++) {
      const pv = `${p}.variants[${j}]`;
      const v = obj(variants[j], pv);
      const f = textureVariantFormat(v.format) ?? fail(`${pv}.format`, `expected a block format (bc7-rgba-unorm, bc7-rgba-unorm-srgb, bc5-rg-unorm, `
        + 'etc2-rgb8unorm, etc2-rgb8unorm-srgb, etc2-rgba8unorm, etc2-rgba8unorm-srgb, eac-rg11unorm, or astc-<W>x<H>-unorm and '
        + `astc-<W>x<H>-unorm-srgb for the footprints 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10, 12x12), got ${shown(v.format)}`);
      const format = v.format as TextureBlockFormat;
      if (formats.has(format)) fail(`${pv}.format`, `${format} is given twice`);
      formats.add(format);
      // A variant serves a use the texture has: sRGB colour unless the texture is linear only, linear data unless it is
      // sRGB only, a normal map's X and Y (the base's or the coat's) when it is one.
      const normalMap = used.includes('normal') || used.includes('clearcoatNormal');
      const uses = f.uses.filter((u) => (u === 'srgb' ? colorSpace !== 'linear' : u === 'linear' ? colorSpace !== 'srgb' : normalMap));
      if (uses.length === 0) fail(`${pv}.format`, `${format} does not serve a texture used as ${used.join(', ')}`);
      for (const u of uses) {
        const other = serving.get(`${f.family} ${u}`);
        if (other !== undefined) fail(`${pv}.format`, `${format} and ${other} both serve its ${u} use; a family has one variant per use`);
        serving.set(`${f.family} ${u}`, format);
      }
      const section = sectionKind(v.section, `${pv}.section`, 'image');
      const bw = f.blockWidth, bh = f.blockHeight;
      const width = int(v.width, `${pv}.width`, bw, 1 << 16), height = int(v.height, `${pv}.height`, bh, 1 << 16);
      if (width % bw !== 0 || height % bh !== 0) fail(pv, `level 0 is ${width} × ${height}, not a whole number of ${bw} × ${bh} blocks`);
      const levels = arr(v.levels, `${pv}.levels`);
      const most = textureLevelCount(width, height);
      if (levels.length < 1 || levels.length > most) fail(`${pv}.levels`, `has ${levels.length} levels; a ${width} × ${height} texture has 1 to ${most}`);
      let end = 0;
      for (let k = 0; k < levels.length; k++) {
        const pl = `${pv}.levels[${k}]`;
        const l = obj(levels[k], pl);
        const offset = int(l.offset, `${pl}.offset`, end, section.rawLength);
        const length = int(l.length, `${pl}.length`, 0, section.rawLength);
        const w = Math.max(1, width >> k), h = Math.max(1, height >> k), want = textureLevelBytes(format, w, h);
        if (length !== want) fail(pl, `holds ${length} bytes; a ${w} × ${h} level of ${format} takes ${want}`);
        if (offset + length > section.rawLength) fail(pl, `runs to byte ${offset + length} of a section of ${section.rawLength}`);
        end = offset + length;
      }
    }
  }

  for (let i = 0; i < materials.length; i++) {
    const p = `materials[${i}]`;
    const m = obj(materials[i], p);
    str(m.name, `${p}.name`);
    int(m.model, `${p}.model`, 0, models.length - 1);
    oneOf(m.alphaMode, `${p}.alphaMode`, ['opaque', 'mask', 'blend'] as const);
    fin(m.alphaCutoff, `${p}.alphaCutoff`);
    bool(m.doubleSided, `${p}.doubleSided`);
    bool(m.unlit, `${p}.unlit`);
    vec(m.baseColorFactor, `${p}.baseColorFactor`, 4);
    fin(m.metallicFactor, `${p}.metallicFactor`);
    fin(m.roughnessFactor, `${p}.roughnessFactor`);
    vec(m.emissiveFactor, `${p}.emissiveFactor`, 3);
    fin(m.emissiveStrength, `${p}.emissiveStrength`);
    fin(m.normalScale, `${p}.normalScale`);
    fin(m.occlusionStrength, `${p}.occlusionStrength`);
    validateTextureRef(m.baseColorTexture, `${p}.baseColorTexture`, textures.length, false);
    validateTextureRef(m.normalTexture, `${p}.normalTexture`, textures.length, false);
    validateTextureRef(m.emissiveTexture, `${p}.emissiveTexture`, textures.length, false);
    validateTextureRef(m.occlusion, `${p}.occlusion`, textures.length, true);
    validateTextureRef(m.roughness, `${p}.roughness`, textures.length, true);
    validateTextureRef(m.metallic, `${p}.metallic`, textures.length, true);
    bool(m.ormPacked, `${p}.ormPacked`);
    if (m.specular !== undefined) {
      const s = obj(m.specular, `${p}.specular`);
      fin(s.factor, `${p}.specular.factor`);
      vec(s.colorFactor, `${p}.specular.colorFactor`, 3);
      validateTextureRef(s.texture, `${p}.specular.texture`, textures.length, false);
      validateTextureRef(s.colorTexture, `${p}.specular.colorTexture`, textures.length, false);
    }
    if (m.ior !== undefined) {
      const ior = fin(m.ior, `${p}.ior`);
      if (ior !== 0 && ior < 1) fail(`${p}.ior`, 'expected zero or at least one');
    }
    if (m.glass !== undefined) {
      const pGlass = `${p}.glass`, g = obj(m.glass, pGlass);
      const transmission = fin(g.transmissionFactor, `${pGlass}.transmissionFactor`);
      if (transmission < 0 || transmission > 1) fail(`${pGlass}.transmissionFactor`, 'expected [0, 1]');
      if (fin(g.thicknessFactor, `${pGlass}.thicknessFactor`) < 0) fail(`${pGlass}.thicknessFactor`, 'expected zero or greater');
      if (g.dispersion !== undefined && fin(g.dispersion, `${pGlass}.dispersion`) < 0) {
        fail(`${pGlass}.dispersion`, 'expected zero or greater');
      }
      if (g.attenuationDistance !== undefined && fin(g.attenuationDistance, `${pGlass}.attenuationDistance`) <= 0) {
        fail(`${pGlass}.attenuationDistance`, 'expected positive distance');
      }
      if (g.thicknessScale !== undefined) {
        vec(g.thicknessScale, `${pGlass}.thicknessScale`, 3);
        if ((g.thicknessScale as number[]).some(scale => scale < 0)) fail(`${pGlass}.thicknessScale`, 'expected non-negative lengths');
      }
      vec(g.attenuationColor, `${pGlass}.attenuationColor`, 3);
      if ((g.attenuationColor as number[]).some(c => c < 0 || c > 1)) fail(`${pGlass}.attenuationColor`, 'expected RGB in [0, 1]');
      validateTextureRef(g.transmissionTexture, `${pGlass}.transmissionTexture`, textures.length, false);
      validateTextureRef(g.thicknessTexture, `${pGlass}.thicknessTexture`, textures.length, false);
    }
    if (m.clearcoat !== undefined) {
      const pCoat = `${p}.clearcoat`, c = obj(m.clearcoat, pCoat);
      const factor = fin(c.factor, `${pCoat}.factor`);
      if (!(factor > 0 && factor <= 1)) fail(`${pCoat}.factor`, 'expected (0, 1]: a material without a coat has no clearcoat entry');
      const roughness = fin(c.roughnessFactor, `${pCoat}.roughnessFactor`);
      if (roughness < 0 || roughness > 1) fail(`${pCoat}.roughnessFactor`, 'expected [0, 1]');
      fin(c.normalScale, `${pCoat}.normalScale`);
      validateTextureRef(c.texture, `${pCoat}.texture`, textures.length, false);
      validateTextureRef(c.roughnessTexture, `${pCoat}.roughnessTexture`, textures.length, false);
      validateTextureRef(c.normalTexture, `${pCoat}.normalTexture`, textures.length, false);
    }
    if (m.secondaryUv !== undefined && m.secondaryUv !== true) fail(`${p}.secondaryUv`, 'expected true');
    if (m.uvBake !== undefined) {
      const b = obj(m.uvBake, `${p}.uvBake`);
      int(b.texCoord, `${p}.uvBake.texCoord`, 0, 1);
      vec(b.matrix, `${p}.uvBake.matrix`, 4);
    }
  }

  for (let i = 0; i < skeletons.length; i++) {
    const p = `skeletons[${i}]`;
    const s = obj(skeletons[i], p);
    str(s.name, `${p}.name`);
    int(s.model, `${p}.model`, 0, models.length - 1);
    const jointCount = int(s.jointCount, `${p}.jointCount`, 1, 256);
    const names = arr(s.names, `${p}.names`);
    const parents = arr(s.parents, `${p}.parents`);
    if (names.length !== jointCount || parents.length !== jointCount) fail(p, 'names/parents length ≠ jointCount');
    names.forEach((n, j) => str(n, `${p}.names[${j}]`));
    parents.forEach((v, j) => int(v, `${p}.parents[${j}]`, -1, j - 1));
    const sec = sectionKind(s.section, `${p}.section`, 'skeleton');
    if (sec.rawLength !== skeletonSectionLayout(jointCount).floatCount * 4) {
      fail(`${p}.section`, `holds ${sec.rawLength} bytes, expected ${skeletonSectionLayout(jointCount).floatCount * 4}`);
    }
    if (s.morphWeights !== undefined) {
      const w = arr(s.morphWeights, `${p}.morphWeights`);
      if (w.length < 1 || w.length > 1 << 16) fail(`${p}.morphWeights`, `has ${w.length} weights`);
      vec(w, `${p}.morphWeights`, w.length);
    }
  }

  // Selected nodes, checked once the joint counts of the skeletons they name are.
  for (let i = 0; i < models.length; i++) {
    const m = models[i] as Record<string, unknown>;
    if (m.nodes === undefined) continue;
    const p = `models[${i}].nodes`;
    const list = arr(m.nodes, p);
    if (list.length === 0) fail(p, 'is empty; a model without selected nodes leaves it out');
    if (m.skeleton === -1) fail(p, 'selects nodes in a model without a skeleton');
    const jointCount = (skeletons[m.skeleton as number] as TocSkeleton).jointCount;
    const sources = new Set<number>();
    list.forEach((v, j) => {
      const e = obj(v, `${p}[${j}]`);
      str(e.name, `${p}[${j}].name`);
      const source = int(e.source, `${p}[${j}].source`, 0, Number.MAX_SAFE_INTEGER);
      int(e.joint, `${p}[${j}].joint`, 0, jointCount - 1);
      if (sources.has(source)) fail(`${p}[${j}].source`, `node ${source} is selected twice`);
      sources.add(source);
    });
  }

  for (let i = 0; i < models.length; i++) {
    const m = models[i] as Record<string, unknown>;
    if (m.lines === undefined) continue;
    const p = `models[${i}].lines`;
    const list = arr(m.lines, p);
    if (list.length === 0) fail(p, 'is empty; a model without points or lines leaves it out');
    list.forEach((v, j) => {
      const pl = `${p}[${j}]`, e = obj(v, pl);
      str(e.name, `${pl}.name`);
      const kind = oneOf(e.kind, `${pl}.kind`, ['points', 'segments', 'strip'] as const);
      const vertexCount = int(e.vertexCount, `${pl}.vertexCount`, 1, PACK_MAX_SECTION_BYTES / 16);
      const positions = sectionKind(e.positions, `${pl}.positions`, 'vertices');
      if (positions.rawLength !== vertexCount * 12) fail(`${pl}.positions`, `holds ${positions.rawLength} bytes; ${vertexCount} vertices of x, y, z take ${vertexCount * 12}`);
      if (e.colors !== -1) {
        const colors = sectionKind(e.colors, `${pl}.colors`, 'vertices');
        if (colors.rawLength !== vertexCount * 16) fail(`${pl}.colors`, `holds ${colors.rawLength} bytes; ${vertexCount} colours of r, g, b, a take ${vertexCount * 16}`);
      }
      const indexCount = int(e.indexCount, `${pl}.indexCount`, 0, PACK_MAX_SECTION_BYTES / 4);
      if (e.indices === -1) {
        if (indexCount !== 0) fail(`${pl}.indexCount`, 'is not 0 for a set without indices');
      } else {
        const indices = sectionKind(e.indices, `${pl}.indices`, 'indices');
        if (indexCount === 0 || indices.rawLength !== indexCount * 4) fail(`${pl}.indices`, `holds ${indices.rawLength} bytes for ${indexCount} uint32 indices`);
      }
      const drawn = e.indices === -1 ? vertexCount : indexCount;
      if (kind === 'segments' && drawn % 2 !== 0) fail(pl, `is a segment list of ${drawn} entries, not pairs`);
      if (kind !== 'points' && drawn < 2) fail(pl, `is a ${kind === 'strip' ? 'strip' : 'segment list'} of ${drawn} entry`);
      vec(e.boundsMin, `${pl}.boundsMin`, 3);
      vec(e.boundsMax, `${pl}.boundsMax`, 3);
    });
  }

  for (let i = 0; i < clips.length; i++) {
    const p = `clips[${i}]`;
    const c = obj(clips[i], p);
    str(c.name, `${p}.name`);
    const model = int(c.model, `${p}.model`, 0, models.length - 1);
    const skeleton = int(c.skeleton, `${p}.skeleton`, -1, skeletons.length - 1);
    if (c.targets !== undefined) {
      const targets = arr(c.targets, `${p}.targets`);
      const materialCount = (models[model] as { materials?: unknown[] }).materials?.length ?? 0;
      for (let k = 0; k < targets.length; k++) {
        const t = obj(targets[k], `${p}.targets[${k}]`);
        int(t.material, `${p}.targets[${k}].material`, 0, materialCount - 1);
        if (!(TOC_TARGET_SLOTS as readonly unknown[]).includes(t.slot)) fail(`${p}.targets[${k}].slot`, `is not one of ${TOC_TARGET_SLOTS.join(', ')}`);
      }
      if (c.encoding !== CLIP_ENCODING_SAMPLED_F32) fail(`${p}.encoding`, `a clip with material targets is '${CLIP_ENCODING_SAMPLED_F32}'`);
    } else if (skeleton === -1 && !c.properties) {
      // Property targets are checked where they are played (src/anim/property-tracks.ts).
      fail(`${p}.skeleton`, 'is −1 on a clip without material targets');
    }
    fin(c.duration, `${p}.duration`);
    str(c.encoding, `${p}.encoding`);
    const sec = sectionKind(c.section, `${p}.section`, 'clip');
    const channelCount = int(c.channelCount, `${p}.channelCount`, 0, 1 << 20);
    const trackCount = int(c.trackCount, `${p}.trackCount`, 0, 1 << 20);
    if (c.encoding === CLIP_ENCODING_SAMPLED_F32 && sec.rawLength < clipSectionLayout(trackCount, channelCount).dataByteOffset) {
      fail(`${p}.section`, 'too short for its track and channel tables');
    }
    if (c.encoding === CLIP_ENCODING_REDUCED_Q16 && skeleton === -1) fail(`${p}.skeleton`, 'is −1 on a reduced clip, which moves joints only');
    if (c.encoding === CLIP_ENCODING_REDUCED_Q16 && sec.rawLength < reducedClipSectionLayout(channelCount, 0).keyFrames) {
      fail(`${p}.section`, 'too short for its channel tables');
    }
  }

  checkWorkAsked(toc as unknown as PackToc);
  return toc as unknown as PackToc;
}

/**
 * Every mention of a section has it read again, so all of them together may ask for a few times what the pack holds and
 * a little more: a directory of a few kilobytes could otherwise ask for the same bytes a million times. Nothing is asked
 * about names or about who shares what; no packer writes more than one mention a section holds.
 */
function checkWorkAsked(toc: PackToc): void {
  let left = 1 << 24;
  // rawLength is a claim until the section is inflated, and one that nothing names never is: count what DEFLATE can give.
  const holds = toc.sections.map((s) => Math.min(s.rawLength, 1032 * s.length));
  for (const bytes of holds) left += 4 * bytes;
  const ask = (i: number | undefined): void => { left -= holds[i!] ?? 0; };
  for (const m of toc.models) {
    for (const i of m.meshes) {
      const mesh = toc.meshes[i];
      ask(mesh.vertices); ask(mesh.indices); ask(mesh.morph?.section);
    }
    // A clip's targets are built again with it, some tens of bytes each.
    for (const i of m.clips) { ask(toc.clips[i].section); left -= 64 * (toc.clips[i].targets?.length ?? 0); }
    for (const l of m.lines ?? []) { ask(l.positions); ask(l.colors); ask(l.indices); }
  }
  for (const t of toc.textures) { ask(t.section); for (const v of t.variants ?? []) ask(v.section); }
  if (left < 0) fail('models', 'its entries ask for the same sections too many times');
}

/** A TOC above this is counted before it is parsed: below it, a text of nothing but brackets costs some 50 MB. */
const COUNT_TOC_FROM = 1 << 20;

/**
 * Bounds what parsing the TOC costs: the directory may take at most about four times its text. A list or an object takes
 * some 50 bytes and can be written in one, which deflate shrinks a thousandfold, so a text of `length` bytes holds at
 * most 1024 + length / 12 of them. The densest the writer emits, material variant mappings, is one in 14 bytes and more.
 */
function checkTocDensity(bytes: Uint8Array): void {
  const n = bytes.length;
  let left = 1024 + Math.floor(n / 12);
  for (let i = 0; i < n; i++) {
    const c = bytes[i];
    // A string is skipped in a loop of its own, its escaped quotes with it: brackets in a name do not count.
    if (c === 34) {
      for (i++; i < n && bytes[i] !== 34; i++) if (bytes[i] === 92) i++;
    // 123 is '{', and '[' with the bit of 32 set.
    } else if ((c | 32) === 123 && left-- === 0) {
      throw new PackError('pack: the TOC holds more lists and objects than a pack of its length has; the file is damaged or made to exhaust memory');
    }
  }
}

export function parseBaseToc(bytes: Uint8Array, tocEnd: number): PackToc {
  if (bytes.length > COUNT_TOC_FROM) checkTocDensity(bytes);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    throw new PackError(`pack: TOC is not valid UTF-8 JSON (${(e as Error).message})`);
  }
  return validateBaseToc(value, tocEnd);
}

// Pass already-loaded field checks to optional validators. A runtime import back from the lazy
// module would split the shared math and codec modules into extra files on ordinary starts.
export const tocFields = { arr, bool, fail, fin, int, mul, obj, oneOf, ref: validateTextureRef, str, vec };
export type TocFields = typeof tocFields;
