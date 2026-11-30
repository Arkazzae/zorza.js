// Animation CPU bench (not a test): 200 characters animated every frame,
// CPU ms per stage from the world's own timers, median of several runs.
//
//   node test/anim/bench.ts [--count 200] [--frames 300] [--runs 5] [--only <substring>]
//
// Rigs: a synthetic 40-joint humanoid (every joint animated, 30 keys/s), the
// procedural test character from examples/shared (35 joints) and, when
// ZORZA_TEST_PACK names a pack with a skinned model and two clips, that rig. Clips raw
// ('sampled-f32') and compressed ('reduced-q16'). Scenarios:
//   single    one clip per character
//   blend2    a 1D blend of two clips (two samples and one blend per frame)
//   layered   blend2 + an upper-body override layer + an additive layer
//   ik+look   single + two-bone IK on both arms + a 3-joint look-at

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPack, type ClipData, type SkeletonData } from '../../src/asset/pack-reader.ts';
import {
  compileGraph, createAnimWorld, createClip, createSkeleton, type AnimClip, type AnimTimings, type GraphDesc, type JointSink, type Skeleton,
} from '../../src/anim/index.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { humanoid40, humanoidClip, skeletonData } from './fixtures.ts';
import { proceduralCharacter } from '../../examples/shared/procedural-character.ts';

const { values } = parseArgs({
  options: {
    count: { type: 'string', default: '200' },
    frames: { type: 'string', default: '300' },
    runs: { type: 'string', default: '5' },
    only: { type: 'string', default: '' },
  },
});
const COUNT = Number(values.count), FRAMES = Number(values.frames), RUNS = Number(values.runs);

interface Rig {
  name: string;
  data: SkeletonData;
  skel: Skeleton;
  raw: ClipData[];
  /** Joint names for the layered/procedural scenarios. */
  upper: string;
  arms: [string, string, string][];
  look: string[];
}

async function rigs(): Promise<Rig[]> {
  const spec = humanoid40();
  const hdata = skeletonData(spec);
  const human: Rig = {
    name: 'humanoid40', data: hdata, skel: createSkeleton(hdata),
    raw: [humanoidClip(spec, 'A', 2, 30, 0), humanoidClip(spec, 'B', 1.6, 30, 1.3)],
    upper: 'Spine1', arms: [['UpperArm.L', 'Forearm.L', 'Hand.L'], ['UpperArm.R', 'Forearm.R', 'Hand.R']], look: ['Spine2', 'Neck', 'Head'],
  };
  const pc = proceduralCharacter();
  const mannequin: Rig = {
    name: 'mannequin35', data: pc.skeleton, skel: createSkeleton(pc.skeleton), raw: [pc.clips[0], pc.clips[2]],
    upper: 'spine', arms: [['upper_arm.L', 'forearm.L', 'hand.L'], ['upper_arm.R', 'forearm.R', 'hand.R']], look: ['chest', 'neck', 'head'],
  };
  const out = [human, mannequin];
  const file = process.env.ZORZA_TEST_PACK ?? '';
  if (file && existsSync(file)) {
    const pack = await openPack(new Uint8Array(readFileSync(file)));
    const model = pack.toc.models.find((m) => m.skeleton >= 0 && m.clips.length >= 2);
    if (model) {
      const bdata = await pack.skeleton(model.skeleton);
      out.push({
        name: `asset${bdata.jointCount}`, data: bdata, skel: createSkeleton(bdata),
        raw: [await pack.clip(model.clips[0]), await pack.clip(model.clips[1])],
        upper: 'Spine', arms: [['UpperArm.L', 'Forearm.L', 'Hand.L'], ['UpperArm.R', 'Forearm.R', 'Hand.R']], look: ['Chest', 'Neck', 'Head'],
      });
    }
  }
  return out;
}

function graphFor(scenario: string, a: string, b: string, upper: string): GraphDesc {
  if (scenario === 'single' || scenario === 'ik+look') return { layers: [{ states: { s: a } }] };
  const base = { states: { s: { motion: { blend1d: 'x', points: [{ at: 0, motion: a }, { at: 1, motion: b }] } } } };
  if (scenario === 'blend2') return { params: { x: { type: 'float', value: 0.5 } }, layers: [base] };
  return {
    params: { x: { type: 'float', value: 0.5 } },
    layers: [
      base,
      { blend: 'override', weight: 0.7, mask: [upper], states: { s: b } },
      { blend: 'additive', weight: 0.5, states: { s: { motion: { clip: a, reference: 'first' } } } },
    ],
  };
}

function median(xs: number[]): number {
  const s = xs.slice().sort((p, q) => p - q);
  return s[Math.floor(s.length / 2)];
}

const KEYS: (keyof AnimTimings)[] = ['logic', 'sample', 'blend', 'hierarchy', 'procedural', 'output', 'total'];

async function main(): Promise<void> {
  const rows: string[] = [];
  for (const rig of await rigs()) {
    for (const encoding of ['raw', 'reduced']) {
      const clips: AnimClip[] = rig.raw.map((c) => {
        if (encoding === 'raw') return createClip(rig.skel, c);
        const r = compressClip(rig.data, c);
        return createClip(rig.skel, { ...r.fields, name: c.name, skeleton: 0, duration: c.duration });
      });
      for (const scenario of ['single', 'blend2', 'layered', 'ik+look']) {
        const label = `${rig.name} ${encoding} ${scenario}`;
        if (values.only && !label.includes(values.only)) continue;
        const graph = compileGraph(graphFor(scenario, clips[0].name, clips[1].name, rig.upper), rig.skel, clips);
        const n = rig.skel.jointCount;
        const sink: JointSink & { high: number } = {
          joints: new Float32Array(COUNT * n * 12), high: 0,
          markJoints() {},
          allocateJoints(c: number) { const f = this.high; this.high += c; return f; },
        };
        if (rig.name.startsWith('asset') && rig.skel.index.get('Spine') === undefined) continue;
        const perRun: number[][] = KEYS.map(() => []);
        for (let run = 0; run < RUNS; run++) {
          const world = createAnimWorld();
          for (let i = 0; i < COUNT; i++) {
            const inst = world.add(rig.skel, { graph, sink });
            inst.graph!.layers[0].phase = (i * 0.618) % 1;
            if (scenario === 'ik+look') {
              for (const [r, m, e] of rig.arms) {
                const ik = world.addTwoBoneIK(inst, { root: r, mid: m, end: e });
                ik.target.set([r.endsWith('L') ? 0.3 : -0.3, 0.9, 0.3]);
              }
              const la = world.addLookAt(inst, { chain: rig.look.map((joint) => ({ joint })) });
              la.target.set([0.5, 1.2, 1]);
            }
          }
          sink.high = 0;
          const dt = 1 / 60;
          for (let f = 0; f < 60; f++) world.update(dt); // warm-up
          const sums = new Float64Array(KEYS.length);
          for (let f = 0; f < FRAMES; f++) {
            world.update(dt);
            for (let k = 0; k < KEYS.length; k++) sums[k] += world.stats.ms[KEYS[k]];
          }
          for (let k = 0; k < KEYS.length; k++) perRun[k].push(sums[k] / FRAMES);
        }
        const med = KEYS.map((_, k) => median(perRun[k]));
        rows.push(`${label.padEnd(32)} ${KEYS.map((k, i) => `${k} ${med[i].toFixed(3)}`).join('  ')}`);
        console.log(rows[rows.length - 1]);
      }
    }
  }
  console.log(`\n${COUNT} characters, ${FRAMES} frames × ${RUNS} runs, median of per-run means (ms per frame), node ${process.version}`);
}

await main();
