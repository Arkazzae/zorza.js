import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PACK_VERSION } from '../../src/asset/pack-format.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { prepareVolumeSection } from '../../tools/pack/volume-sidecar.ts';
import { writePack } from '../../tools/pack/writer.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export async function makeVolumeAssets(outDir: string) {
  const size = 128, columns = 16, width = size * columns, height = size * (size / columns);
  const bytes = new Uint8Array(size ** 3), gray = new Uint8Array(bytes.length);
  for (let z = 0; z < size; z++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) * 2 / size - 1, v = (y + 0.5) * 2 / size - 1, w = (z + 0.5) * 2 / size - 1;
    const density = Math.max(0, 1 - u * u - 1.8 * v * v - w * w) * (0.66 + 0.29 * Math.sin(u * 18 + v * 13 + w * 4));
    const value = Math.round(density * 255);
    bytes[(z * size + y) * size + x] = value;
    gray[(Math.floor(z / columns) * size + y) * width + (z % columns) * size + x] = value;
  }
  const { section, predictor } = prepareVolumeSection({ name: 'mist', file: 'mist.r8', width: size, height: size, depth: size, bytes }, nodeCodecs);
  const pack = writePack([section], {
    format: 'zorza-pack', version: PACK_VERSION, generator: 'volume-cold-load',
    models: [{ name: 'mist', source: 'mist.r8', meshes: [], materials: [], skeleton: -1, clips: [], boundsMin: [0, 0, 0], boundsMax: [0, 0, 0] }],
    meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [],
    volumes: [{ name: 'mist', model: 0, section: 0, width: size, height: size, depth: size, ...(predictor === undefined ? {} : { predictor }) }],
  }, nodeCodecs);
  const image = { width, height, gray };
  const candidates = (['none', 'up', 'adaptive'] as const).map(filter => ({ filter, bytes: encodePng(image, filter, 9) }));
  candidates.sort((a, b) => a.bytes.length - b.bytes.length);
  const selected = candidates[0];
  await Promise.all([writeFile(join(outDir, 'mist.zpack'), pack.bytes), writeFile(join(outDir, 'mist.png'), selected.bytes)]);
  return { hash: createHash('sha256').update(bytes).digest('hex'), pngFilter: selected.filter,
    pngCandidates: candidates.map(candidate => ({ filter: candidate.filter, bytes: candidate.bytes.length })),
    packCodec: pack.sections[0].codec, predictor, payloadBytes: { pack: pack.bytes.length, png: selected.bytes.length } };

}
