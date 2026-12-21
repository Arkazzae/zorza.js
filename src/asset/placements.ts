// The placements of a mesh the packer kept once (PackInput.sharedGeometry): where each copy stands in model space.
// The pack holds them as a section of PLACEMENT_BYTES little-endian records, f32 position (3), rotation quaternion
// (4) and per-axis scale (3), then the glTF node index (u32) and its EXT_mesh_gpu_instancing instance (i32, −1 for a
// node that places the mesh itself). Placing code composes them with the transform of the whole model.
//
// Load-time code: it allocates and throws.

import type { MeshDesc, MeshPlacement, StaticInstanceDesc } from '../scene-contract/content-types.ts';

/** Bytes of one record of a pack's placement section. */
export const PLACEMENT_BYTES = 48;

export type { MeshPlacement };

/** The pack section of `list`. */
export function encodePlacements(list: readonly MeshPlacement[]): Uint8Array {
  const out = new Uint8Array(list.length * PLACEMENT_BYTES), dv = new DataView(out.buffer);
  list.forEach((p, i) => {
    const o = i * PLACEMENT_BYTES;
    const floats = [...p.position, ...p.rotation, ...p.scale];
    for (let k = 0; k < floats.length; k++) dv.setFloat32(o + k * 4, floats[k], true);
    dv.setUint32(o + 40, p.node, true);
    dv.setInt32(o + 44, p.instance, true);
  });
  return out;
}

/** The records of a placement section; `fail` is called for values the format does not allow. */
export function decodePlacements(bytes: Uint8Array, fail: (message: string) => never): MeshPlacement[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: MeshPlacement[] = [];
  for (let i = 0; i < bytes.byteLength / PLACEMENT_BYTES; i++) {
    const o = i * PLACEMENT_BYTES;
    const f = Array.from({ length: 10 }, (_, k) => dv.getFloat32(o + k * 4, true));
    const node = dv.getUint32(o + 40, true), instance = dv.getInt32(o + 44, true);
    if (!f.every(Number.isFinite) || Math.abs(Math.hypot(f[3], f[4], f[5], f[6]) - 1) > 1e-3 || f[7] === 0 || f[8] === 0 || f[9] === 0 || instance < -1) {
      fail(`placement ${i} needs finite values, a unit quaternion, scales other than 0 and an instance of at least -1`);
    }
    out.push({ position: [f[0], f[1], f[2]], rotation: [f[3], f[4], f[5], f[6]], scale: [f[7], f[8], f[9]], node, instance });
  }
  return out;
}

/** True when a mesh must draw with its stretch twins to show these copies (MeshDesc.stretch). */
export function placementsStretch(list: readonly MeshPlacement[]): boolean {
  return list.some(({ scale: [x, y, z] }) => !(x > 0 && x === y && y === z));
}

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
