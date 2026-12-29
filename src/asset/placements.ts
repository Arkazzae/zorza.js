// The placements of a mesh the packer kept once (PackInput.sharedGeometry): where each copy stands in model space.
// The pack holds them as a section of PLACEMENT_BYTES little-endian records, f32 position (3), rotation quaternion
// (4) and per-axis scale (3), then the glTF node index (u32) and its EXT_mesh_gpu_instancing instance (i32, −1 for a
// node that places the mesh itself). A model packed with PackInput.statics has one section of STATIC_BYTES records for
// all its meshes (TocMesh.placementRange picks a mesh's): the same fields, then the light mask, the visibility bits,
// the edit group (u32 each) and a u32 of flags, bit 0 for no shadow. Placing code (place-copies.ts) composes them with the transform of the whole model.
//
// The reader loads this module only for a mesh that has placements. Load-time code: it allocates and throws.

import type { MeshDesc, MeshPlacement } from '../scene-contract/content-types.ts';

/** Bytes of one record of a pack's placement section. */
export const PLACEMENT_BYTES = 48;

/** Bytes of one record of a model's statics section. */
export const STATIC_BYTES = 64;

export type { MeshPlacement };

/** The pack section of `list`. */
export function encodePlacements(list: readonly MeshPlacement[], stride = PLACEMENT_BYTES): Uint8Array {
  const out = new Uint8Array(list.length * stride), dv = new DataView(out.buffer);
  list.forEach((p, i) => {
    const o = i * stride;
    const floats = [...p.position, ...p.rotation, ...p.scale];
    for (let k = 0; k < floats.length; k++) dv.setFloat32(o + k * 4, floats[k], true);
    dv.setUint32(o + 40, p.node, true);
    dv.setInt32(o + 44, p.instance, true);
    if (stride === STATIC_BYTES) {
      dv.setUint32(o + 48, p.lightMask ?? 0xffffffff, true);
      dv.setUint32(o + 52, p.visibility ?? 1, true);
      dv.setUint32(o + 56, p.group ?? 0, true);
      dv.setUint32(o + 60, p.castShadows === false ? 1 : 0, true);
    }
  });
  return out;
}

/** The records of a placement section; `fail` is called for values the format does not allow. */
export function decodePlacements(bytes: Uint8Array, fail: (message: string) => never, stride = PLACEMENT_BYTES): MeshPlacement[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: MeshPlacement[] = [];
  for (let i = 0; i < bytes.byteLength / stride; i++) {
    const o = i * stride;
    const f = Array.from({ length: 10 }, (_, k) => dv.getFloat32(o + k * 4, true));
    const node = dv.getUint32(o + 40, true), instance = dv.getInt32(o + 44, true);
    if (!f.every(Number.isFinite) || Math.abs(Math.hypot(f[3], f[4], f[5], f[6]) - 1) > 1e-3 || f[7] === 0 || f[8] === 0 || f[9] === 0 || instance < -1) {
      fail(`placement ${i} needs finite values, a unit quaternion, scales other than 0 and an instance of at least -1`);
    }
    let flags: Partial<MeshPlacement> | undefined;
    if (stride === STATIC_BYTES) {
      const lightMask = dv.getUint32(o + 48, true), visibility = dv.getUint32(o + 52, true);
      const group = dv.getUint32(o + 56, true), bits = dv.getUint32(o + 60, true);
      if (visibility === 0 || group > 0x7fffffff || bits > 1) fail(`placement ${i} has visibility 0, a group above 2147483647 or unknown flags`);
      // Only what differs from a static's default, so a placement without flags stays as it was.
      flags = {
        ...(lightMask === 0xffffffff ? {} : { lightMask }), ...(visibility === 1 ? {} : { visibility }),
        ...(group === 0 ? {} : { group }), ...(bits === 1 ? { castShadows: false } : {}),
      };
    }
    out.push({ position: [f[0], f[1], f[2]], rotation: [f[3], f[4], f[5], f[6]], scale: [f[7], f[8], f[9]], node, instance, ...flags });
  }
  return out;
}

/** True when a mesh must draw with its stretch twins to show these copies (MeshDesc.stretch). */
export function placementsStretch(list: readonly MeshPlacement[]): boolean {
  return list.some(({ scale: [x, y, z] }) => !(x > 0 && x === y && y === z));
}

/** What the reader adds to a MeshDesc from its placement section. `fail` as decodePlacements takes it. */
export function readPlacements(
  bytes: Uint8Array, fail: (message: string) => never, stride = PLACEMENT_BYTES,
): Pick<MeshDesc, 'placements' | 'stretch'> {
  const placements = decodePlacements(bytes, fail, stride);
  // A turned-unequally or mirrored copy needs the mesh's stretch twins.
  return placementsStretch(placements) ? { placements, stretch: true } : { placements };
}
