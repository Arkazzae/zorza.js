import type { SceneContent, VolumeDesc } from '../../../src/engine.ts';
import { SHADOW_FOV } from '../shadow-quality.ts';

type Vec3 = readonly [number, number, number];
type Box = { min: Vec3; max: Vec3 };
const eye: Vec3 = [0, 0, 9];
const near = 0.1, far = 30;
const point = (p: Vec3, d: Vec3, t: number): Vec3 => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t];
const unit = (v: ArrayLike<number>): Vec3 => {
  const scale = 1 / Math.hypot(v[0], v[1], v[2]);
  return [v[0] * scale, v[1] * scale, v[2] * scale];
};

function interval(box: Box, p: Vec3, d: Vec3, entry: number, exit: number): [number, number] | null {
  for (let axis = 0; axis < 3; axis++) {
    if (Math.abs(d[axis]) <= 1e-12) {
      if (p[axis] < box.min[axis] || p[axis] > box.max[axis]) return null;
      continue;
    }
    const a = (box.min[axis] - p[axis]) / d[axis], b = (box.max[axis] - p[axis]) / d[axis];
    entry = Math.max(entry, Math.min(a, b));
    exit = Math.min(exit, Math.max(a, b));
    if (entry >= exit) return null;
  }
  return [entry, exit];
}

export function prepareShadowOracle(content: SceneContent, volume: VolumeDesc) {
  const position = volume.position ?? [0, 0, 0], half = volume.halfSize;
  const fromCenter = (sign: number): Vec3 => [
    position[0] + sign * half[0], position[1] + sign * half[1], position[2] + sign * half[2],
  ];
  const box = { min: fromCenter(-1), max: fromCenter(1) };
  const solids = content.statics!.map(item => {
    if (item.rotation || item.scale !== undefined || item.castShadows === false) throw new Error('Expected static axis-aligned caster boxes');
    const mesh = content.meshes[item.mesh], offset = item.position ?? [0, 0, 0];
    const add = (value: ArrayLike<number>): Vec3 => [value[0] + offset[0], value[1] + offset[1], value[2] + offset[2]];
    return { min: add(mesh.aabbMin), max: add(mesh.aabbMax) };
  });
  const lamp = content.lights?.[0];
  if (lamp?.kind !== 'directional' || !lamp.direction || !volume.density) throw new Error('Expected a directional sun and density bytes');
  const sun = unit([-lamp.direction[0], -lamp.direction[1], -lamp.direction[2]]);
  const size: Vec3 = [volume.size.width, volume.size.height, volume.size.depth];
  const values = volume.density, extinction = volume.medium.extinction;
  if (volume.medium.anisotropy) throw new Error('Expected isotropic scattering');
  const energy = (lamp.intensity ?? 1) * (lamp.color?.[0] ?? 1) * volume.medium.scattering[0] / (4 * Math.PI);
  const channelCount = size[0], plane = size[0] * size[1];

  function sigma(p: Vec3): number {
    const voxel = (axis: number) => Math.min(size[axis] - 1, Math.max(0,
      (p[axis] - box.min[axis]) / (2 * half[axis]) * size[axis] - 0.5));
    const x = voxel(0), y = voxel(1), z = voxel(2);
    const loX = Math.floor(x), loY = Math.floor(y), loZ = Math.floor(z);
    const hiX = Math.ceil(x), hiY = Math.ceil(y), hiZ = Math.ceil(z);
    const fx = x - loX, fy = y - loY, fz = z - loZ;
    const line = (row: number) => values[row + loX] * (1 - fx) + values[row + hiX] * fx;
    const slice = (offset: number) => line(offset + loY * channelCount) * (1 - fy) + line(offset + hiY * channelCount) * fy;
    return extinction * (slice(loZ * plane) * (1 - fz) + slice(hiZ * plane) * fz) / 255;
  }

  return (x: number, y: number, width: number, height: number, steps: number, lightSteps: number) => {
    const radius = Math.tan(SHADOW_FOV / 2);
    const view = unit([(2 * (x + 0.5) - width) / height * radius, (1 - 2 * (y + 0.5) / height) * radius, -1]);
    const clipStart = near / -view[2], clipEnd = far / -view[2];
    const segment = interval(box, eye, view, clipStart, clipEnd);
    if (!segment) return { deficit: 0, support: 'outside' as const };
    let stop = segment[1];
    for (const solid of solids) {
      const hit = interval(solid, eye, view, clipStart, stop);
      if (hit) stop = hit[0];
    }
    if (stop <= segment[0]) return { deficit: 0, support: 'opaque' as const };
    const ds = (stop - segment[0]) / steps;
    let transmission = 1, deficit = 0;
    for (let i = 0; i < steps; i++) {
      const p = point(eye, view, segment[0] + (i + 0.5) * ds);
      const alpha = -Math.expm1(-sigma(p) * ds);
      if (alpha > 0 && solids.some(solid => interval(solid, p, sun, 1e-5, Infinity) !== null)) {
        const path = interval(box, p, sun, 0, Infinity)![1] / lightSteps;
        let tau = 0;
        for (let j = 0; j < lightSteps; j++) tau += sigma(point(p, sun, (j + 0.5) * path)) * path;
        deficit += transmission * alpha * Math.exp(-tau) * energy;
      }
      transmission *= 1 - alpha;
    }
    return { deficit, support: 'mist' as const };
  };
}
