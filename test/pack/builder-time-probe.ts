// Measures how long an honest pack worker holds a build request (servePack on a MessageChannel in this thread, from
// the build request to its prepared message) for inputs that a budget near a given size admits, and what buildPack
// charges them. Run alone, pinned to one core:
//   taskset -c 3 node test/pack/builder-time-probe.ts <workload> <count> [--budget <bytes>] [--least] [--whole]
// --least finds the least budget.bytes preparePack takes (a binary search: small counts only); --whole also times
// buildPack on this thread. Prints one JSON line.
import { deflateSync, crc32 } from 'node:zlib';
import { MessageChannel } from 'node:worker_threads';
import { packCheckFiles } from '../../bench/gen/pack-in-browser-check.ts';
import { buildPack, preparePack, type PackInput } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { PACK_PROTOCOL } from '../../src/pack/protocol.ts';
import { servePack, type PackWorkerScope } from '../../src/pack/worker.ts';
import { GltfBuilder, mulberry32 } from './fixtures.ts';

function chunk(name: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An RGBA8 PNG of `side` × `side` texels of noise (filter 0, deflate level 1): bytes close to its texels. */
function noisePng(side: number, seed: number): Uint8Array {
  const rand = mulberry32(seed), row = side * 4 + 1, raw = new Uint8Array(row * side);
  for (let y = 0; y < side; y++) for (let x = 1; x < row; x++) raw[y * row + x] = (rand() * 256) | 0;
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, side);
  dv.setUint32(4, side);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A GLB of `count` quads, each with a material whose base colour is its own noise PNG of `side` × `side`. */
function texturedGlb(count: number, side: number): Uint8Array {
  const g = new GltfBuilder();
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  const primitives = [];
  for (let i = 0; i < count; i++) {
    const material = g.material({ name: `m${i}`, pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(noisePng(side, i + 1), 'image/png', `t${i}`)) } } });
    primitives.push({ attributes, material });
  }
  g.scene([g.node({ name: 'n', mesh: g.mesh({ name: 'm', primitives }) })]);
  return g.glb();
}

const [workload, countText, ...rest] = process.argv.slice(2);
const count = Number(countText), flag = (name: string): boolean => rest.includes(name);
const budgetAt = rest.indexOf('--budget'), budget = budgetAt >= 0 ? Number(rest[budgetAt + 1]) : undefined;
const stepsAt = rest.indexOf('--steps'), steps = stepsAt >= 0 ? Number(rest[stepsAt + 1]) : undefined;

let inputs: PackInput[], compress: ('bc' | 'astc' | 'etc2')[];
switch (workload) {
  // count textures of 2048 × 2048, one block format each, or all three families.
  case 'big-bc': inputs = [{ file: 'w.glb', bytes: texturedGlb(count, 2048) }]; compress = ['bc']; break;
  case 'big-all': inputs = [{ file: 'w.glb', bytes: texturedGlb(count, 2048) }]; compress = ['bc', 'astc', 'etc2']; break;
  // count textures of 64 × 64: the cost of each texture beside its texels.
  case 'small-bc': inputs = [{ file: 'w.glb', bytes: texturedGlb(count, 64) }]; compress = ['bc']; break;
  case 'tiny-bc': inputs = [{ file: 'w.glb', bytes: texturedGlb(count, 8) }]; compress = ['bc']; break;
  case 'small-all': inputs = [{ file: 'w.glb', bytes: texturedGlb(count, 64) }]; compress = ['bc', 'astc', 'etc2']; break;
  // An impostor of count × count directions of 256-texel tiles of the check room, with BC variants of its atlases.
  case 'impostor': inputs = [{ file: 'room.glb', bytes: packCheckFiles().glbs['room.glb'], impostor: { grid: count, tile: 256 } }]; compress = ['bc']; break;
  case 'impostor512': inputs = [{ file: 'room.glb', bytes: packCheckFiles().glbs['room.glb'], impostor: { grid: count, tile: 512 } }]; compress = ['bc']; break;
  default: throw new Error(`no workload ${workload}`);
}
const inputBytes = inputs.reduce((n, i) => n + i.bytes.byteLength, 0);

let least: number | null = null;
if (flag('--least')) {
  const fits = (bytes: number): boolean => {
    try { preparePack(inputs, { compress, budget: { bytes, steps: 2 ** 40 } }); } catch (e) { if (e instanceof GlbError) return false; throw e; }
    return true;
  };
  let lo = 0, hi = 2 ** 34;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) hi = mid;
    else lo = mid + 1;
  }
  least = lo;
}

const options = { compress, ...(budget === undefined ? {} : { budget: { bytes: budget, ...(steps === undefined ? {} : { steps }) } }) };
const { port1, port2 } = new MessageChannel();
servePack(port2 as unknown as PackWorkerScope);
let messages = 0, batchBytes = 0;
const started = performance.now();
const outcome = await new Promise<string>((resolve) => {
  port1.on('message', (m: { type: string; batches?: { rgba: Uint8Array }[]; message?: string }) => {
    if (m.type === 'batches') {
      messages++;
      for (const b of m.batches!) batchBytes += b.rgba.byteLength;
    } else resolve(m.type === 'prepared' ? 'prepared' : `${m.type}: ${m.message}`);
  });
  port1.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'build', id: 1, inputs, options, bandTexels: 65_536 });
});
const builderMs = performance.now() - started;
port1.close();
port2.close();

let wholeMs: number | null = null;
if (flag('--whole') && outcome === 'prepared') {
  const t0 = performance.now();
  buildPack(inputs, options);
  wholeMs = performance.now() - t0;
}
console.log(JSON.stringify({ workload, count, inputBytes, budget: budget ?? null, least, outcome, builderMs: Math.round(builderMs), messages, batchBytes, wholeMs: wholeMs === null ? null : Math.round(wholeMs), rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20) }));
