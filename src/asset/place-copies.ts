// Where the copies of a mesh kept once (MeshDesc.placements) stand under the transform of their whole model. It is
// apart from placements.ts, which reads the pack section, so that a game that never places such a model bundles none
// of it. The math works on the plain placement records, so content that crossed a worker is placed alike.

import type { MeshDesc, MeshPlacement, StaticInstanceDesc } from '../scene-contract/content-types.ts';
import { PackError } from './pack-codec.ts';
import type { PackContent } from './pack-reader.ts';

/** v turned by the unit quaternion q. */
export function turn(q: ArrayLike<number>, v: ArrayLike<number>): [number, number, number] {
  const tx = 2 * (q[1] * v[2] - q[2] * v[1]), ty = 2 * (q[2] * v[0] - q[0] * v[2]), tz = 2 * (q[0] * v[1] - q[1] * v[0]);
  return [
    v[0] + q[3] * tx + q[1] * tz - q[2] * ty,
    v[1] + q[3] * ty + q[2] * tx - q[0] * tz,
    v[2] + q[3] * tz + q[0] * ty - q[1] * tx,
  ];
}

/** a ∘ b of two unit quaternions. */
export function compose(a: ArrayLike<number>, b: ArrayLike<number>): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/**
 * The static scales `scale` gives the axes of a copy turned by `q`: each local axis takes the factor of the model
 * axis it points along. Null when a turned copy under unequal factors would be sheared, which no instance holds.
 */
function turnedScale(scale: ArrayLike<number>, q: ArrayLike<number>): [number, number, number] | null {
  if (scale[0] === scale[1] && scale[1] === scale[2]) return [scale[0], scale[0], scale[0]];
  const out: [number, number, number] = [0, 0, 0];
  for (let j = 0; j < 3; j++) {
    const axis = turn(q, [j === 0 ? 1 : 0, j === 1 ? 1 : 0, j === 2 ? 1 : 0]);
    const i = axis.findIndex((v) => Math.abs(v) > 0.999999);
    if (i < 0) return null;
    out[j] = scale[i];
  }
  return out;
}

/**
 * The static placements of one mesh: one at the model's pose for an ordinary mesh, one per copy for a shared one
 * (MeshDesc.placements), each naming its source. `fail` reports a model scale a turned copy cannot take.
 */
export function placeMesh(
  mesh: number, desc: Pick<MeshDesc, 'name' | 'placements'>, position: ArrayLike<number>, rotation: ArrayLike<number>,
  scale: number | ArrayLike<number>, fail: (message: string) => never,
): StaticInstanceDesc[] {
  const copies = desc.placements;
  if (copies === undefined) return [{ mesh, position, rotation, scale }];
  const s = typeof scale === 'number' ? [scale, scale, scale] : scale;
  return copies.map((copy) => {
    const axes = turnedScale(s, copy.rotation)
      ?? fail(`mesh '${desc.name}' has a turned copy, which a scale per axis would shear; give the model one scale`);
    const at = turn(rotation, [copy.position[0] * s[0], copy.position[1] * s[1], copy.position[2] * s[2]]);
    const size: [number, number, number] = [copy.scale[0] * axes[0], copy.scale[1] * axes[1], copy.scale[2] * axes[2]];
    return {
      mesh,
      position: [position[0] + at[0], position[1] + at[1], position[2] + at[2]],
      rotation: compose(rotation, copy.rotation),
      scale: size[0] > 0 && size[0] === size[1] && size[1] === size[2] ? size[0] : size,
      source: { node: copy.node, instance: copy.instance },
    };
  });
}

/**
 * placeModel for a model packed with `sharedGeometry` (PackInput.sharedGeometry): static placements for every static
 * mesh, one per copy for a mesh kept once, each with its source. It places any other model as placeModel does, and
 * content that came from a worker like content read here.
 * @throws {PackError} For an unknown model, and for a scale per axis that would shear a turned copy.
 */
export function placeSharedModel(
  content: PackContent,
  model: string,
  position: ArrayLike<number>,
  rotation: ArrayLike<number> = [0, 0, 0, 1],
  scale: number | ArrayLike<number> = 1,
): StaticInstanceDesc[] {
  const entry = content.models.get(model);
  if (!entry) throw new PackError(`pack: model '${model}' is not in this content`);
  return entry.meshes
    .filter((i) => content.meshes[i].layout === 'static')
    .flatMap((mesh) => placeMesh(mesh, content.meshes[mesh], position, rotation, scale, (message) => { throw new PackError(`pack: ${message}`); }));
}

/**
 * The pose of a copy under a moved node of a packed scene's hierarchy (authored-visibility.ts): `delta` ∘ the copy's
 * placement. `delta` is a translation, a uniform scale and a quaternion, eight numbers. Writes the position to
 * out[at … at + 2], the quaternion to out[at + 4 … at + 7] and the three scales to `scale`. Allocation-free.
 */
export function poseCopy(copy: MeshPlacement, delta: Float64Array, out: Float32Array, at: number, scale: { [axis: number]: number }): void {
  const s = delta[3], qx = delta[4], qy = delta[5], qz = delta[6], qw = delta[7];
  const vx = copy.position[0] * s, vy = copy.position[1] * s, vz = copy.position[2] * s;
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  out[at] = delta[0] + vx + qw * tx + qy * tz - qz * ty;
  out[at + 1] = delta[1] + vy + qw * ty + qz * tx - qx * tz;
  out[at + 2] = delta[2] + vz + qw * tz + qx * ty - qy * tx;
  const bx = copy.rotation[0], by = copy.rotation[1], bz = copy.rotation[2], bw = copy.rotation[3];
  out[at + 4] = qw * bx + qx * bw + qy * bz - qz * by;
  out[at + 5] = qw * by - qx * bz + qy * bw + qz * bx;
  out[at + 6] = qw * bz + qx * by - qy * bx + qz * bw;
  out[at + 7] = qw * bw - qx * bx - qy * by - qz * bz;
  for (let k = 0; k < 3; k++) scale[k] = s * copy.scale[k];
}
