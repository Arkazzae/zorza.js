import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as tick } from 'node:timers/promises';
import { MessageChannel } from 'node:worker_threads';
import { box } from '../../src/asset/primitives.ts';
import {
  createDiffuseGi, createDynamicDiffuseGi, createWorkerDiffuseGi, createWorkerDynamicDiffuseGi,
  type DiffuseGiGrid, type DiffuseGiOptions, type DynamicDiffuseGi, type DynamicDiffuseGiUpdate,
} from '../../src/gi/index.ts';
import { NodeGiPort } from '../../bench/gi/worker-adapter.ts';
import { FIELD_WORDS, PROTOCOL, REPLY_HEADER, REQUEST_HEADER } from '../../src/gi/protocol.ts';
import { serveDiffuseGi } from '../../src/gi/worker.ts';

function workers(t: TestContext, count: number): NodeGiPort[] {
  const ports = Array.from({ length: count }, () => new NodeGiPort());
  t.after(() => Promise.all(ports.map(port => port.close())));
  return ports;
}

const floor = { ...box(5, 0.1, 4), position: [0, -0.05, 0], albedo: [0.65, 0.7, 0.75] };
const wall = { ...box(5, 2.4, 0.1), position: [0, 1.2, -1.6], albedo: [0.65, 0.4, 0.35] };
const crate = { ...box(0.8, 1.3, 0.8), position: [0, 0.65, 0], albedo: [0.5, 0.55, 0.6], emission: [0.5, 0.03, 0.01] };
const lamp = { kind: 'point', position: [-0.8, 1.4, 0.7], intensity: 3, range: 4 } as const;
const scene: DiffuseGiOptions = {
  bounds: { min: [-1.6, 0.28, -1.3], max: [1.6, 2.02, 1.3] }, size: [5, 3, 3],
  maxRayDistance: 4, raysPerProbe: 64, meshes: [floor, wall, crate], lights: [lamp], sky: [0.2, 0.3, 0.5],
};
const probeCount = 45;
const workerTest = { timeout: 30_000 };
const skyOnly: DiffuseGiOptions = { ...scene, meshes: [], lights: [] };

function bytes(array: Float32Array): Buffer {
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

function equalGrid(actual: DiffuseGiGrid, expected: DiffuseGiGrid): void {
  assert.deepEqual(actual.bounds, expected.bounds);
  assert.deepEqual(actual.size, expected.size);
  assert.equal(actual.maxRayDistance, expected.maxRayDistance);
  assert.equal(actual.includesSky, expected.includesSky);
  for (const field of ['irradiance', 'visibility', 'offsets'] as const) {
    assert.ok(actual[field] !== undefined && expected[field] !== undefined, `${field} is present`);
    assert.equal(Buffer.compare(bytes(actual[field]), bytes(expected[field])), 0, `${field} is bit-identical`);
  }
}

const channelOptions = { ...skyOnly, size: [2, 2, 2], sky: [0.2, 0.2, 0.2] } satisfies DiffuseGiOptions;

for (const [producer, create] of [
  ['sweep', createWorkerDiffuseGi], ['spatial', createWorkerDynamicDiffuseGi],
] as const) {
  function producerOnChannel(t: TestContext) {
    const { port1, port2 } = new MessageChannel();
    serveDiffuseGi(port2);
    const gi = create(channelOptions, [port1]);
    t.after(() => {
      gi.dispose();
      port1.close();
      port2.close();
    });
    return { gi, port: port1 };
  }

  test(`${producer} switches between directional and constant skies while work is in flight`, workerTest, async t => {
    const { gi } = producerOnChannel(t);
    const sky = Float64Array.from({ length: 18 }, (_, i) => (i + 1) / 9);
    gi.update(3);
    gi.setSky(sky);
    equalGrid(await gi.settle(), createDiffuseGi({ ...channelOptions, sky }).bake());
    gi.setSky([0, 0, 0]);
    equalGrid(await gi.settle(), createDiffuseGi({ ...channelOptions, sky: [0, 0, 0] }).bake());
  });

  test(`${producer} sends exactly the sky components that the local solver validated`, workerTest, async t => {
    const { port1, port2 } = new MessageChannel();
    serveDiffuseGi(port2);
    const once = (values: number[]) => {
      const obj = { length: values.length, *[Symbol.iterator]() { yield -1; } };
      values.forEach((v, i) => {
        let read = false;
        Object.defineProperty(obj, i, { get() { assert.equal(read, false); read = true; return v; } });
      });
      return obj as ArrayLike<number>;
    };
    const initial = Array.from({ length: 18 }, (_, i) => i / 3);
    const faults: Error[] = [];
    const gi = create({ ...channelOptions, sky: once(initial) }, [port1], { onWorkerError: (_, e) => faults.push(e) });
    t.after(() => { gi.dispose(); port1.close(); port2.close(); });
    equalGrid(await gi.settle(), createDiffuseGi({ ...channelOptions, sky: initial }).bake());
    for (const sky of [[0, 1, 2], initial]) {
      gi.setSky(once(sky));
      equalGrid(await gi.settle(), createDiffuseGi({ ...channelOptions, sky }).bake());
    }
    assert.deepEqual(faults, []);
  });

  test(`${producer} settles a sky change queued just after an idle settle`, workerTest, async t => {
    const { gi } = producerOnChannel(t);
    const initial = await gi.settle();
    assert.equal(initial.irradiance[0], Math.fround(0.2));

    void gi.settle();
    const sky = [1, 1, 1];
    gi.setSky(sky);
    const result = await gi.settle();

    assert.equal(gi.pendingProbes, 0);
    equalGrid(result, createDiffuseGi({ ...channelOptions, sky }).bake());
  });

  test(`${producer} bakes the full field just after an idle settle`, workerTest, async t => {
    const { gi } = producerOnChannel(t);
    await gi.settle();
    void gi.settle();
    const result = await gi.bake();

    assert.equal(gi.pendingProbes, 0);
    equalGrid(result, createDiffuseGi(channelOptions).bake());
  });

  test(`${producer} starts another settle in the microtask after the final reply`, workerTest, async t => {
    const { gi, port } = producerOnChannel(t);
    const sky = [1, 1, 1];
    const changed = new Promise<DiffuseGiGrid>(resolve => {
      port.addEventListener('message', () => {
        // The pool registered its reply listener first and has already queued the drain continuation.
        queueMicrotask(() => {
          gi.setSky(sky);
          resolve(gi.settle());
        });
      }, { once: true });
    });
    void gi.settle();
    const result = await changed;

    assert.equal(gi.pendingProbes, 0);
    equalGrid(result, createDiffuseGi({ ...channelOptions, sky }).bake());
  });
}

function copyGrid(grid: DiffuseGiGrid): DiffuseGiGrid {
  return { ...grid, irradiance: grid.irradiance.slice(), visibility: grid.visibility.slice(), offsets: grid.offsets!.slice() };
}

function copyChanged(update: DynamicDiffuseGiUpdate, from: DiffuseGiGrid, to: DiffuseGiGrid): void {
  let end = 0, count = 0;
  for (let r = 0; r < update.rangeCount; r++) {
    const start = update.starts[r], length = update.counts[r];
    assert.ok(start >= end && length > 0 && start + length <= probeCount);
    end = start + length;
    count += length;
    to.irradiance.set(from.irradiance.subarray(start * 18, end * 18), start * 18);
    to.visibility.set(from.visibility.subarray(start * 12, end * 12), start * 12);
    to.offsets!.set(from.offsets!.subarray(start * 3, end * 3), start * 3);
  }
  assert.equal(count, update.changed);
}

for (const count of [1, 2, 4]) {
  test(`${count} real GI workers match every field bit at 0, 1, 3 and 8 bounces`, workerTest, async t => {
    for (const bounces of [0, 1, 3, 8]) {
      await t.test(`${bounces} bounces`, async sub => {
        const options = { ...scene, bounces };
        const sync = createDiffuseGi(options).bake();
        assert.ok(sync.irradiance.some(value => value > 0), 'the fixture receives light');
        assert.ok(sync.offsets!.some(value => value !== 0), 'the fixture relocates probes inside geometry');
        const gi = createWorkerDiffuseGi(options, workers(sub, count));
        equalGrid(await gi.bake(), sync);
        assert.equal(gi.pendingProbes, 0);
      });
    }
  });

  test(`${count} real GI workers converge through transforms, lights, sky and emission`, workerTest, async t => {
    for (const stale of ['keep', 'dark'] as const) {
      await t.test(stale, async sub => {
        const options = { ...scene, bounces: 3, stale };
        const sync = createDynamicDiffuseGi(options), gi = createWorkerDynamicDiffuseGi(options, workers(sub, count));
        const initial = await gi.bake();
        equalGrid(initial, sync.bake());
        const mirror = copyGrid(initial);
        const step = () => copyChanged(gi.update(7), gi.grid, mirror);
        const change = (producer: Pick<DynamicDiffuseGi, 'setMeshTransform' | 'setLight' | 'setSky' | 'setMeshEmission'>, phase: number): void => {
          if (phase === 0) producer.setMeshTransform(2, [-0.8, 0.67, -0.25], [0, Math.sin(0.3), 0, Math.cos(0.3)]);
          else if (phase === 1) producer.setLight(0, { kind: 'directional', direction: [0.6, -1, 0.2], intensity: 2, color: [0.8, 0.9, 0.7] });
          else if (phase === 2) producer.setSky([0.38, 0.42, 0.33]);
          else producer.setMeshEmission(2, [0.05, 0.55, 0.1]);
        };
        for (let phase = 0; phase < 4; phase++) {
          change(sync, phase);
          change(gi, phase);
          step();
          await tick(1);
          step();
        }
        while (sync.pendingProbes > 0) sync.update(7);
        equalGrid(await gi.settle(), sync.grid);
        step();
        equalGrid(mirror, sync.grid);
        assert.equal(gi.pendingProbes, 0);
        assert.equal(gi.update(0).rangeCount, 0, 'pending uploads are reported once');
      });
    }
  });
}

test('a later worker reply waits for the earlier dispatched range', workerTest, async t => {
  const ports = workers(t, 2);
  const gi = createWorkerDiffuseGi(skyOnly, ports);
  const first = ports[0].holdNextReply(), second = ports[1].holdNextReply();
  const before = gi.grid.irradiance.slice();
  const frame = { start: 0, count: 0, complete: false, rays: 0 };
  assert.equal(gi.update(8, frame), frame);
  assert.equal(frame.count, 0);
  const releaseSecond = await second;
  releaseSecond();
  assert.equal(gi.update(8, frame).count, 0);
  assert.deepEqual(gi.grid.irradiance, before);
  const releaseFirst = await first;
  releaseFirst();
  const next = gi.update(8, frame);
  assert.equal(next.start, 0);
  assert.ok(next.count > 0, 'the completed leading range becomes visible');
  equalGrid(await gi.settle(), createDiffuseGi(skyOnly).bake());
});

test('repeated sky changes let a zero-bounce worker sweep reach the end and wrap', workerTest, async t => {
  const ports = workers(t, 1);
  const gi = createWorkerDiffuseGi(skyOnly, ports);
  t.after(() => gi.dispose());
  const frame = { start: 0, count: 0, complete: false, rays: 0 };
  const expected = [[0, 8], [8, 8], [16, 8], [24, 8], [32, 8], [40, 5], [0, 8]];
  let sky = [0.2, 0.3, 0.5];
  for (let phase = 0; phase < expected.length; phase++) {
    const reply = ports[0].holdNextReply();
    assert.equal(gi.update(8, frame).count, 0);
    const release = await reply;
    release();
    const { start, count } = gi.update(0, frame);
    assert.deepEqual([start, count], expected[phase]);
    sky = [0.31 + phase * 0.05, 0.4, 0.55];
    gi.setSky(sky);
  }
  equalGrid(await gi.bake(), createDiffuseGi({ ...skyOnly, sky }).bake());
});

test('a reply held across a sky change never publishes the old solve', workerTest, async t => {
  const ports = workers(t, 1);
  const gi = createWorkerDynamicDiffuseGi(skyOnly, ports);
  const old = ports[0].holdNextReply();
  assert.equal(gi.update(8).changed, 0);
  const releaseOld = await old;
  const sky = [0.7, 0.55, 0.4];
  const fresh = createDiffuseGi({ ...skyOnly, sky }).bake();
  gi.setSky(sky);
  releaseOld();
  do {
    const step = gi.update(8);
    for (let r = 0; r < step.rangeCount; r++) {
      const start = step.starts[r] * 18, end = start + step.counts[r] * 18;
      const actual = bytes(gi.grid.irradiance.subarray(start, end)), expected = bytes(fresh.irradiance.subarray(start, end));
      assert.equal(Buffer.compare(actual, expected), 0, `only current sky light is published in probes ${start / 18} to ${end / 18 - 1}`);
    }
    if (step.complete) break;
    await tick(1);
  } while (!t.signal.aborted);
  equalGrid(gi.grid, fresh);
});

test('a worker that exits in flight falls back locally, reports once and ignores its late reply', workerTest, async t => {
  const ports = workers(t, 2);
  const errors: { worker: number; error: Error }[] = [];
  const options = { ...scene, bounces: 1 };
  const gi = createWorkerDynamicDiffuseGi(options, ports, { onWorkerError: (worker, error) => errors.push({ worker, error }) });
  const lost = ports[0].holdNextReply();
  gi.update(8);
  const releaseLate = await lost;
  await ports[0].worker.terminate();
  releaseLate();
  equalGrid(await gi.settle(), createDiffuseGi(options).bake());
  const sky = [0.4, 0.37, 0.28];
  gi.setSky(sky);
  equalGrid(await gi.settle(), createDiffuseGi({ ...options, sky }).bake());
  assert.equal(errors.length, 1);
  assert.equal(errors[0].worker, 0);
  assert.match(errors[0].error.message, /worker exited/);
});

test('a malformed reply is reported once and its ranges are recomputed by the fallback', workerTest, async t => {
  const ports = workers(t, 1);
  const errors: Error[] = [];
  const gi = createWorkerDiffuseGi(skyOnly, ports, { onWorkerError: (_worker, error) => errors.push(error) });
  const malformed = ports[0].holdNextReply();
  gi.update(8);
  const release = await malformed;
  release(reply => { reply[0] = NaN; });
  equalGrid(await gi.settle(), createDiffuseGi(skyOnly).bake());
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /invalid reply/i);
  await ports[0].worker.terminate();
  assert.equal(errors.length, 1, 'a later exit does not report the same failure again');
});

test('an onWorkerError that throws reaches the console, not the program, and the fallback still settles', workerTest, async t => {
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  const ports = workers(t, 1);
  const gi = createWorkerDiffuseGi(skyOnly, ports, { onWorkerError: () => { throw new RangeError('the listener'); } });
  const malformed = ports[0].holdNextReply();
  gi.update(8);
  const release = await malformed;
  release(reply => { reply[0] = NaN; });
  equalGrid(await gi.settle(), createDiffuseGi(skyOnly).bake());
  await new Promise(resolve => setImmediate(resolve));
  // Thrown out of its microtask, the error would end the program (here, fail the test as an uncaught exception).
  assert.deepEqual(logged.map(([tag, e]) => [tag, (e as Error).message]), [['[zorza]', 'the listener']]);
  await ports[0].worker.terminate();
});

test('disposing an active GI pool rejects settlement and leaves worker ownership with the caller', workerTest, async t => {
  const ports = workers(t, 1);
  const errors: Error[] = [];
  const gi = createWorkerDynamicDiffuseGi(skyOnly, ports, { onWorkerError: (_worker, error) => errors.push(error) });
  const inFlight = ports[0].holdNextReply();
  const rejected = assert.rejects(gi.settle(), /dispos/i);
  const release = await inFlight;
  const before = gi.grid.irradiance.slice();
  gi.dispose();
  gi.dispose();
  await rejected;
  assert.ok(ports[0].worker.threadId > 0);
  release();
  await ports[0].worker.terminate();
  assert.deepEqual(gi.grid.irradiance, before);
  assert.deepEqual(errors, []);
});

test('moving a finite light retains unaffected probes in a settled worker field', workerTest, async t => {
  const left = { kind: 'point', position: [-10, 1, 1], intensity: 3, range: 2 } as const;
  const right = { ...left, position: [10, 1, 1] };
  const options = {
    bounds: { min: [-10, 0.5, 0], max: [10, 0.7, 0.5] }, size: [11, 2, 2],
    maxRayDistance: 2, raysPerProbe: 64, lights: [left],
    meshes: [{ ...box(30, 0.1, 5), position: [0, -0.05, 0], albedo: [0.9, 0.9, 0.9] }],
  } as const;
  const gi = createWorkerDynamicDiffuseGi(options, workers(t, 2));
  const sync = createDynamicDiffuseGi(options);
  equalGrid(await gi.bake(), sync.bake());
  gi.setLight(0, right);
  sync.setLight(0, right);
  assert.equal(gi.isProbeValid(0), false);
  assert.equal(gi.isProbeValid(5), true);
  assert.equal(gi.isProbeValid(10), false);
  assert.equal(gi.pendingProbes, sync.pendingProbes);
  while (sync.pendingProbes > 0) sync.update(7);
  equalGrid(await gi.settle(), sync.grid);
});

test('a live channel that never delivers its reply times out and completes on the main thread', workerTest, async t => {
  const ports = workers(t, 1);
  const errors: Error[] = [];
  const gi = createWorkerDiffuseGi(skyOnly, ports, { timeoutMs: 100, onWorkerError: (_worker, error) => errors.push(error) });
  const silent = ports[0].holdNextReply();
  const finished = gi.settle();
  const releaseLate = await silent;
  equalGrid(await finished, createDiffuseGi(skyOnly).bake());
  assert.ok(ports[0].worker.threadId > 0, 'the application-owned worker did not exit');
  releaseLate();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /tim(?:e|ed)[ -]?out|deadline/i);
});

test('a well-shaped reply with numeric corruption falls back without publishing bad values', workerTest, async t => {
  for (const badValue of [NaN, Number.MAX_VALUE]) {
    await t.test(String(badValue), async sub => {
      const ports = workers(sub, 1);
      const errors: Error[] = [];
      const gi = createWorkerDynamicDiffuseGi(skyOnly, ports, { onWorkerError: (_worker, error) => errors.push(error) });
      const malformed = ports[0].holdNextReply();
      gi.update(8);
      const release = await malformed;
      release(reply => { reply[REPLY_HEADER + 1] = badValue; });
      equalGrid(await gi.settle(), createDiffuseGi(skyOnly).bake());
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /invalid/i);
    });
  }
});

function exchange(port: NodeGiPort, slot: Float64Array<ArrayBuffer>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    function unlisten(): void {
      port.removeEventListener('message', receive);
      port.removeEventListener('error', fault);
    }
    function receive(event: { readonly data: unknown }): void {
      unlisten();
      resolve(event.data);
    }
    function fault(event: { readonly error: Error }): void {
      unlisten();
      reject(event.error);
    }
    port.addEventListener('message', receive);
    port.addEventListener('error', fault);
    port.postMessage(slot, [slot.buffer]);
  });
}

test('the worker rejects malformed requests before solving or gathering', workerTest, async t => {
  const options = { ...skyOnly, size: [2, 2, 2], bounces: 1 };
  const field = new Float64Array(REQUEST_HEADER + 1 + 8 * FIELD_WORDS);
  field.set([2, 1, 1, 1, 1, Number.MAX_VALUE]);
  const cases = [
    ['oversized batch', new Float64Array([2, 0, 5, 0, 1, 3, 5, 7, 9])],
    ['probe owned by another worker', new Float64Array([2, 0, 1, 0, 0])],
    ['probe outside the grid', new Float64Array([2, 0, 1, 0, 9])],
    ['truncated previous field', new Float64Array([2, 1, 1, 1, 1])],
    ['number outside Float32 range in previous field', field],
  ] as const;
  for (const [label, invalid] of cases) {
    await t.test(label, async sub => {
      const [port] = workers(sub, 1);
      port.postMessage({ zorzaGi: PROTOCOL, worker: 1, workers: 2, dynamic: false, options }, []);
      const valid = await exchange(port, new Float64Array([1, 0, 1, 0, 1]));
      assert.ok(valid instanceof Float64Array, 'the same worker accepted a valid direct request');
      const reply = await exchange(port, invalid);
      assert.ok(reply !== null && typeof reply === 'object' && 'zorzaGiError' in reply);
      assert.match(String(reply.zorzaGiError), /invalid|request|field/);
    });
  }
});

test('a shadowed spot bounces off the floor only inside the cone, and rotates identically on workers', workerTest, async t => {
  const spot = { kind: 'spot', position: [0, 2, 0], direction: [0, -2, 0], innerAngle: 0.3, outerAngle: 0.55,
    range: 6, intensity: 30 } as const;
  const options = {
    bounds: { min: [-0.5, 0.5, -0.5], max: [0.5, 1, 0.5] }, size: [3, 3, 3],
    maxRayDistance: 8, raysPerProbe: 128, lights: [spot],
    meshes: [{ ...box(9, 0.1, 9), position: [0, -0.05, 0], albedo: [0.9, 0.4, 0.1] }],
  } as const;
  const errors: Error[] = [];
  const gi = createWorkerDynamicDiffuseGi(options, workers(t, 2), { onWorkerError: (_, e) => errors.push(e) });
  const sync = createDynamicDiffuseGi(options);
  equalGrid(await gi.bake(), sync.bake());
  assert.ok(sync.grid.irradiance.some(v => v > 0));
  const away = { ...spot, direction: [0, 1, 0] };
  let reads = 0;
  gi.setLight(0, { ...away, get direction() { assert.equal(++reads, 1); return away.direction; } });
  sync.setLight(0, away);
  equalGrid(await gi.settle(), sync.bake());
  assert.ok(sync.grid.irradiance.every(v => v === 0));
  assert.throws(() => gi.setLight(0, { ...spot, innerAngle: 1 }), /spot/);
  assert.throws(() => gi.setLight(0, { ...spot, direction: [0,0,0] }), /spot/);
  assert.equal(gi.pendingProbes, 0);
  assert.deepEqual(errors, []);
});

test('worker-local hit slots shade probes on lit faces and corners', workerTest, async t => {
  const options: DiffuseGiOptions = {
    bounds: { min: [-1, 0, -1], max: [1, 1, 1] }, size: [3, 2, 3], raysPerProbe: 64, maxRayDistance: 8,
    meshes: [
      { positions: [-1,0,-1, -1,0,1, 1,0,1, 1,0,-1], indices: [0,1,2, 0,2,3], albedo: [1,0,0] },
      { positions: [-1,0,-1, -1,2,-1, -1,2,1, -1,0,1], indices: [0,1,2, 0,2,3], albedo: [0,1,0] },
    ],
    lights: [{ kind: 'directional', direction: [-1,-2,0], intensity: 3 }],
  };
  const expected = createDiffuseGi(options).bake();
  for (const create of [createWorkerDiffuseGi, createWorkerDynamicDiffuseGi]) {
    const faults: Error[] = [];
    const gi = create(options, workers(t, 2), { onWorkerError: (_, error) => faults.push(error) });
    try {
      equalGrid(await gi.settle(), expected);
      assert.deepEqual(faults, []);
    } finally { gi.dispose(); }
  }
});
