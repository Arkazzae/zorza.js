import { buildMesh, openPack, openPackStream, packLevel, type MeshDesc, type PackLevel, type TexturePixels } from '../../src/index.ts';
import { ridge } from '../../examples/terrain-check/ridge.ts';
import { fingerprint, readTree } from '../cluster-lod/inputs.ts';
import { cache, decodeRaw, verify, type Asset, type Manifest, type Mode } from './assets.ts';

type Read = (name: string, signal: AbortSignal) => Promise<Response>;
type Decode = (png: Uint8Array, size: number) => Promise<TexturePixels>;
export interface Transfer { file: string; bytes: number; ms: number }
const now = () => performance.now();

export async function fetchAsset(asset: Asset, source: string, signal: AbortSignal, read: Read, transfers: Transfer[]) {
  const start = now(), response = await read(asset.name, signal);
  if (!response.ok) throw Error(asset.name + ' HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  transfers.push({ file: asset.name, bytes: bytes.length, ms: now() - start });
  await verify(asset, bytes, source);
  signal.throwIfAborted();
  return bytes;
}

export async function optionalTree(manifest: Manifest, mesh: MeshDesc, read: Read, signal: AbortSignal) {
  const asset = manifest.hierarchy;
  if (!asset) return null;
  try {
    const bytes = await fetchAsset(asset, manifest.source, signal, read, []);
    return await readTree(mesh, bytes, { revision: '1', source: manifest.packed, files: { 'ridge.clusterlod': asset } });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error) return null;
    throw error;
  }
}

// The diagnostic stream keeps one wire copy so its SHA-256 can be checked against the manifest.
// Section inflation runs while bytes arrive. Transfer and decode times therefore overlap.
async function streamed(a: Asset, source: string, signal: AbortSignal, read: Read, transfers: Transfer[]) {
  const start = now(), response = await read(a.name, signal);
  if (!response.ok || !response.body) throw Error('Cannot stream ' + a.name);
  const bytes = new Uint8Array(a.bytes);
  let cursor = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      bytes.set(chunk, cursor);
      cursor += chunk.length;
      output.enqueue(chunk);
    },
    flush() { transfers.push({ file: a.name, bytes: cursor, ms: now() - start }); },
  }));
  const pack = await openPackStream(stream);
  await pack.done;
  await verify(a, bytes.subarray(0, cursor), source);
  return pack;
}

export function loader(m: Manifest, mode: Mode, read: Read, decode: Decode) {
  const geometry = cache<MeshDesc>(), levels = cache<PackLevel>();
  const records: { level: number; transfers: Transfer[]; cached: boolean; totalMs: number;
    geometryMs: number | null; imageMs: number; packedMs: number | null; geometryBytes: number; textureBytes: number }[] = [];
  const packed = mode === 'pack' || mode === 'stream';
  async function load(level: number, signal: AbortSignal) {
    const tier = m.tiers[level], transfers: Transfer[] = [], start = now();
    const key = packed ? tier.pack : tier.image;
    let geometryMs: number | null = null, packedMs: number | null = null, imageMs = 0;
    const content = await levels.load(key, signal, async () => {
      const file = (a: Asset) => fetchAsset(a, m.source, signal, read, transfers);
      let mesh: MeshDesc, png: Uint8Array;
      if (packed) {
        const bytes = mode === 'pack' ? await file(tier.pack) : null;
        const begin = now();
        const pack = bytes ? await openPack(bytes) : await streamed(tier.pack, m.source, signal, read, transfers);
        const level = await packLevel(pack, [{ model: 'ridge', position: [0, 0, 0] }]);
        const color = level.textures[0]?.bytes;
        if (!color || level.textures.length !== 1 || level.meshes.length !== 1 || level.statics.length !== 1) {
          throw Error('Unexpected packed terrain');
        }
        mesh = level.meshes[0];
        png = color;
        await verify(tier.image, png, m.source);
        packedMs = now() - begin;
      } else {
        const input = mode === 'raw' ? m.geometry : m.samples;
        [mesh, png] = await Promise.all([geometry.load(input, signal, async () => {
          const bytes = await file(input), begin = now();
          const mesh = mode === 'raw' ? decodeRaw(bytes) : buildMesh(ridge(bytes));
          geometryMs = now() - begin;
          if (await fingerprint(mesh) !== m.source) throw Error('Mismatched geometry');
          return mesh;
        }), file(tier.image)]);
      }
      if (packed && await fingerprint(mesh) !== m.packed) throw Error('Mismatched packed geometry');
      signal.throwIfAborted();
      const decodeStart = now(), image = await decode(png, tier.size);
      imageMs = now() - decodeStart;
      if (image.width !== tier.size || image.height !== tier.size || image.data.byteLength !== tier.size ** 2 * 4) {
        throw Error('Mismatched texture');
      }
      let textureBytes = 0;
      for (let n = tier.size; n >= 1; n = Math.floor(n / 2)) textureBytes += 4 * n * n;
      return {
        meshes: [mesh], textures: [{ usage: 'baseColor', name: 'moss', image }],
        materials: [{ name: 'shale', baseColorTexture: 0, roughnessFactor: 0.75, metallicFactor: 0 }],
        statics: [{ mesh: 0 }], textureKeys: [tier.image.sha256 + '/srgb'], textureBytes: [textureBytes],
      };
    });
    const mesh = content.meshes[0];
    records.push({ level, transfers, totalMs: now() - start, cached: !transfers.length, geometryMs, imageMs, packedMs,
      geometryBytes: mesh.vertices.length + mesh.indices.length, textureBytes: content.textureBytes[0] });
    return content;
  }
  return { load, records, levels, geometry };
}
