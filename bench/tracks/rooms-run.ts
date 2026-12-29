// The rooms and terrain experiment (examples/rooms-experiment) from the command line:
//   node bench/tracks/rooms-run.ts                  the CPU table: kept, lost against the rasterised truth, microseconds
//   node bench/tracks/rooms-run.ts build <folder>   the page bench/tracks/rooms.html and what it imports

import { resolve } from 'node:path';
import { measure } from './rooms-measure.ts';
import { build } from '../../tools/build.ts';

const [command, folder] = process.argv.slice(2);
if (command === 'build') {
  const root = resolve(import.meta.dirname, '../..');
  await build({ root, outDir: resolve(folder ?? '.shots/rooms'), dirs: ['src', 'shaders', 'examples', 'bench'] });
} else {
  for (const [name, chunk] of [['interior', 16], ['interior', 6], ['mountains', 16], ['mountains', 64]] as const) {
    console.log(JSON.stringify(measure(name, chunk, 4, 480), (_k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
  }
}
