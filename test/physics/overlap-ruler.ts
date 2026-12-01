// Independent overlap ruler for the pile gate and the pile tests: the
// benchmark's residual-interpenetration measure (bench/physics/overlap.ts,
// tested in test/bench/overlap.test.ts) plus worldSolids(), which reads the
// colliders of a physics World. It measures from the final poses alone: no part
// of the module's collision code is used.

import { solidOf, type Solid } from '../../bench/physics/overlap.ts';
import type { PShape } from '../../bench/physics/scenes.ts';

export { measureOverlaps, numericPenetration, penetration, solidOf, type OverlapSummary, type Solid } from '../../bench/physics/overlap.ts';

/** The solids the ruler measures (nominal outer shape; cylinder axis = local +Y). */
export type RulerShape = PShape;

/**
 * Solids of every collider of a physics World, from the final poses only (the
 * colliders' world positions and rotations), with the body type of each.
 * Rounded boxes and cylinders are measured as their nominal (sharp) outer
 * shape. Throws on a shape the ruler does not handle.
 */
export function worldSolids(w: {
  shapes: { kind: string; hx: number; hy: number; hz: number; radius: number }[];
  colliders: { high: number; live: Uint8Array; shape: Int32Array; body: Int32Array; worldPos: Float64Array; worldRot: Float64Array };
  bodies: { type: Uint8Array };
}, dynamicType = 2): { solids: (Solid | null)[]; dynamic: boolean[]; body: number[] } {
  const C = w.colliders, solids: (Solid | null)[] = [], dynamic: boolean[] = [], body: number[] = [];
  for (let c = 0; c < C.high; c++) {
    if (!C.live[c]) continue;
    const s = w.shapes[C.shape[c]];
    let shape: RulerShape;
    if (s.kind === 'box') shape = { kind: 'box', hx: s.hx + s.radius, hy: s.hy + s.radius, hz: s.hz + s.radius };
    else if (s.kind === 'cylinder') shape = { kind: 'cylinder', r: s.hx + s.radius, hh: s.hy + s.radius };
    else if (s.kind === 'sphere') shape = { kind: 'sphere', r: s.radius };
    else throw new Error(`overlap ruler: no exact measure for a ${s.kind}`);
    const p = C.worldPos, q = C.worldRot;
    solids.push(solidOf(shape, [p[3 * c], p[3 * c + 1], p[3 * c + 2], q[4 * c], q[4 * c + 1], q[4 * c + 2], q[4 * c + 3]]));
    dynamic.push(w.bodies.type[C.body[c]] === dynamicType);
    body.push(C.body[c]);
  }
  return { solids, dynamic, body };
}
