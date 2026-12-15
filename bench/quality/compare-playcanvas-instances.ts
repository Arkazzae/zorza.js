// Compare both PlayCanvas instancing variants within each backend using --look-parity captures.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from '../../tools/bench/png.ts';
import { LOOK_PARITY_FRAMES, LOOK_PARITY_TOLERANCE } from './look-parity.ts';
import { comparePictures, pictureStats } from './metrics.ts';
import { distanceOf, within } from './verdict.ts';

const directory = process.argv[2];
if (!directory || process.argv.length !== 3) {
  throw new Error('Usage: node bench/quality/compare-playcanvas-instances.ts <look-parity/shots/instances100k>');
}

let passed = true;
for (const backend of ['webgl', 'webgpu']) {
  for (const frame of LOOK_PARITY_FRAMES) {
    const read = (suffix: string) => decodePng(readFileSync(join(directory, `playcanvas-${backend}${suffix}-${frame}.png`)));
    const color = read(''), grouped = read('_instances_grouped');
    const difference = comparePictures(color, grouped);
    const distance = distanceOf(difference);
    const covered = [pictureStats(color).litFraction, pictureStats(grouped).litFraction];
    const pass = covered.every(fraction => fraction >= 0.002) && within(distance, LOOK_PARITY_TOLERANCE);
    if (!pass) passed = false;
    console.log(JSON.stringify({ backend, frame, ...distance, max: difference.max, covered, pass }));
  }
}
process.exitCode = passed ? 0 : 1;
