import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installGpuTimer, summarizePassTimestamps } from '../../bench/harness/gpu-timer.ts';

test('GPU busy time counts each covered interval once and excludes gaps', () => {
  const origin = 2n ** 57n;
  const ms = (value: number): bigint => origin + BigInt(value) * 1_000_000n;
  assert.deepEqual(summarizePassTimestamps([ms(10), ms(11), ms(3), ms(7), ms(1), ms(5), ms(4), ms(6), ms(11), ms(13)]), {
    spanMs: 12, busyMs: 9, sumMs: 13, firstNs: ms(1),
  });
});

test('GPU busy samples must include both timestamps for every pass', () => {
  assert.equal(summarizePassTimestamps([]), null);
  assert.equal(summarizePassTimestamps([5n]), null);
  assert.equal(summarizePassTimestamps([2n, 6n, 0n, 0n]), null);
  assert.equal(summarizePassTimestamps([6n, 5n]), null);
  assert.deepEqual(summarizePassTimestamps([20n, 20n]), { spanMs: 0, busyMs: 0, sumMs: 0, firstNs: 20n });
});

test('GPU timer keeps every frame across query pages and reads them after the window', async () => {
  let time = 1_000_000n;
  let submissions = 0, queryPages = 0;
  type Queries = { values: BigUint64Array; destroy(): void };

  class Buffer {
    readonly values: BigUint64Array<ArrayBuffer>;
    constructor(size: number) { this.values = new BigUint64Array(size / 8); }
    async mapAsync(): Promise<void> {}
    getMappedRange(from: number, size: number): ArrayBuffer { return this.values.buffer.slice(from, from + size); }
    unmap(): void {}
    destroy(): void {}
  }
  class Encoder {
    beginRenderPass(): void {}
    beginComputePass(desc?: { label?: string; timestampWrites?: { querySet: Queries; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number } }): void {
      const writes = desc?.timestampWrites;
      if (!writes || desc.label === 'unsubmitted') return;
      writes.querySet.values[writes.beginningOfPassWriteIndex] = time;
      writes.querySet.values[writes.endOfPassWriteIndex] = time + 1_000_000n;
      time += 2_000_000n;
    }
    resolveQuerySet(query: Queries, first: number, count: number, to: Buffer): void {
      to.values.set(query.values.subarray(first, first + count));
    }
    copyBufferToBuffer(from: Buffer, fromOffset: number, to: Buffer, toOffset: number, size: number): void {
      to.values.set(from.values.subarray(fromOffset / 8, (fromOffset + size) / 8), toOffset / 8);
    }
    finish(): void {}
  }
  class Device {
    readonly features = new Set(['timestamp-query']);
    readonly queue = { submit() { submissions++; } };
    createQuerySet({ count }: { count: number }): Queries {
      queryPages++;
      return { values: new BigUint64Array(count), destroy() {} };
    }
    createBuffer({ size }: { size: number }): Buffer { return new Buffer(size); }
    createCommandEncoder(): Encoder { return new Encoder(); }
  }
  class Adapter {
    readonly features = new Set(['timestamp-query']);
    async requestDevice(): Promise<Device> { return new Device(); }
  }
  class Texture { createView(): void {} }
  const globals = {
    GPUAdapter: Adapter, GPUDevice: Device, GPUTexture: Texture, GPUCommandEncoder: Encoder,
    GPUBufferUsage: { QUERY_RESOLVE: 1, COPY_SRC: 2, MAP_READ: 4, COPY_DST: 8 }, GPUMapMode: { READ: 1 },
  };
  const original = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

  try {
    const timer = installGpuTimer();
    const device = await new Adapter().requestDevice();
    timer.active = true;
    timer.beginWindow();
    for (let frame = 1; frame <= 1100; frame++) {
      timer.beginFrame(frame);
      const enc = device.createCommandEncoder();
      enc.beginComputePass(); enc.beginComputePass(); enc.beginComputePass();
      timer.endFrame();
    }
    assert.ok(queryPages > 1);
    assert.equal(submissions, 0);
    await timer.drain();
    assert.equal(submissions, 1);
    assert.equal(timer.skipped, 0);
    assert.equal(timer.busy.length, 1100);
    assert.ok(timer.busy.every(ms => ms === 3));
    assert.ok(timer.spans.every(ms => ms === 5));
    assert.equal(timer.passFrame?.frame, 1);

    timer.beginWindow();
    timer.beginFrame(1);
    device.createCommandEncoder().beginComputePass({ label: 'unsubmitted' });
    timer.endFrame();
    timer.beginFrame(2);
    const querySet = device.createQuerySet({ count: 2 });
    device.createCommandEncoder().beginComputePass({
      timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
    });
    timer.endFrame();
    await timer.drain();
    assert.equal(timer.skipped, 2);
    assert.deepEqual(timer.skippedReasons, { untrackedPass: 1, unavailableTimestamp: 1 });
    assert.deepEqual(timer.busy, []);
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
