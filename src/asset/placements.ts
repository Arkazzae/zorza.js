// The placements of a mesh the packer kept once (PackInput.sharedGeometry): where each copy stands in model space.
// The pack holds them as a section of PLACEMENT_BYTES little-endian records, f32 position (3), rotation quaternion
// (4) and per-axis scale (3), then the glTF node index (u32) and its EXT_mesh_gpu_instancing instance (i32, −1 for a
// node that places the mesh itself). Placing code (place-copies.ts) composes them with the transform of the whole model.
//
// The reader loads this module only for a mesh that has placements. Load-time code: it allocates and throws.

import type { MeshDesc, MeshPlacement } from '../scene-contract/content-types.ts';
import { PackError } from './pack-codec.ts';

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

/** What the reader adds to the MeshDesc of the mesh `name` from its placement section. */
export function readPlacements(bytes: Uint8Array, name: string): Pick<MeshDesc, 'placements' | 'stretch'> {
  const placements = decodePlacements(bytes, (message) => { throw new PackError(`pack: mesh '${name}': ${message}`); });
  // A turned-unequally or mirrored copy needs the mesh's stretch twins.
  return placementsStretch(placements) ? { placements, stretch: true } : { placements };
}
