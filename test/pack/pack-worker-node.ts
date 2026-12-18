// A pack worker on a Node worker thread for test/pack/workers.test.ts: servePack over the MessagePort it is given,
// honest, or misbehaving in the way `mode` names, at its first request of the kind the mode acts on.
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { PACK_PROTOCOL, shapeWords } from '../../src/pack/protocol.ts';
import { servePack } from '../../src/pack/worker.ts';
import { FLOOD_BYTES, FLOOD_MESSAGES } from './workers-flood.ts';

export type WorkerMode =
  | 'honest'
  /** Encode requests: blocks one byte short; an error that is no refusal; no answer; process.exit; an uncaught throw; a reply to another id. */
  | 'short-blocks' | 'encode-error' | 'encode-silent' | 'encode-exit' | 'encode-throw' | 'encode-wrong-id'
  /** Build requests: no answer; a batch's texels one texel short; a batch larger than the budget allows; process.exit after its first batches. */
  | 'build-silent' | 'build-short-band' | 'build-oversize' | 'build-exit'
  /** Build requests: its first batches message one band of a whole 1024 × 1024 ASTC 4 × 4 level. */
  | 'build-tall-band'
  /** Build requests: every one refused with an error of kind 'other', which is no refusal of the build. */
  | 'build-other'
  /** Build requests: those whose first input is poison.glb refused with an error of kind 'other'; honest otherwise. */
  | 'build-poison'
  /**
   * The first build request: a malformed reply (the port fails), then FLOOD_MESSAGES batches messages of FLOOD_BYTES of
   * texels each, transferred, as fast as it can, and 'flooded' on the worker's parent port. It serves nothing.
   */
  | 'build-flood';

const { port, mode } = workerData as { port: MessagePort; mode: WorkerMode };
type Listener = (event: { readonly data: unknown }) => void;
let acted = false;

/** The first request of `kind`: true once, when the mode acts on it. */
function first(kind: string, data: unknown): boolean {
  if (acted || (data as { type?: unknown })?.type !== kind) return false;
  acted = true;
  return true;
}

servePack({
  postMessage(message: unknown, transfer: ArrayBuffer[]) {
    const m = message as Record<string, unknown>;
    if (mode === 'short-blocks' && m.type === 'blocks' && !acted) {
      acted = true;
      const blocks = (m.blocks as Uint8Array).slice(1);
      port.postMessage({ ...m, blocks }, [blocks.buffer]);
      return;
    }
    if (mode === 'encode-wrong-id' && m.type === 'blocks' && !acted) {
      acted = true;
      port.postMessage({ ...m, id: (m.id as number) + 1000 }, transfer);
      return;
    }
    if (mode === 'build-short-band' && m.type === 'batches' && !acted) {
      acted = true;
      const [batch, ...rest] = m.batches as { shapes: Uint32Array; rgba: Uint8Array }[];
      const short = batch.rgba.slice(0, batch.rgba.byteLength - 4);
      port.postMessage({ ...m, batches: [{ ...batch, rgba: short }, ...rest] }, [batch.shapes.buffer as ArrayBuffer, short.buffer, ...rest.flatMap((x) => [x.shapes.buffer as ArrayBuffer, x.rgba.buffer as ArrayBuffer])]);
      return;
    }
    if (mode === 'build-tall-band' && m.type === 'batches' && !acted) {
      acted = true;
      // One band of a whole 1024 × 1024 level, where bandTexels cuts bands of one block row or a few.
      const shapes = shapeWords([{ format: 'astc-4x4-unorm', width: 1024, height: 1024, channels: 'rgba' }]), rgba = new Uint8Array(1024 * 1024 * 4);
      port.postMessage({ ...m, batches: [{ shapes, rgba }] }, [shapes.buffer, rgba.buffer]);
      return;
    }
    if (mode === 'build-oversize' && m.type === 'batches' && !acted) {
      acted = true;
      // A batch of a 2048 × 2048 BC7 level: 16 MiB of texels, past the bound the test's budget gives.
      const shapes = shapeWords([{ format: 'bc7-rgba-unorm', width: 2048, height: 2048, channels: 'rgba' }]), rgba = new Uint8Array(2048 * 2048 * 4);
      port.postMessage({ ...m, batches: [{ shapes, rgba }] }, [shapes.buffer, rgba.buffer]);
      return;
    }
    port.postMessage(message, transfer);
    if (mode === 'build-exit' && m.type === 'batches') process.exit(3);
  },
  addEventListener(_type: 'message', listener: Listener) {
    port.addEventListener('message', (event) => {
      const data = (event as unknown as { data: unknown }).data;
      if (mode === 'encode-error' && first('encode', data)) {
        port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'error', id: (data as { id: number }).id, kind: 'other', message: 'the encoder broke' });
        return;
      }
      if (mode === 'build-poison' && (data as { type?: unknown })?.type === 'build' && (data as { inputs: { file: string }[] }).inputs[0]?.file === 'poison.glb') {
        port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'error', id: (data as { id: number }).id, kind: 'other', message: 'out of memory' });
        return;
      }
      if (mode === 'build-other' && (data as { type?: unknown })?.type === 'build') {
        port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'error', id: (data as { id: number }).id, kind: 'other', message: 'the builder broke' });
        return;
      }
      if (mode === 'build-flood' && first('build', data)) {
        port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'prepared', id: (data as { id: number }).id + 1000 });
        for (let i = 0; i < FLOOD_MESSAGES; i++) {
          const shapes = shapeWords([{ format: 'bc7-rgba-unorm', width: 64, height: 128, channels: 'rgba' }]), rgba = new Uint8Array(FLOOD_BYTES);
          port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'batches', id: (data as { id: number }).id, batches: [{ shapes, rgba }] }, [shapes.buffer, rgba.buffer]);
        }
        parentPort?.postMessage('flooded');
        return;
      }
      if ((mode === 'encode-silent' && first('encode', data)) || (mode === 'build-silent' && first('build', data))) return;
      if (mode === 'encode-exit' && first('encode', data)) process.exit(2);
      if (mode === 'encode-throw' && first('encode', data)) throw new Error('uncaught in the worker');
      listener({ data });
    });
  },
  start() { port.start(); },
});
// Serving: the test may start (a worker still loading its modules would count against a short timeoutMs).
parentPort?.postMessage('ready');
