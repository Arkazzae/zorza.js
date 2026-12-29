// Text output for `pack.ts --stats` and `pack.ts --inspect`.

import { BLOCK_FAMILIES, BLOCK_FORMAT_INFO } from '../asset/texture-variant-formats.ts';
import { openPack } from '../asset/pack-reader.ts';
import { PACK_FLAG_DEFLATE_TOC, PACK_HEADER_BYTES } from '../asset/pack-format.ts';
import { fail } from '../core/assert.ts';
import type { PackStats } from './build.ts';
import { formatBytes, pad, padL } from './text.ts';

export { formatBytes } from './text.ts';

function metres(m: number): string {
  if (m === 0) return '0';
  if (m < 1e-3) return `${(m * 1e6).toFixed(2)} µm`;
  return `${(m * 1e3).toFixed(3)} mm`;
}

export function formatStats(stats: PackStats): string {
  const out: string[] = [];
  for (const a of stats.assets) {
    out.push(`${a.name}  (${a.source})  materials ${a.materials}  joints ${a.joints}  clips ${a.clips.length}`);
    if (a.nodeAnimation) {
      const n = a.nodeAnimation;
      out.push(
        a.selectedNodes.length > 0
          ? `  node animation: the skeleton is made from the animated and selected nodes: ${n.animatedNodes} animated nodes, ` +
            `${n.staticNodes} transformed nodes above them, and a root that never moves, besides the selected nodes no clip moves`
          : `  node animation: the skeleton is made from the animated nodes: ${n.animatedNodes} animated nodes, ` +
            `${n.staticNodes} transformed nodes above them, and a root that never moves`,
      );
    }
    if (a.selectedNodes.length > 0) {
      out.push(`  selected nodes: ${a.selectedNodes.map((name, id) => `${id} '${name}'`).join(', ')}`);
    }
    const tt = a.textureTransforms;
    if (tt.baked + tt.folded + tt.shader + tt.refused > 0) {
      out.push(
        `  texture placement: ${tt.folded} materials with a scale and offset for the instance record, ${tt.baked} baked into the UVs, ` +
          `${tt.shader} with a texture placed in the shader, ${tt.refused} not shown as the file asks (see the warnings)` +
          (tt.worstMaterial ? `; uv0 error through a transform at most ${tt.worstTexels.toFixed(3)} texel ('${tt.worstMaterial}')` : ''),
      );
    }
    for (const m of a.meshes) {
      out.push(
        `  mesh '${m.name}'  ${m.layout}  parts ${m.parts}  draws ${m.submeshes}  ` +
          `gpu meshes ${m.chunks} (${m.indexFormats.join(', ')})`,
      );
      out.push(
        `    triangles ${m.srcTriangles} → ${m.triangles} (${m.degenerate} degenerate dropped)   ` +
          `vertices ${m.srcVertices} source → ${m.preWeldVertices} quantised → ${m.vertices} after weld`,
      );
      out.push(`    ACMR (FIFO 16) ${m.acmrBefore.toFixed(3)} → ${m.acmrAfter.toFixed(3)}`);
      const t = m.tangents;
      out.push(
        `    tangents: ${t.source} from TANGENT, ${t.generated} generated from UVs, ${t.arbitrary} arbitrary (no usable UVs), ${t.split} split at mirrored seams`,
      );
      const e = m.errors;
      out.push(
        `    max error: position ${metres(e.position)}, normal ${e.normalDeg.toFixed(4)}°, tangent ${e.tangentDeg.toFixed(4)}°, ` +
          `uv0 ${e.uv0.toExponential(2)} (${m.uv0ErrorTexels.toFixed(3)} texel), uv1 ${m.hasUv1 ? e.uv1.toExponential(2) : 'none'}` +
          (m.hasColor ? `, COLOR_0 ${e.color.toExponential(2)} (in uv.zw, unorm8 linear)` : ''),
      );
      if (m.instances > 0) {
        // The share is of raw bytes: a deflated section cannot be split between its parts.
        const i = m.instanced;
        const share = m.rawBytes ? ((i.bytes / m.rawBytes) * 100).toFixed(1) : '0.0';
        out.push(
          `    instancing: ${m.instances} instances of ${m.instancedNodes} nodes expanded into ${i.parts} parts: ` +
            `${i.triangles} triangles, ${i.vertices} vertices, ${formatBytes(i.bytes)} of vertex and index data before compression ` +
            `(${share}% of this mesh), ${formatBytes(i.tocBytes)} of TOC`,
        );
      }
      if (m.positionStep !== undefined) out.push(`    position step: ${metres(m.positionStep)} (1/${1 / m.positionStep} m)`);
      if (m.copies !== undefined) {
        out.push(`    shared geometry: ${m.copies} copies of this mesh, ${formatBytes(m.copies * 48)} of placements before compression`);
      }
      if (m.morph) {
        const mo = m.morph;
        out.push(
          `    morph targets: ${mo.targets} (${['', 'position', 'position and normal', 'position, normal and tangent'][mo.attributes]}), ` +
            `${formatBytes(mo.bytes)} of deltas before compression, position delta error at most ${metres(mo.positionError)}`,
        );
      }
      if (m.poseBounds) {
        const b = m.poseBounds;
        out.push(
          `    bounds over ${b.poses} poses of ${b.clips} clips (margin ${metres(b.margin)}): cull radius ` +
            b.cullRadius.map((r) => `${r.rest.toFixed(3)} → ${r.posed.toFixed(3)} m`).join(', '),
        );
      }
      if (a.nodeAnimation && m.layout === 'skinned') {
        out.push(`    node animation: ${m.movingVertices} vertices follow a moving joint, ${m.vertices - m.movingVertices} the root`);
      }
      const extra: string[] = [];
      if (m.flatNormalParts) extra.push(`${m.flatNormalParts} parts got flat normals`);
      if (m.fixedNormals) extra.push(`${m.fixedNormals} zero normals fixed`);
      if (m.unweightedVertices) extra.push(`${m.unweightedVertices} unweighted vertices`);
      if (m.droppedInfluences) extra.push(`${m.droppedInfluences} skin influences beyond 4 dropped`);
      if (extra.length) out.push(`    ${extra.join(', ')}`);
    }
    for (const c of a.clips) {
      out.push(`  clip '${c.name}'  ${c.duration.toFixed(3)} s  channels ${c.channels}  time tracks ${c.tracks}  keys ${c.keys}`);
    }
  }
  if (stats.textureVariants.length > 0) {
    out.push('texture variants (block-compressed, with their mip levels):');
    for (const t of stats.textureVariants) {
      const made = t.variants.map((v) => `${v.format} ${formatBytes(v.bytes)}${v.given ? ' (given)' : ''}`);
      const missing = t.missing.length > 0 ? [`no ${t.missing.join(', ')}: ${t.reason || 'not made'}`] : [];
      out.push(`  '${t.name}'  ${[...made, ...missing].join(', ')}${t.image ? '' : '  (image left out)'}`);
    }
    const note = familyNote(stats.textureVariants.flatMap((t) => t.variants.map((v) => v.format)));
    if (note !== '') out.push(`  ${note}`);
  }
  out.push('');
  out.push(`${pad('section', 44)} ${pad('kind', 9)} ${padL('raw', 10)} ${padL('stored', 10)}  ${pad('codec', 11)} ratio`);
  let raw = 0;
  let stored = 0;
  for (const s of stats.sections) {
    raw += s.rawLength;
    stored += s.length;
    out.push(
      `${pad(s.name, 44)} ${pad(s.kind, 9)} ${padL(s.rawLength, 10)} ${padL(s.length, 10)}  ${pad(s.codec, 11)} ` +
        `${s.rawLength ? ((s.length / s.rawLength) * 100).toFixed(1) : '100.0'}%`,
    );
  }
  out.push(`${pad('sections total', 44)} ${pad('', 9)} ${padL(raw, 10)} ${padL(stored, 10)}`);
  out.push(stats.tocStoredLength < stats.tocLength
    ? `TOC ${stats.tocLength} B JSON, stored compressed in ${stats.tocStoredLength} B`
    : `TOC ${stats.tocLength} B JSON`);
  out.push(`total ${stats.totalBytes} bytes (${formatBytes(stats.totalBytes)})`);
  return out.join('\n');
}

/**
 * Opens a pack with the runtime reader, decodes and checks every section
 * (stored length, CRC-32, decoded length), index ranges, skeletons and clips,
 * and returns a summary. Throws on the first problem.
 */
/**
 * The block families of `formats` with their variant counts, and, for more than one, what that costs: a pack is
 * downloaded whole, so every device downloads every family it holds (pack-format.md, "Texture variants").
 */
function familyNote(formats: readonly string[]): string {
  const counts = BLOCK_FAMILIES.map((f) => [f, formats.filter((x) => BLOCK_FORMAT_INFO[x as keyof typeof BLOCK_FORMAT_INFO]?.family === f).length] as const)
    .filter(([, n]) => n > 0);
  if (counts.length < 2) return '';
  return `variants in ${counts.length} families (${counts.map(([f, n]) => `${f} ${n}`).join(', ')}): every device downloads all of them; `
    + 'deliver one family per pack and choose its URL from engine.caps';
}

export async function inspectPack(bytes: Uint8Array, file: string): Promise<string> {
  const pack = await openPack(bytes, { verify: true });
  const toc = pack.toc;
  const h = pack.header;
  const out: string[] = [];
  out.push(`${file}: ${bytes.length} bytes (${formatBytes(bytes.length)}), format v${h.version}, ${toc.generator}`);
  const firstSection = toc.sections[0];
  out.push(
    `header ok; TOC at ${h.tocOffset}, ${h.flags & PACK_FLAG_DEFLATE_TOC ? `${h.tocLength} B compressed (${new DataView(bytes.buffer, bytes.byteOffset).getUint32(PACK_HEADER_BYTES, true)} B JSON)` : `${h.tocLength} B JSON`}, ` +
      `CRC-32 ${h.tocCrc32.toString(16).padStart(8, '0')} ok; sections from ${firstSection ? firstSection.offset : '-'} in loading order`,
  );
  out.push('');
  out.push(`${padL('#', 3)} ${pad('section', 44)} ${pad('kind', 9)} ${padL('offset', 9)} ${padL('stored', 9)} ${padL('raw', 9)}  ${pad('codec', 11)} crc32     check`);
  for (let i = 0; i < toc.sections.length; i++) {
    const s = toc.sections[i];
    const decoded = await pack.section(i);
    if (decoded.length !== s.rawLength) fail(`section ${i} decoded to ${decoded.length} bytes`);
    out.push(
      `${padL(i, 3)} ${pad(s.name, 44)} ${pad(s.kind, 9)} ${padL(s.offset, 9)} ${padL(s.length, 9)} ${padL(s.rawLength, 9)}  ` +
        `${pad(s.codec, 11)} ${s.crc32.toString(16).padStart(8, '0')}  ok`,
    );
  }
  out.push('');
  for (const m of toc.models) {
    const f = (v: number[]): string => v.map((x) => x.toFixed(3)).join(', ');
    out.push(
      `model '${m.name}' (${m.source}): meshes [${m.meshes.join(', ')}], materials ${m.materials.length}, ` +
        `skeleton ${m.skeleton < 0 ? '-' : m.skeleton}, clips ${m.clips.length}, bounds [${f(m.boundsMin)}] – [${f(m.boundsMax)}]`,
    );
    if (m.nodes) {
      out.push(`  selected nodes: ${m.nodes.map((n, id) => `${id} '${n.name}' (node ${n.source}, joint ${n.joint})`).join(', ')}`);
    }
    for (const l of m.lines ?? []) {
      out.push(
        `  lines '${l.name}': ${l.kind}, ${l.vertexCount} vertices${l.indices >= 0 ? `, ${l.indexCount} indices` : ''}${l.colors >= 0 ? ', colours' : ''}, ` +
          `bounds [${f(l.boundsMin)}] – [${f(l.boundsMax)}]`,
      );
    }
  }
  for (const v of toc.volumes ?? []) {
    out.push(`volume '${v.name}': ${v.width} × ${v.height} × ${v.depth} R8, model ${v.model}, section ${v.section}${v.predictor === undefined ? '' : `, predictor ${v.predictor}`}`);
  }
  let triangles = 0;
  for (let i = 0; i < toc.meshes.length; i++) {
    const m = toc.meshes[i];
    await pack.mesh(i); // index range check
    triangles += m.indexCount / 3;
    out.push(
      `mesh ${i} '${m.name}': ${m.layout}, ${m.vertexCount} vertices, ${m.indexCount / 3} triangles, ${m.indexFormat}, ` +
        `${m.submeshes.length} draws, ${m.parts.length} parts${m.skeleton >= 0 ? `, skeleton ${m.skeleton}` : ''}, ` +
        `uv0 [${m.uv0Offset.map((x) => x.toFixed(3)).join(', ')}] + [${m.uv0Scale.map((x) => x.toFixed(3)).join(', ')}]`,
    );
  }
  for (let i = 0; i < toc.textures.length; i++) {
    const t = toc.textures[i];
    out.push(
      `texture ${i} '${t.name}': ${t.mimeType} ${t.width}×${t.height}, ${t.colorSpace}, used as ${t.usages.join('+')}, ` +
        (t.library ? `in library '${toc.library!.name}'` : t.section < 0 ? 'no image' : formatBytes(toc.sections[t.section].length)),
    );
    for (const v of t.variants ?? []) {
      const levels = await pack.textureLevels(v);
      const bytes = levels.reduce((n, l) => n + l.length, 0);
      out.push(`  variant ${v.format} ${v.width}×${v.height}, ${v.levels.length} levels, ${formatBytes(bytes)} (section ${v.section})`);
    }
  }
  const note = familyNote(toc.textures.flatMap((t) => (t.variants ?? []).map((v) => v.format)));
  if (note !== '') out.push(note);
  for (let i = 0; i < toc.materials.length; i++) {
    const m = toc.materials[i];
    const slots = [
      m.baseColorTexture ? `baseColor=${m.baseColorTexture.texture}` : '',
      m.normalTexture ? `normal=${m.normalTexture.texture}` : '',
      m.emissiveTexture ? `emissive=${m.emissiveTexture.texture}` : '',
      m.occlusion ? `occlusion=${m.occlusion.texture}.r` : '',
      m.bump ? `bump=${m.bump.texture.texture}.r` : '',
      m.roughness ? `roughness=${m.roughness.texture}.g` : '',
      m.metallic ? `metallic=${m.metallic.texture}.b` : '',
      m.specular?.texture ? `specular=${m.specular.texture.texture}.a` : '',
      m.specular?.colorTexture ? `specularColor=${m.specular.colorTexture.texture}` : '',
      m.glass?.transmissionTexture ? `transmission=${m.glass.transmissionTexture.texture}.r` : '',
      m.glass?.thicknessTexture ? `thickness=${m.glass.thicknessTexture.texture}.g` : '',
    ].filter(Boolean);
    const glass = m.glass ? `, transmission ${m.glass.transmissionFactor}, thickness ${m.glass.thicknessFactor}` : '';
    const ior = m.ior === undefined ? '' : `, ior ${m.ior}`;
    out.push(
      `material ${i} '${m.name}': ${m.alphaMode}${m.doubleSided ? ', double-sided' : ''}, rough ${m.roughnessFactor.toFixed(2)}, ` +
        `metal ${m.metallicFactor.toFixed(2)}${ior}${glass}${slots.length ? `, ${slots.join(' ')}` : ''}${m.ormPacked ? ' (ORM packed)' : ''}`,
    );
  }
  for (let i = 0; i < toc.skeletons.length; i++) {
    const s = await pack.skeleton(i);
    out.push(`skeleton ${i} '${s.name}': ${s.jointCount} joints, roots ${[...s.parents].filter((p) => p < 0).length}`);
  }
  for (let i = 0; i < toc.clips.length; i++) {
    const c = await pack.clip(i);
    out.push(
      `clip ${i} '${c.name}': ${c.duration.toFixed(3)} s, ${c.channelJoint.length} channels, ${c.trackKeyCount.length} time tracks, ` +
        `${c.data.length} floats (${toc.clips[i].encoding})`,
    );
  }
  out.push('');
  // Built as a device that samples every family loads it, when some textures are stored only as variants.
  // A pack with a library cannot be built into content without it: its own sections are checked below all the same.
  if (toc.library !== undefined) {
    out.push(`renderer content: not built, textures are in the library '${toc.library.name}'`);
    for (const m of toc.models) await pack.lines(m.name);
    for (let i = 0; i < toc.meshes.length; i++) await pack.mesh(i);
    return out.join('\n');
  }
  const imageless = toc.textures.filter((t) => t.section < 0).length;
  const content = await pack.content(undefined, imageless > 0 ? { compression: { bc: true, astc: true, etc2: true } } : {});
  const compressed = content.textures.filter((d) => d.compressed !== undefined).length;
  out.push(
    `renderer content: ${content.meshes.length} meshes, ${content.materials.length} materials, ${content.textures.length} textures, ${triangles} triangles` +
      (imageless > 0 ? ` (as a device with block compression loads it: ${compressed} textures from their variants)` : ''),
  );
  for (const w of content.warnings) out.push(`  note: ${w}`);
  // Points and lines: their sections read and their indices checked.
  let lineSets = 0;
  for (const m of toc.models) lineSets += (await pack.lines(m.name)).length;
  out.push(
    `verified: ${toc.sections.length} sections (lengths, CRC-32, decoded sizes), ${toc.meshes.length} index buffers, ${toc.skeletons.length} skeletons, ${toc.clips.length} clips` +
      (lineSets > 0 ? `, ${lineSets} point and line sets` : ''),
  );
  return out.join('\n');
}
