// node bench/gi/workers.ts [--rounds 9] [--budget 32] [--rays 192] [--bounces 0]
import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  createDiffuseGi, createWorkerDiffuseGi,
  type DiffuseGi, type DiffuseGiGrid, type DiffuseGiUpdateTarget, type WorkerDiffuseGi,
} from '../../src/gi/index.ts';
import { NodeGiPort } from './worker-adapter.ts';
import { states } from './rig.ts';
import { roomSource } from './room-source.ts';

const { values } = parseArgs({ options: {
  rounds: { type: 'string', default: '9' },
  budget: { type: 'string', default: '32' },
  rays: { type: 'string', default: '192' },
  bounces: { type: 'string', default: '0' },
} });

function integer(value: string, name: string, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new RangeError(`${name} must be from ${min} to ${max}`);
  return number;
}

const rounds = integer(values.rounds, 'rounds', 7, 1000);
const bounces = integer(values.bounces, 'bounces', 0, 8);
const source = { ...roomSource(states[0], integer(values.rays, 'rays', 16, 1024)), bounces };
const probes = source.size[0] * source.size[1] * source.size[2];
const budget = integer(values.budget, 'budget', 1, probes);
const skies = [[0.10, 0.15, 0.20], [0.20, 0.25, 0.30]];

type Producer = DiffuseGi | WorkerDiffuseGi;
type Sample = { bakeMs: number; updateMs: number; calls: number; idle: number };

function bytes(field: Float32Array): Buffer {
  return Buffer.from(field.buffer, field.byteOffset, field.byteLength);
}

function checkGrid(actual: DiffuseGiGrid, expected: DiffuseGiGrid): void {
  for (const field of ['irradiance', 'visibility', 'offsets'] as const) {
    assert.ok(actual[field] !== undefined && expected[field] !== undefined);
    assert.equal(Buffer.compare(bytes(actual[field]), bytes(expected[field])), 0, `${field} differs`);
  }
}

// Include both dispatch and collection in update time. Back off when nothing is ready so the driver does not
// compete with the workers. Report wall-clock throughput using bake(), whose driver waits for replies.
async function measure(producer: Producer, sky: readonly number[], workerMode: boolean, out: DiffuseGiUpdateTarget): Promise<Sample> {
  const startBake = performance.now();
  await producer.bake();
  const bakeMs = performance.now() - startBake;
  producer.update(0, out); // Consume any publication left by the completed bake before timing the next sweep.
  producer.setSky(sky);
  let updateMs = 0, calls = 0, idle = 0;
  let changed = 0;
  do {
    const startUpdate = performance.now();
    producer.update(budget, out);
    updateMs += performance.now() - startUpdate;
    calls++;
    changed += out.count;
    if (out.count === 0) {
      idle++;
      if (workerMode && !out.complete) await pause(1);
    }
  } while (!out.complete);
  assert.equal(changed, probes * (bounces + 1), 'each sample collects every probe at every generation');
  return { bakeMs, updateMs, calls, idle };
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[sorted.length >> 1] + sorted[(sorted.length - 1) >> 1]) / 2;
}

function stats(rows: readonly Sample[]) {
  // Amortize calls that dispatch with no publication and calls that collect results over the same probe budget.
  return {
    probesPerSecond: Math.round(median(rows.map(row => probes * 1000 / row.bakeMs))),
    updateMsPerBudget: +median(rows.map(row => row.updateMs * budget / probes)).toFixed(4),
    calls: median(rows.map(row => row.calls)),
    idleCalls: median(rows.map(row => row.idle)),
  };
}

for (const count of [1, 2, 4]) {
  const loadStart = loadavg()[0];
  const syncStart = performance.now();
  const synchronous = createDiffuseGi(source);
  synchronous.bake();
  const syncFirstMs = performance.now() - syncStart;
  const workerStart = performance.now();
  const ports = Array.from({ length: count }, () => new NodeGiPort());
  let asynchronous: WorkerDiffuseGi | undefined;
  try {
    let workerError: unknown;
    asynchronous = createWorkerDiffuseGi(source, ports, { onWorkerError: (_index, error) => { workerError = error; } });
    await asynchronous.bake();
    const workerFirstMs = performance.now() - workerStart;
    checkGrid(asynchronous.grid, synchronous.grid);
    const out = { start: 0, count: 0, complete: false, rays: 0 };
    const sync: Sample[] = [], workers: Sample[] = [];
    // Six full pairs prime the producers, ports and JIT, excluding worker startup from reported samples.
    for (let round = -6; round < rounds; round++) {
      const sky = skies[round & 1];
      let a: Sample, b: Sample;
      if (round & 1) {
        b = await measure(asynchronous, sky, true, out);
        a = await measure(synchronous, sky, false, out);
      } else {
        a = await measure(synchronous, sky, false, out);
        b = await measure(asynchronous, sky, true, out);
      }
      assert.equal(workerError, undefined, 'a throughput sample would include synchronous fallback');
      checkGrid(asynchronous.grid, synchronous.grid);
      if (round >= 0) {
        sync.push(a);
        workers.push(b);
      }
    }
    const baseline = stats(sync), worker = stats(workers);
    const workerMemory = await Promise.all(ports.map(async ({ worker: thread }) => {
      const heap = await thread.getHeapStatistics();
      return { v8HeapUsedBytes: heap.used_heap_size, v8ExternalBytes: heap.external_memory };
    }));
    console.log(JSON.stringify({
      workers: count, rounds, probes, raysPerProbe: source.raysPerProbe, bounces, budget, node: process.version,
      load1m: [loadStart, loadavg()[0]].map(value => +value.toFixed(2)),
      firstBakeWithStartupMs: { synchronous: +syncFirstMs.toFixed(2), worker: +workerFirstMs.toFixed(2) },
      workerMemory,
      synchronous: baseline, worker,
      updateRatio: +median(workers.map((row, i) => row.updateMs / sync[i].updateMs)).toFixed(4),
    }));
  } finally {
    asynchronous?.dispose();
    await Promise.all(ports.map(port => port.close()));
  }
}
