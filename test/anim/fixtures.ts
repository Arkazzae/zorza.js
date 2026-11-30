// Synthetic rigs and clips for the animation tests and the bench.

import type { ClipData, SkeletonData } from '../../src/asset/pack-reader.ts';

export interface RigSpec {
  names: string[];
  parents: number[];
  /** Rest translation per joint (parent space). */
  offsets: number[][];
}

/**
 * A 40-joint humanoid-like rig in metres (+Y up, faces +Z): hips, spine ×3,
 * neck, head, two arms of clavicle, upper arm, forearm, hand and three
 * two-joint fingers, two legs of thigh, shin, foot, toe, plus a jaw and two eyes.
 */
export function humanoid40(): RigSpec {
  const names: string[] = [];
  const parents: number[] = [];
  const offsets: number[][] = [];
  const add = (name: string, parent: string | null, off: number[]): number => {
    names.push(name);
    parents.push(parent === null ? -1 : names.indexOf(parent));
    offsets.push(off);
    return names.length - 1;
  };
  add('Hips', null, [0, 0.95, 0]);
  add('Spine', 'Hips', [0, 0.1, 0]);
  add('Spine1', 'Spine', [0, 0.12, 0]);
  add('Spine2', 'Spine1', [0, 0.12, 0]);
  add('Neck', 'Spine2', [0, 0.15, 0]);
  add('Head', 'Neck', [0, 0.1, 0.01]);
  add('Jaw', 'Head', [0, 0.02, 0.05]);
  add('Eye.L', 'Head', [0.03, 0.08, 0.09]);
  add('Eye.R', 'Head', [-0.03, 0.08, 0.09]);
  for (const side of ['L', 'R']) {
    const s = side === 'L' ? 1 : -1;
    add(`Clavicle.${side}`, 'Spine2', [s * 0.03, 0.12, 0]);
    add(`UpperArm.${side}`, `Clavicle.${side}`, [s * 0.15, 0, 0]);
    add(`Forearm.${side}`, `UpperArm.${side}`, [s * 0.28, 0, 0]);
    add(`Hand.${side}`, `Forearm.${side}`, [s * 0.25, 0, 0]);
    for (const [f, z] of [['Index', 0.025], ['Middle', 0], ['Ring', -0.025]] as const) {
      add(`${f}1.${side}`, `Hand.${side}`, [s * 0.08, 0, z]);
      add(`${f}2.${side}`, `${f}1.${side}`, [s * 0.035, 0, 0]);
    }
  }
  for (const side of ['L', 'R']) {
    const s = side === 'L' ? 1 : -1;
    add(`Thigh.${side}`, 'Hips', [s * 0.1, -0.05, 0]);
    add(`Shin.${side}`, `Thigh.${side}`, [0, -0.42, 0]);
    add(`Foot.${side}`, `Shin.${side}`, [0, -0.42, 0]);
    add(`Toe.${side}`, `Foot.${side}`, [0, -0.05, 0.12]);
  }
  return { names, parents, offsets };
}

export function skeletonData(spec: RigSpec): SkeletonData {
  const n = spec.names.length;
  const restTranslation = new Float32Array(n * 3);
  const restRotation = new Float32Array(n * 4);
  const restScale = new Float32Array(n * 3).fill(1);
  for (let j = 0; j < n; j++) {
    restTranslation.set(spec.offsets[j], j * 3);
    restRotation[j * 4 + 3] = 1;
  }
  // Inverse binds: rest translations accumulated (rest rotations are identity).
  const inverseBind = new Float32Array(n * 16);
  const world = new Float64Array(n * 3);
  for (let j = 0; j < n; j++) {
    const p = spec.parents[j];
    for (let a = 0; a < 3; a++) world[j * 3 + a] = (p < 0 ? 0 : world[p * 3 + a]) + spec.offsets[j][a];
    inverseBind[j * 16] = 1; inverseBind[j * 16 + 5] = 1; inverseBind[j * 16 + 10] = 1; inverseBind[j * 16 + 15] = 1;
    inverseBind[j * 16 + 12] = -world[j * 3]; inverseBind[j * 16 + 13] = -world[j * 3 + 1]; inverseBind[j * 16 + 14] = -world[j * 3 + 2];
  }
  const root = new Float32Array(16);
  root[0] = 1; root[5] = 1; root[10] = 1; root[15] = 1;
  return {
    name: 'humanoid', jointCount: n, names: spec.names, parents: Int16Array.from(spec.parents),
    rootMatrix: root, inverseBind, restTranslation, restRotation, restScale,
  };
}

export interface ChannelSpec {
  joint: number;
  /** 0 translation, 1 rotation, 2 scale. */
  path: number;
  /** 0 step, 1 linear, 2 cubic. */
  interp?: number;
  /** Value at time t (3 or 4 numbers; rotations need not be normalised). */
  value(t: number): number[];
  /** Cubic only: tangent (derivative) at time t. */
  tangent?(t: number): number[];
}

/** A sampled clip from channel functions: every channel on one shared time track at `rate` keys per second. */
export function sampledClip(name: string, duration: number, rate: number, channels: ChannelSpec[], skeleton = 0): ClipData {
  const keys = Math.round(duration * rate) + 1;
  const times = Array.from({ length: keys }, (_, k) => Math.min(duration, k / rate));
  const data: number[] = [...times];
  const channelFirstValue: number[] = [];
  for (const c of channels) {
    channelFirstValue.push(data.length);
    const size = c.path === 1 ? 4 : 3;
    for (const t of times) {
      let v = c.value(t);
      if (size === 4) { const l = Math.hypot(...v); v = v.map((x) => x / l); }
      if ((c.interp ?? 1) === 2) {
        const tan = c.tangent ? c.tangent(t) : new Array(size).fill(0);
        data.push(...tan, ...v, ...tan);
      } else data.push(...v);
    }
  }
  return {
    name, skeleton, duration,
    trackKeyCount: Uint32Array.of(keys), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.from(channels.map((c) => c.joint)),
    channelPath: Uint8Array.from(channels.map((c) => c.path)),
    channelInterpolation: Uint8Array.from(channels.map((c) => c.interp ?? 1)),
    channelTrack: new Uint32Array(channels.length),
    channelFirstValue: Uint32Array.from(channelFirstValue),
    data: Float32Array.from(data),
  };
}

/** Axis-angle quaternion as a plain array. */
export function aa(x: number, y: number, z: number, angle: number): number[] {
  const l = Math.hypot(x, y, z), s = Math.sin(angle / 2) / l;
  return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

/** Two looping motion clips on the humanoid: every joint rotates, hips translate (`phase` varies the motion). */
export function humanoidClip(spec: RigSpec, name: string, duration: number, rate: number, phase: number): ClipData {
  const w = (2 * Math.PI) / duration;
  const channels: ChannelSpec[] = [];
  channels.push({ joint: 0, path: 0, value: (t) => [0.02 * Math.sin(w * t + phase), spec.offsets[0][1] + 0.03 * Math.sin(2 * w * t), 0.01 * Math.cos(w * t)] });
  for (let j = 0; j < spec.names.length; j++) {
    const amp = 0.15 + 0.25 * ((j * 7919) % 13) / 13;
    const ax = [(j % 3) - 1 || 0.3, 1, ((j * 5) % 3) - 1 || 0.5];
    channels.push({ joint: j, path: 1, value: (t) => aa(ax[0], ax[1], ax[2], amp * Math.sin(w * t + phase + j * 0.37)) });
  }
  return sampledClip(name, duration, rate, channels);
}

/** Rotation angle between unit quaternions, sign-insensitive and stable for tiny angles. */
export function angle(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): number {
  let m = 0, p = 0;
  for (let i = 0; i < 4; i++) { m += (a[ao + i] - b[bo + i]) ** 2; p += (a[ao + i] + b[bo + i]) ** 2; }
  return 4 * Math.asin(Math.min(1, Math.sqrt(Math.min(m, p)) / 2));
}

export function close(a: number, b: number, eps: number, msg = ''): void {
  if (!(Math.abs(a - b) <= eps)) throw new Error(`${msg} ${a} ≉ ${b} (±${eps})`);
}

/**
 * A joint sink for tests and benches: joints allocated contiguously; markJoints
 * ranges recorded (record = true) or only merged into one range, like the renderer.
 */
export function testSink(capacityJoints: number, record = true): {
  joints: Float32Array; high: number; marks: number[][]; dirtyFirst: number; dirtyEnd: number;
  markJoints(first: number, count: number): void; allocateJoints(count: number): number;
} {
  const joints = new Float32Array(capacityJoints * 12);
  return {
    joints, high: 0, marks: [], dirtyFirst: 0, dirtyEnd: 0,
    markJoints(first, count) {
      if (record) { this.marks.push([first, count]); return; }
      if (this.dirtyEnd <= this.dirtyFirst) { this.dirtyFirst = first; this.dirtyEnd = first + count; return; }
      if (first < this.dirtyFirst) this.dirtyFirst = first;
      if (first + count > this.dirtyEnd) this.dirtyEnd = first + count;
    },
    allocateJoints(count) { const f = this.high; this.high += count; return f; },
  };
}
