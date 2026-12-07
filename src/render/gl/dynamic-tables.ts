// The dynamic set's stores on WebGL 2 (dynamic-draws.ts DynamicStores): its instance records, transform slots
// (and stretch ratios) and draw order in tables (tables.ts) instead of storage buffers. The set writes byte ranges
// of its CPU copies as it would write the buffers, so everything it decides (which ranges, when) is the same on
// both backends; only the call that moves the bytes differs.

import type { GlOwner, GpuMemory } from '../../gpu/resources.ts';
import { STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS, type DynamicStores } from '../dynamic-draws.ts';
import { createGlTable, growGlTable, writeGlTable, type GlTable } from './tables.ts';

export interface GlDynamicStores extends DynamicStores {
  readonly gl: WebGL2RenderingContext;
  /** By store number (STORE_*): records ('uint'), transforms ('float'), draw order ('word'). */
  readonly tables: readonly [GlTable, GlTable, GlTable];
  /** texSubImage2D calls so far (each write makes 1–3). */
  uploads: number;
}

/** Stores for `recordBytes`, `transformBytes` and `orderBytes` bytes (createDynamicSet's first sizes). */
export function createGlDynamicStores(
  owner: GlOwner, mem: GpuMemory, maxSize: number, recordBytes: number, transformBytes: number, orderBytes: number,
): GlDynamicStores {
  const gl = owner.gl;
  const tables: [GlTable, GlTable, GlTable] = [
    createGlTable(owner, mem, 'dynamic records', 'uint', recordBytes / 16, maxSize),
    createGlTable(owner, mem, 'dynamic transforms', 'float', transformBytes / 16, maxSize),
    createGlTable(owner, mem, 'dynamic draw order', 'word', orderBytes / 4, maxSize),
  ];
  const stores: GlDynamicStores = {
    gl, tables, uploads: 0,
    write(store, byteOffset, data, dataOffset, bytes) {
      stores.uploads += writeGlTable(gl, tables[store], byteOffset, data, dataOffset, bytes);
    },
    resize(store, bytes) {
      const t = tables[store];
      growGlTable(owner, mem, t, bytes / t.texelBytes, maxSize);
    },
    rebind() {},
  };
  return stores;
}

export { STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS };
