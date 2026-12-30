// The vertex buffer can start at a multiple of 65,536 vertices on WebGPU. The two morph functions
// restore that offset before indexing the shared delta buffer. Pin the exact change separately so
// the historical module hashes still cover every other byte.
import assert from 'node:assert/strict';

const ADDRESS = `  let vertex = vi + ((f.inst.flags & 65534u) << 15u);
  let at = h.y + vertex * h.w;`;

export function undoMorphWindow(text: string, name: string): string {
  const count = Number(text.includes('fn morphPosition(')) + Number(text.includes('fn morphVertex('));
  const parts = text.split(ADDRESS);
  assert.equal(parts.length - 1, count, name);
  return parts.join('  let at = h.y + vi * h.w;');
}
