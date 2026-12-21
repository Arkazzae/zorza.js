// The hit records picks fill (MeshHit, PrimitiveHit), apart from the pickers: a game creates and resets them with the
// package's other exports, and a scene that picks nothing loads no picker (mesh-picking.ts, line-picking.ts and
// primitive-picking.ts arrive by dynamic import once MeshDesc.pick or SceneOptions.lines asks for them).

import type { MeshHit } from './mesh-picking.ts';
import type { PrimitiveHit } from './primitive-picking.ts';

export function createMeshHit(): MeshHit {
  return {
    object: null, block: null, blockIndex: -1, sourceNode: -1, sourceInstance: -1, staticIndex: -1, mesh: -1, submesh: -1, triangle: -1, t: Infinity,
    point: new Float32Array(3), normal: new Float32Array(3), uv: new Float32Array(2),
  };
}

export function resetMeshHit(h: MeshHit): MeshHit {
  h.object = null; h.block = null; h.blockIndex = -1; h.sourceNode = -1; h.sourceInstance = -1; h.staticIndex = -1; h.mesh = -1; h.submesh = -1; h.triangle = -1; h.t = Infinity;
  return h;
}

export function createPrimitiveHit(): PrimitiveHit {
  return { set: -1, handle: 0, kind: null, ordinal: -1, depth: Infinity, distance: Infinity, point: new Float32Array(3) };
}

export function resetPrimitiveHit(h: PrimitiveHit): PrimitiveHit {
  h.set = -1; h.handle = 0; h.kind = null; h.ordinal = -1; h.depth = Infinity; h.distance = Infinity;
  return h;
}
