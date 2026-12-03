import { pcg, unit } from '../../src/fx/particle-motion.ts';
import { box, builder, finish, plane } from './geometry.ts';
import type { CameraPose, Scene } from './types.ts';

export const PLUME_EMITTERS = 20;
export const PARTICLES_PER_PLUME = 5_000;
export const PARTICLE_LIFE = 16;
const LOOP_TICKS = 480;
const SEED_STEP = 0x9e3779b9;
export const PLUME_BOX = [1.32, 0.88, 0.42] as const;
export const PLUME_SPEED = [0.09, 0.26] as const;
export const PLUME_GRAVITY = -0.024;
export const PLUME_SIZE = 0.045;
export const PLUME_COLOR = [0.12, 0.32, 0.68, 0.32] as const;
export const SOFT_SIZE = 2.15;
export const SOFT_COLOR = [0.35, 0.8, 0.95, 0.85] as const;
export const SOFT_SPEED = 0.055;
export const SOFT_DISTANCE = 0.95;
export const WALL_Z = -4;
export const SOFT_SOURCE = [0, -0.45, WALL_Z + 0.78] as const;
export const S5_FOV = 43 * Math.PI / 180;

export interface ClosedFormParticles {
  /** 20 xyz positions, in emitter creation order. */
  readonly sources: Float32Array;
  readonly soft: boolean;
}

export interface S5Work {
  frame: number;
  time: number;
  counts: number[];
  soft: boolean;
}

export interface S5Binding {
  sync(frame: number): void;
  work(): S5Work;
}

export function s5Binding(spec: ClosedFormParticles, setTime: (time: number) => void, counts: (() => number)[]): S5Binding {
  let frame = -1, time = 0;
  return {
    sync(next) {
      frame = next;
      time = particleTime(frame);
      setTime(time);
    },
    work: () => ({ frame, time, counts: counts.map(read => read()), soft: spec.soft }),
  };
}

export function checkS5Frame(work: S5Work | null | undefined, frame: number, soft: boolean): void {
  if (!work || work.frame !== frame || work.time !== particleTime(frame) || work.soft !== soft ||
    work.counts?.length !== PLUME_EMITTERS + 1 || work.counts[PLUME_EMITTERS] !== 1 ||
    work.counts.some((value, i) => value !== (i === PLUME_EMITTERS ? 1 : PARTICLES_PER_PLUME))) {
    throw new Error(`particles: wrong live emitter population or clock at frame ${frame}`);
  }
}

export function particleTime(frame: number): number {
  return (frame % LOOP_TICKS) / 60;
}

/** Match the native burst's PCG stream for shape-box offsets and speed, in one static vec4 per quad. */
export function plumeRecords(sources: Float32Array, emitter: number): Float32Array {
  const records = new Float32Array(PARTICLES_PER_PLUME * 4);
  let state = pcg(Math.imul(emitter + 1, SEED_STEP) >>> 0);
  const draw = (): number => {
    state = (state + SEED_STEP) >>> 0;
    return unit(pcg(state));
  };
  for (let i = 0; i < records.length; i += 4) {
    records[i] = sources[emitter * 3] + (draw() - 0.5) * PLUME_BOX[0];
    records[i + 1] = sources[emitter * 3 + 1] + (draw() - 0.5) * PLUME_BOX[1];
    records[i + 2] = sources[emitter * 3 + 2] + (draw() - 0.5) * PLUME_BOX[2];
    draw(); draw(); // Cone angles. A zero spread leaves the direction at +Y.
    records[i + 3] = PLUME_SPEED[0] + (PLUME_SPEED[1] - PLUME_SPEED[0]) * draw();
    draw(); // Particle age/size seed, unused here because both ranges are fixed.
  }
  return records;
}

export function softRecord(): Float32Array {
  return Float32Array.of(...SOFT_SOURCE, SOFT_SPEED);
}

export function s5Camera(frame: number, out: CameraPose): void {
  // Keep the billboard plane parallel to the image as the camera moves.
  const x = Math.sin(frame / 180);
  out.eye[0] = x; out.eye[1] = 3.35; out.eye[2] = 16;
  out.target[0] = x; out.target[1] = 3.35; out.target[2] = 0;
}

export function buildClosedFormParticles(soft: boolean, shifted = false): Scene {
  const ground = builder(), wall = builder();
  plane(ground, 58, 46, 1, 1, 1);
  box(wall, 4.8, 3.8, 0.2);
  const meshes = [finish(ground, 'ground'), finish(wall, 'soft-depth-wall')];
  const wallZ = shifted ? WALL_Z - 1.5 : WALL_Z;
  const statics = [0, -3.1, 0, 1, 0, 0, 0, 1, 0, -0.45, wallZ - 0.1, 1, 0, 0, 0, 1];
  if (shifted) {
    // The rear wall is outside the fade range. The closer panel covers only
    // the left half of the billboard, where it remains inside the fade range.
    const panel = builder();
    box(panel, 2, 3.8, 0.2);
    meshes.push(finish(panel, 'soft-depth-panel'));
    statics.push(-1, -0.45, WALL_Z + 0.02, 1, 0, 0, 0, 1);
  }
  const sources = new Float32Array(PLUME_EMITTERS * 3);
  for (let i = 0; i < PLUME_EMITTERS; i++) {
    sources[i * 3] = ((i % 5) - 2) * 3.05;
    sources[i * 3 + 1] = 2.0 + Math.floor(i / 5) * 1.65;
    sources[i * 3 + 2] = (i % 2 - 0.5) * 0.55;
  }
  return {
    name: 'particles', meshes, textures: [],
    materials: [
      { name: 'ground', color: [0.105, 0.12, 0.14], roughness: 0.92, metallic: 0 },
      { name: 'depth-wall', color: [0.19, 0.19, 0.19], roughness: 0.92, metallic: 0 },
    ],
    statics: {
      count: meshes.length, mesh: shifted ? Int32Array.of(0, 1, 2) : Int32Array.of(0, 1),
      material: shifted ? Int32Array.of(0, 1, 1) : Int32Array.of(0, 1), trs: Float32Array.from(statics),
    },
    lights: [{ color: [1, 0.96, 0.9], intensity: 270, range: 80 }],
    lightPositions: Float32Array.of(0, 7, 9), lightsMove: false,
    instances: null, skinned: null, closedFormParticles: { sources, soft },
    fovY: S5_FOV, near: 0.1, far: 120, clear: [0.012, 0.010, 0.009], chunkSize: 16,
    triangles: meshes.reduce((count, mesh) => count + mesh.indices.length / 3, 0),
    camera: s5Camera,
    update() {},
  };
}
