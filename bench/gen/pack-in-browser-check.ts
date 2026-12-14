// What examples/pack-in-browser-check reads: three GLBs with PNG textures from the bench generators (a room baked with
// an impostor, the foliage quads, the door with a selected node), the inputs and options to pack them with, and the
// pack the CLI path makes of them (buildPack with Node's zlib, as tools/pack.ts runs it). The page packs the same GLBs
// with zorzajs/pack and no codecs, and compares the two packs' content.
//
//   node tools/build.ts && node bench/gen/pack-in-browser-check.ts dist/examples/pack-in-browser-check
//
// writes room.glb, foliage.glb, door.glb, inputs.json and expected.bin there (the build prunes dist/, so write them
// after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPack, type BuildOptions, type PackInput } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { foliageGlb } from './compressed-pack.ts';
import { doorGlb } from './platformer-door.ts';
import { roomGlb } from './rooms-check.ts';

/** What the page packs: each input without its bytes (the page fetches `file`), the options, and the CLI's warnings. */
export interface PackCheckInputs {
  readonly inputs: readonly Omit<PackInput, 'bytes'>[];
  readonly options: Omit<BuildOptions, 'codecs'>;
  readonly warnings: readonly string[];
}

/**
 * The inputs: `compress` decodes every PNG texture with the inflate codec, the impostor reads the room's PNG base
 * colour and writes two PNG atlases with the deflate codec, and every section is compressed with it.
 */
export function packCheckFiles(): { glbs: Record<string, Uint8Array>; inputs: PackCheckInputs; expected: Uint8Array } {
  const glbs: Record<string, Uint8Array> = { 'room.glb': roomGlb(1), 'foliage.glb': foliageGlb(), 'door.glb': doorGlb() };
  const described: Omit<PackInput, 'bytes'>[] = [
    { file: 'room.glb', impostor: { grid: 4, tile: 32 } },
    { file: 'foliage.glb' },
    { file: 'door.glb', nodes: ['DoorHinge'] },
  ];
  const options: Omit<BuildOptions, 'codecs'> = { compress: ['bc'] };
  const cli = buildPack(described.map((d) => ({ ...d, bytes: glbs[d.file] })), { ...options, codecs: nodeCodecs });
  return { glbs, inputs: { inputs: described, options, warnings: cli.warnings }, expected: cli.bytes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/pack-in-browser-check.ts <dir>');
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true });
  const { glbs, inputs, expected } = packCheckFiles();
  for (const [file, bytes] of Object.entries(glbs)) writeFileSync(join(dir, file), bytes);
  writeFileSync(join(dir, 'inputs.json'), `${JSON.stringify(inputs, null, 2)}\n`);
  writeFileSync(join(dir, 'expected.bin'), expected);
  console.log(`wrote ${Object.keys(glbs).join(', ')}, inputs.json and expected.bin (${expected.length} B) into ${dir}`);
}
