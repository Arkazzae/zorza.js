// The reader gives the thread up between sections once SLICE_MS of decoding have gone by (pack-reader.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, grid } from '../pack/fixtures.ts';

function model(name: string): { file: string; bytes: Uint8Array } {
  const g = new GltfBuilder();
  const src = grid(8);
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3') },
      indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }),
    }],
  });
  g.scene([g.node({ mesh, name })]);
  return { file: `${name}.glb`, bytes: g.glb() };
}

/** A page that draws, which is where the reader pauses. */
const page = { hidden: false };
Object.assign(globalThis, { document: page });

const bytes = buildPack(Array.from({ length: 6 }, (_, i) => model(`m${i}`)), { codecs: nodeCodecs }).bytes;

/** Reads every section of two packs at once, on a clock that moves `step` ms a reading, and counts the reader's pauses. */
async function pauses(t: import('node:test').TestContext, step: number): Promise<{ count: number; sections: number }> {
  const packs = [await openPack(bytes), await openPack(bytes)];
  clock += 1e6;
  t.mock.method(performance, 'now', () => (clock += step));
  // The pause of the first section after a quiet time is not counted.
  await packs[0].section(0);
  const timer = t.mock.method(globalThis, 'setTimeout');
  const all = await Promise.all(packs.flatMap((p) => p.toc.sections.map((_, i) => p.section(i))));
  return { count: timer.mock.callCount(), sections: all.length };
}

/** Only ever later: the reader remembers when it last paused. */
let clock = 1e9;

test('past 8 ms of decoding every section waits for a task of its own', async (t) => {
  const { count, sections } = await pauses(t, 9);
  assert.ok(sections >= 24);
  assert.equal(count, sections);
});

test('within 8 ms sections decode back to back', async (t) => {
  assert.equal((await pauses(t, 0.001)).count, 0);
});

test('a pause comes once 8 ms of sections have gone by, not between each', async (t) => {
  // One reading a section at 1 ms and one after a pause: a pause every ninth section.
  const { count, sections } = await pauses(t, 1);
  assert.ok(count >= Math.floor(sections / 10) && count <= Math.ceil(sections / 8), `${count} pauses for ${sections} sections`);
});

test('a tab that turns hidden halfway stops pausing, and a page without a document never does', async (t) => {
  clock += 1e6;
  t.mock.method(performance, 'now', () => (clock += 9));
  const pack = await openPack(bytes);
  const real = globalThis.setTimeout;
  let timers = 0;
  const half = pack.toc.sections.length / 2;
  t.mock.method(globalThis, 'setTimeout', (resume: () => void) => {
    if (++timers === half) page.hidden = true;
    return real(resume);
  });
  await Promise.all(pack.toc.sections.map((_, i) => pack.section(i)));
  assert.equal(timers, half);
  Object.assign(globalThis, { document: undefined });
  await Promise.all((await openPack(bytes)).toc.sections.map((_, i) => pack.section(i)));
  assert.equal(timers, half);
  Object.assign(globalThis, { document: page });
  page.hidden = false;
});

test('a section that fails does not hold up the ones behind it', async () => {
  const damaged = bytes.slice();
  const want = await openPack(bytes);
  damaged[want.toc.sections[0].offset] ^= 0xff;
  const pack = await openPack(damaged);
  const results = await Promise.allSettled(pack.toc.sections.map((_, i) => pack.section(i)));
  assert.equal(results[0].status, 'rejected');
  assert.ok(results.slice(1).every((r) => r.status === 'fulfilled'));
});
