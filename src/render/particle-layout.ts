// The particle records, parameter block and clock both renderers' particle programs read (ARCHITECTURE §18):
// shaders/particles.wgsl.ts on WebGPU, shaders/gl/particles.glsl.ts on WebGL 2, and the CPU side (src/fx). Kept
// without WGSL so WebGL 2 code may import it.

import { defineStruct } from './struct-layout.ts';

/** Floats per particle record: (start position, spawn time), (start velocity, seed bits). */
export const PARTICLE_RECORD_FLOATS = 8;
/** Samples of the colour and size curves over a particle's life (linear between samples). */
export const CURVE_SAMPLES = 32;

/** A kind's parameter block (group 1, binding 1), written once when the scene is built. */
export const ParticleKindStruct = defineStruct('ParticleKind', [
  // xyz acceleration (m/s²), w linear drag (1/s)
  ['gravity', 'vec4f'],
  // x shortest lifetime, y longest − shortest (s), z additive share (1: adds light only, 0: premultiplied), w soft fade distance (m)
  ['life', 'vec4f'],
  // x smallest size, y largest − smallest (m), z stretch along the velocity (s), w unused
  ['size', 'vec4f'],
  // x first rotation, y its range (rad), z spin, w its range (rad/s)
  ['spin', 'vec4f'],
  // x ground height (m), y restitution, z friction (share of the horizontal speed kept per bounce), w unused
  ['ground', 'vec4f'],
  // x columns, y rows, z frames, w frames per second (0: the frames once over the life)
  ['sheet', 'vec4f'],
  // x turbulence amplitude (m), y its angular frequency (rad/s), zw unused
  ['turbulence', 'vec4f'],
  // x capacity per emitter, y 2 · capacity, z 1 when the first sprite frame is random, w unused
  ['ring', 'vec4u'],
  // colour over life (linear RGB, may exceed 1; straight alpha), CURVE_SAMPLES samples
  ['colors', 'vec4f', CURVE_SAMPLES],
  // size factor over life, CURVE_SAMPLES samples, four per vec4
  ['sizes', 'vec4f', CURVE_SAMPLES / 4],
]);

/** The scene's particle clock (group 1, binding 2), written every frame. */
export const ParticleFrameStruct = defineStruct('ParticleFrame', [
  // x the clock modulo the period (s), y the period, zw unused
  ['now', 'vec4f'],
]);

/** Values of the GROUND constant. */
export const GROUND_NONE = 0;
export const GROUND_KILL = 1;
export const GROUND_BOUNCE = 2;
