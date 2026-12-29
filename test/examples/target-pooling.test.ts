// The lifetime arithmetic of the resource pooling experiment (examples/target-pooling-experiment), on recordings
// written by hand with the answers worked out from them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pooling } from '../../examples/target-pooling-experiment/lifetimes.ts';
import type { FrameRecording } from '../../src/devtools/frame-record.ts';

interface Pass { out: [string, string?][]; in?: string[]; type?: string }

/** A recording of passes: the targets each writes (10 by 10, rgba8unorm unless named, with a load op) and reads. */
function frame(passes: Pass[]): FrameRecording {
  return {
    passes: passes.map((p, index) => ({
      index, type: p.type ?? 'render', depth: null,
      color: p.out.map(([label, load]) => ({ label, loadOp: load ?? 'clear', format: 'rgba8unorm', width: 10, height: 10, slot: 'color0' })),
      draws: [{ bindings: [{ entries: (p.in ?? []).map(label => ({ kind: 'texture', label })) }] }],
    })),
  } as unknown as FrameRecording;
}

test('two targets of one shape used one after the other share a texture; overlapping ones do not', () => {
  // a: passes 0 to 1, b: 1 to 2, c: 2 to 3. c is free of a and takes its texture; b overlaps both.
  const f = frame([{ out: [['a']] }, { out: [['b']], in: ['a'] }, { out: [['c']], in: ['b'] }, { out: [], in: ['c'] }]);
  const result = pooling([f, f]);
  assert.deepEqual(result.shared, [['a', 'c']]);
  assert.deepEqual([result.bytes, result.pooledBytes, result.complete], [1200, 800, true]);
});

test('histories, loaded targets and targets nothing reads keep their textures', () => {
  const passes: Pass[] = [{ out: [['drawn', 'load']] }, { out: [['shown']] }, { out: [], in: ['drawn'] }];
  // `history` is written this frame and read first in the next, as one of a swapping pair is.
  const result = pooling([frame([...passes, { out: [['history']] }]), frame([{ out: [], in: ['history'] }, ...passes])]);
  assert.deepEqual(result.targets.map(t => [t.label, t.kept]), [['drawn', 'loaded'], ['shown', 'unread'], ['history', 'carried']]);
  assert.equal(result.pooledBytes, result.bytes);
});

test('a compute pass makes the result an upper bound', () => {
  assert.equal(pooling([frame([{ out: [['a']] }, { out: [], in: ['a'], type: 'compute' }])]).complete, false);
});
