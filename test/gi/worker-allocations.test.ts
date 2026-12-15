import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { test } from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import {
  createWorkerDiffuseGi, createWorkerDynamicDiffuseGi, type DiffuseGiOptions, type DiffuseGiWorkerPort,
} from '../../src/gi/index.ts';
import { serveDiffuseGi } from '../../src/gi/worker.ts';

type Message = (event: { readonly data: unknown }) => void;
type Fault = (event: { readonly message?: string; readonly error?: unknown }) => void;

/** Runs the real worker solver between frames and reuses both transport envelopes. */
class ManualGiPort implements DiffuseGiWorkerPort {
  readonly #request: { data: unknown } = { data: null };
  readonly #response: { data: unknown } = { data: null };
  #pending = false;
  #receive: Message | undefined;
  #solve: Message | undefined;
  dispatched = 0;

  constructor() {
    serveDiffuseGi({
      postMessage: message => {
        this.#response.data = message;
        this.#receive?.(this.#response);
      },
      addEventListener: (_type, listener) => { this.#solve = listener; },
      removeEventListener: () => { this.#solve = undefined; },
    });
  }

  postMessage(message: unknown, _transfer: ArrayBuffer[]): void {
    this.#request.data = message;
    if (message instanceof Float64Array) {
      this.#pending = true;
      this.dispatched++;
    } else {
      this.#solve?.(this.#request);
    }
  }

  addEventListener(type: 'message', listener: Message): void;
  addEventListener(type: 'error' | 'messageerror', listener: Fault): void;
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: Message | Fault): void {
    if (type === 'message') this.#receive = listener as Message;
  }

  removeEventListener(type: 'message', listener: Message): void;
  removeEventListener(type: 'error' | 'messageerror', listener: Fault): void;
  removeEventListener(type: 'message' | 'error' | 'messageerror', _listener: Message | Fault): void {
    if (type === 'message') this.#receive = undefined;
  }

  flush(): void {
    if (!this.#pending) return;
    this.#pending = false;
    this.#solve?.(this.#request);
  }
}

type Sample = { callFrame: { url: string; functionName: string }; selfSize: number; children: Sample[] };

function countSample(node: Sample, frame: string, inside = false): number {
  const here = inside || node.callFrame.functionName === frame;
  const own = here && (frame === 'samplerPositiveControl' || node.callFrame.url.includes('/src/')) ? node.selfSize : 0;
  let bytes = own;
  for (const child of node.children) bytes += countSample(child, frame, here);
  return bytes;
}

const retained: Uint8Array[] = [];
function samplerPositiveControl(): void {
  for (let i = 0; i < 64; i++) retained[i & 7] = new Uint8Array(256);
}

const WINDOW = 600, MAX_WINDOWS = 12;

test('warm GI worker sweeps and spatial updates dispatch and collect with no sampled engine allocations', { timeout: 30_000 }, async t => {
  const options: DiffuseGiOptions = {
    bounds: { min: [-1, 0.3, -1], max: [1, 1.7, 1] }, size: [3, 3, 3], raysPerProbe: 32, maxRayDistance: 4, bounces: 1,
    meshes: [{ ...box(3, 0.1, 3), position: [0, -0.05, 0], albedo: [0.65, 0.6, 0.55] }], lights: [], sky: [0.2, 0.3, 0.4],
  };
  const plainPort = new ManualGiPort(), spatialPort = new ManualGiPort();
  const plain = createWorkerDiffuseGi(options, [plainPort]), spatial = createWorkerDynamicDiffuseGi(options, [spatialPort]);
  t.after(() => { plain.dispose(); spatial.dispose(); });
  const frame = { start: 0, count: 0, complete: false, rays: 0 }, skies = [[0.21, 0.3, 0.4], [0.19, 0.3, 0.4]];
  let plainSky = 0, spatialSky = 0, plainCollected = 0, spatialCollected = 0;

  function runEngineUpdate(): void {
    const group = plain.update(8, frame);
    const ranges = spatial.update(8);
    plainCollected += group.count;
    spatialCollected += ranges.count;
  }

  function frames(count: number): void {
    for (let i = 0; i < count; i++) {
      if (!plain.pendingProbes) plain.setSky(skies[plainSky ^= 1]);
      if (!spatial.pendingProbes) spatial.setSky(skies[spatialSky ^= 1]);
      runEngineUpdate();
      plainPort.flush();
      spatialPort.flush();
    }
  }

  frames(5 * WINDOW);
  const session = new Session();
  session.connect();
  let bytes = -1, windows = 0;
  try {
    while (bytes !== 0 && windows < MAX_WINDOWS) {
      windows++;
      await session.post('HeapProfiler.startSampling', {
        samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
      });
      const plainSolves = plainCollected, spatialSolves = spatialCollected;
      const plainBatches = plainPort.dispatched, spatialBatches = spatialPort.dispatched;
      frames(WINDOW);
      assert.ok(plainCollected - plainSolves > WINDOW && spatialCollected - spatialSolves > WINDOW, 'both producers collected replies');
      assert.ok(plainPort.dispatched > plainBatches && spatialPort.dispatched > spatialBatches, 'both producers dispatched work');
      samplerPositiveControl();
      const { profile } = await session.post('HeapProfiler.stopSampling');
      bytes = countSample(profile.head, 'runEngineUpdate');
      assert.ok(countSample(profile.head, 'samplerPositiveControl') > 0, 'the heap sampler recorded the positive control');
    }
  } finally {
    session.disconnect();
  }
  assert.equal(bytes, 0, `engine bytes sampled in the last of ${windows} windows of ${WINDOW} frames`);
});
