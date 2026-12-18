import { checkExactHeap } from '../allocations/exact-heap.ts';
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

const options: DiffuseGiOptions = {
  bounds: { min: [-1, 0.3, -1], max: [1, 1.7, 1] }, size: [3, 3, 3], raysPerProbe: 32, maxRayDistance: 4, bounces: 1,
  meshes: [{ ...box(3, 0.1, 3), position: [0, -0.05, 0], albedo: [0.65, 0.6, 0.55] }], lights: [], sky: [0.2, 0.3, 0.4],
};
const plainPort = new ManualGiPort(), spatialPort = new ManualGiPort();
const plain = createWorkerDiffuseGi(options, [plainPort]), spatial = createWorkerDynamicDiffuseGi(options, [spatialPort]);
const frame = { start: 0, count: 0, complete: false, rays: 0 }, skies = [[0.21, 0.3, 0.4], [0.19, 0.3, 0.4]];
let plainSky = 0, spatialSky = 0, plainCollected = 0, spatialCollected = 0;

function runEngineUpdate(): void {
  const group = plain.update(8, frame);
  const ranges = spatial.update(8);
  plainCollected += group.count;
  spatialCollected += ranges.count;
}

function frames(count: number): void {
  const plainSolves = plainCollected, spatialSolves = spatialCollected;
  const plainBatches = plainPort.dispatched, spatialBatches = spatialPort.dispatched;
  for (let i = 0; i < count; i++) {
    if (!plain.pendingProbes) plain.setSky(skies[plainSky ^= 1]);
    if (!spatial.pendingProbes) spatial.setSky(skies[spatialSky ^= 1]);
    runEngineUpdate();
    plainPort.flush();
    spatialPort.flush();
  }
  // The heap observer also makes single-frame calls between full windows.
  if (count < 600) return;
  if (!(plainCollected - plainSolves > count && spatialCollected - spatialSolves > count)) throw new Error('both producers collected replies');
  if (!(plainPort.dispatched > plainBatches && spatialPort.dispatched > spatialBatches)) throw new Error('both producers dispatched work');
}

try {
  frames(50_000);
  await checkExactHeap('GI worker sweeps and spatial updates', frames, 600, 'empty');
} finally {
  plain.dispose();
  spatial.dispose();
}
