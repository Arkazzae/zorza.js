// Run by workers.test.ts as `node --expose-gc test/pack/workers-drain-probe.ts <variant>`, one variant a fresh
// process: a pool on a real MessageChannel to a pack worker (pack-worker-node.ts, 'build-flood') that answers its build
// request with a malformed reply, so the pool fails it, and then posts FLOOD_MESSAGES batches messages. 'pool' leaves
// the failed port to the pool alone (no onWorkerError); 'closed' closes the port in onWorkerError. The process's rss is
// read before the pool is made, every 10 ms while the worker posts, and three seconds after it has posted its last.
// Prints one JSON line: the rss before, its peak, at the end, and at the end after full collections, in bytes.

import { MessageChannel, Worker } from 'node:worker_threads';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';
import { FLOOD_BYTES, FLOOD_MESSAGES } from './workers-flood.ts';
import { textureGlb } from './texture-glb.ts';

const gc = (globalThis as unknown as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');
const variant = process.argv[2];
if (variant !== 'pool' && variant !== 'closed') throw new Error('variant: pool or closed');

const { port1, port2 } = new MessageChannel();
const worker = new Worker(new URL('./pack-worker-node.ts', import.meta.url), { workerData: { port: port2, mode: 'build-flood' }, transferList: [port2] });
await new Promise((resolve) => worker.once('message', resolve));
const input = [{ file: 'm.glb', bytes: textureGlb() }];
gc();
gc();
const before = process.memoryUsage.rss();
let peak = before;
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 10);
const reported: string[] = [];
const packer = createPackWorkers([port1 as unknown as PackWorkerPort], {
  timeoutMs: 600_000,
  ...(variant === 'closed' ? { onWorkerError: () => port1.close() } : {}),
});
const flooded = new Promise((resolve) => worker.once('message', resolve));
const refused = packer.build(input, { compress: ['bc'] }).then(() => 'built', (e: Error) => e.message);
reported.push(await refused);
await flooded;
// Three seconds for the calling thread to take what the worker posted, as a pool that drains would.
await new Promise((resolve) => setTimeout(resolve, 3000));
peak = Math.max(peak, process.memoryUsage.rss());
const end = process.memoryUsage.rss();
gc();
gc();
const collected = process.memoryUsage.rss();
clearInterval(sampler);
console.log(JSON.stringify({ variant, messages: FLOOD_MESSAGES, bytesEach: FLOOD_BYTES, before, peak, end, collected, refused: reported[0] }));
packer.dispose();
port1.close();
await worker.terminate();
