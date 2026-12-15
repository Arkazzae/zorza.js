// Scenes for the proxy gate: the GI acceptance room of bench/gi (rig.ts), with one dense mesh placed in it. The room's
// grid is 13 × 6 × 9 probes about 0.6 m apart; its point light hangs at the upper back left, beside the red relay.
import { box } from '../../../src/asset/primitives.ts';
import type { DiffuseGiMesh, DiffuseGiOptions } from '../../../src/gi/index.ts';
import { boxesFor, gridBounds, gridSize, maxRayDistance, states, type RoomState } from '../../gi/rig.ts';
import { boundingSphere } from '../quality/measure.ts';

/** The smallest spacing of the room's probe grid, in metres: what "a probe cell" means below. */
export const PROBE_CELL = Math.min(...[0, 1, 2].map(a => (gridBounds.max[a] - gridBounds.min[a]) / (gridSize[a] - 1)));

export interface Placement {
  /** World position of the mesh's bounding-sphere centre. */
  readonly center: readonly [number, number, number];
  /** Diameter of the placed bounding sphere, in metres. */
  readonly span: number;
  /** Row-major rotation applied about the bounding-sphere centre, a signed permutation so f32 keeps it exact. */
  readonly turn?: readonly number[];
  readonly albedo: readonly [number, number, number];
  readonly doubleSided?: boolean;
}

export interface SceneSpec extends Placement {
  readonly name: string;
  /** Which mesh: a key of the dense fixtures in run.ts. */
  readonly mesh: string;
  readonly why: string;
  /** A plate box that closes the mesh's open side, and a light inside the pocket it seals. */
  readonly seal?: { readonly cap: { readonly position: readonly [number, number, number]; readonly size: readonly [number, number, number] }; readonly light: readonly [number, number, number] };
}

/** Turns +y into +z: a quarter turn about x. */
export const Y_TO_Z = [1, 0, 0, 0, 0, -1, 0, 1, 0] as const;

/**
 * A mesh in the DAG's object space placed in the room: scaled about the source's bounding-sphere centre so that the
 * sphere's diameter is `span`, turned, and moved to `center` by the GI mesh's position. The source and its proxy go
 * through the same arithmetic, so a vertex they share lands on the same f32 position.
 */
export function placeMesh(positions: Float32Array, indices: Uint32Array, source: { center: readonly number[]; radius: number }, placement: Placement): DiffuseGiMesh {
  const scale = placement.span / 2 / source.radius, m = placement.turn ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const out = new Float32Array(positions.length);
  for (let v = 0; v < positions.length; v += 3) {
    const x = (positions[v] - source.center[0]) * scale, y = (positions[v + 1] - source.center[1]) * scale, z = (positions[v + 2] - source.center[2]) * scale;
    out[v] = m[0] * x + m[1] * y + m[2] * z;
    out[v + 1] = m[3] * x + m[4] * y + m[5] * z;
    out[v + 2] = m[6] * x + m[7] * y + m[8] * z;
  }
  return { positions: out, indices, albedo: placement.albedo, position: placement.center, doubleSided: placement.doubleSided };
}

/** The room in `state` with extra meshes and lights, as the solver's options. */
export function roomScene(meshes: readonly DiffuseGiMesh[], raysPerProbe: number, lights: DiffuseGiOptions['lights'] = [],
  state: RoomState = states[0]): DiffuseGiOptions {
  return {
    bounds: gridBounds, size: gridSize, raysPerProbe, maxRayDistance,
    meshes: [...boxesFor(state).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position })), ...meshes],
    lights: [{ kind: 'point', ...state.light }, ...lights],
  };
}

/** The meshes and lights a scene adds besides its dense mesh. */
export function sceneExtras(spec: SceneSpec): { meshes: DiffuseGiMesh[]; lights: DiffuseGiOptions['lights'] } {
  if (!spec.seal) return { meshes: [], lights: [] };
  const { cap, light } = spec.seal;
  return {
    meshes: [{ ...box(...cap.size), albedo: [0.68, 0.68, 0.68], position: cap.position }],
    lights: [{ kind: 'point', position: light, intensity: 3, range: 4 }],
  };
}

/** The scene's options with the given placed mesh, or without it when `mesh` is null. */
export function sceneOptions(spec: SceneSpec, mesh: DiffuseGiMesh | null, raysPerProbe: number): DiffuseGiOptions {
  const extras = sceneExtras(spec);
  return roomScene(mesh ? [...extras.meshes, mesh] : extras.meshes, raysPerProbe, extras.lights);
}

/** The bounding sphere placeMesh scales about: quality/measure.ts's, over the source triangles. */
export function sourceSphere(positions: ArrayLike<number>, indices: ArrayLike<number>): { center: [number, number, number]; radius: number } {
  return boundingSphere(positions, indices);
}

const GREEN = [0.1, 0.75, 0.2] as const, ORANGE = [0.85, 0.45, 0.1] as const;

// The torus, turned so its hole faces the room, is 2 × 0.2291 m deep at 3 cells (run.ts's 100,000-triangle torus;
// 0.2290 for the 20,000-triangle one). Its centre sits 1 cm less than half that in front of the receiver's face, so
// its back is pressed 1 cm into the wall, and in the sealed case a 5 cm plate is pressed 1 cm into its front.
const RING = [-2.533, 0.56, 0.2291 - 0.01] as const;

/**
 * The scenes of the gate. In the open red room the light, at (−3.1, 2.4, 2.7), reaches the left of the room below the
 * red baffle; the receiver wall faces +z at z = 0 and the probes run from z = −0.45 to 4.35. Every mesh is placed where
 * that light reaches it.
 */
export const SCENES: readonly SceneSpec[] = [
  {
    name: 'sphere 1.5 cells', mesh: 'sphere', center: [-3.0, 1.0, 1.4], span: 1.5 * PROBE_CELL, albedo: GREEN,
    why: 'a coloured occluder lit from above: it shadows probes and the receiver below it and bounces green',
  },
  {
    name: 'sphere 0.25 cells', mesh: 'sphere', center: [-3.0, 1.0, 1.4], span: 0.25 * PROBE_CELL, albedo: GREEN,
    why: 'the same, a quarter of a probe cell across: few rays reach it',
  },
  {
    name: 'sphere 4 cells', mesh: 'sphere', center: [-2.4, 0.6, 1.2], span: 4 * PROBE_CELL, albedo: GREEN,
    why: 'the same, four cells across: probes lie inside it and beside its surface',
  },
  {
    name: 'torus 1.5 cells', mesh: 'torus', center: [-3.0, 1.0, 1.4], span: 1.5 * PROBE_CELL, albedo: ORANGE,
    why: 'a ring lit from above, seen through its hole',
  },
  {
    name: 'torus 4 cells', mesh: 'torus', center: [-2.4, 0.6, 1.2], span: 4 * PROBE_CELL, albedo: ORANGE,
    why: 'the ring four cells across, with probes in its hole and inside its tube',
  },
  {
    name: 'torus on the wall', mesh: 'torus', center: RING, span: 3 * PROBE_CELL, turn: Y_TO_Z, albedo: ORANGE,
    why: 'the ring pressed 1 cm into the receiver wall, hole facing the room: a concave pocket, closed where it meets the wall',
  },
  {
    name: 'tube on the wall', mesh: 'tube', center: [-2.533, 0.56, 1.0616 - 0.01], span: 4 * PROBE_CELL, turn: Y_TO_Z, albedo: ORANGE, doubleSided: true,
    why: 'a thin open double-sided pipe, its back end 1 cm into the receiver wall: probes inside see the room only through its front',
  },
  {
    name: 'sealed torus', mesh: 'torus', center: RING, span: 3 * PROBE_CELL, turn: Y_TO_Z, albedo: ORANGE,
    seal: { cap: { position: [-2.533, 0.56, 2 * 0.2291 - 0.02 + 0.025], size: [2.2, 2.2, 0.05] }, light: [-2.533, 0.56, 0.2291 - 0.01] },
    why: 'the ring between the wall and a plate, each pressed 1 cm into it, with a light inside the hole: expected to fail, '
      + 'since a proxy more than 1 cm inside the surface would open the seal; it did not, as no cut opens it (README)',
  },
];
