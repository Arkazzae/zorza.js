// The development copy's warning for a blended surface that a box of medium does not reach (only the renderers'
// development-only blocks import this module, so no production build has it).
import type { SceneContent } from '../scene-contract/content-types.ts';
import { hasGlass } from './materials.ts';

/**
 * Warns once when a static draws a blended or additive material without volumeFade and the centre of its mesh is inside
 * one of `boxes`: the medium is laid behind it, so it shows as if no fog stood before it.
 */
export function warnUnfadedBlends(content: SceneContent, boxes: readonly { readonly worldToBox: ArrayLike<number>; readonly name?: string }[]): void {
  const { meshes, materials = [], statics = [] } = content;
  for (let i = 0; i < statics.length; i++) {
    const s = statics[i], mesh = meshes[s.mesh];
    const material = mesh.submeshes.map((sub, k) => materials[s.materials?.[k] ?? sub.material]).find((m) =>
      m !== undefined && (m.alphaMode === 'blend' || m.alphaMode === 'additive') && !m.volumeFade && m.shader === undefined && !hasGlass(m));
    if (material === undefined) continue;
    // The centre of the mesh's box, scaled, turned by the static's quaternion and moved to it.
    const k = s.scale ?? 1, scale = typeof k === 'number' ? [k, k, k] : k;
    // On a shared grid the decode box is far wider than the mesh, whose own box is the one with a centre to speak of.
    const lo = mesh.positionStep && mesh.boundsMin || mesh.aabbMin, hi = mesh.positionStep && mesh.boundsMax || mesh.aabbMax;
    const [x, y, z] = [0, 1, 2].map((a) => (lo[a] + hi[a]) * 0.5 * scale[a]);
    const [qx, qy, qz, qw] = Array.from(s.rotation ?? [0, 0, 0, 1]), length = Math.hypot(qx, qy, qz, qw);
    const u = qx / length, v = qy / length, w = qz / length, r = qw / length;
    const tx = 2 * (v * z - w * y), ty = 2 * (w * x - u * z), tz = 2 * (u * y - v * x);
    const p = s.position ?? [0, 0, 0];
    const at = [p[0] + x + r * tx + v * tz - w * ty, p[1] + y + r * ty + w * tx - u * tz, p[2] + z + r * tz + u * ty - v * tx];
    for (const box of boxes) {
      const m = box.worldToBox;
      if (![0, 1, 2].every((row) => Math.abs(m[row] * at[0] + m[row + 4] * at[1] + m[row + 8] * at[2] + m[row + 12]) <= 1)) continue;
      console.warn(`[zorza] static ${i} lies inside ${box.name === undefined ? 'a volume' : `volume ${box.name}`} and its blended material ${material.name ?? ''} has no volumeFade, so the medium does not dim it; set volumeFade: true on the material`);
      return;
    }
  }
}
