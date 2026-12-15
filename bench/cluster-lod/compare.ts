// Compare the background boundary, including the first covered pixel of each occupied column.
// Use a held pose with an empty top row. A bright sky makes shadow-only changes independent of coverage.
import { readFileSync } from 'node:fs';
import { decodePng, type Rgb8 } from '../../tools/bench/png.ts';

function silhouette(image: Rgb8) {
  const { width, height, rgb } = image;
  const top = new Int32Array(width).fill(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const i = (width * y + x) * 3;
      if (Math.max(Math.abs(rgb[i] - rgb[0]), Math.abs(rgb[i + 1] - rgb[1]), Math.abs(rgb[i + 2] - rgb[2])) <= 3) continue;
      if (!y) throw Error('Sky must cover the top row');
      top[x] = y;
      break;
    }
  }
  if (top.every(y => y === height)) throw Error('Empty terrain');
  return top;
}

const [original, object, clusterLod, shared] = process.argv.slice(2).map(p => decodePng(readFileSync(p)));

function compare(a: Rgb8, b: Rgb8) {
  if (a.width !== b.width || a.height !== b.height) throw Error('Different output sizes');
  const top = silhouette(b), skyline = silhouette(a);
  let columns = 0, missing = 0, maxPx = 0, total = 0, maxChannel = 0;
  for (let x = 0; x < top.length; x++) {
    if ((top[x] === b.height) !== (skyline[x] === b.height)) missing++;
    else if (top[x] !== skyline[x]) {
      columns++;
      maxPx = Math.max(maxPx, Math.abs(top[x] - skyline[x]));
    }
  }
  for (let i = 0; i < a.rgb.length; i++) {
    const d = Math.abs(a.rgb[i] - b.rgb[i]);
    total += d;
    maxChannel = Math.max(maxChannel, d);
  }
  return { columns, missing, maxPx, meanChannel: total / a.rgb.length, maxChannel };
}

const difference = compare(clusterLod, shared);
if (difference.maxChannel > 0) throw Error('Compact and separate ranges differ on this pose');
console.log({ object: compare(original, object), clusterLod: compare(original, clusterLod), compactIdentical: true });
