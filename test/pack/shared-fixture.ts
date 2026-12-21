// A GLB of copies for the shared-geometry tests: a box (24 vertices, 12 triangles) placed by an instanced node with
// turned, unequally scaled and mirrored copies under a turned parent, a second mesh repeated by two plain nodes, and a
// third placed once. Every expected place is worked out from the glTF transforms with the point helpers of
// fixtures.ts, not with anything the packer or the engine uses.

import { GltfBuilder, applyPoint, type Trs } from './fixtures.ts';

export const EXT = 'EXT_mesh_gpu_instancing';

/** A box from lo to hi as 12 triangles, each face with vertices of its own, counter-clockwise from outside. */
export function box(g: GltfBuilder, lo: number[], hi: number[]): Record<string, unknown> {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [0, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3, at = positions.length / 3;
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
        const p = [0, 0, 0];
        p[axis] = side ? hi[axis] : lo[axis];
        p[u] = a ? hi[u] : lo[u];
        p[v] = b ? hi[v] : lo[v];
        positions.push(...p);
        const n = [0, 0, 0];
        n[axis] = side ? 1 : -1;
        normals.push(...n);
        uvs.push(a, b);
      }
      indices.push(...(side ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => at + i));
    }
  }
  return {
    attributes: { POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3'), TEXCOORD_0: g.accessor(uvs, 'VEC2') },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  };
}

export const quat = (axis: number, angle: number): [number, number, number, number] => {
  const q: [number, number, number, number] = [0, 0, 0, Math.cos(angle / 2)];
  q[axis] = Math.sin(angle / 2);
  return q;
};

/** Node index of the instanced node, and of the two plain nodes repeating a mesh. */
export const INSTANCED = 0, PEG_A = 1, PEG_B = 2;

export const PARENT: Trs = { t: [1, 2, 3], r: quat(1, 0.5), s: [2, 2, 2] };

/** Copy k of the instanced node: a grid, turned by k, every third unequally scaled and every seventh mirrored. */
export function copyTrs(k: number): Trs {
  const s = k % 3 === 0 ? [0.5, 1, 1.5] : [1, 1, 1];
  if (k % 7 === 3) s[1] = -s[1];
  return { t: [(k % 5) * 3, Math.floor(k / 25) * 3, Math.floor(k / 5 % 5) * 3], r: quat(k % 3, k * 0.3), s };
}

export const PEGS: Trs[] = [{ t: [-6, 0, 0] }, { t: [-9, 0, 0], r: quat(2, 0.8), s: [1, 2, 1] }];
export const LONE: Trs = { t: [-12, 0, 0] };
export const HALF = 0.5;

/** The scene; `edit` changes it before it is written. */
export function copiesGlb(count = 125, edit?: (g: GltfBuilder) => void): Uint8Array {
  const g = new GltfBuilder();
  const red = g.material({ name: 'red', pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } });
  const cube = g.mesh({ name: 'cube', primitives: [{ ...box(g, [-HALF, -HALF, -HALF], [HALF, HALF, HALF]), material: red }] });
  const peg = g.mesh({ name: 'peg', primitives: [box(g, [-0.25, -0.25, -0.25], [0.25, 0.25, 0.25])] });
  const lone = g.mesh({ name: 'lone', primitives: [box(g, [-0.3, -0.3, -0.3], [0.3, 0.3, 0.3])] });
  const attributes: Record<string, number> = {
    TRANSLATION: g.accessor(Array.from({ length: count }, (_, k) => copyTrs(k).t!).flat(), 'VEC3'),
    ROTATION: g.accessor(Array.from({ length: count }, (_, k) => copyTrs(k).r!).flat(), 'VEC4'),
    SCALE: g.accessor(Array.from({ length: count }, (_, k) => copyTrs(k).s!).flat(), 'VEC3'),
  };
  const bolt = g.node({ name: 'bolt', mesh: cube, extensions: { [EXT]: { attributes } } });
  const nodeOf = (trs: Trs): Record<string, number[]> => ({ ...(trs.t ? { translation: trs.t } : {}), ...(trs.r ? { rotation: trs.r } : {}), ...(trs.s ? { scale: trs.s } : {}) });
  const pegs = PEGS.map((trs, i) => g.node({ name: `peg${i}`, mesh: peg, ...nodeOf(trs) }));
  const once = g.node({ name: 'lone', mesh: lone, ...nodeOf(LONE) });
  g.json.extensionsUsed = [EXT];
  g.scene([g.node({ name: 'frame', children: [bolt], ...nodeOf(PARENT) }), ...pegs, once]);
  edit?.(g);
  return g.glb();
}

/** `v` in the box's space through copy k and the parent. */
export const inWorld = (v: number[], k: number): number[] => applyPoint(PARENT, applyPoint(copyTrs(k), v));

/** A ray that hits the +X face of the box of copy k from outside, and the point it should answer. */
export function aimAtCopy(k: number): { ray: Float32Array; point: number[] } {
  const point = inWorld([HALF, HALF * 0.3, HALF * 0.2], k);
  const beyond = inWorld([HALF + 0.5, HALF * 0.3, HALF * 0.2], k);
  const out = beyond.map((v, c) => v - point[c]);
  const unit = out.map((v) => v / Math.hypot(...out));
  return { ray: new Float32Array([...point.map((v, c) => v + unit[c] * 0.05), ...unit.map((v) => -v)]), point };
}
