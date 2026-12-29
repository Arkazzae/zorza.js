// A clip marker at the place a state starts at is sent with the first step off that place, once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import { compileGraph, createGraphInstance, advanceGraph, type GraphDesc } from '../../src/anim/graph.ts';
import { createEventQueue, EVENT_CLIP } from '../../src/anim/events.ts';
import { createPose } from '../../src/anim/pose.ts';
import { createAnimModel, createAnimPlayers, type AnimEvent, type PlayOptions } from '../../src/anim/player.ts';
import { humanoid40, humanoidClip, skeletonData, testSink } from './fixtures.ts';

const spec = humanoid40();
const skel = createSkeleton(skeletonData(spec));
const n = skel.jointCount;
const walk = createClip(skel, humanoidClip(spec, 'walk', 1, 30, 0));
const marks = [{ clip: 'walk', time: 0, name: 'start' }, { clip: 'walk', time: 0.5, name: 'middle' }, { clip: 'walk', time: 1, name: 'last' }];

function hero(clips = [walk], events = marks) {
  const players = createAnimPlayers({ timings: false });
  const actor = players.add(createAnimModel('hero', skel, clips, events), testSink(8 * n));
  const heard: string[] = [];
  for (const name of [...new Set(events.map((e) => e.name)), 'end']) actor.on(name, (e: AnimEvent) => { heard.push(e.type); });
  const run = (seconds: number, step = 0.125): string => {
    for (let t = 0; t < seconds - 1e-9; t += step) players.update(step);
    return heard.splice(0).join(' ');
  };
  return { actor, players, run };
}

function played(options: PlayOptions, seconds: number, step?: number): string {
  const { actor, run } = hero();
  actor.play('walk', { fade: 0, ...options });
  return run(seconds, step);
}

test('a clip played once sends its first marker too, in one long step as in short ones', () => {
  assert.equal(played({ loop: false }, 1.5), 'start middle last end');
  assert.equal(played({ loop: false }, 1.5, 1.5), 'start middle last end');
});

test('a looped clip sends it at the start and at every wrap', () => {
  assert.equal(played({}, 2.25), 'start middle last start middle last start');
});

test('a clip played once backwards starts with its last marker', () => {
  assert.equal(played({ loop: false, speed: -1 }, 1.5), 'last middle start end');
});

test('changing between once and looped keeps the place and sends nothing twice', () => {
  const { actor, run } = hero();
  actor.play('walk', { fade: 0 });
  assert.equal(run(0.25), 'start');
  actor.play('walk', { fade: 0, loop: false });
  assert.equal(run(0.375), 'middle');
  actor.play('walk', { fade: 0 });
  assert.equal(run(0.25), '');
  // Changed before anything has played: the first marker is still to come.
  actor.play('walk', { fade: 0, restart: true });
  actor.play('walk', { fade: 0, loop: false });
  assert.equal(run(0.25), 'start');
});

test('a clip at speed 0 sends nothing until it moves', () => {
  const { actor, run } = hero();
  actor.play('walk', { fade: 0, speed: 0 });
  assert.equal(run(1), '');
  actor.play('walk', { speed: 1 });
  assert.equal(run(0.25), 'start');
});

test('a clip of no duration has no step off its start, so it sends no marker', () => {
  const still = { ...walk, name: 'still', duration: 0 };
  const { actor, run } = hero([still], [{ clip: 'still', time: 0, name: 'start' }]);
  actor.play('still', { fade: 0, loop: false });
  assert.equal(run(0.5).replace('end', '').trim(), '');
});

test('graph states entered by a transition, with an offset and on a second layer, send what lies where they start', () => {
  const layer = (offset: number): GraphDesc['layers'][number] => ({
    states: { wait: 'walk', go: 'walk' },
    transitions: [{ from: 'wait', to: 'go', when: ['go'], duration: 0, offset }],
  });
  const events = [{ clip: 'walk', time: 0, name: 'start' }, { clip: 'walk', time: 0.5, name: 'middle' }];
  for (const [offset, expected] of [[0, 'start'], [0.5, 'middle']] as const) {
    for (const layers of [1, 2]) {
      const graph = compileGraph({ params: { go: 'bool' }, events, layers: Array.from({ length: layers }, () => layer(offset)) }, skel, [walk]);
      const gi = createGraphInstance(graph, createPose(n)), queue = createEventQueue(16);
      const step = (): string => {
        queue.count = 0;
        advanceGraph(gi, 0.125, queue, 1);
        return Array.from({ length: queue.count }, (_, i) => (queue.kind[i] === EVENT_CLIP ? `${graph.eventNames[queue.id[i]]}@${queue.layer[i]}` : ''))
          .filter((name) => name).join(' ');
      };
      assert.equal(step(), layers === 1 ? 'start@0' : 'start@0 start@1', `the initial states, ${layers} layers`);
      gi.params[0] = 1;
      step();
      assert.equal(step(), layers === 1 ? `${expected}@0` : `${expected}@0 ${expected}@1`, `entered at ${offset}, ${layers} layers`);
    }
  }
});
