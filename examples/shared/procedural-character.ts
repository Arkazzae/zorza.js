// A rigged test character built entirely in code: a 35-joint mannequin
// (spine, neck, head with eyes, a ponytail, arms with hands, legs with feet,
// a six-joint tail), a skinned mesh of tapered capsules, and five generated
// looping clips. It gives the animation examples a rig with every kind of
// chain (IK limbs, a look-at chain, spring chains) and no external asset.
//
// Units are metres, +Y up, facing +Z (glTF). The rest pose is a T-pose with
// identity joint rotations, so bind space equals model space.

import type { ClipData, SkeletonData } from '../../src/asset/pack-reader.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { beginSubmesh, builder, finish, grid, type MeshBuilder } from './mesh-gen.ts';

type V3 = [number, number, number];

interface JointDef {
  name: string;
  parent: string | null;
  /** Offset from the parent in the rest pose. */
  offset: V3;
}

const JOINTS: JointDef[] = [
  { name: 'root', parent: null, offset: [0, 0, 0] },
  { name: 'hips', parent: 'root', offset: [0, 0.95, 0] },
  { name: 'spine', parent: 'hips', offset: [0, 0.12, 0] },
  { name: 'chest', parent: 'spine', offset: [0, 0.2, 0] },
  { name: 'neck', parent: 'chest', offset: [0, 0.2, 0] },
  { name: 'head', parent: 'neck', offset: [0, 0.1, 0] },
  { name: 'eye.L', parent: 'head', offset: [0.036, 0.085, 0.092] },
  { name: 'eye.R', parent: 'head', offset: [-0.036, 0.085, 0.092] },
  { name: 'ponytail.0', parent: 'head', offset: [0, 0.13, -0.1] },
  { name: 'ponytail.1', parent: 'ponytail.0', offset: [0, -0.11, -0.04] },
  { name: 'ponytail.2', parent: 'ponytail.1', offset: [0, -0.11, -0.02] },
  ...(['L', 'R'] as const).flatMap((side): JointDef[] => {
    const s = side === 'L' ? 1 : -1;
    return [
      { name: `shoulder.${side}`, parent: 'chest', offset: [s * 0.05, 0.16, 0] },
      { name: `upper_arm.${side}`, parent: `shoulder.${side}`, offset: [s * 0.13, 0, 0] },
      { name: `forearm.${side}`, parent: `upper_arm.${side}`, offset: [s * 0.27, 0, 0] },
      { name: `hand.${side}`, parent: `forearm.${side}`, offset: [s * 0.24, 0, 0] },
      { name: `fingers.${side}`, parent: `hand.${side}`, offset: [s * 0.09, 0, 0] },
    ];
  }),
  ...(['L', 'R'] as const).flatMap((side): JointDef[] => {
    const s = side === 'L' ? 1 : -1;
    return [
      { name: `thigh.${side}`, parent: 'hips', offset: [s * 0.1, -0.06, 0] },
      { name: `shin.${side}`, parent: `thigh.${side}`, offset: [0, -0.42, 0] },
      { name: `foot.${side}`, parent: `shin.${side}`, offset: [0, -0.41, 0] },
      { name: `toe.${side}`, parent: `foot.${side}`, offset: [0, -0.05, 0.13] },
    ];
  }),
  { name: 'tail.0', parent: 'hips', offset: [0, -0.03, -0.12] },
  ...[1, 2, 3, 4, 5].map((i): JointDef => ({ name: `tail.${i}`, parent: `tail.${i - 1}`, offset: [0, 0.005, -0.12] })),
];

export interface ProceduralCharacter {
  /** Same shape as the pack reader's SkeletonData. */
  readonly skeleton: SkeletonData;
  /** Looping clips: walk, wave, idle, squat, nod. */
  readonly clips: ClipData[];
  /** Standing height in metres. */
  readonly height: number;
  /** Skinned mesh with four materials: body, cloth, accent (hair, tail, shoes), eyes. */
  mesh(materials: { body: number; cloth: number; accent: number; eye: number }): MeshDesc;
  /** The same mesh's arrays before finish() (a test compares finishing them two ways). */
  meshBuilder(materials: { body: number; cloth: number; accent: number; eye: number }): MeshBuilder;
}

function quatMul(a: number[], b: number[]): number[] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
const rx = (a: number): number[] => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)];
const ry = (a: number): number[] => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
const rz = (a: number): number[] => [0, 0, Math.sin(a / 2), Math.cos(a / 2)];
/** Applies rotations right to left: q(a, b, c) = a · b · c (c first, in the parent frame). */
const q = (...rs: number[][]): number[] => rs.reduce((acc, r) => quatMul(acc, r), [0, 0, 0, 1]);

type Channels = Record<string, { r?: (t: number) => number[]; t?: (t: number) => number[] }>;

/** A 30 keys/s linear clip on one shared time track. */
function makeClip(name: string, duration: number, channels: Channels): ClipData {
  const keys = Math.round(duration * 30) + 1;
  const times = Array.from({ length: keys }, (_, k) => (k * duration) / (keys - 1));
  const data: number[] = [...times];
  const joint: number[] = [], path: number[] = [], first: number[] = [];
  const names = JOINTS.map((j) => j.name);
  for (const [jname, c] of Object.entries(channels)) {
    const j = names.indexOf(jname);
    if (j < 0) throw new Error(`procedural character: no joint ${jname}`);
    for (const [p, fn] of [[0, c.t], [1, c.r]] as const) {
      if (!fn) continue;
      joint.push(j); path.push(p); first.push(data.length);
      for (const t of times) {
        const v = fn(t);
        if (p === 1) { const l = Math.hypot(...v); data.push(...v.map((x) => x / l)); } else data.push(...v);
      }
    }
  }
  const order = joint.map((_, i) => i).sort((a, b) => joint[a] - joint[b] || path[a] - path[b]);
  return {
    name, skeleton: 0, duration,
    trackKeyCount: Uint32Array.of(keys), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.from(order.map((i) => joint[i])),
    channelPath: Uint8Array.from(order.map((i) => path[i])),
    channelInterpolation: new Uint8Array(order.length).fill(1),
    channelTrack: new Uint32Array(order.length),
    channelFirstValue: Uint32Array.from(order.map((i) => first[i])),
    data: Float32Array.from(data),
  };
}

const TAU = Math.PI * 2;

function clips(): ClipData[] {
  const tail = (amp: number, rate: number, droop: number): Channels => Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [
    `tail.${i}`, { r: (t: number) => q(ry(amp * Math.sin(rate * t - i * 0.6)), rx(droop)) },
  ]));
  const walk = (t: number): number => (TAU * t) / 1;
  const idle = (t: number): number => (TAU * t) / 2.5;
  const wave = (t: number): number => (TAU * t) / 2;
  const squat = (t: number): number => 0.5 - 0.5 * Math.cos((TAU * t) / 2);
  return [
    makeClip('walk', 1, {
      hips: { t: (t) => [0, 0.95 + 0.025 * Math.cos(2 * walk(t)), 0], r: (t) => ry(0.1 * Math.sin(walk(t))) },
      spine: { r: (t) => ry(-0.06 * Math.sin(walk(t))) },
      chest: { r: (t) => q(ry(-0.07 * Math.sin(walk(t))), rx(0.04)) },
      head: { r: (t) => rx(0.03 * Math.sin(2 * walk(t))) },
      'thigh.L': { r: (t) => rx(-0.45 * Math.sin(walk(t))) },
      'thigh.R': { r: (t) => rx(0.45 * Math.sin(walk(t))) },
      'shin.L': { r: (t) => rx(0.1 + 0.55 * Math.max(0, Math.sin(walk(t) + 1.2))) },
      'shin.R': { r: (t) => rx(0.1 + 0.55 * Math.max(0, -Math.sin(walk(t) + 1.2))) },
      'foot.L': { r: (t) => rx(0.15 * Math.sin(walk(t))) },
      'foot.R': { r: (t) => rx(-0.15 * Math.sin(walk(t))) },
      'upper_arm.L': { r: (t) => q(rx(0.4 * Math.sin(walk(t))), rz(-1.25)) },
      'upper_arm.R': { r: (t) => q(rx(-0.4 * Math.sin(walk(t))), rz(1.25)) },
      'forearm.L': { r: (t) => ry(-0.35 - 0.15 * Math.sin(walk(t))) },
      'forearm.R': { r: (t) => ry(0.35 - 0.15 * Math.sin(walk(t))) },
      ...tail(0.25, TAU, -0.1),
    }),
    makeClip('wave', 2, {
      chest: { r: (t) => rz(-0.05 * Math.sin(wave(t))) },
      head: { r: (t) => q(rz(-0.12), ry(-0.25 + 0.05 * Math.sin(wave(t)))) },
      'upper_arm.L': { r: (t) => q(rx(0.05 * Math.sin(wave(t))), rz(-1.3)) },
      'forearm.L': { r: () => ry(-0.2) },
      'upper_arm.R': { r: (t) => q(rx(-0.25), rz(-1.0 + 0.05 * Math.sin(wave(t)))) },
      'forearm.R': { r: (t) => rz(-1.0 + 0.4 * Math.sin(4 * wave(t))) },
      'hand.R': { r: (t) => rz(0.25 * Math.sin(4 * wave(t) + 0.6)) },
      ...tail(0.5, 2 * TAU, -0.15),
    }),
    makeClip('idle', 2.5, {
      hips: { t: (t) => [0, 0.95 - 0.006 * (1 - Math.cos(idle(t))), 0] },
      spine: { r: (t) => rx(0.02 * Math.sin(idle(t))) },
      chest: { r: (t) => rx(0.035 * Math.sin(idle(t))) },
      head: { r: (t) => q(ry(0.3 * Math.sin(idle(t))), rx(0.05 * Math.sin(2 * idle(t)))) },
      'upper_arm.L': { r: (t) => q(rx(0.05 * Math.sin(idle(t))), rz(-1.3)) },
      'upper_arm.R': { r: (t) => q(rx(-0.05 * Math.sin(idle(t))), rz(1.3)) },
      'forearm.L': { r: () => ry(-0.15) },
      'forearm.R': { r: () => ry(0.15) },
      'shin.L': { r: () => rx(0.03) },
      'shin.R': { r: () => rx(0.03) },
      ...tail(0.3, idle(1), -0.2),
    }),
    makeClip('squat', 2, {
      hips: { t: (t) => [0, 0.95 - 2 * 0.415 * (1 - Math.cos(1.05 * squat(t))), -0.05 * squat(t)] },
      spine: { r: (t) => rx(0.45 * squat(t)) },
      chest: { r: (t) => rx(0.1 * squat(t)) },
      head: { r: (t) => rx(-0.45 * squat(t)) },
      'thigh.L': { r: (t) => rx(-1.05 * squat(t)) },
      'thigh.R': { r: (t) => rx(-1.05 * squat(t)) },
      'shin.L': { r: (t) => rx(2.1 * squat(t)) },
      'shin.R': { r: (t) => rx(2.1 * squat(t)) },
      'foot.L': { r: (t) => rx(-1.05 * squat(t)) },
      'foot.R': { r: (t) => rx(-1.05 * squat(t)) },
      'upper_arm.L': { r: (t) => q(rx(-1.3 * squat(t)), rz(-1.3)) },
      'upper_arm.R': { r: (t) => q(rx(-1.3 * squat(t)), rz(1.3)) },
      ...tail(0.15, TAU, -0.4),
    }),
    makeClip('nod', 1, {
      neck: { r: (t) => rx(0.12 * Math.sin(TAU * t)) },
      head: { r: (t) => rx(0.3 * Math.sin(TAU * t)) },
    }),
  ];
}

export function proceduralCharacter(): ProceduralCharacter {
  const n = JOINTS.length;
  const names = JOINTS.map((j) => j.name);
  const parents = JOINTS.map((j) => (j.parent === null ? -1 : names.indexOf(j.parent)));
  const pos: V3[] = [];
  JOINTS.forEach((j, i) => {
    const p = parents[i];
    pos.push(p < 0 ? [...j.offset] : [pos[p][0] + j.offset[0], pos[p][1] + j.offset[1], pos[p][2] + j.offset[2]]);
  });
  const restTranslation = new Float32Array(n * 3), restRotation = new Float32Array(n * 4), restScale = new Float32Array(n * 3).fill(1);
  const inverseBind = new Float32Array(n * 16);
  JOINTS.forEach((j, i) => {
    restTranslation.set(j.offset, i * 3);
    restRotation[i * 4 + 3] = 1;
    const m = inverseBind.subarray(i * 16, i * 16 + 16);
    m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
    m[12] = -pos[i][0]; m[13] = -pos[i][1]; m[14] = -pos[i][2];
  });
  const rootMatrix = new Float32Array(16);
  rootMatrix[0] = 1; rootMatrix[5] = 1; rootMatrix[10] = 1; rootMatrix[15] = 1;
  const skeleton: SkeletonData = {
    name: 'mannequin', jointCount: n, names, parents: Int16Array.from(parents), rootMatrix, inverseBind,
    restTranslation, restRotation, restScale,
  };
  const J = (name: string): number => names.indexOf(name);

  const meshBuilder = (mat: { body: number; cloth: number; accent: number; eye: number }): MeshBuilder => {
    const b = builder();
    // Tapered capsule from a to b (points), skinned to joint `owner`, blending into
    // `prev` over the first 30% and into `next` over the last 30% (−1: none).
    const capsule = (bb: MeshBuilder, a: V3, e: V3, r0: number, r1: number, owner: number, prev: number, next: number, segU = 14, segV = 14): void => {
      const d: V3 = [e[0] - a[0], e[1] - a[1], e[2] - a[2]];
      const len = Math.hypot(d[0], d[1], d[2]);
      const ax: V3 = [d[0] / len, d[1] / len, d[2] / len];
      const helper: V3 = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      let e1: V3 = [helper[1] * ax[2] - helper[2] * ax[1], helper[2] * ax[0] - helper[0] * ax[2], helper[0] * ax[1] - helper[1] * ax[0]];
      const l1 = Math.hypot(...e1); e1 = [e1[0] / l1, e1[1] / l1, e1[2] / l1];
      const e2: V3 = [ax[1] * e1[2] - ax[2] * e1[1], ax[2] * e1[0] - ax[0] * e1[2], ax[0] * e1[1] - ax[1] * e1[0]];
      grid(bb, segU, segV, (u, v, o) => {
        // v: 0..0.2 start cap, 0.2..0.8 side, 0.8..1 end cap.
        let along: number, rad: number, nAlong: number, nRad: number;
        if (v < 0.2) { const ang = (-Math.PI / 2) * (1 - v / 0.2); along = Math.sin(ang) * r0; rad = Math.cos(ang) * r0; nAlong = Math.sin(ang); nRad = Math.cos(ang); }
        else if (v > 0.8) { const ang = (Math.PI / 2) * ((v - 0.8) / 0.2); along = len + Math.sin(ang) * r1; rad = Math.cos(ang) * r1; nAlong = Math.sin(ang); nRad = Math.cos(ang); }
        else { const s = (v - 0.2) / 0.6; along = s * len; rad = r0 + (r1 - r0) * s; nAlong = (r0 - r1) / len; nRad = 1; }
        const th = u * Math.PI * 2, c = Math.cos(th), sn = Math.sin(th);
        for (let k = 0; k < 3; k++) {
          o.p[k] = a[k] + ax[k] * along + (e1[k] * c + e2[k] * sn) * rad;
          o.n[k] = ax[k] * nAlong + (e1[k] * c + e2[k] * sn) * nRad;
        }
      }, {
        skin: (p) => {
          const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ax[0] + (p[1] - a[1]) * ax[1] + (p[2] - a[2]) * ax[2]) / len));
          if (t < 0.3 && prev >= 0) { const w = 0.5 + (t / 0.3) * 0.5; return { joints: [owner, prev, 0, 0], weights: [w, 1 - w, 0, 0] }; }
          if (t > 0.7 && next >= 0) { const w = 0.5 + ((1 - t) / 0.3) * 0.5; return { joints: [owner, next, 0, 0], weights: [w, 1 - w, 0, 0] }; }
          return { joints: [owner, 0, 0, 0], weights: [1, 0, 0, 0] };
        },
      });
    };
    const ball = (bb: MeshBuilder, c: V3, r: number, owner: number, seg = 16): void => {
      grid(bb, seg, seg, (u, v, o) => {
        const th = v * Math.PI, ph = u * Math.PI * 2;
        const nn: V3 = [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
        for (let k = 0; k < 3; k++) { o.n[k] = nn[k]; o.p[k] = c[k] + nn[k] * r; }
      }, { skin: () => ({ joints: [owner, 0, 0, 0], weights: [1, 0, 0, 0] }) });
    };
    const P = (name: string): V3 => pos[J(name)];
    const add = (p: V3, d: V3): V3 => [p[0] + d[0], p[1] + d[1], p[2] + d[2]];
    // Skin and limbs.
    beginSubmesh(b, mat.body);
    capsule(b, P('neck'), P('head'), 0.055, 0.055, J('neck'), J('chest'), J('head'));
    ball(b, add(P('head'), [0, 0.09, 0.005]), 0.115, J('head'), 24);
    ball(b, add(P('head'), [0, 0.05, 0.12]), 0.022, J('head'), 10);
    for (const s of ['L', 'R']) {
      capsule(b, P(`forearm.${s}`), P(`hand.${s}`), 0.045, 0.035, J(`forearm.${s}`), J(`upper_arm.${s}`), J(`hand.${s}`));
      capsule(b, P(`hand.${s}`), P(`fingers.${s}`), 0.038, 0.03, J(`hand.${s}`), J(`forearm.${s}`), J(`fingers.${s}`));
      const f = P(`fingers.${s}`);
      capsule(b, f, add(f, [(s === 'L' ? 1 : -1) * 0.07, 0, 0]), 0.03, 0.018, J(`fingers.${s}`), J(`hand.${s}`), -1);
    }
    for (let i = 0; i < 6; i++) {
      const a = P(`tail.${i}`), e = i < 5 ? P(`tail.${i + 1}`) : add(a, [0, 0.005, -0.12]);
      capsule(b, a, e, 0.05 - i * 0.007, 0.05 - (i + 1) * 0.007, J(`tail.${i}`), i > 0 ? J(`tail.${i - 1}`) : J('hips'), i < 5 ? J(`tail.${i + 1}`) : -1, 12, 10);
    }
    // Clothes.
    beginSubmesh(b, mat.cloth);
    capsule(b, P('hips'), P('spine'), 0.15, 0.14, J('hips'), J('root'), J('spine'));
    capsule(b, P('spine'), P('chest'), 0.14, 0.16, J('spine'), J('hips'), J('chest'));
    capsule(b, P('chest'), add(P('chest'), [0, 0.17, 0]), 0.16, 0.1, J('chest'), J('spine'), -1);
    for (const s of ['L', 'R']) {
      capsule(b, P(`shoulder.${s}`), P(`upper_arm.${s}`), 0.07, 0.06, J(`shoulder.${s}`), J('chest'), J(`upper_arm.${s}`));
      capsule(b, P(`upper_arm.${s}`), P(`forearm.${s}`), 0.058, 0.047, J(`upper_arm.${s}`), J(`shoulder.${s}`), J(`forearm.${s}`));
      capsule(b, P(`thigh.${s}`), P(`shin.${s}`), 0.085, 0.06, J(`thigh.${s}`), J('hips'), J(`shin.${s}`));
      capsule(b, P(`shin.${s}`), P(`foot.${s}`), 0.058, 0.045, J(`shin.${s}`), J(`thigh.${s}`), J(`foot.${s}`));
    }
    // Hair, shoes.
    beginSubmesh(b, mat.accent);
    ball(b, add(P('head'), [0, 0.12, -0.02]), 0.105, J('head'), 20);
    for (let i = 0; i < 3; i++) {
      const a = P(`ponytail.${i}`), e = i < 2 ? P(`ponytail.${i + 1}`) : add(a, [0, -0.11, -0.01]);
      capsule(b, a, e, 0.04 - i * 0.01, 0.03 - i * 0.01, J(`ponytail.${i}`), i > 0 ? J(`ponytail.${i - 1}`) : J('head'), i < 2 ? J(`ponytail.${i + 1}`) : -1, 10, 10);
    }
    for (const s of ['L', 'R']) {
      capsule(b, P(`foot.${s}`), P(`toe.${s}`), 0.05, 0.045, J(`foot.${s}`), J(`shin.${s}`), J(`toe.${s}`));
      capsule(b, P(`toe.${s}`), add(P(`toe.${s}`), [0, 0, 0.05]), 0.045, 0.035, J(`toe.${s}`), J(`foot.${s}`), -1);
    }
    // Eyes: white ball with a dark pupil, both on the eye joint, so look-at is visible.
    beginSubmesh(b, mat.eye);
    for (const s of ['L', 'R']) ball(b, P(`eye.${s}`), 0.026, J(`eye.${s}`), 14);
    beginSubmesh(b, mat.accent);
    for (const s of ['L', 'R']) ball(b, add(P(`eye.${s}`), [0, 0, 0.022]), 0.011, J(`eye.${s}`), 10);
    return b;
  };
  const mesh = (mat: { body: number; cloth: number; accent: number; eye: number }): MeshDesc => finish(meshBuilder(mat), 'mannequin', { layout: 'skinned' });

  return { skeleton, clips: clips(), height: pos[J('head')][1] + 0.22, mesh, meshBuilder };
}
