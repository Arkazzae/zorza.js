import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { makeStreamGlb } from '../../bench/gen/stream-glb.ts';
import { createStreamFlight } from '../../bench/harness/stream-flight.ts';
import { STREAM_SHOT, STREAM_TILE_COUNT, STREAM_TILE_FRAMES, streamTileAt } from '../../bench/shared/stream-scene.ts';

test('stream starts assets during the flight and gives replay the same active tile', async () => {
  const started: number[] = [];
  const shown: number[] = [];
  let release!: () => void;
  let time = 0;
  const giveTile = new Promise<void>(resolve => { release = resolve; });
  const flight = createStreamFlight(async tile => {
    started.push(tile);
    if (tile === 1) await giveTile;
    return () => { shown.push(tile); };
  }, () => ++time);
  await flight.prepareFrame(0);
  flight.submitted(0, ++time);
  flight.step(STREAM_SHOT);
  await setImmediate();
  assert.deepEqual(started, [0]);
  const firstApproach = STREAM_TILE_FRAMES - 4;
  flight.step(firstApproach);
  await setImmediate();
  assert.deepEqual(started, [0, 1]);
  flight.step(STREAM_TILE_FRAMES);
  flight.submitted(STREAM_TILE_FRAMES, ++time);
  assert.deepEqual(shown, [0]);
  release();
  await setImmediate();
  flight.step(STREAM_TILE_FRAMES + 2);
  flight.submitted(STREAM_TILE_FRAMES + 2, ++time);
  for (let tile = 2; tile < STREAM_TILE_COUNT; tile++) {
    const frame = tile * STREAM_TILE_FRAMES;
    flight.step(frame - 4);
    await setImmediate();
    assert.equal(shown.at(-1), tile - 1);
    flight.step(frame);
    flight.submitted(frame, ++time);
  }
  assert.equal(streamTileAt(420), 15);
  assert.equal(flight.report().tiles.length, STREAM_TILE_COUNT);
  assert.equal(flight.report().tiles[1].firstFrame, STREAM_TILE_FRAMES + 2);
  assert.equal(flight.report().tiles.at(-1)?.firstFrame, (STREAM_TILE_COUNT - 1) * STREAM_TILE_FRAMES);
  await flight.prepareFrame(STREAM_SHOT);
  assert.equal(shown.at(-1), 0);
  assert.equal(started.length, STREAM_TILE_COUNT);
});

test('the flight reports an asset failure without an unhandled rejection in the frame loop', async () => {
  const flight = createStreamFlight(async tile => {
    if (tile > 0) throw new Error('test asset is missing');
    return () => {};
  }, () => 1);
  await flight.prepareFrame(0);
  flight.step(STREAM_TILE_FRAMES);
  await assert.rejects(() => flight.prepareFrame(STREAM_TILE_FRAMES), /stream tile 1: test asset is missing/);
  assert.equal(flight.report().tiles[1].error, 'test asset is missing');
});

test('stream assets are deterministic, with different geometry at different route positions', () => {
  const first = makeStreamGlb(0);
  const last = makeStreamGlb(STREAM_TILE_COUNT - 1);
  assert.equal(new DataView(first.buffer, first.byteOffset).getUint32(0, true), 0x46546c67);
  assert.deepEqual(makeStreamGlb(0), first);
  assert.notDeepEqual(first, last);
});
