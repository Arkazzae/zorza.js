// Physics benchmark scenes, described once and built identically in every
// engine: real-world scale (metres, kilograms, seconds, gravity 9.81), the same
// bodies, sizes, masses, and one friction and one restitution per scene for
// every body (0.5 and 0 unless a scene says otherwise: with equal values every
// engine's combine rule gives the same coefficient). Everything is seeded; the
// fixed step is 1/60 s. Bodies with a spawnStep join the world during the run.

import { createRng } from '../shared/rng.ts';
import { axisAngle, boundingRadius, centredCompound, MeshBuilder, qmul, qrot, randomRotation, rockPoints, shapeVolume, type V3 } from './geometry.ts';

export type PShape =
  // Sharp boxes request zero corner radius from adapters that otherwise round them.
  | { kind: 'box'; hx: number; hy: number; hz: number; sharp?: true }
  | { kind: 'cylinder'; r: number; hh: number } // axis +Y
  | { kind: 'sphere'; r: number }
  // A segment along +Y of half length hh, inflated by r.
  | { kind: 'capsule'; r: number; hh: number }
  // Convex hull of points (x, y, z triples) in the body frame. The scenes use centrally symmetric sets
  // in general position, so the centre of mass is the body origin.
  | { kind: 'hull'; points: number[] }
  // Several convex shapes on one body, placed so the centre of mass (uniform density) is the body origin.
  | { kind: 'compound'; children: PChild[] }
  // Static only: cols × rows height samples, sample (i, k) at body-frame (i·cell, heights[k·cols + i], k·cell).
  | { kind: 'heightfield'; cols: number; rows: number; cell: number; heights: number[] }
  // Static only: triangles (index triples into vertex triples), counter-clockwise seen from their front.
  | { kind: 'mesh'; vertices: number[]; indices: number[] };

/** A compound's child: a convex shape at a pose in the body frame. */
export interface PChild {
  shape: PShape;
  p: [number, number, number];
  q: [number, number, number, number];
}

export interface PBody {
  shape: PShape;
  dynamic: boolean;
  p: [number, number, number];
  q: [number, number, number, number];
  /** Dynamic bodies: mass in kg (inertia from the shape). */
  mass: number;
  v?: [number, number, number];
  /** Ask for continuous collision (scene `disc` only). */
  ccd?: boolean;
  /** Added to the world just before this step (0 or absent: built with the scene). */
  spawnStep?: number;
}

/** Where the bodies should stay: the top of the floor and, if walled, the inner faces of the walls. */
export interface Container {
  floorTop: number;
  /** Half extent (x and z) of the floor's top face. */
  floorHalf: number;
  /** Square rim with inner and outer faces at the given half extents. */
  wall?: { innerHalf: number; outerHalf: number; top: number };
}

export interface PJoint {
  /** Ball (point-to-point) joint between bodies a and b at a world anchor, unless `type` says otherwise. */
  a: number;
  b: number;
  anchor: [number, number, number];
  /**
   * hinge: b turns about the world `axis` through the anchor only, its angle relative to a (right-handed
   * about the axis, zero as built) within [lower, upper]. cone: b's copy of `axis` stays within `cone`
   * of a's, and b twists about it by at most ±twist. Absent: a ball joint.
   */
  type?: 'hinge' | 'cone';
  axis?: [number, number, number];
  lower?: number;
  upper?: number;
  cone?: number;
  twist?: number;
  /** The two bodies do not collide with each other (they overlap at the joint by design). */
  noContact?: true;
}

/** A character controller walking a path (scene `character`). */
export interface CharacterSpec {
  /** Capsule radius and half height of its straight part; start position of its centre. */
  radius: number;
  halfHeight: number;
  position: [number, number, number];
  /** Steepest walkable slope (rad), highest step climbed (m), gap kept to surfaces (m), walking speed (m/s). */
  maxSlope: number;
  stepHeight: number;
  skin: number;
  speed: number;
  /** Horizontal distance (m) at which a waypoint counts as reached. */
  reach: number;
  /**
   * Waypoints in order. The character walks towards each one; a plain waypoint must be reached. A `push`
   * waypoint lies beyond something the character must not get onto (a ledge higher than the step
   * height, a slope steeper than the limit): it walks towards it for `seconds`, its feet must stay
   * below `maxFootY` meanwhile, and then it takes the next waypoint.
   */
  path: { x: number; z: number; push?: { seconds: number; maxFootY: number }; climb?: number }[];
}

export interface RaySpec {
  count: number;
  maxDist: number;
  /** Writes ray i of step `step`: origin xyz then unit direction xyz into out[0..5]. */
  ray(step: number, i: number, out: Float64Array): void;
}

export interface PScene {
  name: string;
  bodies: PBody[];
  joints: PJoint[];
  steps: number;
  rays: RaySpec | null;
  /** Indices of the bodies the correctness checks look at (stack from bottom to top, the disc, the chain). */
  watch: number[];
  friction: number;
  restitution: number;
  /** Which outcome checks apply. */
  check: 'none' | 'stack' | 'tunnel' | 'chain' | 'surface' | 'ragdoll' | 'character';
  /** Stack scenes: element height (for sag and collapse thresholds) and the allowed sideways drift of the top. */
  element?: { height: number; drift: number };
  /** Disc scene: plate centre x and half thickness. */
  plate?: { x: number; half: number };
  /** Chain scene: link half-length (joint anchors are ±halfLength along the link's local y). */
  link?: { halfLength: number };
  /** Settling scenes: the container, for the lost-body count of the settle analysis. */
  container?: Container;
  /** Scene `character`: the controller and its path. */
  character?: CharacterSpec;
}

export const STEP = 1 / 60;
const ID: [number, number, number, number] = [0, 0, 0, 1];
const base = { friction: 0.5, restitution: 0, joints: [] as PJoint[], rays: null as RaySpec | null, watch: [] as number[], check: 'none' as PScene['check'] };

function staticBox(hx: number, hy: number, hz: number, x: number, y: number, z: number): PBody {
  return { shape: { kind: 'box', hx, hy, hz }, dynamic: false, p: [x, y, z], q: ID, mass: 0 };
}

function yaw(a: number): [number, number, number, number] {
  return [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
}

/** Small random tilt about a horizontal axis. */
function tilt(rng: () => number, max: number): [number, number, number, number] {
  const a = (rng() - 0.5) * 2 * max, th = rng() * Math.PI * 2;
  const s = Math.sin(a / 2);
  return [Math.cos(th) * s, 0, Math.sin(th) * s, Math.cos(a / 2)];
}

// Thin cylinder: radius 19.5 mm, height 3.3 mm, mass 11.5 g.
export const CYL = { r: 0.0195, hh: 0.00165, mass: 0.0115 };

/**
 * Seeds. Seed 1 is each scene exactly as defined (pour matches the engine's own acceptance
 * scene). Another seed draws the random start positions and orientations from a
 * different stream and shuffles the order in which the dynamic bodies are created (and, for pour,
 * dropped), without changing what the scene is: same bodies, same layout rules, same heights.
 */
const seedOf = (base: number, seed: number): number => (seed === 1 ? base : base + 7919 * (seed - 1));

/** Seed > 1: the dynamic bodies in a seeded random order (statics stay first). Spawn steps follow the new order. */
function shuffled(bodies: PBody[], seed: number): PBody[] {
  if (seed === 1) return bodies;
  const statics = bodies.filter(b => !b.dynamic), dyn = bodies.filter(b => b.dynamic);
  const steps = dyn.map(b => b.spawnStep);
  const rng = createRng(seedOf(9001, seed));
  for (let i = dyn.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [dyn[i], dyn[j]] = [dyn[j], dyn[i]]; }
  return [...statics, ...dyn.map((b, k) => (steps[k] === undefined ? b : { ...b, spawnStep: steps[k] }))];
}

/** 1. 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a walled 10 m pen. */
function pile1000(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(10, 0.5, 10, 0, -0.5, 0)];
  bodies.push(staticBox(0.25, 2, 5.25, 5.25, 2, 0), staticBox(0.25, 2, 5.25, -5.25, 2, 0), staticBox(5.25, 2, 0.25, 0, 2, 5.25), staticBox(5.25, 2, 0.25, 0, 2, -5.25));
  const rng = createRng(seedOf(1001, seed));
  for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) {
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: true, mass: 10,
      // 0.85 m spacing: a yawed 0.5 m box reaches 0.354 m from its centre, so no two start overlapping.
      p: [(x - 4.5) * 0.85 + (rng() - 0.5) * 0.1, 1 + y * 0.85, (z - 4.5) * 0.85 + (rng() - 0.5) * 0.1], q: yaw(rng() * Math.PI) });
  }
  return { ...base, name: 'pile1000', bodies: shuffled(bodies, seed), steps: 600, container: { floorTop: 0, floorHalf: 10, wall: { innerHalf: 5, outerHalf: 5.5, top: 4 } } };
}

/** 2. 2,000 boxes resting on the ground, not touching each other: sleeping / idle cost. */
function rest2000(): PScene {
  const bodies: PBody[] = [staticBox(40, 0.5, 40, 0, -0.5, 0)];
  for (let i = 0; i < 2000; i++) {
    const x = i % 50, z = Math.floor(i / 50);
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: true, mass: 10, p: [(x - 24.5) * 0.9, 0.25, (z - 19.5) * 0.9], q: ID });
  }
  return { ...base, name: 'rest2000', bodies, steps: 600, container: { floorTop: 0, floorHalf: 40 } };
}

/**
 * 3. 200 thin cylinders poured onto a 2 m slab: ten columns 5 cm apart, 20 cylinders each, 22 mm
 * apart vertically (a cylinder tilted 0.3 rad is 15 mm tall), so none starts overlapping another.
 */
function cylinders200(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(1, 0.02, 1, 0, -0.02, 0)];
  const rng = createRng(seedOf(200, seed));
  for (let i = 0; i < 200; i++) {
    const col = i % 10, row = Math.floor(i / 10);
    bodies.push({ shape: { kind: 'cylinder', r: CYL.r, hh: CYL.hh }, dynamic: true, mass: CYL.mass,
      p: [((col % 5) - 2) * 0.05 + (rng() - 0.5) * 0.004, 0.03 + row * 0.022, (Math.floor(col / 5) - 0.5) * 0.05 + (rng() - 0.5) * 0.004], q: tilt(rng, 0.3) });
  }
  return { ...base, name: 'cylinders200', bodies: shuffled(bodies, seed), steps: 600, container: { floorTop: 0, floorHalf: 1 } };
}

/**
 * 3b. pour: 200 thin cylinders poured in random orientations from 15–25 cm into one dense heap
 * on a 1 m slab, 4 cm thick, with a 4 cm rim; ten bodies every sixth step from step 0, each
 * thrown down at 1 m/s; 1,200 steps. Friction 0.5 and restitution 0.2 everywhere.
 */
function pour(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(0.5, 0.02, 0.5, 0, -0.02, 0)];
  const rail = (x: number, z: number, turned: boolean): PBody => ({ ...staticBox(0.5, 0.02, 0.02, x, 0.02, z), q: turned ? yaw(Math.PI / 2) : ID });
  bodies.push(rail(0, 0.5, false), rail(0, -0.5, false), rail(0.5, 0, true), rail(-0.5, 0, true));
  const rng = createRng(seedOf(3, seed));
  for (let k = 0; k < 200; k++) {
    const q = [rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() - 0.5];
    const l = Math.hypot(q[0], q[1], q[2], q[3]);
    const p: [number, number, number] = [(rng() - 0.5) * 0.12, 0.15 + rng() * 0.1, (rng() - 0.5) * 0.12];
    bodies.push({ shape: { kind: 'cylinder', r: CYL.r, hh: CYL.hh }, dynamic: true, mass: CYL.mass, p,
      q: [q[0] / l, q[1] / l, q[2] / l, q[3] / l], v: [0, -1, 0], spawnStep: 6 * Math.floor(k / 10) });
  }
  return { ...base, friction: 0.5, restitution: 0.2, name: 'pour', bodies: shuffled(bodies, seed), steps: 1200, container: { floorTop: 0, floorHalf: 0.5, wall: { innerHalf: 0.48, outerHalf: 0.52, top: 0.04 } } };
}

/**
 * 3c. bin: 1,000 boxes (0.5 m, density 1,000 kg/m³: 125 kg) dropped as ten 10×10 layers 0.8 m
 * apart, each box yawed by sin(0.7·i) rad, into an 8 m bin with 4 m
 * walls (7.5 m inside), about five layers deep once settled; 1,200 steps. Friction 0.6,
 * restitution 0 everywhere.
 */
function bin(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(10, 0.5, 10, 0, -0.5, 0)];
  const wall = (x: number, z: number, turned: boolean): PBody => ({ ...staticBox(0.25, 2, 4, x, 2, z), q: turned ? yaw(Math.PI / 2) : ID });
  bodies.push(wall(-4, 0, false), wall(4, 0, false), wall(0, -4, true), wall(0, 4, true));
  for (const body of bodies) if (body.shape.kind === 'box') body.shape.sharp = true;
  // Seed > 1: each box moved up to ±2 cm sideways (neighbours stay apart: 0.75 m spacing, at most
  // 0.71 m across two yawed boxes) and yawed by a random angle in the same ±1 rad range.
  // Centred grid: even a corner of a rotated and jittered box fits through the opening.
  const rng = seed === 1 ? null : createRng(seedOf(77, seed));
  let i = 0;
  for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) {
    const jx = rng ? (rng() - 0.5) * 0.04 : 0, jz = rng ? (rng() - 0.5) * 0.04 : 0, a = rng ? (rng() - 0.5) * 2 : Math.sin(i * 0.7);
    i++;
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25, sharp: true }, dynamic: true, mass: 125,
      p: [(x - 4.5) * 0.75 + jx, 1 + y * 0.8, (z - 4.5) * 0.75 + jz], q: yaw(a) });
  }
  return { ...base, friction: 0.6, restitution: 0, name: 'bin', bodies: shuffled(bodies, seed), steps: 1200, container: { floorTop: 0, floorHalf: 10, wall: { innerHalf: 3.75, outerHalf: 4.25, top: 4 } } };
}

/** 4a. A stack of 20 thin cylinders on the slab: does it stand for 10 s, and does it sleep. */
function cylinderStack20(): PScene {
  const bodies: PBody[] = [staticBox(1, 0.02, 1, 0, -0.02, 0)];
  const watch: number[] = [];
  for (let i = 0; i < 20; i++) {
    watch.push(bodies.length);
    bodies.push({ shape: { kind: 'cylinder', r: CYL.r, hh: CYL.hh }, dynamic: true, mass: CYL.mass, p: [0, CYL.hh + i * 2 * CYL.hh, 0], q: ID });
  }
  return { ...base, name: 'cylinderstack20', bodies, steps: 600, watch, check: 'stack', element: { height: 2 * CYL.hh, drift: CYL.r / 2 } };
}

/** 4b. A stack of 10 boxes (0.5 m, 10 kg) on the ground. */
function boxStack10(): PScene {
  const bodies: PBody[] = [staticBox(10, 0.5, 10, 0, -0.5, 0)];
  const watch: number[] = [];
  for (let i = 0; i < 10; i++) {
    watch.push(bodies.length);
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: true, mass: 10, p: [0, 0.25 + i * 0.5, 0], q: ID });
  }
  return { ...base, name: 'boxstack10', bodies, steps: 600, watch, check: 'stack', element: { height: 0.5, drift: 0.125 } };
}

/**
 * 5. A 4 cm disc (4 mm thick, 12 g) thrown face-first at 10 m/s at a 2 cm thick plate
 * 1 m away. At 1/60 s it moves 16.7 cm per step, eight plate thicknesses.
 */
function disc(ccd: boolean): PScene {
  const plateX = 1;
  const bodies: PBody[] = [staticBox(0.01, 1, 1, plateX, 1, 0)];
  // Cylinder axis (+Y) turned onto +X: face-first.
  const s = Math.SQRT1_2;
  bodies.push({ shape: { kind: 'cylinder', r: 0.02, hh: 0.002 }, dynamic: true, mass: 0.012, p: [0, 1, 0], q: [0, 0, -s, s], v: [10, 0, 0], ccd });
  return { ...base, name: ccd ? 'disc-ccd' : 'disc', bodies, steps: 60, watch: [1], check: 'tunnel', plate: { x: plateX, half: 0.01 } };
}

/** 6. 100 ray casts per step among 500 static boxes and 500 falling spheres. */
function rays1000(): PScene {
  const bodies: PBody[] = [staticBox(30, 0.5, 30, 0, -0.5, 0)];
  const rng = createRng(6);
  for (let i = 0; i < 500; i++) bodies.push(staticBox(0.5, 0.5 + rng(), 0.5, (rng() - 0.5) * 50, 0.5, (rng() - 0.5) * 50));
  // Spheres start at least 0.7 m apart (no initial overlaps).
  const placed: number[][] = [];
  while (placed.length < 500) {
    const c = [(rng() - 0.5) * 40, 4 + rng() * 12, (rng() - 0.5) * 40];
    if (placed.every(o => (o[0] - c[0]) ** 2 + (o[1] - c[1]) ** 2 + (o[2] - c[2]) ** 2 > 0.49)) placed.push(c);
  }
  for (const c of placed) bodies.push({ shape: { kind: 'sphere', r: 0.3 }, dynamic: true, mass: 1, p: [c[0], c[1], c[2]], q: ID });
  const rays: RaySpec = {
    count: 100, maxDist: 40,
    ray(step, i, out) {
      // Downward rays on a sweeping grid, slightly slanted.
      const gx = i % 10, gz = (i / 10) | 0, t = step * 0.05;
      out[0] = (gx - 4.5) * 4.5 + 3 * Math.sin(t + i); out[1] = 25; out[2] = (gz - 4.5) * 4.5 + 3 * Math.cos(t * 0.7 + i);
      const dx = 0.1 * Math.sin(i), dz = 0.1 * Math.cos(i), l = Math.sqrt(dx * dx + 1 + dz * dz);
      out[3] = dx / l; out[4] = -1 / l; out[5] = dz / l;
    },
  };
  return { ...base, name: 'rays1000', bodies, steps: 300, rays };
}

/** 7. A chain of 20 links (0.2 m, 0.5 kg) on ball joints from a fixed anchor, carrying a 20 kg weight, released horizontally. */
function chain20(): PScene {
  // The anchor box and the links leave 1–2 cm gaps at every joint, so no engine needs its
  // "no collision between jointed bodies" option for the chain to swing freely.
  const bodies: PBody[] = [staticBox(0.05, 0.05, 0.05, -0.15, 10, 0)];
  const joints: PJoint[] = [];
  const half = 0.1;
  // Links lie along +X; each link's local y axis is turned onto +X.
  const s = Math.SQRT1_2;
  const q: [number, number, number, number] = [0, 0, -s, s];
  let prev = 0;
  const watch: number[] = [];
  for (let i = 0; i < 20; i++) {
    const idx = bodies.length;
    bodies.push({ shape: { kind: 'box', hx: 0.03, hy: half - 0.01, hz: 0.03 }, dynamic: true, mass: 0.5, p: [half + i * 2 * half, 10, 0], q });
    joints.push({ a: prev, b: idx, anchor: [i * 2 * half, 10, 0] });
    watch.push(idx);
    prev = idx;
  }
  const w = bodies.length;
  bodies.push({ shape: { kind: 'sphere', r: 0.15 }, dynamic: true, mass: 20, p: [20 * 2 * half + 0.15, 10, 0], q: ID });
  joints.push({ a: prev, b: w, anchor: [20 * 2 * half, 10, 0] });
  return { ...base, name: 'chain20', bodies, joints, steps: 600, watch, check: 'chain', link: { halfLength: half } };
}


// ---------------------------------------------------------------------------
// Coverage scenes: level geometry, compounds, jointed ragdolls and a character
// controller, with every shape kind the engines share. Density 500 kg/m³ for the
// piles (wood), 1,000 kg/m³ for the ragdolls.

const box = (hx: number, hy: number, hz: number): PShape => ({ kind: 'box', hx, hy, hz });

/** Four sizes each of boxes, spheres, capsules and rocks (convex hulls), scaled by `s`. */
function mixedPalette(s: number): PShape[][] {
  const rng = createRng(4242);
  return [
    [[0.25, 0.15, 0.2], [0.2, 0.2, 0.2], [0.3, 0.1, 0.15], [0.15, 0.25, 0.15]].map(([x, y, z]) => box(x * s, y * s, z * s)),
    [0.15, 0.2, 0.25, 0.3].map((r): PShape => ({ kind: 'sphere', r: r * s })),
    [[0.12, 0.2], [0.15, 0.15], [0.1, 0.3], [0.18, 0.1]].map(([r, hh]): PShape => ({ kind: 'capsule', r: r * s, hh: hh * s })),
    [[0.25, 0.18, 0.22], [0.2, 0.2, 0.2], [0.3, 0.15, 0.2], [0.18, 0.25, 0.2]].map(([a, b, c]): PShape => ({ kind: 'hull', points: rockPoints(rng, a * s, b * s, c * s, 7) })),
  ];
}

/** Body k of a mixed pile: the kinds take turns, the size and the orientation are drawn. */
function mixedBody(palette: PShape[][], k: number, rng: () => number, p: [number, number, number]): PBody {
  const shape = palette[k % 4][Math.floor(rng() * 4)];
  return { shape, dynamic: true, mass: 500 * shapeVolume(shape), p, q: randomRotation(rng) };
}

/** Terrain: 128 × 128 samples 0.5 m apart, centred on the origin. */
export const TERRAIN = { samples: 128, cell: 0.5 };

/**
 * Heights of the terrain: a bowl with rolling hills, a function of x plus a function of z, so every
 * cell's four corners lie in one plane and both triangulations of a cell describe the same surface.
 */
export function terrainHeight(x: number, z: number): number {
  const half = ((TERRAIN.samples - 1) * TERRAIN.cell) / 2;
  const f = 5 * (x / half) ** 2 + 0.6 * Math.sin(0.31 * x + 0.4) + 0.3 * Math.sin(0.83 * x + 1.9);
  const g = 5 * (z / half) ** 2 + 0.6 * Math.sin(0.27 * z + 2.2) + 0.3 * Math.sin(0.91 * z + 0.7);
  return f + g;
}

/**
 * 8. terrain: 800 bodies (boxes, spheres, capsules and rocks, 200 each, in four sizes up to 0.4 m
 * across their bounds) dropped in two layers of 20 × 20, 1.2 m apart, onto a heightfield of
 * 127 × 127 cells (63.5 m square, a bowl with hills); 900 steps.
 */
function terrain(seed = 1): PScene {
  const n = TERRAIN.samples, cell = TERRAIN.cell, half = ((n - 1) * cell) / 2;
  const heights: number[] = [];
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) heights.push(terrainHeight(-half + i * cell, -half + k * cell));
  const bodies: PBody[] = [{ shape: { kind: 'heightfield', cols: n, rows: n, cell, heights }, dynamic: false, p: [-half, 0, -half], q: ID, mass: 0 }];
  // Highest terrain within `r` of (x, z): cells are planar, so their corner samples bound them.
  const top = (x: number, z: number, r: number): number => {
    let h = -Infinity;
    for (let k = Math.floor((z - r + half) / cell); k <= Math.ceil((z + r + half) / cell); k++) {
      for (let i = Math.floor((x - r + half) / cell); i <= Math.ceil((x + r + half) / cell); i++) h = Math.max(h, heights[k * n + i]);
    }
    return h;
  };
  const palette = mixedPalette(1);
  const rng = createRng(seedOf(808, seed));
  let k = 0;
  for (let layer = 0; layer < 2; layer++) for (let iz = 0; iz < 20; iz++) for (let ix = 0; ix < 20; ix++) {
    const x = (ix - 9.5) * 1.2, z = (iz - 9.5) * 1.2;
    bodies.push(mixedBody(palette, k++, rng, [x, top(x, z, 0.6) + 0.6 + layer * 1.2, z]));
  }
  return { ...base, name: 'terrain', bodies: shuffled(bodies, seed), steps: 900, check: 'surface' };
}

/**
 * The trimesh level, 40 m square: a floor of 120 × 120 quads with a bowl (11 m radius, 3 m deep) in
 * the middle, three ramps (6 m long, 8 m wide, rising to 3 m at a wall, 26.6°), a flight of eight
 * steps (0.3 m by 0.75 m) down from another wall, and walls 8 m high around it: 34,758 triangles.
 */
export function trimeshLevel(): { vertices: number[]; indices: number[] } {
  const m = new MeshBuilder();
  const R = 11, D = 3;
  m.grid(120, 120, (u, v) => {
    const x = -20 + 40 * u, z = -20 + 40 * v, r = Math.hypot(x, z);
    return [x, r < R ? -D * (1 - (r / R) ** 2) : 0, z];
  }, [0, 1, 0]);
  // Ramps: d points from the level's centre to the ramp's wall, t along the wall.
  for (const d of [[-1, 0], [1, 0], [0, -1]] as const) {
    const t = [d[1], -d[0]];
    const at = (s: number, w: number, y: number): V3 => [d[0] * (20 - 6 * s) + t[0] * (-4 + 8 * w), y, d[1] * (20 - 6 * s) + t[1] * (-4 + 8 * w)];
    m.grid(18, 24, (s, w) => at(s, w, 3 * (1 - s)), [0, 1, 0]);
    for (const w of [0, 1]) m.triangle(at(0, w, 0), at(1, w, 0), at(0, w, 3), [t[0] * (w ? 1 : -1), 0, t[1] * (w ? 1 : -1)]);
  }
  // Stairs down from the +z wall towards the bowl.
  const rise = 0.3, run = 0.75, steps = 8;
  for (let j = 0; j < steps; j++) {
    const top = rise * (steps - j), zHi = 20 - run * j, zLo = zHi - run;
    m.grid(16, 2, (u, v) => [-4 + 8 * u, top, zLo + run * v], [0, 1, 0]);
    m.grid(16, 1, (u, v) => [-4 + 8 * u, top - rise * v, zLo], [0, 0, -1]);
    for (const x of [-4, 4]) {
      m.triangle([x, 0, zLo], [x, 0, zHi], [x, top, zHi], [x, 0, 0]);
      m.triangle([x, 0, zLo], [x, top, zHi], [x, top, zLo], [x, 0, 0]);
    }
  }
  // Walls, facing inwards.
  for (const d of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
    const t = [d[1], -d[0]];
    m.grid(40, 8, (u, v) => [d[0] * 20 + t[0] * (40 * u - 20), 8 * v, d[1] * 20 + t[1] * (40 * u - 20)], [-d[0], 0, -d[1]]);
  }
  return { vertices: m.vertices, indices: m.indices };
}

/**
 * 9. trimesh: 600 bodies (the terrain's mix at 0.8 scale) dropped onto the upper halves of the three
 * ramps (160 each, five layers) and onto the stairs (120, three layers), 0.9 m apart; they slide,
 * roll and tumble into the bowl of the trimesh level; 900 steps.
 */
function trimesh(seed = 1): PScene {
  const level = trimeshLevel();
  const bodies: PBody[] = [{ shape: { kind: 'mesh', vertices: level.vertices, indices: level.indices }, dynamic: false, p: [0, 0, 0], q: ID, mass: 0 }];
  const palette = mixedPalette(0.8);
  const rng = createRng(seedOf(909, seed));
  let k = 0;
  for (const d of [[-1, 0], [1, 0], [0, -1]] as const) {
    const t = [d[1], -d[0]];
    for (let layer = 0; layer < 5; layer++) for (let a = 0; a < 4; a++) for (let b = 0; b < 8; b++) {
      const fromWall = 0.75 + 0.9 * a, along = -3.15 + 0.9 * b;
      // Ramp height at the body's wall side (higher), plus its bound, its rise over the bound, and a gap.
      const y = 3 * (1 - Math.max(0, fromWall - 0.4) / 6) + 0.6 + layer * 0.9;
      bodies.push(mixedBody(palette, k++, rng, [d[0] * (20 - fromWall) + t[0] * along, y, d[1] * (20 - fromWall) + t[1] * along]));
    }
  }
  for (let layer = 0; layer < 3; layer++) for (let a = 0; a < 5; a++) for (let b = 0; b < 8; b++) {
    const fromWall = 0.45 + 0.9 * a, x = -3.15 + 0.9 * b;
    // Top of the highest step within 0.4 m of the body.
    const top = 0.3 * (8 - Math.floor(Math.max(0, fromWall - 0.4) / 0.75));
    bodies.push(mixedBody(palette, k++, rng, [x, top + 0.45 + layer * 0.9, 20 - fromWall]));
  }
  return { ...base, name: 'trimesh', bodies: shuffled(bodies, seed), steps: 900, check: 'surface' };
}

/**
 * 10. compound: 300 compound bodies (L and T shapes of two boxes, tables of a top and four legs,
 * 100 each; density 500 kg/m³) dropped in seven layers of 7 × 7, 1.2 m apart, into pile1000's pen;
 * 1,200 steps.
 */
function compoundPile(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(10, 0.5, 10, 0, -0.5, 0)];
  bodies.push(staticBox(0.25, 2, 5.25, 5.25, 2, 0), staticBox(0.25, 2, 5.25, -5.25, 2, 0), staticBox(5.25, 2, 0.25, 0, 2, 5.25), staticBox(5.25, 2, 0.25, 0, 2, -5.25));
  const part = (shape: PShape, x: number, y: number, z: number): PChild => ({ shape, p: [x, y, z], q: ID });
  const shapes = [
    centredCompound([part(box(0.3, 0.075, 0.075), 0, 0, 0), part(box(0.075, 0.225, 0.075), -0.225, 0.3, 0)]),
    centredCompound([part(box(0.3, 0.075, 0.075), 0, 0.3, 0), part(box(0.075, 0.225, 0.075), 0, 0, 0)]),
    centredCompound([part(box(0.4, 0.03, 0.25), 0, 0.43, 0), ...[[-1, -1], [-1, 1], [1, -1], [1, 1]].map(([sx, sz]) => part(box(0.025, 0.2, 0.025), 0.35 * sx, 0.2, 0.2 * sz))]),
  ];
  const rng = createRng(seedOf(1010, seed));
  for (let k = 0; k < 300; k++) {
    const layer = Math.floor(k / 49), x = (k % 7) - 3, z = Math.floor((k % 49) / 7) - 3;
    const shape = shapes[k % 3];
    bodies.push({ shape, dynamic: true, mass: 500 * shapeVolume(shape), p: [x * 1.2, 1 + layer * 1.2, z * 1.2], q: qmul(yaw(rng() * 2 * Math.PI), tilt(rng, 0.3)) });
  }
  return { ...base, name: 'compound', bodies: shuffled(bodies, seed), steps: 1200, container: { floorTop: 0, floorHalf: 10, wall: { innerHalf: 5, outerHalf: 5.5, top: 4 } } };
}

/** A ragdoll standing at the origin (feet), facing −z: the dimensions of the engine's own ragdoll builder. */
function ragdollTemplate(): { parts: PChild[]; joints: { a: number; b: number; anchor: V3; type: 'hinge' | 'cone'; axis: V3; lower?: number; upper?: number; cone?: number; twist?: number }[] } {
  const side: [number, number, number, number] = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const cap = (r: number, hh: number): PShape => ({ kind: 'capsule', r, hh });
  const parts: PChild[] = [
    { shape: box(0.16, 0.1, 0.1), p: [0, 1.0, 0], q: ID }, // 0 pelvis
    { shape: box(0.18, 0.22, 0.11), p: [0, 1.33, 0], q: ID }, // 1 torso
    { shape: { kind: 'sphere', r: 0.11 }, p: [0, 1.68, 0], q: ID }, // 2 head
    { shape: cap(0.05, 0.11), p: [-0.34, 1.47, 0], q: side }, // 3 upper arm, left
    { shape: cap(0.045, 0.1), p: [-0.62, 1.47, 0], q: side }, // 4 forearm, left
    { shape: cap(0.05, 0.11), p: [0.34, 1.47, 0], q: side }, // 5 upper arm, right
    { shape: cap(0.045, 0.1), p: [0.62, 1.47, 0], q: side }, // 6 forearm, right
    { shape: cap(0.07, 0.16), p: [-0.09, 0.69, 0], q: ID }, // 7 thigh, left
    { shape: cap(0.055, 0.16), p: [-0.09, 0.27, 0], q: ID }, // 8 shin, left
    { shape: cap(0.07, 0.16), p: [0.09, 0.69, 0], q: ID }, // 9 thigh, right
    { shape: cap(0.055, 0.16), p: [0.09, 0.27, 0], q: ID }, // 10 shin, right
  ];
  const cone = (a: number, b: number, anchor: V3, axis: V3, c: number, twist: number) => ({ a, b, anchor, type: 'cone' as const, axis, cone: c, twist });
  const hinge = (a: number, b: number, anchor: V3, axis: V3, lower: number, upper: number) => ({ a, b, anchor, type: 'hinge' as const, axis, lower, upper });
  return {
    parts,
    joints: [
      cone(0, 1, [0, 1.1, 0], [0, 1, 0], 0.5, 0.4), // spine
      cone(1, 2, [0, 1.56, 0], [0, 1, 0], 0.6, 0.8), // neck
      cone(1, 3, [-0.2, 1.47, 0], [-1, 0, 0], 1.4, 0.8), // shoulders
      cone(1, 5, [0.2, 1.47, 0], [1, 0, 0], 1.4, 0.8),
      // Elbows bend the forearms forwards (−z), knees bend the shins back (+z).
      hinge(3, 4, [-0.5, 1.47, 0], [0, -1, 0], 0, 2.4),
      hinge(5, 6, [0.5, 1.47, 0], [0, 1, 0], 0, 2.4),
      cone(0, 7, [-0.09, 0.92, 0], [0, -1, 0], 1.0, 0.4), // hips
      cone(0, 9, [0.09, 0.92, 0], [0, -1, 0], 1.0, 0.4),
      hinge(7, 8, [-0.09, 0.48, 0], [1, 0, 0], -2.4, 0),
      hinge(9, 10, [0.09, 0.48, 0], [1, 0, 0], -2.4, 0),
    ],
  };
}

/**
 * 11. ragdolls: 40 ragdolls (11 parts, 81 kg; cone-twist joints at the spine, neck, shoulders and
 * hips, hinges with limits at the elbows and knees; jointed parts do not collide) dropped in two
 * layers of 5 × 4 with random headings and up to 0.5 rad of tilt onto a flight of 19 steps
 * (0.2 m by 0.5 m, 10 m wide) from a 4 m platform to the ground; 900 steps.
 */
function ragdolls(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(20, 0.5, 20, 0, -0.5, 0), staticBox(1.5, 2, 5, -6.5, 2, 0)];
  const stepTop = (j: number): number => 3.8 - 0.2 * j;
  for (let j = 0; j < 19; j++) bodies.push(staticBox(0.25, stepTop(j) / 2, 5, -4.75 + 0.5 * j, stepTop(j) / 2, 0));
  const surface = (x: number): number => (x < -5 ? 4 : x >= 4.5 ? 0 : stepTop(Math.floor((x + 5) / 0.5)));
  const { parts, joints: tj } = ragdollTemplate();
  const pelvis: V3 = [0, 1, 0];
  // Every part lies within `reach` of the pelvis centre, so ragdolls 2·reach apart cannot overlap.
  const reach = Math.max(...parts.map(p => Math.hypot(p.p[0] - pelvis[0], p.p[1] - pelvis[1], p.p[2] - pelvis[2]) + boundingRadius(p.shape)));
  const gap = 2 * reach + 0.05;
  const rng = createRng(seedOf(1111, seed));
  const joints: PJoint[] = [];
  for (let layer = 0; layer < 2; layer++) for (let k = 0; k < 4; k++) for (let i = 0; i < 5; i++) {
    const cx = (i - 2) * gap, cz = (k - 1.5) * gap;
    let ground = 0;
    for (let x = cx - reach; x <= cx + reach; x += 0.05) ground = Math.max(ground, surface(x));
    const c: V3 = [cx, ground + reach + 0.1 + layer * gap, cz];
    const heading = rng() * 2 * Math.PI, lean = rng() * 0.5, dir = rng() * 2 * Math.PI;
    const R = qmul(axisAngle(Math.cos(dir), 0, Math.sin(dir), lean), yaw(heading));
    const first = bodies.length;
    for (const p of parts) {
      const o = qrot(R, [p.p[0] - pelvis[0], p.p[1] - pelvis[1], p.p[2] - pelvis[2]]);
      bodies.push({ shape: p.shape, dynamic: true, mass: 1000 * shapeVolume(p.shape), p: [c[0] + o[0], c[1] + o[1], c[2] + o[2]], q: qmul(R, p.q) });
    }
    for (const j of tj) {
      const o = qrot(R, [j.anchor[0] - pelvis[0], j.anchor[1] - pelvis[1], j.anchor[2] - pelvis[2]]);
      joints.push({ ...j, a: first + j.a, b: first + j.b, anchor: [c[0] + o[0], c[1] + o[1], c[2] + o[2]], axis: qrot(R, j.axis), noContact: true });
    }
  }
  return { ...base, name: 'ragdolls', bodies, joints, steps: 900, check: 'ragdoll', container: { floorTop: 0, floorHalf: 20 } };
}

/**
 * 12. character: each engine's own character controller (capsule 0.3 m radius, 1.8 m tall; slopes up
 * to 0.8 rad, steps up to 0.3 m, 1 cm skin, 4 m/s) walks a course of static boxes for 25 s: through
 * 36 loose obstacles (24 crates of 10 kg, 12 balls of 2 kg), up six 0.25 m steps onto a 1.5 m
 * platform, down a 30° ramp, into a 0.6 m ledge it must not climb, round it, into a 60° slope it
 * must not climb, and up a 30° ramp onto a second 1.5 m platform.
 */
function character(seed = 1): PScene {
  const bodies: PBody[] = [staticBox(30, 0.5, 30, 0, -0.5, 0)];
  // Six steps of 0.25 m by 0.4 m from x = −2, then a platform at 1.5 m to x = 4.4.
  for (let j = 0; j < 6; j++) bodies.push(staticBox(0.2, 0.125 * (j + 1), 2, -1.8 + 0.4 * j, 0.125 * (j + 1), 0));
  bodies.push(staticBox(2, 0.75, 2, 2.4, 0.75, 0));
  // A ramp at `angle` from (x0, y0) to (x1, 0) or up from (x0, 0): a 0.2 m slab whose top face is the slope.
  const ramp = (xLow: number, xHigh: number, h: number, z: number, halfZ: number, up: boolean): PBody => {
    const len = Math.hypot(xHigh - xLow, h), a = Math.atan2(h, xHigh - xLow) * (up ? 1 : -1);
    const n = [-Math.sin(a), Math.cos(a)];
    const mx = (xLow + xHigh) / 2, my = h / 2;
    return { shape: box(len / 2, 0.1, halfZ), dynamic: false, p: [mx - 0.1 * n[0], my - 0.1 * n[1], z], q: [0, 0, Math.sin(a / 2), Math.cos(a / 2)], mass: 0 };
  };
  const run30 = 1.5 / Math.tan(Math.PI / 6), run60 = 2 / Math.tan(Math.PI / 3);
  bodies.push(ramp(4.4, 4.4 + run30, 1.5, 0, 2, false)); // down from the platform
  bodies.push(staticBox(1, 0.3, 2, 12, 0.3, 0)); // the 0.6 m ledge
  bodies.push(ramp(15, 15 + run60, 2, 3, 1, true), staticBox(0.7, 1, 1, 15 + run60 + 0.7, 1, 3)); // the 60° slope and the block behind it
  bodies.push(ramp(14, 14 + run30, 1.5, 7, 2, true), staticBox(2.2, 0.75, 2, 14 + run30 + 2.2, 0.75, 7)); // the 30° ramp up and the platform
  // Obstacles between x = −17 and −7, at least 0.7 m apart (centres), on the ground.
  const rng = createRng(seedOf(1212, seed));
  const placed: number[][] = [];
  while (placed.length < 36) {
    const c = [-17 + 10 * rng(), -2.5 + 5 * rng()];
    if (placed.every(o => Math.hypot(o[0] - c[0], o[1] - c[1]) > 0.7)) placed.push(c);
  }
  placed.forEach((c, k) => bodies.push(k < 24
    ? { shape: box(0.2, 0.2, 0.2), dynamic: true, mass: 10, p: [c[0], 0.2, c[1]], q: yaw(rng() * Math.PI) }
    : { shape: { kind: 'sphere', r: 0.2 }, dynamic: true, mass: 2, p: [c[0], 0.2, c[1]], q: ID }));
  const spec: CharacterSpec = {
    radius: 0.3, halfHeight: 0.6, position: [-20, 0.95, 0], maxSlope: 0.8, stepHeight: 0.3, skin: 0.01, speed: 4, reach: 0.5,
    path: [
      { x: -4, z: 0 },
      { x: 2.4, z: 0, climb: 1.5 },
      { x: 9, z: 0 },
      { x: 12, z: 0, push: { seconds: 1.5, maxFootY: 0.3 } },
      { x: 10, z: 3 },
      { x: 14, z: 3 },
      { x: 17, z: 3, push: { seconds: 1.5, maxFootY: 0.6 } },
      { x: 13, z: 7 },
      { x: 19, z: 7, climb: 1.5 },
    ],
  };
  return { ...base, name: 'character', bodies, steps: 1500, check: 'character', character: spec };
}

export const COVERAGE_SCENES = ['terrain', 'trimesh', 'compound', 'ragdolls', 'character'] as const;
export const PHYSICS_SCENES = ['pile1000', 'rest2000', 'cylinders200', 'pour', 'bin', 'cylinderstack20', 'boxstack10', 'disc', 'disc-ccd', 'rays1000', 'chain20', ...COVERAGE_SCENES] as const;
/** Scenes that settle into a pile: the settle analysis (phases, sleep, residual overlap) runs on these. */
export const SETTLE_SCENES = ['pile1000', 'cylinders200', 'pour', 'bin', 'rest2000'] as const;

/** Scenes that take a seed (the others ignore it). */
export const SEEDED_SCENES = ['pile1000', 'cylinders200', 'pour', 'bin', ...COVERAGE_SCENES] as const;

export function buildPhysicsScene(name: string, seed = 1): PScene {
  switch (name) {
    case 'pile1000': return pile1000(seed);
    case 'rest2000': return rest2000();
    case 'cylinders200': return cylinders200(seed);
    case 'pour': return pour(seed);
    case 'bin': return bin(seed);
    case 'cylinderstack20': return cylinderStack20();
    case 'boxstack10': return boxStack10();
    case 'disc': return disc(false);
    case 'disc-ccd': return disc(true);
    case 'rays1000': return rays1000();
    case 'chain20': return chain20();
    case 'terrain': return terrain(seed);
    case 'trimesh': return trimesh(seed);
    case 'compound': return compoundPile(seed);
    case 'ragdolls': return ragdolls(seed);
    case 'character': return character(seed);
    default: throw new Error(`unknown physics scene ${name}`);
  }
}
