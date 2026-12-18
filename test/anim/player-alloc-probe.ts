// Run by player-alloc.test.ts in processes of its own, under each inlining flag set (test/allocations/flag-sets.ts):
// the taught loop of a model's player allocates nothing a frame. In one period of 16 frames it reaches every branch:
// play of another clip, of the clip that plays (left alone, a new speed), restart, a clip played once and its 'end',
// stop, clip events with listeners, and on a hero with a graph trigger and params. Writing a fraction to params runs
// under default inlining only, unless `--params-all` is given: a setter V8 does not inline boxes its number, which is
// V8's rule for any call.
//
// The harness must not box either: dt comes from an array of tagged numbers (a browser's frame loop hands the engine
// an already boxed timestamp), and the listeners count in a typed array.
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import type { GraphDesc } from '../../src/anim/graph.ts';
import { createAnimModel, createAnimPlayers, type AnimPlayer, type PlayOptions } from '../../src/anim/player.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { humanoid40, humanoidClip, skeletonData, testSink } from './fixtures.ts';

const observer = process.argv.includes('--sites') ? null : 0.01;
// Amortize the fixed cost of reading V8 heap statistics across a full window.
const FRAMES = 100_000;
const params = process.argv.includes('--params-all') || !process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'));

const spec = humanoid40(), skel = createSkeleton(skeletonData(spec));
const clips = [createClip(skel, humanoidClip(spec, 'walk', 1, 30, 0)), createClip(skel, humanoidClip(spec, 'run', 0.8, 30, 1.1))];
const model = createAnimModel('hero', skel, clips, [{ clip: 'walk', time: 0.1, name: 'step' }, { clip: 'run', time: 0.3, name: 'step' }]);
const machine: GraphDesc = {
  params: { speed: 'float', wave: 'trigger' },
  layers: [{
    states: { idle: 'walk', move: { motion: 'run', speed: 'speed' }, greet: { motion: 'walk', loop: false } },
    transitions: [
      { from: 'idle', to: 'move', when: ['speed > 0.1'], duration: 0.1 },
      { from: 'move', to: 'idle', when: ['speed <= 0.1'], duration: 0.1 },
      { from: '*', to: 'greet', trigger: 'wave', duration: 0.1 },
      { from: 'greet', to: 'idle', exitTime: 0.9, duration: 0.1 },
    ],
  }],
};

/** Tagged frame times: reading one hands over the number V8 boxed already. */
const DT: number[] = [{} as unknown as number];
DT.length = 0;
DT.push(0.05);
// As for DT, store fractions as tagged numbers. Otherwise V8 boxes a double field each
// time play reads fade from options with different shapes, even on a reused object.
function withFade(options: PlayOptions, fade: number): PlayOptions {
  return Object.assign(options, { fade });
}
const FAST = withFade({ fade: undefined, speed: 3 }, 0.1), SLOW: PlayOptions = { speed: 2 };
const ONCE: PlayOptions = { loop: false, speed: 8, fade: 0 }, RESTART = withFade({ restart: true, fade: undefined }, 0.15);
const STOP = withFade({ fade: undefined }, 0.1);

function taughtLoop(): (n: number) => void {
  const players = createAnimPlayers({ timings: false });
  const sink = testSink(64 * skel.jointCount, false);
  const heard = new Int32Array(2);
  const heroes: AnimPlayer[] = [];
  for (let i = 0; i < 8; i++) {
    const h = players.add(model, sink);
    h.on('step', () => { heard[0]++; });
    h.on('end', () => { heard[1]++; });
    heroes.push(h);
  }
  const guard = players.add(model, sink);
  guard.setGraph(machine);
  guard.on('step', () => { heard[0]++; });
  const speeds = [0, 0.5, 1, 0.25];
  let f = 0;
  return n => {
    for (let k = 0; k < n; k++, f++) {
      const p = f % 16;
      for (let i = 0; i < heroes.length; i++) {
        const h = heroes[i];
        switch ((p + i) % 16) {
          case 0: h.play('walk', FAST); break;
          case 2: h.play('walk'); break;
          case 3: h.play('walk', SLOW); break;
          case 5: h.play('run', ONCE); break;
          case 9: h.stop(STOP); break;
          case 11: h.play('run'); break;
          case 13: h.play('run', RESTART); break;
        }
      }
      if (params) guard.params.speed = speeds[p & 3];
      if (p === 7) guard.trigger('wave');
      players.update(DT[0]);
    }
    if (heard[0] === 0 || heard[1] === 0) throw new Error('no event reached a listener');
  };
}

await checkExactHeap('the taught loop of eight heroes and one with a graph', taughtLoop(), FRAMES, observer);
