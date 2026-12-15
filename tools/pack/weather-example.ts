import { writeFileSync } from 'node:fs';
import { PACK_VERSION } from '../../src/asset/pack-format.ts';
import { nodeCodecs } from './node-codecs.ts';
import { writePack } from '../../src/pack/writer.ts';

const width = 36, height = 12, depth = 26;
const bytes = new Uint8Array(width * height * depth);
for (let z = 0; z < depth; z++) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const u = (x + 0.5) * 2 / width - 1, v = (y + 0.5) * 2 / height - 1, w = (z + 0.5) * 2 / depth - 1;
  const noise = Math.sin(u * 7 - w * 4) * Math.cos(v * 7 + w * 9) * 0.25 + Math.sin(u * 11 + w * 13 + v * 3) * 0.1;
  const density = (1 - (u * u + w * w + v * v * 0.9)) * 0.7 + noise - 0.15;
  bytes[(z * height + y) * width + x] = Math.round(Math.max(0, Math.min(1, density)) * 255);
}
// The example generates its geometry at runtime. Its pack holds the named cloud grid on a model with no meshes.
const pack = writePack([{ name: 'cloud', kind: 'volume', bytes, compressible: true }], {
  format: 'zorza-pack', version: PACK_VERSION, generator: 'weather-map',
  models: [{ name: 'weather', source: 'cloud.r8', meshes: [], materials: [], skeleton: -1, clips: [],
    boundsMin: [0, 0, 0], boundsMax: [0, 0, 0] }],
  meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [],
  volumes: [{ name: 'cloud', model: 0, section: 0, width, height, depth }],
}, nodeCodecs);
writeFileSync(new URL('../../examples/weather-map/weather.zpack', import.meta.url), pack.bytes);
