// What the pack workers' pool keeps of a build's inputs (src/pack/workers.ts): its copy, without transferInputs, only
// until the builder has prepared the build, and nothing once the build is refused or the pool disposed, whatever a
// port still holds of the build. Measured as the ArrayBuffers of the process after a full collection, with 64 MiB of
// input whose caller has let go of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PACK_PROTOCOL, shapeWords } from '../../src/pack/protocol.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';

const MiB = 2 ** 20, SIZE = 64 * MiB;
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** A port that moves what it is sent, as a real one does, and keeps only each message's type and id. */
class MovingPort implements PackWorkerPort {
  readonly sent: { type: unknown; id: unknown }[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  postMessage(message: unknown, transfer: ArrayBuffer[]): void {
    structuredClone(undefined, { transfer });
    const m = message as Record<string, unknown>;
    this.sent.push({ type: m.type, id: m.id });
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: never) => void): void { this.#listeners.get(type)?.delete(listener); }
  reply(type: string, id: unknown, fields: Record<string, unknown> = {}): void {
    for (const listener of [...this.#listeners.get('message') ?? []]) (listener as (e: unknown) => void)({ data: { zorzaPack: PACK_PROTOCOL, type, id, ...fields } });
  }
  last(type: string): unknown { return this.sent.findLast((m) => m.type === type)!.id; }
}

/** MiB of ArrayBuffers the process holds after a full collection. */
async function held(): Promise<number> {
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
  return process.memoryUsage().arrayBuffers / MiB;
}

/** A build of 64 MiB that only this call held, on a pool of two moving ports. */
function started(options: Record<string, unknown> = {}): { ports: MovingPort[]; build: Promise<unknown>; dispose(): void } {
  const ports = [new MovingPort(), new MovingPort()];
  const packer = createPackWorkers(ports, { onWorkerError: () => { /* Not read. */ } });
  const build = packer.build([{ file: 'm.glb', bytes: new Uint8Array(SIZE) }], options);
  build.catch(() => { /* Read where it matters. */ });
  return { ports, build, dispose: () => packer.dispose() };
}

const batch = (): Record<string, unknown> => ({
  shapes: shapeWords([{ format: 'bc7-rgba-unorm', width: 64, height: 64, channels: 'rgba' }]), rgba: new Uint8Array(64 * 64 * 4),
});

test('the pool keeps its copy of a build\'s inputs until the builder has prepared it, not while it finishes', async () => {
  const base = await held();
  const { ports, build, dispose } = started();
  // The copy it keeps, so that the build can start again on another port: the measure sees it.
  assert.ok(await held() - base > 56, 'the copy is kept while the builder prepares');
  ports[0].reply('prepared', ports[0].last('build'));
  // No batch: the finish request is out on port 0, which holds it.
  assert.equal(ports[0].sent.at(-1)!.type, 'finish');
  assert.ok(await held() - base < 8, `${(await held() - base).toFixed(1)} MiB held while the build finishes`);
  ports[0].reply('result', ports[0].last('finish'), { bytes: new Uint8Array(3), toc: {}, stats: {}, warnings: [] });
  await build;
  dispose();
});

test('a refused build keeps none of its inputs while an encoder still holds one of its batches', async () => {
  const base = await held();
  const { ports, build, dispose } = started({ compress: ['bc'] });
  const id = ports[0].last('build');
  ports[0].reply('batches', id, { batches: [batch()] });
  assert.equal(ports[1].sent.at(-1)!.type, 'encode');
  ports[0].reply('error', id, { kind: 'glb', message: 'refused' });
  assert.equal((await build.catch((e: Error) => e) as Error).message, 'refused');
  assert.ok(await held() - base < 8, `${(await held() - base).toFixed(1)} MiB held after the refusal`);
  dispose();
});

test('a disposed pool keeps none of the inputs of the build it ran', async () => {
  const base = await held();
  const { ports, dispose } = started();
  assert.equal(ports[0].sent.at(-1)!.type, 'build');
  dispose();
  assert.ok(await held() - base < 8, `${(await held() - base).toFixed(1)} MiB held after dispose`);
});
