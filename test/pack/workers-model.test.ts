// Randomised model test of the pack worker pool: real servePack behind same-thread links, random delivery order across
// links, injected `other` on build and encode requests, port close and error events, duplicated replies, builds asked
// for at random times, and dispose. Fixed seeds. Invariants: every build settles exactly once and none is left waiting
// when nothing is on the way; a resolved pack equals buildPack's bytes; onWorkerError at most once a port; nothing but
// one 'close' is posted to a port after the pool let it go; nothing but 'close' after dispose; no exception escapes a
// listener; refusals are PackError or GlbError.
//   SEEDS=300 node --test test/pack/workers-model.test.ts   (60 seeds by default)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError } from '../../src/asset/pack-format.ts';
import { buildPack, type PackInput, type PackResult } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { PACK_PROTOCOL } from '../../src/pack/protocol.ts';
import { createPackWorkers, type PackWorkersBuildOptions } from '../../src/pack/workers.ts';
import { packCheckFiles } from '../../bench/gen/pack-in-browser-check.ts';
import { textureGlb } from './texture-glb.ts';
import { links, rng, type Link } from './same-thread-links.ts';

const GLB = textureGlb();
const POISON = 'poison.glb';
const check = packCheckFiles().glbs;
const SETS: [PackInput[], PackWorkersBuildOptions][] = [
  [[{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }],
  [[{ file: 'm.glb', bytes: GLB }], { compress: ['etc2'] }],
  [[{ file: 'door.glb', bytes: check['door.glb'], nodes: ['DoorHinge'] }, { file: 'm.glb', bytes: GLB }], { compress: ['bc'] }],
  // A refusal of the build itself: a model name used twice.
  [[{ file: 'm.glb', bytes: GLB }, { file: 'm.glb', bytes: GLB }], { compress: ['bc'] }],
  // A build every builder answers with an error of no refusal (POISON): a fault of the build, never of a port.
  [[{ file: POISON, bytes: GLB }], { compress: ['bc'] }],
];
const REFERENCE: (PackResult | Error)[] = SETS.map(([inputs, options]) => {
  try { return buildPack(inputs, options); } catch (e) { return e as Error; }
});

const ALLOWED = [
  /^pack workers are disposed$/, /^no pack worker is left$/, /^pack workers lost the worker that held the build: /,
  /^two pack workers failed on this build, the last with: injected other$/,
  /^pack worker \d+ stopped this build with an error that is no refusal, and (no other pack worker is left to try it|its inputs were moved to that worker, so no other can try it): injected other$/,
  /^pack worker \d+ failed: injected other$/,
];

const tally = new Map<string, number>();
const count = (k: string): void => { tally.set(k, (tally.get(k) ?? 0) + 1); };

async function run(seed: number): Promise<string[]> {
  const r = rng(seed), violations: string[] = [];
  const n = 1 + Math.floor(r() * 4);
  const all = links(n);
  const reports = new Map<number, number>();
  /** Ports that were made to answer with an error of no refusal on anything but a poison build: those may be reported for it. */
  const faulty = new Set<number>();
  const bandTexels = [1, 4096, undefined][Math.floor(r() * 3)];
  const pOtherBuild = r() * 0.4, pOtherEncode = r() * 0.2;
  for (const l of all) {
    l.intercept = (link: Link, m) => {
      if (m.type === 'build' && (m.inputs as { file: string }[])[0]?.file === POISON) return 'other';
      if ((m.type === 'build' && r() < pOtherBuild) || (m.type === 'encode' && r() < pOtherEncode)) {
        faulty.add(link.index);
        return 'other';
      }
      return 'deliver';
    };
    // A builder that fails late, after it has sent its batches: its 'prepared' becomes an error of kind other.
    l.interceptOut = (link: Link, m) => {
      if (m.type !== 'prepared' || r() >= pOtherBuild) return m;
      faulty.add(link.index);
      return { zorzaPack: PACK_PROTOCOL, type: 'error', id: m.id, kind: 'other', message: 'injected other' };
    };
  }
  const packer = createPackWorkers(all.map((l) => l.port), {
    bandTexels,
    onWorkerError: (index, error) => {
      reports.set(index, (reports.get(index) ?? 0) + 1);
      // A port is never reported for a build that another builder refuses too: only for an error of its own.
      if (error.message.endsWith(': injected other') && !faulty.has(index)) violations.push(`port ${index} reported for a poison build: ${error.message}`);
    },
  });
  let disposed = false, postedAtDispose: number[] = [];
  const builds: { set: number; settled: number; outcome?: PackResult | Error }[] = [];
  const ask = (): void => {
    const set = Math.floor(r() * SETS.length), [inputs, options] = SETS[set];
    const transferInputs = r() < 0.3;
    const given = transferInputs ? inputs.map((i) => ({ ...i, bytes: i.bytes.slice() })) : inputs;
    const entry: (typeof builds)[number] = { set, settled: 0 };
    builds.push(entry);
    packer.build(given, { ...options, transferInputs }).then(
      (v) => { entry.settled++; entry.outcome = v; },
      (e: Error) => { entry.settled++; entry.outcome = e; },
    );
  };
  const guard = (what: string, f: () => void): void => {
    try { f(); } catch (e) { violations.push(`${what} threw ${String(e)}`); }
  };
  const first = 1 + Math.floor(r() * 3);
  for (let i = 0; i < first; i++) ask();
  for (let step = 0; step < 4000; step++) {
    const ways = all.flatMap((l) => l.pending().map((w) => [l, w] as const));
    const x = r();
    if (x < 0.02) ask();
    else if (x < 0.025 && !disposed) {
      guard('dispose', () => packer.dispose());
      disposed = true;
      postedAtDispose = all.map((l) => l.posted.length);
    } else if (x < 0.035) {
      const l = all[Math.floor(r() * n)];
      guard('close event', () => l.fire('close', {}));
      l.dead = true;
    } else if (x < 0.04) {
      const l = all[Math.floor(r() * n)];
      guard('error event', () => l.fire('error', { message: 'boom' }));
    } else if (x < 0.045 && ways.length > 0) {
      // A duplicate of the next reply on its way to the pool: a protocol violation, which fails that port.
      const l = all[Math.floor(r() * n)];
      if (l.toPool.length > 0) l.toPool.push(l.toPool[0]);
    } else if (ways.length > 0) {
      const [l, w] = ways[Math.floor(r() * ways.length)];
      guard(`deliver ${w} on ${l.index}`, () => l.deliver(w));
    } else if (builds.every((b) => b.settled > 0)) {
      if (builds.length > 6) break;
      ask();
    }
    if (r() < 0.3) await Promise.resolve();
    if (r() < 0.05) await new Promise((resolve) => setImmediate(resolve));
  }
  // Quiet: everything on its way delivered, no chaos.
  for (const l of all) { l.intercept = null; l.interceptOut = null; }
  for (let k = 0; k < 100000; k++) {
    const ways = all.flatMap((l) => l.pending().map((w) => [l, w] as const));
    if (ways.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (all.every((l) => l.pending().length === 0)) break;
      continue;
    }
    const [l, w] = ways[Math.floor(r() * ways.length)];
    guard(`deliver ${w} on ${l.index}`, () => l.deliver(w));
    await Promise.resolve();
  }
  await new Promise((resolve) => setImmediate(resolve));
  for (const [i, b] of builds.entries()) {
    if (b.settled !== 1) violations.push(`build ${i} (set ${b.set}) settled ${b.settled} times with nothing on the way`);
    const ref = REFERENCE[b.set], out = b.outcome;
    count(out instanceof Error ? `refused: ${out.message.replace(/\d+/g, 'N').slice(0, 60)}` : 'built');
    if (out instanceof Error) {
      if (!(out instanceof PackError)) violations.push(`build ${i}: refusal of class ${out.constructor.name}: ${out.message}`);
      const expectedRefusal = ref instanceof Error && out.constructor === ref.constructor && out.message === ref.message;
      if (!expectedRefusal && !ALLOWED.some((re) => re.test(out.message))) violations.push(`build ${i}: unexpected refusal ${out.message}`);
      if (out instanceof GlbError && !(ref instanceof GlbError)) violations.push(`build ${i}: GlbError where buildPack built`);
    } else if (out !== undefined) {
      if (ref instanceof Error) violations.push(`build ${i}: built where buildPack refused`);
      else if (SETS[b.set][0][0].file === POISON) violations.push(`build ${i}: a poison build was built`);
      else if (!Buffer.from(out.bytes).equals(Buffer.from(ref.bytes))) violations.push(`build ${i}: bytes differ from buildPack`);
    }
  }
  const starts = all.reduce((n, l) => n + l.posted.filter((p) => p.type === 'build').length, 0);
  if (starts > 2 * builds.length) violations.push(`${starts} build requests for ${builds.length} builds: some build started more than twice`);
  for (const [i, c] of reports) if (c > 1) violations.push(`onWorkerError ${c} times for port ${i}`);
  for (const l of all) {
    const after = l.posted.filter((p) => p.afterClose);
    if (after.length > 0) violations.push(`port ${l.index}: ${after.map((p) => String(p.type)).join(',')} posted after its close`);
    if (disposed) {
      const late = l.posted.slice(postedAtDispose[l.index]).filter((p) => p.type !== 'close');
      if (late.length > 0) violations.push(`port ${l.index}: ${late.map((p) => String(p.type)).join(',')} posted after dispose`);
    }
  }
  packer.dispose();
  return violations.map((v) => `seed ${seed} (${n} ports, bandTexels ${bandTexels}): ${v}`);
}

test('random reply orders, failures and disposals keep the pool\'s invariants', async (t) => {
  const seeds = Number(process.env.SEEDS ?? 40), from = Number(process.env.SEED_FROM ?? 1);
  const all: string[] = [];
  let counted = 0;
  for (let s = from; s < from + seeds; s++) {
    const v = await run(s);
    all.push(...v);
    counted++;
  }
  t.diagnostic(`${counted} seeds, ${all.length} violations`);
  for (const [k, v] of [...tally].sort((a, b) => b[1] - a[1])) t.diagnostic(`${v} × ${k}`);
  assert.deepEqual(all.slice(0, 40), []);
});
