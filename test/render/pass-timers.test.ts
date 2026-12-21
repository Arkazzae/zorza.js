import assert from 'node:assert/strict';
import test from 'node:test';
import { PASS_AMBIENT, PASS_BLOOM, PASS_COUNT, PASS_DEPTH, PASS_DOF, PASS_GLASS } from '../../src/render/post-chain.ts';
import { PASS_MAIN, PASS_OUTPUT, PASS_SHADOW } from '../../src/render/renderer.ts';
import { copyPassTimes, PASS_TIMERS } from '../../src/render/pass-timers.ts';
import { createStats, createStatsHistory, recordFrame } from '../../src/render/stats.ts';

test('the named table keeps the eight slots and names of the fixed timer', () => {
  assert.deepEqual([...PASS_TIMERS], ['main', 'output', 'shadow', 'bloom', 'dof', 'depth', 'glass', 'ambient']);
  assert.deepEqual([PASS_MAIN, PASS_OUTPUT, PASS_SHADOW, PASS_BLOOM, PASS_DOF, PASS_DEPTH, PASS_GLASS, PASS_AMBIENT, PASS_COUNT],
    [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('stats list the pass times as before, filled from the timer slots and averaged by name', () => {
  const stats = createStats(), history = createStatsHistory();
  assert.equal(JSON.stringify(stats.gpuMs), '{"main":0,"output":0,"total":0,"shadow":0,"bloom":0,"dof":0,"depth":0,"glass":0,"ambient":0}');
  assert.equal(JSON.stringify(stats.gpuPassMean), '{"main":0,"output":0,"shadow":0,"bloom":0,"dof":0,"depth":0,"glass":0,"ambient":0}');
  copyPassTimes(stats.gpuMs, Float64Array.of(1, 2, 3, 4, 5, 6, 7, 8));
  assert.deepEqual({ ...stats.gpuMs }, { main: 1, output: 2, total: 0, shadow: 3, bloom: 4, dof: 5, depth: 6, glass: 7, ambient: 8 });
  recordFrame(stats, history);
  copyPassTimes(stats.gpuMs, Float64Array.of(3, 4, 5, 6, 7, 8, 9, 10));
  stats.frame = 30;
  recordFrame(stats, history);
  assert.deepEqual({ ...stats.gpuPassMean }, { main: 2, output: 3, shadow: 4, bloom: 5, dof: 6, depth: 7, glass: 8, ambient: 9 });
});
