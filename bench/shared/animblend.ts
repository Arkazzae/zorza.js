import type { ClipData } from '../../src/asset/pack-reader.ts';
import {
  advanceGraph, blendGraph, compileGraph, createClip, createGraphInstance, createPose, createSkeleton,
  INTERP_LINEAR, PATH_ROTATION, sampleGraph,
} from '../../src/anim/index.ts';
import type { FrameArrays, SkinnedSet } from './types.ts';

const TICKS = 120;
const KEYS = 61;

function rotationClip(name: string, jointCount: number, firstJoint: number, amplitude: number, offset: number): ClipData {
  const count = jointCount - firstJoint;
  const data = new Float32Array(KEYS + count * KEYS * 4);
  const channelFirstValue = new Uint32Array(count);
  for (let k = 0; k < KEYS; k++) data[k] = k / 30;
  for (let c = 0; c < count; c++) {
    const joint = firstJoint + c;
    const first = channelFirstValue[c] = KEYS + c * KEYS * 4;
    for (let k = 0; k < KEYS; k++) {
      const time = 2 * Math.PI * (k % (KEYS - 1)) / (KEYS - 1);
      const az = 0.5 * amplitude * Math.sin(time + joint * 0.31 + offset);
      const ax = 0.35 * amplitude * Math.cos(2 * time + joint * 0.19 - offset);
      const cosZ = Math.cos(az), sinZ = Math.sin(az), cosX = Math.cos(ax), sinX = Math.sin(ax);
      const at = first + k * 4;
      data[at] = cosZ * sinX;
      data[at + 1] = sinZ * sinX;
      data[at + 2] = sinZ * cosX;
      data[at + 3] = cosZ * cosX;
    }
  }
  return {
    name, skeleton: 0, duration: TICKS / 60, trackKeyCount: Uint32Array.of(KEYS), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.from({ length: count }, (_, c) => firstJoint + c),
    channelPath: new Uint8Array(count).fill(PATH_ROTATION), channelInterpolation: new Uint8Array(count).fill(INTERP_LINEAR),
    channelTrack: new Uint32Array(count), channelFirstValue, data,
  };
}

/** Every adapter gets the same graph output. The harness times this work in scene update. */
export function createAnimBlendUpdate(skinned: SkinnedSet): (frame: number, arrays: FrameArrays) => void {
  const { count, jointCount } = skinned;
  const upper = Math.floor(jointCount / 2);
  const restRotation = new Float32Array(jointCount * 4);
  for (let j = 0; j < jointCount; j++) restRotation[j * 4 + 3] = 1;
  const skeleton = createSkeleton({
    names: Array.from({ length: jointCount }, (_, j) => `joint-${j}`),
    parents: skinned.parents, inverseBind: skinned.inverseBind, restTranslation: skinned.restTranslation,
    restRotation, restScale: new Float32Array(jointCount * 3).fill(1),
  });
  const clips = [
    rotationClip('sway', jointCount, 0, 0.06, 0),
    rotationClip('bend', jointCount, 0, 0.085, 1.8),
    rotationClip('reach', jointCount, upper, 0.09, 3.9),
  ].map(data => createClip(skeleton, data));
  const graph = compileGraph({
    params: { crossfade: 'float' },
    layers: [
      { states: { cycle: { blend1d: 'crossfade', points: [{ at: 0, motion: 'sway' }, { at: 1, motion: 'bend' }] } } },
      { blend: 'override', weight: 0.65, mask: new Float32Array(jointCount).fill(1, upper), states: { upper: 'reach' } },
    ],
  }, skeleton, clips);
  const actors = Array.from({ length: count }, () => {
    const out = createPose(jointCount);
    return { out, instance: createGraphInstance(graph, out) };
  });
  const stride = jointCount * 4;
  return (frame, arrays) => {
    for (let c = 0; c < count; c++) {
      const { out, instance } = actors[c];
      const phase = ((frame + c * 17) % TICKS) / TICKS;
      const blendTick = (frame + c * 23) % 360;
      instance.params[0] = Math.max(0, Math.min(1, (blendTick - 60) / 60, (300 - blendTick) / 60));
      instance.layers[0].phase = phase;
      instance.layers[1].phase = ((frame + c * 31 + 23) % TICKS) / TICKS;
      advanceGraph(instance, 0, null, 0);
      sampleGraph(instance);
      blendGraph(instance);
      arrays.jointRotations.set(out.r, c * stride);
    }
  };
}
