import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCapture, readReplay, replayCapture, type ReplayHost, type ReplayImage, type ReplayMeta,
} from '../../src/devtools/index.ts';
import { createReplayer, InputScript, readBlock } from '../../src/input/recorder.ts';
import { createQueue, EV_KEY_DOWN } from '../../src/input/queue.ts';
import { createPadState } from '../../src/input/gamepad.ts';
import { keyIndexOrRegister } from '../../src/input/codes.ts';

const META: ReplayMeta = { scene: 'hall', sceneHash: 'v7', backend: 'webgpu', width: 4, height: 2, build: 'a1', adapter: 'x' };

/** Twelve frames; D goes down on frames 3 and 8, so the player stands at 1 from frame 3 and at 2 from frame 8. */
function inputBytes(second = 'KeyD'): Uint8Array {
  const script = new InputScript();
  for (let frame = 0; frame < 12; frame++) {
    script.frame(frame * 16);
    if (frame === 3) script.keyDown('KeyD');
    if (frame === 8) script.keyDown(second);
  }
  return script.finish();
}

/** A game whose only state is the player's x: +1 for D, −1 for A. */
function game(bytes: Uint8Array) {
  const replayer = createReplayer(bytes), queue = createQueue(64), pads = createPadState();
  const right = keyIndexOrRegister('KeyD'), left = keyIndexOrRegister('KeyA');
  let x = 0;
  return {
    get x() { return x; },
    step(): void {
      queue.count = 0;
      readBlock(replayer, queue, pads);
      for (let e = 0; e < queue.count; e++) {
        if (queue.kind[e] !== EV_KEY_DOWN) continue;
        x += queue.code[e] === right ? 1 : queue.code[e] === left ? -1 : 0;
      }
    },
    image(tint = 0): ReplayImage {
      return { width: 4, height: 2, data: new Uint8Array(32).map((_, i) => (i + x * 40 + tint) & 255) };
    },
  };
}

function record(options: { pixels?: boolean; bytes?: Uint8Array } = {}): string {
  const bytes = options.bytes ?? inputBytes();
  const capture = createCapture({ meta: META, warmupFrames: 2 });
  const sim = game(bytes);
  capture.input(bytes);
  for (let frame = 0; frame < 12; frame++) {
    sim.step();
    capture.frame(frame * 16, [sim.x, 1, 5], 4, sim.x + 100);
    if (frame === 4 || frame === 10) capture.checkpoint(sim.image(), { keepPixels: options.pixels });
  }
  return capture.finish();
}

function host(changes: { meta?: Partial<ReplayMeta>; bytes?: Uint8Array; tint?: number; revision?: number } = {}) {
  let sim: ReturnType<typeof game> | null = null;
  const calls: number[] = [];
  const value: ReplayHost = {
    meta: { ...META, ...changes.meta },
    reset(input) { sim = game(changes.bytes ?? input!); },
    frame(_recorded, index) {
      sim!.step();
      calls.push(index);
      return { revision: changes.revision ?? 4, state: sim!.x + 100 };
    },
    image: () => sim!.image(changes.tint),
  };
  return { value, calls };
}

test('a replay from the recorded input matches, and draws no further than the last checkpoint', async () => {
  const text = record();
  const file = readReplay(text);
  assert.equal(file.frames.length, 12);
  assert.deepEqual(file.checkpoints.map(c => c.frame), [4, 10]);
  // The player moves at frames 3 and 8.
  assert.deepEqual(file.frames.map(f => f.state), [100, 100, 100, 101, 101, 101, 101, 101, 102, 102, 102, 102]);
  const replay = host({ meta: { build: 'b2' } });
  const result = await replayCapture(text, replay.value);
  assert.equal(result.status, 'match', result.reasons.join());
  assert.deepEqual(result.checkpoints.map(c => [c.frame, c.match]), [[4, true], [10, true]]);
  assert.deepEqual(result.notes, ['build differs: a1 and b2']);
  assert.deepEqual(replay.calls, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('a changed input is refused at the first frame it shows, with no comparison counted', async () => {
  const result = await replayCapture(record(), host({ bytes: inputBytes('KeyA') }).value);
  assert.equal(result.status, 'refused');
  // Frame 4 matched before the change, and it still counts for nothing.
  assert.deepEqual(result.checkpoints, []);
  assert.match(result.reasons[0], /^frame 8: state hash 100, captured 102/);
});

test('another picture is different, and a tolerance of the caller can accept it', async () => {
  const plain = await replayCapture(record(), host({ tint: 1 }).value);
  assert.equal(plain.status, 'different');
  assert.deepEqual(plain.reasons, ['frame 4 differs', 'frame 10 differs']);
  const worst: number[] = [];
  const near = await replayCapture(record({ pixels: true }), host({ tint: 1 }).value, (recorded, replayed) => {
    worst.push(Math.max(...replayed.data.map((v, i) => Math.abs(v - recorded!.data[i]))));
    return worst.at(-1)! <= 1;
  });
  assert.equal(near.status, 'match');
  assert.deepEqual(worst, [1, 1]);
});

test('what cannot be reproduced is refused before anything is drawn', async () => {
  const capture = createCapture({ meta: META, warmupFrames: 0 });
  const onReply = capture.guard('leaderboard reply', (score: number) => score * 2);
  capture.frame(0, [0]);
  assert.equal(onReply(21), 42);
  capture.unreproducible('video', 'screens/intro.mp4');
  capture.checkpoint(game(inputBytes()).image());
  const replay = host();
  const result = await replayCapture(capture.finish(), replay.value);
  assert.equal(result.status, 'refused');
  assert.deepEqual(result.reasons, ['unreproducible callback: leaderboard reply', 'unreproducible video: screens/intro.mp4']);
  assert.deepEqual(replay.calls, []);
});

test('another scene, content, backend, size or revision is refused, as is a capture that is not whole', async () => {
  for (const [meta, expected] of [
    [{ scene: 'yard' }, /scene differs/], [{ sceneHash: 'v8' }, /sceneHash differs/], [{ backend: 'webgl2' }, /backend differs/],
    [{ width: 8 }, /width differs/],
  ] as const) {
    const result = await replayCapture(record(), host({ meta }).value);
    assert.equal(result.status, 'refused');
    assert.match(result.reasons[0], expected);
  }
  assert.match((await replayCapture(record(), host({ revision: 5 }).value)).reasons[0], /frame 0: scene revision 5, captured 4/);

  const short = createCapture({ meta: META, warmupFrames: 0, maxFrames: 2 });
  short.frame(0, []);
  short.checkpoint(game(inputBytes()).image());
  short.frame(16, []);
  short.frame(32, []);
  assert.match((await replayCapture(short.finish(), host().value)).reasons[0], /incomplete: more than maxFrames \(2\)/);

  const full = createCapture({ meta: META, warmupFrames: 0 });
  full.input(new Uint8Array(4), true);
  full.frame(0, []);
  full.checkpoint(game(inputBytes()).image());
  assert.match((await replayCapture(full.finish(), host().value)).reasons[0], /input recorder ran out of space/);

  const blind = createCapture({ meta: META });
  blind.frame(0, []);
  assert.match((await replayCapture(blind.finish(), host().value)).reasons[0], /no checkpoint/);
});

test('bad files and bad values are refused with a message that names the fault', async () => {
  const text = record();
  const edited = JSON.parse(text);
  edited.frames[8].camera[0] = 3;
  assert.throws(() => readReplay(edited), /changed after it was written/);
  const result = await replayCapture(edited, host().value);
  assert.equal(result.status, 'refused');
  assert.throws(() => readReplay('{'), /not JSON/);
  assert.throws(() => readReplay({ format: 'zorzajs.trace' }), /capture\.format must be 'zorzajs\.replay'/);
  assert.throws(() => readReplay({ ...JSON.parse(text), version: 2 }), /version 2 is not version 1/);
  assert.throws(() => readReplay({ ...JSON.parse(text), frames: [{}] }), /capture\.frames\[0\]/);

  const capture = createCapture({ meta: META, warmupFrames: 2 });
  capture.frame(0, [1]);
  assert.throws(() => capture.checkpoint(game(inputBytes()).image()), /part of the warm-up/);
  assert.throws(() => capture.checkpoint({ width: 2, height: 2, data: new Uint8Array(3) }), /width × height × 4/);
  assert.throws(() => capture.frame(NaN, []), /not a finite number/);
  assert.throws(() => capture.frame(0, new Array(17).fill(0)), /17 numbers/);
  assert.throws(() => createCapture({ meta: { ...META, scene: '' } }), /meta\.scene/);
});

test('a replay whose host throws is refused', async () => {
  const replay = host();
  replay.value.reset = () => { throw new Error('the level did not load'); };
  assert.deepEqual((await replayCapture(record(), replay.value)).reasons, ['the level did not load']);
});

