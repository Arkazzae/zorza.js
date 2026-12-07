// S16 `sway` (opt-in): RFC 20 rung 1's portable vertex hook against each engine's own way to deform instanced geometry
// in its vertex shader, shadows included. Foliage cards (two crossed, double-faced quads, four segments tall,
// alpha-masked) stand on a 120 m field under the shadow scene's sun: a 200 × 200 grid, less those in the camera's corridor
// (SWAY_CLEARANCE). Each sways in its own space by
//   offset = (sin(phase + time · SWAY.freqX) · amp, 0, cos(phase · SWAY.phaseZ + time · SWAY.freqZ) · amp · SWAY.scaleZ) · h²
// with h its local height (0 at the root, 1 at the tip) and `phase`, `amp` its own; `time` is the frame index / 60, so a
// seek to any frame reproduces the pose in every engine. The shadows must follow the deformation: an engine whose
// shadow stays still fails look parity rather than winning on time.
//
// Controls: `sway:hook=0` draws the same foliage without the deformation (the hook's cost), and `sway:shadows=0`
// (the harness's) disables the shadow maps (with the hook, the cost of redrawing them every frame).

import { builder, finish, grid, plane, triangleCount } from './geometry.ts';
import { createRng } from './rng.ts';
import { SHADOW_LIGHTING, type ShadowLighting } from './shadow-lighting.ts';
import type { CameraPose, MaterialData, MeshData, Scene, StaticSet, SwaySpec } from './types.ts';

/** The deformation's constants, which every engine's shader writes out. */
export const SWAY = { freqX: 2.0, freqZ: 1.3, phaseZ: 0.7, scaleZ: 0.5, height: 1.0 } as const;
/** The largest |offset| any card's tip reaches, in its own units: amp · √(1 + scaleZ²) at most. */
export const SWAY_MAX_DISPLACEMENT = 0.36 * Math.hypot(1, SWAY.scaleZ);
/**
 * The cards grouped by the chunkSize cell their position falls in, as Zorza's static world groups its statics: each
 * engine draws a group as one instanced batch and culls it by its bounds, so every engine culls at the same grain.
 */
export function swayGroups(sway: SwaySpec, chunkSize: number): Int32Array[] {
  const cells = new Map<string, number[]>();
  for (let k = 0; k < sway.count; k++) {
    const key = `${Math.floor(sway.trs[k * 8] / chunkSize)},${Math.floor(sway.trs[k * 8 + 2] / chunkSize)}`;
    let list = cells.get(key);
    if (!list) { list = []; cells.set(key, list); }
    list.push(k);
  }
  return [...cells.values()].map((list) => Int32Array.from(list));
}

/** Simulated seconds of frame `frame` (60 frames a second). */
export const swayTime = (frame: number): number => frame / 60;

/**
 * The shadow scene's sun and cascades without its spots: Babylon.js's PBR fragment stage for a thin-instanced, textured,
 * alpha-tested receiver under three shadowed lights needs 17 inputs, past WebGPU's 16, and draws nothing.
 */
export const SWAY_LIGHTING: ShadowLighting = { ...SHADOW_LIGHTING, spots: [] };

const FOV = (50 * Math.PI) / 180;
const CLEAR: [number, number, number] = [0.012, 0.010, 0.009];
const SIDE = 200, SPACING = 0.6;
/** Half the card's width in its own units (card()): the crossed quads reach this far from its axis. */
const CARD_HALF_WIDTH = 0.275;

/**
 * Clearance in metres between the camera and every card's swept bounds (its height, and its half-width plus
 * SWAY_MAX_DISPLACEMENT, at its scale), at every frame of the route a launch draws. Look parity at frame 420 measured
 * 2026-12-07: the eye dips to 2.68 m there, and the cards 2.9–3.2 m from it fill whole tiles with self-shadow acne in
 * three.js and Babylon.js, so the references' colours disagree (21.7 local, limit 18.5); frames 60 and 180 agree with
 * their nearest visible cards 4.15 and 4.5 m away. 4 m keeps every frame's nearest card at least as far as theirs.
 */
export const SWAY_CLEARANCE = 4;
/** Frames the corridor covers: a launch draws frame 180, then 480 + 240 + 900 timed frames (tools/bench.ts FULL). */
export const SWAY_ROUTE_FRAMES = 2048;

/** The camera route: a low flight around the field's centre. */
function route(frame: number, out: CameraPose): void {
  const angle = frame * 0.004;
  out.eye[0] = 30 * Math.sin(angle); out.eye[1] = 3.2 + 0.6 * Math.sin(frame * 0.01); out.eye[2] = 30 * Math.cos(angle);
  out.target[0] = 0; out.target[1] = 0.6; out.target[2] = 0;
}

/** The route's eyes at frames [0, SWAY_ROUTE_FRAMES), bucketed by their angle about the field's centre. */
interface RouteEyes { readonly eyes: Float64Array; readonly buckets: Int32Array[] }
const BUCKETS = 256;
const angleBucket = (x: number, z: number): number => Math.floor(((Math.atan2(x, z) / (2 * Math.PI)) + 1) % 1 * BUCKETS) % BUCKETS;

function routeEyes(): RouteEyes {
  const eyes = new Float64Array(SWAY_ROUTE_FRAMES * 3), pose: CameraPose = { eye: new Float64Array(3), target: new Float64Array(3) };
  const lists: number[][] = Array.from({ length: BUCKETS }, () => []);
  for (let f = 0; f < SWAY_ROUTE_FRAMES; f++) {
    route(f, pose);
    eyes.set(pose.eye, f * 3);
    lists[angleBucket(pose.eye[0], pose.eye[2])].push(f);
  }
  return { eyes, buckets: lists.map((l) => Int32Array.from(l)) };
}

/**
 * Whether a card at (x, z) of `scale` comes within SWAY_CLEARANCE of the route's eye at some frame. Only eyes within
 * `span` buckets of the card's angle are near enough to count (the caller checks the card is near the route's circle).
 */
function inCorridor(r: RouteEyes, x: number, z: number, scale: number, span: number): boolean {
  const radius = scale * (CARD_HALF_WIDTH + SWAY_MAX_DISPLACEMENT), top = scale * SWAY.height, eyes = r.eyes;
  const at = angleBucket(x, z);
  for (let d = -span; d <= span; d++) {
    for (const f of r.buckets[(at + d + BUCKETS) % BUCKETS]) {
      const across = Math.max(0, Math.hypot(x - eyes[f * 3], z - eyes[f * 3 + 2]) - radius);
      const below = Math.max(0, eyes[f * 3 + 1] - top);
      if (across * across + below * below < SWAY_CLEARANCE * SWAY_CLEARANCE) return true;
    }
  }
  return false;
}

/** A card: two crossed quads, each with a front and a back face, from y 0 to SWAY.height, four segments tall. */
function card(): MeshData {
  const b = builder(), w = 0.55;
  for (const angle of [0, Math.PI / 2]) {
    const c = Math.cos(angle), s = Math.sin(angle);
    for (const face of [1, -1]) {
      grid(b, 1, 4, (u, v, o) => {
        const x = (u - 0.5) * w;
        o.p = [x * c, (1 - v) * SWAY.height, x * s];
        o.n = [-s * face, 0, c * face];
      });
    }
  }
  return finish(b, 'card');
}

/** 64 × 64 sRGB leaf: green-white RGB, alpha 1 inside the blade (a pointed leaf and its stem), 0 outside. */
function leaf(): { name: string; width: number; height: number; pixels: Uint8Array; srgb: boolean } {
  const size = 64, pixels = new Uint8Array(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const distance = Math.abs(u - 0.5);
    const inside = distance < Math.sin(Math.PI * Math.min(1, v * 1.1)) * (0.3 + 0.07 * Math.cos(v * 20)) || distance < 0.03;
    pixels[(y * size + x) * 4 + 3] = inside ? 255 : 0;
  }
  return { name: 'leaf', width: size, height: size, pixels, srgb: true };
}

export function buildSway(params = new URLSearchParams()): Scene {
  const ground = builder();
  plane(ground, 160, 160, 8, 8, 1);
  const meshes = [finish(ground, 'ground'), card()];
  const materials: MaterialData[] = [
    { name: 'ground', color: [0.42, 0.40, 0.33], roughness: 0.95, metallic: 0 },
    { name: 'foliage', color: [0.32, 0.58, 0.18], roughness: 0.85, metallic: 0, map: 0, alpha: { mode: 'mask', cutoff: 0.5 } },
  ];
  // Every grid card draws its random numbers in grid order, so the cards that stay keep the values they had before
  // the corridor; those that reach into it are dropped, in every engine alike.
  const eyes = routeEyes();
  const cells = SIDE * SIDE;
  const trs = new Float32Array(cells * 8), phase = new Float32Array(cells), amp = new Float32Array(cells);
  const rng = createRng(16);
  // A card can reach the corridor only within `reach` of the route's 30 m circle, and so within the angle that reach
  // subtends at the circle's inner edge (`span` buckets, one more for the bucket edges).
  const reach = SWAY_CLEARANCE + 1.3 * (CARD_HALF_WIDTH + SWAY_MAX_DISPLACEMENT);
  const span = Math.ceil(Math.asin(Math.min(1, reach / (30 - reach))) / (2 * Math.PI) * BUCKETS) + 1;
  let count = 0;
  for (let k = 0; k < cells; k++) {
    const i = k % SIDE, j = (k / SIDE) | 0;
    const yaw = rng() * Math.PI * 2, scale = 0.7 + rng() * 0.6;
    const x = (i - (SIDE - 1) / 2) * SPACING + (rng() - 0.5) * SPACING * 0.8;
    const z = (j - (SIDE - 1) / 2) * SPACING + (rng() - 0.5) * SPACING * 0.8;
    const p = rng() * Math.PI * 2, a = 0.16 + rng() * 0.2;
    // Only cards near the route's 30 m circle can reach the corridor.
    if (Math.abs(Math.hypot(x, z) - 30) < reach && inCorridor(eyes, x, z, scale, span)) continue;
    const at = count * 8;
    trs[at] = x; trs[at + 2] = z; trs[at + 3] = scale;
    trs[at + 5] = Math.sin(yaw / 2); trs[at + 7] = Math.cos(yaw / 2);
    phase[count] = p; amp[count] = a;
    count++;
  }
  // The ground is the one static; the cards are the sway's own (SwaySpec), which each engine places its way.
  const statics: StaticSet = { count: 1, mesh: Int32Array.of(0), material: Int32Array.of(0), trs: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1) };
  const triangles = triangleCount(meshes[0]) + count * triangleCount(meshes[1]);
  const sway: SwaySpec = {
    mesh: 1, material: 1, count, trs: trs.slice(0, count * 8), phase: phase.slice(0, count), amp: amp.slice(0, count), deform: params.get('hook') !== '0',
  };
  return {
    name: 'sway', meshes, materials, statics, textures: [leaf()], instances: null, skinned: null,
    lights: [], lightPositions: new Float32Array(0), lightsMove: false, shadowLighting: SWAY_LIGHTING, sway,
    fovY: FOV, near: 0.1, far: 200, clear: CLEAR, chunkSize: 16, triangles,
    // A low flight over the field: the near cards fill the lower half, the far ones thin out towards the horizon.
    camera: route,
    update() {},
  };
}
