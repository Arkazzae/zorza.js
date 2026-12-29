// Browser check of zorzajs/fetch-pack: 32 loads of a pack arrive together, first read by fetchPackStream on the page's
// thread and then by fetchPack in its worker. Every section must be the same bytes both ways. With an origin the worker
// must be used without a warning; in the default opaque frame, which refuses a module worker, fetchPack must warn once
// and read on the calling thread. The page reports the longest time its thread went without running a task in each; that
// is evidence, not a pass or fail, since it depends on the machine.
// Run with
//   node tools/build.ts && node bench/gen/fetch-pack-check.ts dist/examples/fetch-pack-check
//   node tools/shot.ts --page examples/fetch-pack-check/index.html --mode origin
//   node tools/shot.ts --page examples/fetch-pack-check/index.html
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero. The page needs no GPU.

import { fetchPack } from '../../src/asset/fetch-pack.ts';
import { fetchPackStream, type Pack } from '../../src/asset/pack-reader.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: harness });

const PACKS = 32;
/** bench/gen/fetch-pack-check.ts writes 200 models of two sections each. */
const SECTIONS = 400;

/** The longest time the page's thread went without running a task while `work` ran, and the longest frame. */
async function measured<T>(work: () => Promise<T>): Promise<{ value: T; stallMs: number; frameMs: number; totalMs: number }> {
  const start = performance.now();
  let last = start, frameAt = start, stallMs = 0, frameMs = 0, running = true;
  const channel = new MessageChannel();
  channel.port1.onmessage = (): void => {
    const now = performance.now();
    stallMs = Math.max(stallMs, now - last);
    last = now;
    if (running) channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  const frame = (): void => {
    const now = performance.now();
    frameMs = Math.max(frameMs, now - frameAt);
    frameAt = now;
    harness.frame++;
    if (running) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  try {
    const value = await work();
    // The stretch that ended the work is seen by the next task and frame.
    await new Promise((resume) => requestAnimationFrame(() => setTimeout(resume)));
    return { value, stallMs, frameMs, totalMs: performance.now() - start };
  } finally {
    running = false;
    channel.port1.close();
  }
}

/** Loads PACKS packs together and hands back the sections of the first; the others are released as they finish. */
async function load(url: string, read: (url: string) => Promise<Pack>): Promise<Uint8Array[]> {
  let first: Uint8Array[] = [];
  await Promise.all(Array.from({ length: PACKS }, async (_, k) => {
    const pack = await read(url);
    await pack.done;
    if (k === 0) first = await Promise.all(pack.toc.sections.map((_, i) => pack.section(i)));
    pack.release();
  }));
  return first;
}

async function main(): Promise<void> {
  const refused = self.origin === 'null';
  const url = 'level.bin';
  const head = await fetch(url);
  if (!head.ok) throw new Error(`${url}: HTTP ${head.status} (write it with node bench/gen/fetch-pack-check.ts dist/examples/fetch-pack-check)`);
  const size = (await head.arrayBuffer()).byteLength;
  const warnings: string[] = [];
  console.warn = (...parts: unknown[]): void => void warnings.push(parts.join(' '));
  // One unmeasured load first, so the path measured first does not pay for compiling what both share.
  await load(url, (u) => fetchPackStream(u));
  const direct = await measured(() => load(url, (u) => fetchPackStream(u)));
  const worker = await measured(() => load(url, (u) => fetchPack(u)));
  const failures: string[] = [];
  const same = direct.value.length === worker.value.length
    && direct.value.every((a, i) => a.length === worker.value[i].length && a.every((v, b) => v === worker.value[i][b]));
  if (direct.value.length !== SECTIONS) failures.push(`${direct.value.length} sections, expected ${SECTIONS}`);
  if (!same) failures.push('the sections read by the worker differ from those read on the page');
  if (refused && (warnings.length !== 1 || !warnings[0].includes('could not start its worker'))) failures.push(`expected one warning, got ${JSON.stringify(warnings)}`);
  if (!refused && warnings.length > 0) failures.push(`unexpected warnings: ${warnings.join(' | ')}`);
  const round = (r: typeof direct): object => ({ longestStallMs: +r.stallMs.toFixed(1), longestFrameMs: +r.frameMs.toFixed(1), totalMs: Math.round(r.totalMs) });
  harness.stats = { packs: PACKS, packBytes: size, sections: SECTIONS, refused, fetchPackStream: round(direct), fetchPack: round(worker), passed: failures.length === 0 ? 1 : 0, failed: failures.length };
  harness.error = failures.length > 0 ? failures.join('\n') : null;
  harness.ready = true;
  document.getElementById('out')!.textContent = JSON.stringify(harness.stats, null, 2) + (failures.length > 0 ? `\n${failures.join('\n')}` : '\nok');
}

// The harness waits for frames to advance.
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };

main().then(tick, (e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
  document.getElementById('out')!.textContent = harness.error;
  tick();
});
