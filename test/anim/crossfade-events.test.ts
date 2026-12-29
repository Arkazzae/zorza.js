// The exit and enter events of world.crossfade: each is read exactly once, after the next update, wherever between two
// updates the call was made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClip } from '../../src/anim/clip.ts';
import { EVENT_STATE_ENTER, EVENT_STATE_EXIT } from '../../src/anim/events.ts';
import { compileGraph } from '../../src/anim/graph.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createAnimWorld, type AnimInstance, type AnimWorld } from '../../src/anim/world.ts';
import { humanoid40, humanoidClip, skeletonData } from './fixtures.ts';

const spec = humanoid40();
const skel = createSkeleton(skeletonData(spec));
const graph = compileGraph({
  layers: [{ states: { a: 'A', b: 'B' } }],
}, skel, [createClip(skel, humanoidClip(spec, 'A', 2, 30, 0)), createClip(skel, humanoidClip(spec, 'B', 2, 30, 1))]);
const DT = 1 / 60;
const [A, B] = [0, 1];

/** What the queue holds, as "exit 0, enter 1". */
const read = (world: AnimWorld): string => Array.from({ length: world.events.count }, (_, i) => {
  const kind = world.events.kind[i];
  return `${kind === EVENT_STATE_EXIT ? 'exit' : kind === EVENT_STATE_ENTER ? 'enter' : kind} ${world.events.id[i]}`;
}).join(', ');

function start(capacity?: number): { world: AnimWorld; inst: AnimInstance } {
  const world = createAnimWorld(capacity === undefined ? {} : { eventCapacity: capacity });
  const inst = world.add(skel, { graph });
  world.update(DT);
  return { world, inst };
}

test('a crossfade between two updates is read after the next one, and once', () => {
  const { world, inst } = start();
  world.crossfade(inst, 0, B, 0.2);
  world.update(DT);
  assert.equal(read(world), 'exit 0, enter 1');
  assert.equal(world.stats.events, 2);
  world.update(DT);
  assert.equal(read(world), '');
});

test('two crossfades before one update are both read, in their order', () => {
  const { world, inst } = start();
  world.crossfade(inst, 0, B, 0.2);
  world.crossfade(inst, 0, A, 0.2);
  world.update(DT);
  assert.equal(read(world), 'exit 0, enter 1, exit 1, enter 0');
});

test('a crossfade inside the loop that reads the events is not met by that loop', () => {
  const { world, inst } = start();
  world.crossfade(inst, 0, B, 0.2);
  const seen: string[] = [];
  for (let frame = 0; frame < 4; frame++) {
    world.update(DT);
    const q = world.events;
    for (let i = 0; i < q.count; i++) {
      seen.push(`${frame}:${q.kind[i] === EVENT_STATE_ENTER ? 'enter' : 'exit'} ${q.id[i]}`);
      if (q.kind[i] === EVENT_STATE_ENTER && q.id[i] === B) world.crossfade(inst, 0, A, 0.2);
    }
  }
  assert.deepEqual(seen, ['0:exit 0', '0:enter 1', '1:exit 1', '1:enter 0']);
});

test('what does not fit is counted as dropped by the update that delivers it', () => {
  const { world, inst } = start(3);
  world.crossfade(inst, 0, B, 0.2);
  world.crossfade(inst, 0, A, 0.2);
  world.update(DT);
  assert.equal(read(world), 'exit 0, enter 1, exit 1');
  assert.equal(world.events.dropped, 1);
  assert.equal(world.stats.eventsDropped, 1);
  world.update(DT);
  assert.equal(world.events.dropped, 0);
});

test('a larger queue set between a crossfade and the update keeps its events', () => {
  const { world, inst } = start(2);
  world.crossfade(inst, 0, B, 0.2);
  world.setEventCapacity(8);
  world.crossfade(inst, 0, A, 0.2);
  world.update(DT);
  assert.equal(read(world), 'exit 0, enter 1, exit 1, enter 0');
});

test('setGraph takes the unread crossfade events of its instance with it, and no other', () => {
  const { world, inst } = start();
  const other = world.add(skel, { graph });
  world.update(DT);
  world.crossfade(inst, 0, B, 0.2);
  world.crossfade(other, 0, B, 0.2);
  world.setGraph(inst, graph);
  world.update(DT);
  assert.equal(read(world), 'exit 0, enter 1');
  assert.equal(world.events.instance[0], other.id);
  assert.equal(world.events.instance[1], other.id);
});
