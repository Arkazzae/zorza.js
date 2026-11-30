// Physics benchmark scenes, described once and built identically in every
// engine: real-world scale (metres, kilograms, seconds, gravity 9.81), the same
// bodies, sizes, masses, friction (0.5 everywhere) and restitution (0
// everywhere: with equal values every engine's combine rule gives the same
// coefficient). Everything is seeded; the fixed step is 1/60 s.

import { createRng } from '../shared/rng.ts';

export type PShape =
  | { kind: 'box'; hx: number; hy: number; hz: number }
  | { kind: 'cylinder'; r: number; hh: number } // axis +Y
  | { kind: 'sphere'; r: number };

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
}

export interface PJoint {
  /** Ball (point-to-point) joint between bodies a and b at a world anchor. */
  a: number;
  b: number;
  anchor: [number, number, number];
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
  check: 'none' | 'stack' | 'tunnel' | 'chain';
  /** Stack scenes: element height (for sag and collapse thresholds) and the allowed sideways drift of the top. */
  element?: { height: number; drift: number };
  /** Disc scene: plate centre x and half thickness. */
  plate?: { x: number; half: number };
  /** Chain scene: link half-length (joint anchors are ±halfLength along the link's local y). */
  link?: { halfLength: number };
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

/** 1. 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a walled 10 m pen. */
function pile1000(): PScene {
  const bodies: PBody[] = [staticBox(10, 0.5, 10, 0, -0.5, 0)];
  bodies.push(staticBox(0.25, 2, 5.25, 5.25, 2, 0), staticBox(0.25, 2, 5.25, -5.25, 2, 0), staticBox(5.25, 2, 0.25, 0, 2, 5.25), staticBox(5.25, 2, 0.25, 0, 2, -5.25));
  const rng = createRng(1001);
  for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) {
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: true, mass: 10,
      // 0.85 m spacing: a yawed 0.5 m box reaches 0.354 m from its centre, so no two start overlapping.
      p: [(x - 4.5) * 0.85 + (rng() - 0.5) * 0.1, 1 + y * 0.85, (z - 4.5) * 0.85 + (rng() - 0.5) * 0.1], q: yaw(rng() * Math.PI) });
  }
  return { ...base, name: 'pile1000', bodies, steps: 600 };
}

/** 2. 2,000 boxes resting on the ground, not touching each other: sleeping / idle cost. */
function rest2000(): PScene {
  const bodies: PBody[] = [staticBox(40, 0.5, 40, 0, -0.5, 0)];
  for (let i = 0; i < 2000; i++) {
    const x = i % 50, z = Math.floor(i / 50);
    bodies.push({ shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: true, mass: 10, p: [(x - 24.5) * 0.9, 0.25, (z - 19.5) * 0.9], q: ID });
  }
  return { ...base, name: 'rest2000', bodies, steps: 600 };
}

/**
 * 3. 200 thin cylinders poured onto a 2 m slab: ten columns 5 cm apart, 20 cylinders each, 22 mm
 * apart vertically (a cylinder tilted 0.3 rad is 15 mm tall), so none starts overlapping another.
 */
function cylinders200(): PScene {
  const bodies: PBody[] = [staticBox(1, 0.02, 1, 0, -0.02, 0)];
  const rng = createRng(200);
  for (let i = 0; i < 200; i++) {
    const col = i % 10, row = Math.floor(i / 10);
    bodies.push({ shape: { kind: 'cylinder', r: CYL.r, hh: CYL.hh }, dynamic: true, mass: CYL.mass,
      p: [((col % 5) - 2) * 0.05 + (rng() - 0.5) * 0.004, 0.03 + row * 0.022, (Math.floor(col / 5) - 0.5) * 0.05 + (rng() - 0.5) * 0.004], q: tilt(rng, 0.3) });
  }
  return { ...base, name: 'cylinders200', bodies, steps: 600 };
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

export const PHYSICS_SCENES = ['pile1000', 'rest2000', 'cylinders200', 'cylinderstack20', 'boxstack10', 'disc', 'disc-ccd', 'rays1000', 'chain20'] as const;

export function buildPhysicsScene(name: string): PScene {
  switch (name) {
    case 'pile1000': return pile1000();
    case 'rest2000': return rest2000();
    case 'cylinders200': return cylinders200();
    case 'cylinderstack20': return cylinderStack20();
    case 'boxstack10': return boxStack10();
    case 'disc': return disc(false);
    case 'disc-ccd': return disc(true);
    case 'rays1000': return rays1000();
    case 'chain20': return chain20();
    default: throw new Error(`unknown physics scene ${name}`);
  }
}
