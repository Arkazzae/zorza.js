// Benchmark-only streams. No additions to the engine's pack format.
import { buildMesh, type MeshDesc } from '../../src/index.ts';
import { ridge, side } from '../../examples/terrain-check/ridge.ts';
import { digest, type FileInfo } from '../cluster-lod/inputs.ts';

export type Mode = 'raw' | 'height' | 'pack' | 'stream';
export interface Asset extends FileInfo {
  name: string;
  source: string;
  format: string;
  backend?: 'webgpu';
}
export interface Manifest {
  source: string;
  packed: string;
  giFingerprint: string;
  geometry: Asset;
  samples: Asset;
  gi: Asset;
  hierarchy?: Asset;
  tiers: { size: number; image: Asset; pack: Asset }[];
}

const stride = 12; // xyz, normal xyz, UV, tangent xyzw
const flags = 15; // four required streams
const header = 24;
const magic = 0x31475254;

export function encodeRaw(src: ReturnType<typeof ridge>) {
  const count = src.positions.length / 3;
  const bytes = new Uint8Array(header + 4 * (count * stride + src.indices.length));
  const view = new DataView(bytes.buffer);
  [magic, flags, count, src.indices.length, stride, 4].forEach((v, i) => view.setUint32(i * 4, v, true));
  let i = header;
  for (const stream of [src.positions, src.normals, src.uvs, src.tangents]) {
    for (const value of stream) { view.setFloat32(i, value, true); i += 4; }
  }
  for (const index of src.indices) { view.setUint32(i, index, true); i += 4; }
  return bytes;
}

export function decodeRaw(bytes: Uint8Array): MeshDesc {
  if (bytes.length < header) throw Error('Truncated raw header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u = (at: number) => view.getUint32(at, true);
  if (u(0) !== magic || u(4) !== flags || u(16) !== stride || u(20) !== 4) throw Error('Unsupported raw attributes or format');
  const count = u(8), indexCount = u(12);
  if (count > 65535) throw Error('Fixture must not widen to 32-bit GPU indices');
  if (count !== (side + 2) * (side + 1) || indexCount !== 6 * side * side || bytes.length !== header + 4 * (stride * count + indexCount)) {
    throw Error('Wrong terrain dimensions or truncated payload');
  }
  let cursor = header;
  const floats = (lanes: number) => {
    const data = new Float32Array(count * lanes);
    for (let i = 0; i < data.length; i++, cursor += 4) data[i] = view.getFloat32(cursor, true);
    return data;
  };
  const positions = floats(3), normals = floats(3), uvs = floats(2), tangents = floats(4);
  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++, cursor += 4) {
    if ((indices[i] = u(cursor)) >= count) throw Error('Index outside terrain');
  }
  const mesh = buildMesh({ name: 'shale', positions, normals, uvs, tangents, indices });
  if (mesh.vertexCount !== count || mesh.indexFormat !== 'uint16') throw Error('Unexpected split in authored tangent data');
  return mesh;
}

export function inputsFor(assets: readonly Asset[], backend: 'webgpu' | 'webgl2') {
  return assets.filter(a => a.backend === undefined || a.backend === backend);
}

export async function verify(input: Asset, bytes: Uint8Array, source: string) {
  if (input.source !== source) throw Error('Stale source for ' + input.name);
  if (bytes.length !== input.bytes || await digest(bytes) !== input.sha256) throw Error('Damaged ' + input.name);
}

// Keep only completed, validated results. Cancellation and failure never poison a subsequent request.
export function cache<T>() {
  const ready = new Map<string, T>();
  let hits = 0;
  return {
    get hits() { return hits; },
    get size() { return ready.size; },
    async load(a: Asset, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
      signal.throwIfAborted();
      const key = [a.source, a.sha256, a.format].join('/');
      const known = ready.get(key);
      if (known !== undefined) { hits++; return known; }
      const result = await read();
      signal.throwIfAborted();
      ready.set(key, result);
      return result;
    },
  };
}
