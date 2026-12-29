// Browser check of zorzajs/fetch-pack: 32 packs arrive together, first read by fetchPackStream on the page's thread and
// then by fetchPack in its worker. Every section must be the same bytes both ways, and the worker must be used without
// a warning. The page reports the longest time its thread went without running a task in each; that is evidence, not a
// pass or fail, since it depends on the machine. With ?refuse=1 the page's CSP forbids workers: fetchPack must then
// warn once and read on the calling thread.
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/fetch-pack-check/index.html
//   node tools/shot.ts --page examples/fetch-pack-check/index.html --url-params "refuse=1"
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero. The page needs no GPU.

import { fetchPack } from '../../src/asset/fetch-pack.ts';
import { fetchPackStream, openPack, type Pack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { deflateRaw } from '../../src/pack/deflate.ts';
import { writePack } from '../../src/pack/writer.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: harness });

const PACKS = 32;
const MESHES = 200;

/** A .glb of one flat grid of 24 × 24 quads: positions and indices only. */
function gridGlb(): Uint8Array {
  const side = 25, positions = new Float32Array(side * side * 3), indices = new Uint16Array(24 * 24 * 6);
  for (let v = 0; v < side * side; v++) positions.set([(v % side) / 24, 0, Math.floor(v / side) / 24], v * 3);
  for (let y = 0, at = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++, at += 6) {
      const a = y * side + x;
      indices.set([a, a + side, a + 1, a + 1, a + side, a + side + 1], at);
    }
  }
  const length = positions.byteLength + indices.byteLength;
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: side * side, type: 'VEC3', min: [0, 0, 0], max: [1, 0, 1] },
      { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }, { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength }],
    buffers: [{ byteLength: length }],
  }));
  const jsonLength = Math.ceil(json.length / 4) * 4, total = 12 + 8 + jsonLength + 8 + length;
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  [0x46546c67, 2, total, jsonLength, 0x4e4f534a].forEach((word, i) => view.setUint32(i * 4, word, true));
  out.fill(32, 20, 20 + jsonLength);
  out.set(json, 20);
  view.setUint32(20 + jsonLength, length, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  out.set(new Uint8Array(positions.buffer), 28 + jsonLength);
  out.set(new Uint8Array(indices.buffer), 28 + jsonLength + positions.byteLength);
  return out;
}

/** One pack of MESHES models, each a grid of 625 vertices with noise in its bytes, so that inflating it takes work. */
async function levelPack(): Promise<Uint8Array> {
  const one = buildPack([{ file: 'static.glb', bytes: gridGlb() }]);
  const pack = await openPack(one.bytes);
  const raw = await Promise.all(one.toc.sections.map((_, i) => pack.section(i)));
  const inputs: Parameters<typeof writePack>[0] = [], models = [], meshes = [];
  let seed = 1;
  for (let k = 0; k < MESHES; k++) {
    const name = `static-${k}`, at = inputs.length;
    one.toc.sections.forEach((s, i) => {
      const bytes = raw[i].slice();
      // Every fourth byte: the low bytes of the quantised values, about as compressible as a real level's.
      if (s.kind === 'vertices') for (let b = 0; b < bytes.length; b += 4) bytes[b] = (seed = (Math.imul(seed, 48271) >>> 0) % 2147483647) & 255;
      inputs.push({ name: `${name}/${i}`, kind: s.kind, bytes, compressible: true });
    });
    const mesh = structuredClone(one.toc.meshes[0]);
    mesh.name = name;
    mesh.vertices += at;
    mesh.indices += at;
    meshes.push(mesh);
    models.push({ ...structuredClone(one.toc.models[0]), name, meshes: [k] });
  }
  return writePack(inputs, { ...one.toc, models, meshes }, { deflateRaw }).bytes;
}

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
  const refuse = new URLSearchParams(location.search).has('refuse');
  const bytes = await levelPack();
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
  const warnings: string[] = [];
  console.warn = (...parts: unknown[]): void => void warnings.push(parts.join(' '));
  if (refuse) {
    const meta = document.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = "worker-src 'none'";
    document.head.append(meta);
  }
  const direct = await measured(() => load(url, (u) => fetchPackStream(u)));
  const worker = await measured(() => load(url, (u) => fetchPack(u)));
  const failures: string[] = [];
  const same = direct.value.length === worker.value.length
    && direct.value.every((a, i) => a.length === worker.value[i].length && a.every((v, b) => v === worker.value[i][b]));
  if (direct.value.length !== MESHES * 2) failures.push(`${direct.value.length} sections, expected ${MESHES * 2}`);
  if (!same) failures.push('the sections read by the worker differ from those read on the page');
  if (refuse && (warnings.length !== 1 || !warnings[0].includes('could not start its worker'))) failures.push(`expected one warning, got ${JSON.stringify(warnings)}`);
  if (!refuse && warnings.length > 0) failures.push(`unexpected warnings: ${warnings.join(' | ')}`);
  const round = (r: typeof direct): object => ({ longestStallMs: +r.stallMs.toFixed(1), longestFrameMs: +r.frameMs.toFixed(1), totalMs: Math.round(r.totalMs) });
  harness.stats = { packs: PACKS, packBytes: bytes.length, sections: MESHES * 2, refused: refuse, fetchPackStream: round(direct), fetchPack: round(worker), passed: failures.length === 0 ? 1 : 0, failed: failures.length };
  harness.error = failures.length > 0 ? failures.join('\n') : null;
  harness.ready = true;
  document.getElementById('out')!.textContent = JSON.stringify(harness.stats, null, 2) + (failures.length > 0 ? `\n${failures.join('\n')}` : '\nok');
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
  document.getElementById('out')!.textContent = harness.error;
});
