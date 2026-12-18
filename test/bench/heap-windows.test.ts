import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffSnapshots, judgeAll, judgeCase, pageQuery, windowSteps, type Launch } from '../../tools/bench/heap-windows.ts';

/** A launch whose retained size moves by `steps` bytes per window from 10 MB. */
function launch(steps: number[], n = 1, extra: Partial<Launch> = {}): Launch {
  let size = 10_000_000;
  const windows = steps.map(step => {
    size += step;
    return { frames: 900, ms: 15000, health: {}, endNoGc: { used: size + 500_000, backing: 0 }, afterGc: { used: size - 1000, backing: 1000 } };
  });
  return { engine: 'zorza', scene: 'static10k', launch: n, ok: true, startedAt: '', loadBefore: [0, 0, 0],
    start: { used: 9_999_000, backing: 1000 }, windows, ...extra };
}

test('window steps count from the collection before the first window', () => {
  assert.deepEqual(windowSteps(launch([80_000, 3000, -2000, 1000, 500])), [80_000, 3000, -2000, 1000, 500]);
});

test('warm-up in the first window and noise around zero in the others pass', () => {
  const v = judgeCase([launch([90_000, 4000, -3000, 2000, -3000], 1), launch([60_000, -2000, 5000, -1000, 0], 2), launch([70_000, 1000, 1000, -4000, 2000], 3)]);
  assert.deepEqual(v.growth, [0, 2000, 0]);
  assert.equal(v.smallest, 0);
  assert.equal(v.median, 0);
  assert.equal(v.largestLateStep, 5000);
  assert.equal(v.verdict, 'pass');
  assert.equal(v.growing, false);
});

test('one repeat at -1 B does not carry two that grew 5 MB each: the median stands above every late step', () => {
  const MB = 1_000_000;
  const v = judgeCase([launch([90_000, 1, -1, -1, 0], 1), launch([60_000, 1.25 * MB, 1.25 * MB, 1.25 * MB, 1.25 * MB], 2),
    launch([70_000, 1.25 * MB, 1.25 * MB, 1.25 * MB, 1.25 * MB], 3)]);
  assert.deepEqual(v.growth, [-1, 5 * MB, 5 * MB]);
  assert.ok(v.smallest <= 0, 'the first condition alone would pass it');
  assert.equal(v.largestLateStep, 1.25 * MB);
  assert.equal(v.verdict, 'look');
});

test('a steady small leak in all three repeats is a case to look at, and is marked growing', () => {
  const v = judgeCase([1, 2, 3].map(n => launch([50_000, 2000 + n, 2000, 2000, 2000], n)));
  assert.ok(v.smallest > 0);
  assert.equal(v.verdict, 'look');
  assert.equal(v.growing, true);
});

test('missing repeats and failed launches leave a case incomplete', () => {
  assert.equal(judgeCase([launch([1, 1, 1, 1, 1], 1), launch([1, 1, 1, 1, 1], 2)]).verdict, 'incomplete');
  const failed = launch([1, 1, 1, 1, 1], 3, { ok: false, error: 'lost device' });
  assert.equal(judgeCase([launch([1, 1, 1, 1, 1], 1), launch([1, 1, 1, 1, 1], 2), failed]).verdict, 'incomplete');
  const short = launch([1, 1, 1, 1], 3);
  assert.equal(judgeCase([launch([1, 1, 1, 1, 1], 1), launch([1, 1, 1, 1, 1], 2), short]).launches, 2);
  assert.deepEqual(judgeAll([launch([1, 1, 1, 1, 1]), { ...launch([1, 1, 1, 1, 1]), scene: 'lights500' }]).map(v => v.scene), ['static10k', 'lights500']);
});

test('pages are addressed as tools/bench.ts addresses them', () => {
  assert.equal(pageQuery('zorza-webgl2', 'static10k:merge=0', 1920, 1080), 'engine=zorza&backend=webgl2&scene=static10k&merge=0&w=1920&h=1080');
  assert.equal(pageQuery('zorza', 'lights500', 1920, 1080), 'engine=zorza&scene=lights500&w=1920&h=1080');
});

test('a snapshot diff names the classes that grew and the edges that retain their new objects', () => {
  const meta = {
    node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'], node_types: [['hidden', 'object', 'closure']] as [string[]],
    edge_fields: ['type', 'name_or_index', 'to_node'], edge_types: [['context', 'element', 'property', 'weak']] as [string[]],
  };
  const strings = ['root', 'Cache', 'Entry', 'entries', 'cb'];
  // root(1) -> Cache(3); Cache .entries -> Entry(5)
  const first = { snapshot: { meta }, strings,
    nodes: [0, 0, 1, 0, 1, /**/ 1, 1, 3, 40, 1, /**/ 1, 2, 5, 100, 0],
    edges: [2, 1, 5, /**/ 1, 0, 10] };
  // Two more entries (ids 7 and 9), retained by the cache's elements and one by a weak edge that does not count.
  const last = { snapshot: { meta }, strings,
    nodes: [0, 0, 1, 0, 1, /**/ 1, 1, 3, 40, 4, /**/ 1, 2, 5, 100, 0, /**/ 1, 2, 7, 100, 0, /**/ 1, 2, 9, 100, 0],
    edges: [2, 1, 5, /**/ 1, 0, 10, 1, 1, 15, 1, 2, 20, 3, 4, 15] };
  const d = diffSnapshots(first, last, { first: 'a', last: 'b' });
  assert.deepEqual(d.grew, [{ type: 'object', name: 'Entry', countDelta: 2, bytesDelta: 200 }]);
  assert.equal(d.retainers.length, 1);
  assert.deepEqual(d.retainers[0], { name: 'object:Entry', newObjects: 2, newBytes: 200, by: [{ retainer: 'object:Cache', edge: '[element]', count: 2 }] });
});

test('a repeated launch or a different frame budget cannot complete the heap check', () => {
  const runs = [1, 2, 3].map(n => launch([0, 0, 0, 0, 0], n));
  assert.equal(judgeCase([runs[0], runs[0], runs[2]]).verdict, 'incomplete');
  runs[2].windows[0].frames = 300;
  assert.equal(judgeCase(runs).verdict, 'incomplete');
});
