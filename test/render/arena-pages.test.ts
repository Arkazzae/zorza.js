// The arena page allocator of editable scenes (src/render/arena-pages.ts, RFC 22 E0): best fit, neighbours merged,
// pages of max(request, 256 KiB), empty pages released; and RFC 22's fragmentation workload, whose held bytes must
// stay within the largest live set plus 2 MiB over 200 resize cycles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateRange, createArenaPool, freeRange, MIN_PAGE, poolBytes, type ArenaRange } from '../../src/render/arena-pages.ts';

test('ranges come best fit from free ranges, in whole units; a request nothing fits opens a page', () => {
  const pool = createArenaPool(1000, 20), opened: [number, number][] = [];
  const open = (page: number, size: number): void => { opened.push([page, size]); };
  const a = allocateRange(pool, 30, open);
  assert.deepEqual(a, { page: 1, offset: 0, size: 40 }, 'page 0 is full; 30 bytes are 2 units of 20');
  assert.deepEqual(opened, [[1, Math.ceil(MIN_PAGE / 20) * 20]]);
  const b = allocateRange(pool, 100, open), c = allocateRange(pool, 60, open);
  assert.deepEqual([b.offset, c.offset], [40, 140]);
  freeRange(pool, a);
  // The 40-byte hole is the best fit for 40 bytes, not the large rest of the page.
  assert.deepEqual(allocateRange(pool, 40, open), { page: 1, offset: 0, size: 40 });
  assert.equal(opened.length, 1);
});

test('freed neighbours merge; an empty page past page 0 is released and its index taken again', () => {
  const pool = createArenaPool(0, 4), opened: number[] = [];
  const open = (page: number): void => { opened.push(page); };
  const r = [100, 200, 300].map((n) => allocateRange(pool, n, open));
  const big = allocateRange(pool, 2 * MIN_PAGE, open);
  assert.deepEqual([r[0].page, big.page], [1, 2]);
  assert.equal(freeRange(pool, r[1]), false);
  assert.equal(freeRange(pool, r[0]), false);
  // The first 300 bytes are one free range now: 300 fits there.
  assert.deepEqual(allocateRange(pool, 300, open), { page: 1, offset: 0, size: 300 });
  assert.equal(freeRange(pool, big), true, 'page 2 is empty: released');
  assert.equal(pool.pages[2], null);
  const next = allocateRange(pool, 3 * MIN_PAGE, open);
  assert.equal(next.page, 2, 'the released index is taken again');
  assert.deepEqual(opened, [1, 2, 2]);
  freeRange(pool, { page: 1, offset: 0, size: 300 });
  assert.throws(() => freeRange(pool, { page: 1, offset: 0, size: 300 }), /already free/);
});

/** A seeded generator (xorshift32). */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** RFC 22's shape B: an n × n grid of 81-vertex patches (24 B a vertex), merged per 16 m chunk of 8 × 8 fields. */
function groups(n: number): number[] {
  const out: number[] = [];
  for (let z = 0; z < n; z += 8) for (let x = 0; x < n; x += 8) out.push(Math.min(8, n - x) * Math.min(8, n - z) * 81 * 24);
  return out;
}

// Measured here: a live peak of 2.57–2.61 MB and a held peak of 3.08–3.34 MB over five seeds (RFC 22's model: 2.57 MiB
// and 4.00 MiB).
test('fragmentation: 200 resize cycles hold at most the largest live set plus 2 MiB, and do not grow', () => {
  for (const seed of [1, 2, 3]) {
    const random = rng(seed);
    const built = groups(10);
    const pool = createArenaPool(built.reduce((n, s) => n + s, 0), 24);
    // The built scene's groups fill page 0.
    let at = 0, live: ArenaRange[] = built.map((size) => { const r = { page: 0, offset: at, size }; at += size; return r; });
    const open = (): void => {};
    const sizes = [30, 20, 30, 10];
    let peakLive = 0, peakHeld = 0, early = 0, late = 0;
    // The held bytes go up and down by a page between cycles; over the last 50 they reach no new high.
    for (let cycle = 0; cycle < 200; cycle++) {
      // The new world's groups are placed before the old ones go, as a swap holds both.
      const next = groups(sizes[cycle % 4]).map((s) => allocateRange(pool, s, open));
      const during = poolBytes(pool);
      peakLive = Math.max(peakLive, during.used);
      peakHeld = Math.max(peakHeld, during.held);
      for (const r of live) freeRange(pool, r);
      live = next;
      // 20 single-group re-merges of ±10 % between resizes.
      for (let k = 0; k < 20; k++) {
        const i = Math.floor(random() * live.length), size = Math.round(live[i].size * (0.9 + 0.2 * random()) / 24) * 24;
        const made = allocateRange(pool, size, open);
        peakLive = Math.max(peakLive, poolBytes(pool).used);
        peakHeld = Math.max(peakHeld, poolBytes(pool).held);
        freeRange(pool, live[i]);
        live[i] = made;
      }
      const held = poolBytes(pool).held;
      if (cycle < 150) early = Math.max(early, held);
      if (cycle >= 150) late = Math.max(late, held);
    }
    assert.ok(peakHeld <= peakLive + 2 * 1024 * 1024, `seed ${seed}: held ${peakHeld} B at peak against a live peak of ${peakLive} B`);
    assert.ok(late <= early, `seed ${seed}: held bytes reached ${late} in the last 50 cycles, above ${early} before`);
  }
});
