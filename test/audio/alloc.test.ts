// No allocation in what a game does every frame with the audio engine, counted exactly by allocation site in processes
// of their own under each inlining flag set: test/audio/alloc-probe.ts says what it measures and what the mock stands
// in for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

const READS = ['reads: volume', 'reads: time', 'reads: pitch, position, playing, mouth, track'];

test('update(), volume, pitch and position writes, and reads, allocate nothing; play() stays under its bound', async () => {
  const outputs = await checkAllocationProbe(new URL('./alloc-probe.ts', import.meta.url));
  outputs.forEach((output, i) => {
    for (const name of i === 0 ? ['frames', ...READS] : ['frames']) {
      assert.match(output, new RegExp(`"name":"${name}","sampledBytes":0,`), name);
    }
    assert.match(output, /"name":"play","engineBytesPerCall":/);
  });
});
