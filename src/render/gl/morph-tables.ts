// Loaded only for scenes that use morph targets.
import type { GlBuffer, GpuMemory } from '../../gpu/resources.ts';
import type { ResolvedContent } from '../content-defaults.ts';
import { enableDynamicMorphOn, type DynamicSet } from '../dynamic-draws.ts';
import type { MeshArena } from '../meshes.ts';
import { checkMorphWeights, morphTables } from '../morph.ts';
import type { GlDynamicStores } from './dynamic-tables.ts';
import type { GlSceneHost } from './scene.ts';
import { createGlTable, growGlTable, writeGlTable, type GlTable } from './tables.ts';

/**
 * The morph target tables of a scene with morphed meshes, and the dynamic set's blocks on a table of its own
 * (morph.ts MorphBlockStore), or null. The static instances' weights are checked as on WebGPU. Load time.
 */
export function createGlMorph(
  host: GlSceneHost, mem: GpuMemory, content: ResolvedContent, arena: MeshArena<GlBuffer>, dynamic: DynamicSet<GlDynamicStores>,
): { deltas: GlTable; blocks: GlTable } | null {
  const m = morphTables(content.meshes, arena);
  if (m === null) return null;
  for (const [i, s] of content.statics.entries()) checkMorphWeights(m.tables, s.mesh, s.morphWeights, `static ${i}`);
  const gl = host.record.gl, owner = host.record, rows = host.maxTableRows;
  // Whole texels: the last one padded with zero words.
  const words = new Uint32Array(Math.max(4, Math.ceil(m.deltas.byteLength / 16) * 4));
  words.set(new Uint32Array(m.deltas.buffer, m.deltas.byteOffset, m.deltas.byteLength >> 2));
  const deltas = createGlTable(owner, mem, 'morph deltas', 'uint', words.length / 4, rows);
  writeGlTable(gl, deltas, 0, words.buffer, 0, words.byteLength);
  let blocks: GlTable | null = null;
  enableDynamicMorphOn(dynamic, m.tables, bytes => {
    const table = blocks = createGlTable(owner, mem, 'morph blocks', 'uint', bytes / 16, rows);
    // Block 0, which no instance owns, reads as no active target: the table starts as zeros, as a new buffer does.
    writeGlTable(gl, table, 0, new Uint32Array(bytes / 4).buffer, 0, bytes);
    return {
      grow(size, data, keep) { growGlTable(owner, mem, table, size / 16, rows); writeGlTable(gl, table, 0, data.buffer, 0, keep); },
      write(offset, data, size) { writeGlTable(gl, table, offset, data.buffer, offset, size); },
    };
  });
  gl.bindTexture(gl.TEXTURE_2D, null);
  return { deltas, blocks: blocks! };
}
