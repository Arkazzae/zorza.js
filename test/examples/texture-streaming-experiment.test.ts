// The pure parts of examples/texture-streaming-experiment: which levels stay resident, the streamer's bounds,
// cancellation and failures, and the range reader over a real pack. Expected byte counts are worked out by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesFrom, byPriority, planResidency, type ResidencyItem } from '../../examples/texture-streaming-experiment/residency.ts';
import { TextureStreamer, type StreamerOptions } from '../../examples/texture-streaming-experiment/streamer.ts';
import { coarseLevel, openCoarsePack, type FetchRange } from '../../examples/texture-streaming-experiment/pack-ranges.ts';
import { panelPixels } from '../../examples/texture-streaming-experiment/corridor.ts';
import { buildPack } from '../../src/pack/build.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { corridorGlb, levelChecksums } from './texture-streaming-generate.ts';

// Three levels of 64, 16 and 4 bytes, the last always resident: 4 bytes at rest, 84 in full.
const item = (priority: number): ResidencyItem => ({ levelBytes: [64, 16, 4], coarse: 2, finest: 0, wanted: 0, priority, resident: 2 });

test('residency gives the finest level that fits, largest on screen first', () => {
  const items = [item(1), item(3), item(2)];
  assert.equal(bytesFrom(items[0], 0), 84);
  const order = byPriority(items, []);
  assert.deepEqual(order, [1, 2, 0]);
  const targets = new Int32Array(3);
  const plan = (cap: number): number[] => [...planResidency(items, order, cap, targets)];
  assert.deepEqual(plan(Infinity), [0, 0, 0]);
  // Tails 12. Item 1 in full adds 80 (92), item 2 then fits only level 1 (+16 = 108), item 0 nothing more.
  assert.deepEqual(plan(108), [2, 0, 1]);
  assert.deepEqual(plan(107), [2, 0, 2]);
  // A cap under the tails keeps them.
  assert.deepEqual(plan(0), [2, 2, 2]);
  items[1].wanted = 1;
  items[2].finest = 2;
  assert.deepEqual(plan(Infinity), [0, 1, 2]);
});

interface Rig {
  streamer: TextureStreamer<string>;
  items: ResidencyItem[];
  loads: string[];
  batches: string[];
  discarded: string[];
  failures: number[];
  /** Ticks until settled, letting promises run between ticks. */
  run(ticks?: number): Promise<void>;
  publish(): void;
}

function rig(count: number, options: Partial<StreamerOptions<string>> = {}, hold = false): Rig {
  const items = Array.from({ length: count }, (_, i) => item(count - i));
  const loads: string[] = [], batches: string[] = [], discarded: string[] = [], failures: number[] = [];
  let release: (() => void) | null = null;
  const streamer = new TextureStreamer<string>({
    items, cap: Infinity, budget: 100, jobs: 2,
    load: async (index, level) => { loads.push(`${index}@${level}`); return `${index}@${level}`; },
    scene: {
      replace(changes) {
        batches.push(changes.map((c) => c.data).join(' '));
        return hold ? new Promise<void>((done) => { release = done; }) : Promise.resolve();
      },
    },
    discard: (data) => discarded.push(data),
    onFailure: (index) => failures.push(index),
    ...options,
  });
  return {
    streamer, items, loads, batches, discarded, failures,
    async run(ticks = 50) {
      for (let i = 0; i < ticks && !streamer.settled; i++) {
        streamer.tick();
        await new Promise((done) => setImmediate(done));
      }
    },
    publish: () => release!(),
  };
}

const residents = (r: Rig): string => r.items.map((i) => i.resident).join('');

test('the streamer raises in priority order, one batch within the budget at a time', async () => {
  const r = rig(3);
  await r.run();
  assert.equal(r.streamer.settled, true);
  assert.equal(residents(r), '000');
  // 84 bytes each against a budget of 100: one texture an edit.
  assert.deepEqual(r.batches, ['0@0', '1@0', '2@0']);
  assert.equal(r.loads.length, 3);
});

test('a texture in an unpublished edit is not loaded again', async () => {
  const r = rig(2, {}, true);
  await r.run(10);
  assert.deepEqual(r.loads, ['0@0', '1@0']);
  assert.deepEqual(r.batches, ['0@0']);
  r.publish();
  await r.run(10);
  r.publish();
  await r.run();
  assert.equal(residents(r), '00');
  assert.equal(r.loads.length, 2);
});

test('lowering finishes before anything is raised, under a cap', async () => {
  // Cap 180 less the budget of 100 leaves 80: tails 8 and nothing finer than level 1 (+16) for either.
  const r = rig(2, { cap: 208 });
  await r.run();
  // 208 - 100 = 108: the first in full (4 + 4 + 80 = 88), the second level 1 (104).
  assert.equal(residents(r), '01');
  r.items[0].priority = 0;
  r.streamer.replan();
  await r.run();
  assert.equal(residents(r), '10');
  assert.deepEqual(r.batches.slice(-2), ['0@1', '1@0']);
});

test('destroying mid-load uploads nothing more and frees what was loaded', async () => {
  const r = rig(4, {}, true);
  await r.run(3);
  r.streamer.destroy();
  r.publish();
  const loads = r.loads.length, batches = r.batches.length;
  await r.run(5);
  r.streamer.tick();
  assert.equal(r.loads.length, loads);
  assert.equal(r.batches.length, batches);
  assert.equal(residents(r), '2222');
  assert.equal(r.discarded.length, loads - 1);
  assert.deepEqual(r.failures, []);
});

test('a failed load keeps the coarse level and is reported once', async () => {
  const r = rig(3, { load: async (index, level) => { if (index === 1) throw new Error('gone'); return `${index}@${level}`; } });
  await r.run();
  r.streamer.replan();
  await r.run();
  assert.equal(residents(r), '020');
  assert.deepEqual(r.failures, [1]);
});

test('a refused edit is reported and not retried', async () => {
  let calls = 0;
  const r = rig(1, { scene: { replace: () => { calls++; return Promise.reject(new Error('refused')); } } });
  await r.run();
  assert.equal(calls, 1);
  assert.equal(residents(r), '2');
  assert.deepEqual(r.failures, [0]);
});

test('the coarse level keeps whole blocks', () => {
  const variant = (width: number, height: number) => ({ width, height, levels: Array.from({ length: 11 }, () => ({ offset: 0, length: 0 })) });
  assert.equal(coarseLevel(variant(1024, 1024), 128), 3);
  assert.equal(coarseLevel(variant(1024, 1024), 1), 8);
  // 20 / 2 = 10 is not whole blocks.
  assert.equal(coarseLevel(variant(20, 20), 4), 0);
});

test('the range reader fetches tails first, then levels it checks', async () => {
  const pngs = [0, 1].map((i) => encodeRgbaPng(64, 64, panelPixels(i, 64), nodeCodecs.deflateRaw!));
  const raw = { ...nodeCodecs, deflateRaw: (bytes: Uint8Array) => bytes };
  const file = buildPack([{ file: 'corridor.glb', bytes: corridorGlb(pngs) }], { compress: ['bc'], imageFallback: false, codecs: raw }).bytes;
  const checksums = levelChecksums(file);
  let damaged = -1, asked = 0, requests = 0;
  const range: FetchRange = async (start, end) => {
    requests++;
    asked += end - start;
    const part = file.slice(start, end);
    if (damaged >= start && damaged < end) part[damaged - start] ^= 0xff;
    return part;
  };
  const abort = new AbortController();
  const coarse = await openCoarsePack(range, checksums, 16, 3, abort.signal);
  assert.equal(coarse.bytes, asked);
  // The header, the TOC, then sections that touch in one request: far fewer than one a section.
  assert.ok(requests <= 2 + 3 && coarse.pack.toc.sections.length >= 6, `${requests} requests for ${coarse.pack.toc.sections.length} sections`);
  const variant = coarse.pack.toc.textures[0].variants![0];
  // 64 and 32 pixels a side are left out: 16 × 16 and 8 × 8 blocks of 16 bytes, for each of the two textures. The
  // 32-byte header is asked for twice.
  assert.ok(asked <= file.length - 2 * (4096 + 1024) + 32, `asked for ${asked} of ${file.length}`);
  const [big, half] = await coarse.levels(variant, 0, 2, abort.signal);
  assert.equal(big.length, 4096);
  assert.equal(half.length, 1024);
  damaged = coarse.pack.toc.sections[variant.section].offset + variant.levels[1].offset + 5;
  await assert.rejects(coarse.levels(variant, 0, 2, abort.signal), /level 1 checksum mismatch/);
  // Damage in a tail fails the load: there is nothing to draw in its place.
  damaged = coarse.pack.toc.sections[variant.section].offset + variant.levels[2].offset;
  await assert.rejects(openCoarsePack(range, checksums, 16, 3, abort.signal), /level 2 checksum mismatch/);
});
