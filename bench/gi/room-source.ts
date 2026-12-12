import { box } from '../../src/asset/primitives.ts';
import type { DiffuseGiOptions } from '../../src/gi/index.ts';
import { boxesFor, gridBounds, gridSize, maxRayDistance, type RoomState } from './rig.ts';

export function roomSource(state: RoomState, raysPerProbe: number): DiffuseGiOptions {
  return {
    bounds: gridBounds, size: gridSize, raysPerProbe, maxRayDistance,
    meshes: boxesFor(state).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position })),
    lights: [{ kind: 'point', ...state.light }],
  };
}
