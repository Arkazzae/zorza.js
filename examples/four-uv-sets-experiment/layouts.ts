// Experiment (0.9.0, four UV sets): bytes per vertex of what a mesh carries, in the layout the engine has and in two
// candidates. The formats are those of src/render/vertex-layout.ts: a 24-byte static record (position unorm16x4,
// normal and tangent snorm16x4, uv unorm16x4 whose second half holds a lightmap UV or an RGBA8 colour), 8 more bytes
// of joints and weights when skinned, and 8 bytes of float32x2 in a second buffer for a material's other UV set.

import { SECONDARY_UV_STRIDE, SKINNED_STRIDE, STATIC_STRIDE } from '../../src/render/vertex-layout.ts';

/** What one mesh carries beyond position, normal, tangent and TEXCOORD_0. */
export interface MeshNeeds {
  /** UV sets its materials sample besides set 0. */
  extraSets: number;
  color: boolean;
  lightmap: boolean;
  /** The lightmap UV is one of the extra sets (a glTF file has no lightmap attribute of its own). */
  lightmapIsASet: boolean;
  skinned?: boolean;
}

export interface Layout {
  /** Bytes per vertex of the buffer every pass reads, shadow and depth passes included. */
  main: number;
  /** Bytes per vertex of a second buffer only the colour passes need. */
  extra: number;
  attributes: number;
  buffers: number;
}

/** What uv.zw cannot hold twice: the lightmap UV (as a set of its own or not) and the colour. */
function additions(n: MeshNeeds): { inUvZw: number; sets: number; color: boolean } {
  const lightmapOwn = n.lightmap && !n.lightmapIsASet;
  const sets = n.extraSets + (lightmapOwn ? 1 : 0);
  // uv.zw takes a lightmap or a colour; failing both, one extra set.
  if (n.lightmap) return { inUvZw: 1, sets: n.lightmapIsASet && n.extraSets > 0 ? sets - 1 : sets - (lightmapOwn ? 1 : 0), color: n.color };
  if (n.color) return { inUvZw: 1, sets, color: false };
  return { inUvZw: sets > 0 ? 1 : 0, sets: Math.max(0, sets - 1), color: false };
}

/** The layout of 0.9.0, or null when it cannot hold the mesh. `materialMixes` says a material samples set 0 and set 1. */
export function currentLayout(n: MeshNeeds, materialMixes = false): Layout | null {
  if (n.extraSets > 1 || (n.color && n.lightmap)) return null;
  // The pack keeps a lightmap UV only as TEXCOORD_1, so a lightmap beside another set 1 has nowhere to go.
  if (n.lightmap && !n.lightmapIsASet && n.extraSets > 0) return null;
  const skinned = n.skinned === true;
  const extra = materialMixes && n.extraSets > 0 ? SECONDARY_UV_STRIDE : 0;
  return { main: skinned ? SKINNED_STRIDE : STATIC_STRIDE, extra, attributes: 3 + (skinned ? 2 : 0) + (extra ? 1 : 0), buffers: extra ? 2 : 1 };
}

/**
 * A candidate: what uv.zw cannot hold goes into more 4-byte attributes (a UV set as unorm16x2 with a range of its own,
 * a colour as unorm8x4), either in a second buffer only the meshes that need it have ('extra-stream') or appended to
 * the main record ('one-stream').
 */
export function candidateLayout(kind: 'extra-stream' | 'one-stream', n: MeshNeeds): Layout {
  const { sets, color } = additions(n);
  const added = sets + (color ? 1 : 0), bytes = added * 4;
  const base = n.skinned === true ? SKINNED_STRIDE : STATIC_STRIDE, baseAttributes = n.skinned === true ? 5 : 3;
  const separate = kind === 'extra-stream' && added > 0;
  return { main: separate ? base : base + bytes, extra: separate ? bytes : 0, attributes: baseAttributes + added, buffers: separate ? 2 : 1 };
}
