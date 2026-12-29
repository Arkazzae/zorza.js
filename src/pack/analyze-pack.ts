// analyzeAsset's reading of a ZRZ1 pack, through the runtime reader (openPack checks every section's CRC-32), so it
// reports what a game would load. Vertex data is decoded as pack-codec.ts lays it out.

import { openPack } from '../asset/pack-reader.ts';
import { PACK_FLAG_DEFLATE_TOC, PACK_HEADER_BYTES, UNORM16_MAX, VERTEX_OFFSET_POSITION, VERTEX_OFFSET_UV, type PackToc, type TocMaterial, type TocTextureRef } from '../asset/pack-format.ts';
import { PLACEMENT_BYTES, STATIC_BYTES } from '../asset/placements.ts';
import { slotRefs } from '../asset/texture-transform.ts';
import {
  canonicalJson, complete, duplicates, finding, fullMipLevels, gpuEstimate, triangleAreas, uniqueNames, TexelDensity,
  type AnalysisAnimation, type AnalysisAsset, type AnalysisBytes, type AnalysisFinding, type AnalysisGeometry, type AnalysisMaterial,
  type AnalysisMesh,
  type AnalysisTexture, type AnalysisVariant, type AssetAnalysis,
} from './analysis.ts';
import { GlbError } from './limits.ts';
import { sha256Hex } from './sha256.ts';

/** Every texture reference of a pack material, by slot name. */
function refsOf(m: TocMaterial): [string, TocTextureRef][] {
  const all: Record<string, TocTextureRef | null> = { ...slotRefs(m), occlusion: m.occlusion, roughness: m.roughness, metallic: m.metallic, bump: m.bump?.texture ?? null };
  return Object.entries(all).filter((e): e is [string, TocTextureRef] => e[1] !== null);
}

/** An index range of a mesh: a submesh or a part. */
interface Range {
  readonly mesh: number;
  readonly firstIndex: number;
  readonly indexCount: number;
}

export async function analyzePack(bytes: Uint8Array, file: string, maxBytes: number): Promise<AssetAnalysis> {
  const pack = await openPack(bytes, { verify: true });
  const toc: PackToc = pack.toc;
  // Before any section is inflated: a small file can declare a huge one.
  const decoded = toc.sections.reduce((n, s) => n + s.rawLength, 0);
  if (decoded > maxBytes) throw new GlbError(`${file}: its sections decode to ${decoded} bytes, more than the limit of ${maxBytes}`);
  const sections = await Promise.all(toc.sections.map((_, i) => pack.section(i)));
  const findings: AnalysisFinding[] = [];
  const items: AnalysisBytes[] = [];
  const claimed = new Set<number>();
  const claim = (name: string, category: AnalysisBytes['category'], indices: readonly (number | undefined)[]): void => {
    let n = 0;
    for (const i of indices) {
      if (i === undefined || i < 0 || claimed.has(i)) continue;
      claimed.add(i);
      n += toc.sections[i].length;
    }
    items.push({ name, category, bytes: n });
  };

  /** How often a mesh kept once is placed, and the largest factor of its copies on area; 1 and 1 for a baked mesh. */
  const placed = (m: PackToc['meshes'][number]): { count: number; areaScale: number } => {
    if (m.placements === undefined) return { count: 1, areaScale: 1 };
    const raw = sections[m.placements], dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const stride = m.placementRange ? STATIC_BYTES : PLACEMENT_BYTES;
    const [first, count] = m.placementRange ?? [0, raw.byteLength / stride];
    let volume = 0;
    for (let at = first * stride; at < (first + count) * stride; at += stride) {
      volume = Math.max(volume, Math.abs(dv.getFloat32(at + 28, true) * dv.getFloat32(at + 32, true) * dv.getFloat32(at + 36, true)));
    }
    const areaScale = volume ** (2 / 3);
    return { count, areaScale };
  };
  const meshNames = uniqueNames(toc.meshes.map((m) => m.name), 'mesh');
  const materialNames = uniqueNames(toc.materials.map((m) => m.name), 'material');
  const textureNames = uniqueNames(toc.textures.map((t) => t.name), 'texture');

  const meshes: AnalysisMesh[] = toc.meshes.map((m, i) => {
    const streams = [
      { name: 'vertices', section: m.vertices },
      ...(m.secondaryUv === undefined ? [] : [{ name: 'secondary UV', section: m.secondaryUv }]),
      ...(m.attributes ?? []).map((a) => ({ name: a.name, section: a.section })),
      ...(m.morph ? [{ name: 'morph targets', section: m.morph.section }] : []),
    ];
    claim(`mesh ${meshNames[i]}`, 'geometry', [...streams.map((s) => s.section), m.indices]);
    if (m.placements !== undefined && !claimed.has(m.placements)) claim('placements of shared meshes', 'instancing', [m.placements]);
    const attributes = streams.map((s) => ({ name: s.name, bytes: toc.sections[s.section].rawLength })).sort((a, b) => b.bytes - a.bytes);
    return {
      name: meshNames[i], triangles: m.indexCount / 3, vertices: m.vertexCount,
      streamBytes: attributes.reduce((n, a) => n + a.bytes, 0), indexBytes: toc.sections[m.indices].rawLength,
      indexWidth: m.indexFormat === 'uint16' ? 2 : 4, placements: placed(m).count, attributes,
      materials: [...new Set(m.submeshes.map((s) => materialNames[s.material]))],
    };
  });

  const textures = toc.textures.map((t, i) => {
    claim(`texture ${textureNames[i]}`, 'texture', [t.section, ...(t.variants ?? []).map((v) => v.section)]);
    const variants = (t.variants ?? []).map((v) => ({ format: v.format, bytes: toc.sections[v.section].rawLength, levels: v.levels.length }));
    const mipmapped = toc.materials.some((m) => refsOf(m).some(([, ref]) => ref.texture === i && ref.sampler.mipmaps));
    const levels = mipmapped || t.usages.some((u) => u.startsWith('impostor')) ? fullMipLevels(t.width, t.height) : 1;
    const image = t.section < 0 ? null : sections[t.section];
    const alpha = t.mimeType !== 'image/jpeg' && !(t.mimeType === 'image/png' && image && (image[25] === 0 || image[25] === 2));
    for (const v of t.variants ?? []) {
      const full = fullMipLevels(v.width, v.height);
      if (mipmapped && v.levels.length < full) {
        findings.push(finding(
          'missing-mips', `the ${v.format} variant of texture '${textureNames[i]}' stores an incomplete mip chain`,
          `${v.levels.length} of ${full} levels for ${v.width}×${v.height}`, [textureNames[i]], 'run zorzajs inspect on the pack and read the variant line',
        ));
      }
      if ((v.width & (v.width - 1)) !== 0 || (v.height & (v.height - 1)) !== 0) {
        findings.push(finding(
          'npot-compressed', `the ${v.format} variant of texture '${textureNames[i]}' is not a power of two`,
          `${v.width}×${v.height}`, [textureNames[i]], 'run zorzajs inspect on the pack and read the variant line',
        ));
      }
    }
    const report: AnalysisTexture = {
      name: textureNames[i], format: t.library ? 'in the library' : t.section < 0 ? 'block variants only' : t.mimeType, width: t.width, height: t.height,
      storedBytes: (t.section < 0 ? 0 : toc.sections[t.section].length) + (t.variants ?? []).reduce((n, v) => n + toc.sections[v.section].length, 0),
      mipLevels: levels, mips: levels === 1 ? 'none' : variants.length > 0 ? 'stored' : 'generated',
      decodedBytes: t.width * t.height * 4,
      gpuBytes: gpuEstimate(t.width, t.height, levels, !alpha && !t.usages.some((u) => u === 'normal' || u === 'clearcoatNormal')),
      variants, usages: [...t.usages],
    };
    return { index: i, name: report.name, width: t.width, height: t.height, gpuBytes: report.gpuBytes, report };
  });

  const animations: AnalysisAnimation[] = toc.clips.map((c) => {
    claim(`animation ${c.name}`, 'animation', [c.section]);
    return { name: c.name, bytes: toc.sections[c.section].rawLength, channels: c.channelCount };
  });
  for (const s of toc.skeletons) claim(`skeleton ${s.name}`, 'skeleton', [s.section]);
  for (const v of toc.volumes ?? []) claim(`volume ${v.name}`, 'volume', [v.section]);
  for (const model of toc.models) {
    for (const l of model.lines ?? []) claim(`lines ${l.name}`, 'geometry', [l.positions, l.colors, l.indices]);
  }
  const unusedSections = toc.sections.map((_, i) => i).filter((i) => !claimed.has(i));
  claim('sections nothing refers to', 'unused', unusedSections);
  items.push({ name: 'header and table of contents', category: 'metadata', bytes: pack.header.tocOffset + pack.header.tocLength });
  items.push({ name: 'section padding', category: 'metadata', bytes: bytes.length - items.reduce((n, b) => n + b.bytes, 0) });

  const meshIndices: (Uint16Array | Uint32Array)[] = toc.meshes.map((m) => {
    const raw = sections[m.indices];
    return m.indexFormat === 'uint16' ? new Uint16Array(raw.slice(0, m.indexCount * 2).buffer) : new Uint32Array(raw.slice(0, m.indexCount * 4).buffer);
  });
  /** The geometry of some index ranges; stream bytes in proportion to the vertices each mesh's ranges reach. */
  const geometryOf = (ranges: readonly Range[]): AnalysisGeometry => {
    const reached = new Map<number, Set<number>>();
    const out = { triangles: 0, vertices: 0, streamBytes: 0, indexBytes: 0, indexWidth: 0 };
    for (const range of ranges) {
      let set = reached.get(range.mesh);
      if (!set) reached.set(range.mesh, set = new Set());
      for (let i = range.firstIndex; i < range.firstIndex + range.indexCount; i++) set.add(meshIndices[range.mesh][i]);
      out.triangles += range.indexCount / 3;
      out.indexBytes += range.indexCount * meshes[range.mesh].indexWidth;
      out.indexWidth = Math.max(out.indexWidth, meshes[range.mesh].indexWidth);
    }
    for (const [mesh, set] of reached) {
      out.vertices += set.size;
      out.streamBytes += Math.round(meshes[mesh].streamBytes * set.size / meshes[mesh].vertices);
    }
    return out;
  };

  const variants: AnalysisVariant[] = [];
  const usedMaterials = new Set<number>(toc.meshes.flatMap((m) => m.submeshes.map((s) => s.material)));
  for (const model of toc.models) {
    const mv = model.materialVariants;
    if (!mv) continue;
    const parts: Range[][] = mv.names.map(() => []);
    const remaps: Set<string>[] = mv.names.map(() => new Set());
    for (const b of mv.bindings) {
      const part = toc.meshes[b.mesh].parts[b.part];
      for (const mapping of b.mappings) {
        usedMaterials.add(mapping.material);
        for (const v of mapping.variants) {
          parts[v].push({ mesh: b.mesh, firstIndex: part.firstIndex, indexCount: part.indexCount });
          remaps[v].add(materialNames[mapping.material]);
        }
      }
    }
    for (const line of mv.lines ?? []) {
      usedMaterials.add(line.material);
      for (const mapping of line.mappings) usedMaterials.add(mapping.material);
    }
    mv.names.forEach((name, v) => variants.push({
      name: toc.models.length > 1 ? `${model.name}: ${name}` : name, primitives: parts[v].length, ...geometryOf(parts[v]), materials: [...remaps[v]],
    }));
  }

  // One pass over the submeshes, so many materials and many meshes do not multiply.
  const byMaterial: { ranges: Range[]; meshes: Set<string> }[] = toc.materials.map(() => ({ ranges: [], meshes: new Set() }));
  toc.meshes.forEach((mesh, k) => {
    for (const s of mesh.submeshes) {
      byMaterial[s.material].ranges.push({ mesh: k, firstIndex: s.firstIndex, indexCount: s.indexCount });
      byMaterial[s.material].meshes.add(meshNames[k]);
    }
  });
  const materials: AnalysisMaterial[] = toc.materials.map((m, i) => ({
    name: materialNames[i],
    ...geometryOf(byMaterial[i].ranges),
    meshes: [...byMaterial[i].meshes],
    textures: [...new Set(refsOf(m).map(([, ref]) => textureNames[ref.texture]))],
  }));

  const assets: AnalysisAsset[] = toc.models.map((model) => {
    const sampled = new Set(model.materials.flatMap((i) => refsOf(toc.materials[i]).map(([, ref]) => ref.texture)));
    return {
      name: model.name,
      ...geometryOf(model.meshes.map((i) => ({ mesh: i, firstIndex: 0, indexCount: toc.meshes[i].indexCount }))),
      textureBytes: [...sampled].reduce((n, i) => n + textures[i].report.storedBytes, 0),
      animationBytes: model.clips.reduce((n, i) => n + toc.sections[toc.clips[i].section].rawLength, 0),
    };
  });

  // Texel density, from the quantised positions and uv0.
  const density = new TexelDensity();
  for (let k = 0; k < toc.meshes.length; k++) {
    const m = toc.meshes[k];
    const vertices = new DataView(sections[m.vertices].buffer, sections[m.vertices].byteOffset, sections[m.vertices].byteLength);
    const positions = new Float64Array(m.vertexCount * 3), uvs = new Float64Array(m.vertexCount * 2);
    for (let v = 0; v < m.vertexCount; v++) {
      const at = v * m.vertexStride;
      for (let c = 0; c < 3; c++) positions[v * 3 + c] = m.positionOffset[c] + m.positionScale[c] * vertices.getUint16(at + VERTEX_OFFSET_POSITION + c * 2, true) / UNORM16_MAX;
      for (let c = 0; c < 2; c++) uvs[v * 2 + c] = m.uv0Offset[c] + m.uv0Scale[c] * vertices.getUint16(at + VERTEX_OFFSET_UV + c * 2, true) / UNORM16_MAX;
    }
    const indices = meshIndices[k];
    const { areaScale } = placed(m);
    for (const s of m.submeshes) {
      const material = toc.materials[s.material];
      const areas = triangleAreas(indices.subarray(s.firstIndex, s.firstIndex + s.indexCount), positions, uvs);
      for (const [, ref] of refsOf(material)) {
        // A skinned mesh is scaled by its skeleton, and a second or baked UV set is not the one measured here.
        if (m.skeleton >= 0 || material.uvBake || ref.texCoord !== 0) { density.skip(ref.texture); continue; }
        const scale = ref.transform ? Math.abs(ref.transform.scale[0] * ref.transform.scale[1]) : 1;
        const t = toc.textures[ref.texture];
        density.use(ref.texture, areas.uv * scale, areas.surface * areaScale, t.width * t.height, meshNames[k]);
      }
    }
  }

  const meshHash = toc.meshes.map((m) => sha256Hex(new TextEncoder().encode(canonicalJson([
    m.layout, m.positionOffset, m.positionScale, m.uv0Offset, m.uv0Scale,
    [m.vertices, m.indices, m.secondaryUv, m.morph?.section, ...(m.attributes ?? []).map((a) => a.section)]
      .map((i) => (i === undefined ? null : sha256Hex(sections[i]))),
    m.morph?.scales,
  ]))));
  for (const group of duplicates(toc.meshes.map((_, i) => i), (i) => meshHash[i])) {
    findings.push(finding(
      'duplicate-mesh', `${group.length} meshes have identical geometry`,
      `content hash ${meshHash[group[0]].slice(0, 16)}, ${meshes[group[0]].streamBytes + meshes[group[0]].indexBytes} bytes of streams and indices each`,
      group.map((i) => meshNames[i]), 'compare the sections of the meshes listed by zorzajs inspect (equal CRC-32)',
    ));
  }
  for (const group of duplicates(toc.textures.map((_, i) => i), (i) => toc.textures[i].hash)) {
    findings.push(finding(
      'duplicate-image', `${group.length} textures hold the same image`, `content hash ${toc.textures[group[0]].hash}`,
      group.map((i) => textureNames[i]), 'compare the sections listed by zorzajs inspect (equal CRC-32)',
    ));
  }
  for (const group of duplicates(toc.materials.map((_, i) => i), (i) => {
    const { name: _, ...rest } = toc.materials[i];
    return canonicalJson(rest);
  })) {
    findings.push(finding(
      'duplicate-material', `${group.length} materials of one model differ only in name`,
      'every other property is equal, so their draws are split for no visible difference',
      group.map((i) => materialNames[i]), 'run zorzajs inspect and compare the material lines; merge them and check the draw count in a capture',
    ));
  }
  findings.push(...density.findings(textures));

  const impostors = new Set(toc.models.flatMap((m) => (m.impostor ? [m.impostor.color, m.impostor.normal] : [])));
  const sampled = new Set(toc.materials.flatMap((m, i) => (usedMaterials.has(i) ? refsOf(m).map(([, ref]) => ref.texture) : [])));
  const unused = [
    ...materialNames.filter((_, i) => !usedMaterials.has(i)),
    ...textureNames.filter((_, i) => !sampled.has(i) && !impostors.has(i)),
    ...unusedSections.map((i) => toc.sections[i].name),
  ];
  if (unused.length > 0) {
    findings.push(finding(
      'unused-data', 'the pack holds data nothing uses', `${unused.length} materials, textures or sections that no mesh, material or model refers to`,
      unused, 'run zorzajs inspect and search for references to the listed entries, then pack again without them',
    ));
  }

  const tocNote = pack.header.flags & PACK_FLAG_DEFLATE_TOC
    ? [`The TOC is stored compressed: ${pack.header.tocLength} bytes in the file, ${new DataView(bytes.buffer, bytes.byteOffset).getUint32(PACK_HEADER_BYTES, true)} bytes of JSON.`]
    : [];
  return complete({
    file, kind: 'pack', fileBytes: bytes.length, breakdown: items, assets, meshes, materials, variants, textures: textures.map((t) => t.report), animations, findings,
    notes: [
      ...tocNote,
      toc.meshes.some((m) => m.placements !== undefined)
        ? 'Meshes with placements are kept once and drawn once a copy; the others have their placements baked.'
        : 'A pack has its placements baked: instancing and EXT_mesh_gpu_instancing are judged on the GLB it was packed from.',
      'Texel density is not judged for skinned meshes, baked UV transforms or second UV sets.',
    ],
  });
}
