// A build whose builder answers with an error of no refusal (src/pack/workers.ts): the port becomes a suspect and the
// build starts again on another port, once; the suspect fails only when that port prepares the build, and nothing
// fails when no other port can show whose fault it was. Replies of the first attempt are stale (Request.attempt).
// On scripted ports that move what they are sent, as real ones do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PACK_PROTOCOL, shapeWords } from '../../src/pack/protocol.ts';
import { createPackWorkers, type PackWorkerPort, type PackWorkers } from '../../src/pack/workers.ts';
import { textureGlb } from './texture-glb.ts';

const GLB = textureGlb();
type Message = Record<string, unknown>;

class Port implements PackWorkerPort {
  readonly sent: Message[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  postMessage(message: unknown, transfer: ArrayBuffer[]): void {
    this.sent.push(structuredClone(message, { transfer }) as Message);
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: never) => void): void { this.#listeners.get(type)?.delete(listener); }
  fire(type: string, event: unknown): void { for (const listener of [...this.#listeners.get(type) ?? []]) (listener as (e: unknown) => void)(event); }
  reply(type: string, id: unknown, fields: Message = {}): void { this.fire('message', { data: { zorzaPack: PACK_PROTOCOL, type, id, ...fields } }); }
  other(id: unknown, message = 'out of memory'): void { this.reply('error', id, { kind: 'other', message }); }
  last(type: string): Message | undefined { return this.sent.findLast((m) => m.type === type); }
  id(type: string): unknown { return this.last(type)!.id; }
  types(): unknown[] { return this.sent.map((m) => m.type); }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const outcome = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'built'; } catch (e) { return (e as Error).message; } };
const BAND = shapeWords([{ format: 'bc7-rgba-unorm', width: 64, height: 64, channels: 'rgba' }]);
const batch = (): Message => ({ shapes: BAND.slice(), rgba: new Uint8Array(64 * 64 * 4) });
const RESULT = { bytes: new Uint8Array(3), toc: {}, stats: {}, warnings: [] };

function pool(n: number): { ports: Port[]; packer: PackWorkers; failed: [number, string][] } {
  const ports = Array.from({ length: n }, () => new Port()), failed: [number, string][] = [];
  const packer = createPackWorkers(ports, { onWorkerError: (index, error) => failed.push([index, error.message]) });
  return { ports, packer, failed };
}

/** Answers the build request on `port` with prepared, and the finish request that follows with a result. */
function finish(port: Port): void {
  port.reply('prepared', port.id('build'));
  port.reply('result', port.id('finish'), RESULT);
}

test('the suspect fails once another port has prepared the build, and reaches onWorkerError once', async () => {
  const { ports, packer, failed } = pool(2);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }]));
  ports[0].other(ports[0].id('build'), 'the builder broke');
  await tick();
  assert.deepEqual(failed, []);
  assert.deepEqual(ports[0].types(), ['build']);
  assert.equal(ports[1].types().at(-1), 'build');
  finish(ports[1]);
  assert.equal(await build, 'built');
  await tick();
  assert.deepEqual(failed, [[0, 'pack worker 0 failed: the builder broke']]);
  assert.deepEqual(ports[0].types(), ['build', 'close']);
  packer.dispose();
});

test('as many poison builds as ports, and more, take no port: each is refused, and the pool serves the next', async () => {
  for (const n of [2, 3, 4]) {
    const { ports, packer, failed } = pool(n);
    const answered = new Set<unknown>();
    /** Answers every build request not answered yet with other. */
    const poison = (): void => {
      for (const port of ports) {
        const request = port.last('build');
        if (request !== undefined && !answered.has(request.id)) {
          answered.add(request.id);
          port.other(request.id);
        }
      }
    };
    for (let k = 0; k < n + 1; k++) {
      const build = outcome(packer.build([{ file: 'poison.glb', bytes: GLB }]));
      poison();
      await tick();
      poison();
      assert.equal(await build, 'two pack workers failed on this build, the last with: out of memory', `${n} ports, build ${k}`);
    }
    await tick();
    assert.deepEqual(failed, [], `${n} ports`);
    const good = outcome(packer.build([{ file: 'm.glb', bytes: GLB }]));
    finish(ports.find((port) => port.last('build') !== undefined && !answered.has(port.id('build')))!);
    assert.equal(await good, 'built');
    packer.dispose();
  }
});

test('with one port, or transferInputs, nothing shows whose fault it was: the build is refused and the port stays', async () => {
  const one = pool(1);
  const refused = outcome(one.packer.build([{ file: 'm.glb', bytes: GLB }]));
  one.ports[0].other(one.ports[0].id('build'));
  assert.equal(await refused, 'pack worker 0 stopped this build with an error that is no refusal, and no other pack worker is left to try it: out of memory');
  const next = outcome(one.packer.build([{ file: 'm.glb', bytes: GLB }]));
  finish(one.ports[0]);
  assert.equal(await next, 'built');
  await tick();
  assert.deepEqual(one.failed, []);
  one.packer.dispose();
  const two = pool(2);
  const moved = outcome(two.packer.build([{ file: 'm.glb', bytes: GLB.slice() }], { transferInputs: true }));
  two.ports[0].other(two.ports[0].id('build'));
  assert.equal(await moved, 'pack worker 0 stopped this build with an error that is no refusal, and its inputs were moved to that worker, so no other can try it: out of memory');
  assert.deepEqual(two.ports[1].types(), []);
  const after = outcome(two.packer.build([{ file: 'm.glb', bytes: GLB }]));
  finish(two.ports[0]);
  assert.equal(await after, 'built');
  await tick();
  assert.deepEqual(two.failed, []);
  two.packer.dispose();
});

test('a second builder that fails in another way refuses the build, and the suspect stays and is no suspect any more', async () => {
  const { ports, packer, failed } = pool(3);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }]));
  ports[0].other(ports[0].id('build'));
  await tick();
  ports[1].fire('close', {});
  assert.equal(await build, 'pack workers lost the worker that held the build: pack worker 1 closed its port');
  await tick();
  assert.deepEqual(failed.map(([index]) => index), [1]);
  // Port 0 takes the next build, and its batches go to port 2.
  const next = outcome(packer.build([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }));
  ports[0].reply('batches', ports[0].id('build'), { batches: [batch()] });
  ports[2].reply('blocks', ports[2].id('encode'), { blocks: new Uint8Array(64 * 64) });
  finish(ports[0]);
  assert.equal(await next, 'built');
  await tick();
  assert.deepEqual(failed.map(([index]) => index), [1]);
  packer.dispose();
});

test('a suspect takes no batch of the build it is suspected on, and when every other port fails it stays', async () => {
  const { ports, packer, failed } = pool(3);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }));
  ports[0].other(ports[0].id('build'));
  await tick();
  // Port 1 builds again; its two batches go to port 2, then back to port 1, never to port 0, which waits idle.
  ports[1].reply('batches', ports[1].id('build'), { batches: [batch(), batch()] });
  assert.deepEqual(ports[0].types(), ['build']);
  assert.equal(ports[2].types().at(-1), 'encode');
  // The other two fail: no port is left that could show the suspect's fault, and the build is refused.
  ports[2].fire('close', {});
  ports[1].fire('close', {});
  assert.match(await build, /^pack workers lost the worker that held the build: /);
  await tick();
  assert.deepEqual(failed.map(([index]) => index).sort(), [1, 2]);
  const next = outcome(packer.build([{ file: 'm.glb', bytes: GLB }]));
  finish(ports[0]);
  assert.equal(await next, 'built');
  packer.dispose();
});

test('a build whose only other ports fail before it starts again is refused, and its suspect stays', async () => {
  const { ports, packer, failed } = pool(2);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }));
  // Port 1 holds a batch of the first attempt when port 0 answers other: the build waits for it.
  ports[0].reply('batches', ports[0].id('build'), { batches: [batch()] });
  ports[0].other(ports[0].id('build'));
  await tick();
  assert.equal(ports[1].types().at(-1), 'encode');
  ports[1].fire('close', {});
  assert.equal(await build, 'pack worker 0 stopped this build with an error that is no refusal, and no other pack worker is left to try it: out of memory');
  await tick();
  assert.deepEqual(failed.map(([index]) => index), [1]);
  packer.dispose();
});

test('stale blocks of the first attempt are not taken for the same batch of the second', async () => {
  // Attempt 1 on port 0 sends batch 0, which port 1 takes; port 0 answers other; attempt 2 on port 2 sends a batch of
  // the same size; port 1's stale blocks (0xaa) arrive. The finish request carries attempt 2's blocks (0x55).
  const { ports, packer } = pool(3);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }));
  const first = ports[0].id('build');
  ports[0].reply('batches', first, { batches: [batch()] });
  const stale = ports[1].id('encode');
  ports[0].other(first);
  await tick();
  const second = ports[2].id('build');
  assert.notEqual(second, first);
  ports[2].reply('batches', second, { batches: [batch()] });
  ports[1].reply('blocks', stale, { blocks: new Uint8Array(64 * 64).fill(0xaa) });
  await tick();
  const fresh = ports[1].id('encode');
  assert.notEqual(fresh, stale, 'batch 0 of attempt 2 goes to port 1 once it is free');
  ports[1].reply('blocks', fresh, { blocks: new Uint8Array(64 * 64).fill(0x55) });
  ports[2].reply('prepared', second);
  await tick();
  assert.equal((ports[2].last('finish')!.blocks as Uint8Array[])[0][0], 0x55);
  ports[2].reply('result', ports[2].id('finish'), RESULT);
  assert.equal(await build, 'built');
  packer.dispose();
});

test('a suspect that answers again after its error fails as malformed, and the second attempt builds as if it had not', async () => {
  // Port 0 answers other, then sends what a late first attempt could: it answers no request, and fails the port.
  const { ports, packer, failed } = pool(2);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }]));
  const first = ports[0].id('build');
  ports[0].other(first);
  await tick();
  // Port 0 has no request now: any reply from it is malformed and fails it, before the second attempt prepares.
  ports[0].reply('prepared', first);
  await tick();
  assert.deepEqual(failed.map(([index, message]) => [index, message]), [[0, 'pack worker 0 sent a malformed reply']]);
  finish(ports[1]);
  assert.equal(await build, 'built');
  await tick();
  assert.equal(failed.length, 1, 'the suspect, failed already, is not reported again');
  packer.dispose();
});

test('a busy stale encoder is the next builder, the suspect is not asked again, and a second error refuses the build', async () => {
  // Two ports: attempt 1 on port 0, its batch out on port 1, port 0 answers other: attempt 2 waits for port 1.
  const { ports, packer, failed } = pool(2);
  const build = outcome(packer.build([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }));
  const first = ports[0].id('build');
  ports[0].reply('batches', first, { batches: [batch()] });
  const stale = ports[1].id('encode');
  ports[0].other(first);
  await tick();
  assert.equal(ports[1].last('build'), undefined);
  ports[1].reply('blocks', stale, { blocks: new Uint8Array(64 * 64) });
  await tick();
  assert.ok(ports[1].last('build') !== undefined);
  ports[1].other(ports[1].id('build'));
  assert.equal(await build, 'two pack workers failed on this build, the last with: out of memory');
  await tick();
  assert.deepEqual(ports[0].types(), ['build']);
  assert.deepEqual(failed, []);
  packer.dispose();
});
