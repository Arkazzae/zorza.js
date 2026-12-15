import assert from 'node:assert/strict';
import test from 'node:test';
import type { HeapProfiler } from 'node:inspector';
import { sampledSites } from '../support/sampled-sites.ts';

const repo = new URL('../../', import.meta.url).href;
let ids = 0;
type Node = HeapProfiler.SamplingHeapProfileNode & { id: number };
function node(functionName: string, url: string, line: number, selfSize: number, children: Node[] = []): Node {
  return { id: ++ids, callFrame: { functionName, scriptId: '0', url, lineNumber: line - 1, columnNumber: 0 }, selfSize, children };
}

test('a failing heap probe names the frames that allocated inside its window, largest first', () => {
  const boxing = node('writeRange', `${repo}src/2d/color-map.ts`, 106, 1200);
  const compiled = node('', '', 1, 9744);
  const small = [1, 2, 3, 4, 5, 6].map(k => node(`f${k}`, `${repo}src/2d/f.ts`, k, k));
  const setter = node('setRange', `${repo}src/2d/scene.ts`, 547, 0, [boxing, compiled]);
  const window = node('sampleFrames', `${repo}test/allocations/exact-heap.ts`, 8, 0, [setter, ...small]);
  const outside = node('setup', `${repo}test/2d/probe.ts`, 3, 500);
  const head = node('(root)', '', 1, 0, [window, outside]);
  const samples = [
    ...Array.from({ length: 100 }, () => ({ size: 12, nodeId: boxing.id, ordinal: 0 })),
    { size: 9744, nodeId: compiled.id, ordinal: 0 },
    ...small.map(n => ({ size: n.selfSize, nodeId: n.id, ordinal: 0 })),
  ];
  const profile = { head, samples } as HeapProfiler.SamplingHeapProfile;
  assert.equal(sampledSites(profile, frame => frame.functionName === 'sampleFrames'), [
    ', by the function running (at the line it starts on):',
    '  9744 B in 1 sample(s), largest 9744 B: (anonymous) (native), called from setRange src/2d/scene.ts:547:1',
    '  1200 B in 100 sample(s), largest 12 B: writeRange src/2d/color-map.ts:106:1, called from setRange src/2d/scene.ts:547:1',
    '  6 B in 1 sample(s), largest 6 B: f6 src/2d/f.ts:6:1, called from sampleFrames test/allocations/exact-heap.ts:8:1',
    '  5 B in 1 sample(s), largest 5 B: f5 src/2d/f.ts:5:1, called from sampleFrames test/allocations/exact-heap.ts:8:1',
    '  4 B in 1 sample(s), largest 4 B: f4 src/2d/f.ts:4:1, called from sampleFrames test/allocations/exact-heap.ts:8:1',
    '  3 B in 1 sample(s), largest 3 B: f3 src/2d/f.ts:3:1, called from sampleFrames test/allocations/exact-heap.ts:8:1',
    '  and 3 B at 2 more stack(s)',
  ].join('\n'));
  assert.equal(sampledSites(profile, frame => frame.functionName === 'nothing'), '', 'nothing allocated there');
});
