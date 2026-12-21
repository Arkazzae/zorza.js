// The text form of analyzeAsset's report (zorzajs analyze without --json).

import type { AnalysisGeometry, AssetAnalysis, GpuByteEstimate } from './analysis.ts';
import { formatBytes, pad, padL } from './text.ts';

const gpu = (g: GpuByteEstimate): string =>
  `RGBA8 ${formatBytes(g.rgba8)}, BC ${formatBytes(g.bc)}, ASTC 4x4 ${formatBytes(g.astc)}, ETC2 ${formatBytes(g.etc2)}`;

const geometry = (g: AnalysisGeometry): string =>
  `${g.triangles} triangles, ${g.vertices} vertices, ${g.streamBytes} B streams, ${g.indexBytes} B indices` +
  (g.indexWidth ? ` (${g.indexWidth * 8}-bit)` : '');

/** The report as lines of text. @experimental */
export function formatAnalysis(a: AssetAnalysis): string {
  const t = a.totals;
  const out = [
    `${a.file}: ${a.kind}, ${a.fileBytes} bytes (${formatBytes(a.fileBytes)})`,
    `${t.triangles} triangles (${t.placedTriangles} as placed), ${t.vertices} vertices, ` +
      `${formatBytes(t.streamBytes)} of vertex streams, ${formatBytes(t.indexBytes)} of indices`,
    `${a.textures.length} textures, ${formatBytes(t.textureBytes)} stored; in GPU memory (estimate): ${gpu(t.gpuBytes)}`,
    `${a.animations.length} animations, ${formatBytes(t.animationBytes)}`,
    '',
    'where the bytes go:',
  ];
  for (const b of a.breakdown) {
    out.push(`  ${padL(b.bytes, 10)} ${padL(((b.bytes / a.fileBytes) * 100).toFixed(1), 5)}%  ${pad(b.category, 10)} ${b.name}`);
  }
  out.push('', 'assets:');
  for (const s of a.assets) out.push(`  '${s.name}': ${geometry(s)}, ${s.textureBytes} B textures, ${s.animationBytes} B animations`);
  if (a.meshes.length > 0) out.push('', 'meshes:');
  for (const m of a.meshes) {
    out.push(
      `  '${m.name}': ${geometry(m)}, placed ${m.placements}×`,
      `    ${m.attributes.map((s) => `${s.name} ${s.bytes} B`).join(', ')}`,
    );
  }
  if (a.materials.length > 0) out.push('', 'materials:');
  for (const m of a.materials) {
    out.push(`  '${m.name}': ${geometry(m)}, meshes [${m.meshes.join(', ')}], textures [${m.textures.join(', ')}]`);
  }
  if (a.variants.length > 0) out.push('', 'material variants:');
  for (const v of a.variants) out.push(`  '${v.name}': ${v.primitives} primitives, ${geometry(v)}, materials [${v.materials.join(', ')}]`);
  if (a.textures.length > 0) out.push('', 'textures (GPU and decoded sizes are estimates):');
  for (const x of a.textures) {
    out.push(
      `  '${x.name}': ${x.format} ${x.width}×${x.height}, ${x.mipLevels} mip levels (${x.mips}), ${x.storedBytes} B stored, ${formatBytes(x.decodedBytes)} decoded`,
      `    GPU ${gpu(x.gpuBytes)}`,
    );
    for (const v of x.variants) out.push(`    stored variant ${v.format}: ${v.bytes} B, ${v.levels} levels`);
  }
  if (a.animations.length > 0) out.push('', 'animations:');
  for (const c of a.animations) out.push(`  '${c.name}': ${c.bytes} B, ${c.channels} channels`);
  out.push('', a.findings.length === 0 ? 'no findings' : `${a.findings.length} findings:`);
  for (const f of a.findings) {
    out.push(`  [${f.id}] ${f.message}`, `    evidence: ${f.evidence}`, `    affects: ${f.affected.join(', ')}`, `    check: ${f.check}`);
  }
  out.push('', ...a.notes.map((n) => `note: ${n}`));
  // Names come from the file: control characters must not reach a terminal.
  return out.map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, '?')).join('\n');
}
