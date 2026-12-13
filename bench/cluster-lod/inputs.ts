// Optional data for a benchmark only. No engine loader or pack section depends on the pilot archive.
import type { MeshDesc } from '../../src/engine.ts';
import { decodeClusterLodArchive } from './archive.ts';
import { proveClusterLodFullCut } from './full-cut.ts';

export interface FileInfo { bytes: number; sha256: string }
export interface Manifest {
  revision: string;
  source: string;
  files: Record<string, FileInfo>;
}

export async function digest(...inputs: Uint8Array[]) {
  const b = new Uint8Array(inputs.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of inputs) { b.set(a, i); i += a.length; }
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', b));
  return [...bytes].map(v => v.toString(16).padStart(2, '0')).join('');
}

export function fingerprint(m: MeshDesc) {
  const box = new Float32Array([m.vertexCount, ...Array.from(m.aabbMin), ...Array.from(m.aabbMax),
    ...Array.from(m.uvMin), ...Array.from(m.uvMax)]);
  return digest(new Uint8Array(box.buffer), m.vertices, m.indices);
}

export async function readTree(source: MeshDesc, bytes: Uint8Array, manifest: Manifest) {
  if (source.indexFormat !== 'uint16') throw Error('Pilot range slots require 16-bit indices');
  if (source.layout !== 'static' || source.secondaryUv || source.attributes || source.morph || source.vertexColors
    || source.submeshes.length !== 1 || source.submeshes[0].firstIndex !== 0 || source.submeshes[0].baseVertex || source.submeshes[0].material !== 0) {
    throw Error('Pilot requires one static opaque primitive with primary UVs');
  }
  if (await fingerprint(source) !== manifest.source) throw Error('Stale hierarchy source');
  if (await digest(bytes) !== manifest.files['ridge.clusterlod'].sha256) throw Error('Corrupt hierarchy');
  const tree = decodeClusterLodArchive(bytes);
  if (tree.positions.length !== source.vertexCount * 3 || source.submeshes[0].indexCount !== tree.originalIndices.length
    || tree.material !== 0 || !proveClusterLodFullCut(tree)) throw Error('Hierarchy does not cover the packed mesh');
  const view = new DataView(source.indices.buffer, source.indices.byteOffset, source.indices.byteLength);
  for (let i = 0; i < tree.originalIndices.length; i++) {
    const v = view.getUint16(i * 2, true);
    if (v !== tree.originalIndices[i]) throw Error('Packed index order or tangent split changed');
  }
  return tree;
}
