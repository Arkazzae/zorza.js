import assert from 'node:assert/strict';
import test from 'node:test';
import { pace, PACE_SCRIPT, type Paced } from '../../tools/bench/pace.ts';

/** A page with animation frames stepped by hand and a card whose submitted work finishes when told to. */
function page(webgpu: boolean) {
  const queued: ((time: number) => void)[] = [], finish: (() => void)[] = [];
  let clock = 1000;
  const device = { queue: { onSubmittedWorkDone: () => new Promise<void>(done => { finish.push(done); }) } };
  class Adapter { async requestDevice() { return device; } }
  const scope: Paced = {
    requestAnimationFrame: (callback: (time: number) => void): number => queued.push(callback),
    Date: { now: () => ++clock },
    ...(webgpu ? { GPUAdapter: Adapter } : {}),
  };
  let time = 0;
  const frame = async (): Promise<void> => {
    time++;
    for (const callback of queued.splice(0)) callback(time);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { scope, frame, finish, adapter: new Adapter() };
}

test('a paced frame waits for the work of all but the frame before it', async () => {
  const p = page(true);
  pace(p.scope, 0, 1);
  await p.scope.GPUAdapter!.prototype.requestDevice.call(p.adapter, {});
  const drawn: number[] = [];
  const draw = (time: number): void => { drawn.push(time); p.scope.requestAnimationFrame(draw); };
  p.scope.requestAnimationFrame(draw);
  await p.frame();
  await p.frame();
  assert.deepEqual(drawn, [1], 'the second waits for the work up to the first');
  p.finish[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(drawn, [1, 2]);
});

test('every callback of a frame shares its wait, and the card is asked once', async () => {
  const p = page(true);
  pace(p.scope, 0, 1);
  await p.scope.GPUAdapter!.prototype.requestDevice.call(p.adapter, {});
  let calls = 0;
  p.scope.requestAnimationFrame(() => calls++);
  p.scope.requestAnimationFrame(() => calls++);
  await p.frame();
  assert.equal(calls, 2);
  assert.equal(p.finish.length, 1);
});

test('without WebGPU frames are not held back, and the window starts after the warm-up', async () => {
  const p = page(false);
  pace(p.scope, 1, 1);
  let calls = 0;
  const draw = (): void => { calls++; p.scope.requestAnimationFrame(draw); };
  p.scope.requestAnimationFrame(draw);
  for (let i = 0; i < 4; i++) await p.frame();
  assert.equal(calls, 4);
  assert.deepEqual(p.scope.__zorzaWindow, [1001, 1003]);
});

test('the injected script installs itself on the page it runs in', () => {
  const p = page(false);
  const request = p.scope.requestAnimationFrame;
  new Function('globalThis', PACE_SCRIPT)(p.scope);
  assert.notEqual(p.scope.requestAnimationFrame, request);
});

test('two frames stay queued when asked', async () => {
  const p = page(true);
  pace(p.scope, 0, 2);
  await p.scope.GPUAdapter!.prototype.requestDevice.call(p.adapter, {});
  let calls = 0;
  const draw = (): void => { calls++; p.scope.requestAnimationFrame(draw); };
  p.scope.requestAnimationFrame(draw);
  for (let i = 0; i < 4; i++) await p.frame();
  assert.equal(calls, 2);
});

test('a WebGL 2 page waits for a fence, polled until the card has passed it', async () => {
  const p = page(false);
  let passed = false;
  const deleted: object[] = [];
  const gl = {
    SYNC_GPU_COMMANDS_COMPLETE: 1, TIMEOUT_EXPIRED: 2,
    fenceSync: () => ({}), clientWaitSync: () => (passed ? 3 : 2), deleteSync: (sync: object) => { deleted.push(sync); },
    flush: () => {}, isContextLost: () => false,
  };
  class Canvas { getContext(_type: string): unknown { return gl; } }
  p.scope.HTMLCanvasElement = Canvas;
  p.scope.MessageChannel = class {
    port1: { onmessage: (() => void) | null } = { onmessage: null };
    port2 = { postMessage: (): void => { setImmediate(() => this.port1.onmessage!()); } };
  };
  pace(p.scope, 0, 1);
  new Canvas().getContext.call({}, 'webgl2');
  let calls = 0;
  const draw = (): void => { calls++; p.scope.requestAnimationFrame(draw); };
  p.scope.requestAnimationFrame(draw);
  await p.frame();
  await p.frame();
  assert.equal(calls, 1, 'the second frame waits for the first one\'s fence');
  passed = true;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.ok(deleted.length >= 1);
});
