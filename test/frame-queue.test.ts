import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFrameQueue } from '../src/engine-frame-queue.ts';
import type { RenderBackend } from '../src/render/backend.ts';

function mockGpu() {
  const completions: (() => void)[] = [];
  let lose!: () => void;
  const lost = new Promise<void>(resolve => { lose = resolve; });
  const gpu = { lost: false, device: { lost, queue: {
    onSubmittedWorkDone: () => new Promise<void>(resolve => completions.push(resolve)),
  } } };
  const q = createFrameQueue({ backend: 'webgpu', gpu } as unknown as RenderBackend);
  return { q, completions, lose: () => { gpu.lost = true; lose(); } };
}

test('two submissions at most, including cancelled waits and re-entrant draws', async () => {
  const { q, completions } = mockGpu();
  const ac = new AbortController();
  let calls = 0;
  const draw = (): void => { calls++; };
  const first = q.trySubmit(() => { draw(); assert.equal(q.trySubmit(draw), null); }, ac.signal);
  const second = q.trySubmit(draw);
  ac.abort();
  assert.equal(await first, 'cancelled');
  assert.equal(q.trySubmit(draw), null);
  assert.equal(q.pending, 2);
  assert.equal(calls, 2);
  completions[1]();
  assert.equal(await second, 'complete');
  assert.equal(q.pending, 1);
  assert.equal(await q.trySubmit(draw, ac.signal), 'cancelled');
  assert.equal(calls, 2);
  completions[0]();
  await Promise.resolve();
  assert.equal(q.pending, 0);
  assert.throws(() => q.trySubmit(() => { throw new Error('test'); }), /test/);
  const last = q.trySubmit(draw);
  q.destroy();
  assert.equal(await last, 'destroyed');
  completions[2]();
  assert.equal(q.pending, 0);
  assert.equal(q.trySubmit(draw), null);
});

test('WebGPU loss releases both waits without scheduling a new draw', async () => {
  const { q, lose } = mockGpu();
  const a = q.trySubmit(() => {}), b = q.trySubmit(() => {});
  lose();
  assert.deepEqual(await Promise.all([a, b]), ['lost', 'lost']);
  assert.equal(q.pending, 0);
  assert.equal(q.available, false);
});

function mockGl(state: number[], missing = false) {
  let deleted = 0, polls = 0;
  const gl = {
    SYNC_GPU_COMMANDS_COMPLETE: 1, TIMEOUT_EXPIRED: 2, WAIT_FAILED: 3,
    fenceSync: () => missing ? null : {}, flush() {},
    clientWaitSync(_s: unknown, _flags: number, timeout: number) {
      assert.equal(timeout, 0);
      polls++;
      return state.shift() ?? 4;
    },
    deleteSync() { deleted++; },
  };
  const owner = { gl, lost: false };
  const q = createFrameQueue({ backend: 'webgl2', gl: owner } as unknown as RenderBackend);
  return { q, owner, counts: () => ({ deleted, polls }) };
}

test('WebGL 2 nonblocking poll, failed and unsupported fences', async () => {
  const { q, counts } = mockGl([2, 2, 4, 3]);
  assert.equal(await q.trySubmit(() => {}), 'complete');
  assert.deepEqual(counts(), { deleted: 1, polls: 3 });
  assert.equal(await q.trySubmit(() => {}), 'unavailable');
  assert.deepEqual(counts(), { deleted: 2, polls: 4 });
  assert.equal(q.available, false);
  const missing = mockGl([], true);
  assert.equal(await missing.q.trySubmit(() => {}), 'unavailable');
  assert.deepEqual(missing.counts(), { deleted: 0, polls: 0 });
});

test('WebGL 2 teardown cancels polls and deletes each live sync only once', async () => {
  const { q, counts } = mockGl([2]);
  const a = q.trySubmit(() => {}), b = q.trySubmit(() => {});
  q.destroy(); q.destroy();
  assert.deepEqual(await Promise.all([a, b]), ['destroyed', 'destroyed']);
  assert.deepEqual(counts(), { deleted: 2, polls: 0 });
  const lost = mockGl([]);
  const wait = lost.q.trySubmit(() => {});
  lost.owner.lost = true;
  assert.equal(await wait, 'lost');
  assert.deepEqual(lost.counts(), { deleted: 0, polls: 0 });
});
