// The SSR check's two scenes as plain data (examples/ssr-check): the page builds its content from them and the CPU
// twin (expected.ts) casts the same shapes, so both see one geometry.
//
// Mirror: two floor patches of white metal side by side (F0 = 1, so the specular weight is 1 at every angle), one
// polished and one matte (roughness above SSR_MAX_ROUGHNESS), each with an identical emissive prop above it, no
// lights and a dim environment, seen from a fixed oblique camera. The props are drawn at two heights.
// Map: an orthographic strategy-map view of three water patches (roughness 0.02, 0.4 and 0.7), each with a landmark
// tower behind it; the camera pans so the towers leave the top of the screen while the water stays in view.

import type { ExpectedScene, FloorPatch, MarkerBox } from './expected.ts';

export type Vec3 = readonly [number, number, number];

/** Emitted radiance of the props and towers (linear, below 1 so the linear tone mapper does not clip their reflection). */
export const MARKER_RADIANCE = 0.7;
/** Scene.envIntensity of both scenes: dim, so the environment term SSR replaces stays small. */
export const ENV_INTENSITY = 0.2;

export const MIRROR_POLISHED: FloorPatch = { x0: -3.1, z0: -3, x1: -0.1, z1: 2, roughness: 0.05 };
export const MIRROR_MATTE: FloorPatch = { x0: 0.1, z0: -3, x1: 3.1, z1: 2, roughness: 0.8 };
export const MIRROR_PROP_HALF = 0.25;
/** The props' centres at height h: one over each patch. */
export const mirrorProps = (h: number): Vec3[] => [[-1.6, h, -1.6], [1.6, h, -1.6]];
/** The two heights the props are drawn at. */
export const MIRROR_HEIGHTS = [0.8, 1.4] as const;
export const MIRROR_EYE: Vec3 = [0, 1.6, 4.5];
export const MIRROR_TARGET: Vec3 = [0, 0.3, -1];

export function mirrorScene(h: number): ExpectedScene {
  const half: Vec3 = [MIRROR_PROP_HALF, MIRROR_PROP_HALF, MIRROR_PROP_HALF];
  return { floor: [MIRROR_POLISHED, MIRROR_MATTE], boxes: mirrorProps(h).map((center): MarkerBox => ({ center, half, marker: true })) };
}

/** Second camera of the views case: the same scene from the right. */
export const MIRROR_EYE_B: Vec3 = [1.2, 1.7, 4.6];

export const MAP_PATCHES: readonly FloorPatch[] = [
  { x0: -3.6, z0: -1, x1: -1.6, z1: 1, roughness: 0.02 },
  { x0: -1, z0: -1, x1: 1, z1: 1, roughness: 0.4 },
  { x0: 1.6, z0: -1, x1: 3.6, z1: 1, roughness: 0.7 },
];
export const MAP_TOWER_HALF: Vec3 = [0.3, 0.8, 0.3];
export const MAP_TOWERS: readonly Vec3[] = [[-2.6, 0.8, -2.2], [0, 0.8, -2.2], [2.6, 0.8, -2.2]];
/** Orthographic view height and the camera's offset from its target (45° down, looking towards −z). */
export const MAP_HEIGHT = 6;
export const MAP_OFFSET: Vec3 = [0, 7, 7];
/** Pan: the target starts here and moves towards the camera by MAP_PAN_STEP per frame for MAP_PAN_FRAMES frames. */
export const MAP_START: Vec3 = [0, 0, -1.2];
export const MAP_PAN_STEP = 0.04;
export const MAP_PAN_FRAMES = 70;
/** Frames drawn after the pan stops (TAA's history of the reflection decays over them). */
export const MAP_HOLD_FRAMES = 40;

export function mapScene(): ExpectedScene {
  return { floor: MAP_PATCHES, boxes: MAP_TOWERS.map((center): MarkerBox => ({ center, half: MAP_TOWER_HALF, marker: true })) };
}

/** The map camera's target at frame f (it stops at the pan's end). */
export function mapTarget(f: number): Vec3 {
  const s = Math.min(f, MAP_PAN_FRAMES) * MAP_PAN_STEP;
  return [MAP_START[0], MAP_START[1], MAP_START[2] + s];
}
