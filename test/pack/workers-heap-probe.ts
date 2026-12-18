// Run by workers.test.ts as `node --expose-gc test/pack/workers-heap-probe.ts`: a pool on a real MessageChannel whose
// builder, in this thread, sends batches one a message until they reach the build's memory bound, then a prepared
// message. When the pool asks for the first batch's blocks it holds every batch, and the heap is measured there, after
// full collections. Then the builder sends one batch more than the bound allows, and a batch too small to be one.
// Prints JSON: per case the batches, what the pool counted, what the heap grew by, and the refusals.

import { MessageChannel } from 'node:worker_threads';
import { BATCH_OVERHEAD_BYTES, bandBlockBytes, PACK_PROTOCOL, shapeWords, type BandShape } from '../../src/pack/protocol.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';

const gc = (globalThis as unknown as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');

/** The bytes a build may hold: one input with this budget. */
const LIMIT = 48 * 2 ** 20;

/**
 * What the heap holds after full collections: its objects and the bytes of its ArrayBuffers. A collection can leave
 * garbage that the next one frees (about 250 kB once, which made the base too high), so it collects until two
 * readings agree, at most 20 times.
 */
function used(): number {
  const read = (): number => {
    gc!();
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  let last = read();
  for (let i = 0; i < 20; i++) {
    const now = read();
    if (now === last) break;
    last = now;
  }
  return last;
}

/** What the pool counts for a batch of `bands`. */
function cost(bands: readonly BandShape[]): number {
  let n = BATCH_OVERHEAD_BYTES;
  for (const { format, width, height } of bands) n += width * height * 4 + 16 + bandBlockBytes(format, width, height);
  return n;
}

interface Run { readonly grew: number | null; readonly refused: string | null; readonly reported: readonly string[] }

/**
 * A build on a pool whose builder sends `count` batches of `bands`, one a message, then a prepared message. The heap's
 * growth is measured when the builder gets its first encode request; a build refused before then measures nothing.
 */
async function run(bands: readonly BandShape[], count: number): Promise<Run> {
  const { port1, port2 } = new MessageChannel(), reported: string[] = [];
  let grew: number | null = null, base = 0;
  const asked = new Promise<void>((resolve) => {
    port2.on('message', (m: { type: string; id: number }) => {
      if (m.type === 'build') {
        for (let i = 0; i < count; i++) {
          const shapes = shapeWords(bands), rgba = new Uint8Array(bands.reduce((n, b) => n + b.width * b.height * 4, 0));
          port2.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'batches', id: m.id, batches: [{ shapes, rgba }] }, [shapes.buffer, rgba.buffer]);
        }
        port2.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'prepared', id: m.id });
      } else if (m.type === 'encode') {
        grew = used() - base;
        resolve();
      } else if (m.type === 'close') {
        resolve();
      }
    });
  });
  base = used();
  const packer = createPackWorkers([port1 as unknown as PackWorkerPort], { timeoutMs: 600_000, onWorkerError: (_i, e) => reported.push(e.message) });
  let refused: string | null = null;
  const build = packer.build([{ file: 'm.glb', bytes: new Uint8Array(8) }], { budget: { bytes: LIMIT } }).catch((e: Error) => { refused = e.message; });
  await asked;
  packer.dispose();
  await build;
  port1.close();
  port2.close();
  return { grew, refused, reported };
}

const out: Record<string, unknown>[] = [];
for (const [name, bands] of [
  // The least the pool counts for a batch it holds: one band of MIN_BATCH_TEXELS texels in the format of the fewest
  // block bytes (ASTC 12 × 12: 576 bytes of blocks), so its record and buffers weigh the most against its count.
  ['one ASTC 12 × 12 band of 64 × 64', [{ format: 'astc-12x12-unorm', width: 64, height: 64, channels: 'rgba' }]],
  // The most bands a batch can have: 4,096 of 1 × 1, each 16 bytes of shape.
  ['4,096 BC7 bands of 1 × 1', Array.from({ length: 4096 }, () => ({ format: 'bc7-rgba-unorm', width: 1, height: 1, channels: 'rgba' }))],
] as [string, BandShape[]][]) {
  const each = cost(bands), fit = Math.floor(LIMIT / each);
  // Once first, so the code it runs is compiled before the heap is measured.
  await run(bands, 8);
  const held = await run(bands, fit);
  const past = await run(bands, fit + 1);
  // The batches' own buffers: what the heap holds at the least.
  const buffers = fit * bands.reduce((n, b) => n + b.width * b.height * 4 + 16, 0);
  out.push({ name, limit: LIMIT, batches: fit, counted: fit * each, buffers, grew: held.grew, heldRefused: held.refused, pastRefused: past.refused, pastReported: past.reported });
}
// A batch of one 1 × 1 band: fewer texels than a batch holds, refused at the first message.
const tiny = await run([{ format: 'bc7-rgba-unorm', width: 1, height: 1, channels: 'rgba' }], 1000);
out.push({ name: 'one BC7 band of 1 × 1', refused: tiny.refused, reported: tiny.reported, grew: tiny.grew });
console.log(JSON.stringify(out));
