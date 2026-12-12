// The particle programs' uniform block bindings and texture units (shaders/gl/particles.glsl.ts), apart from their text so
// the WebGL 2 renderer checks the context's limits without loading the particle programs (src/fx/particles-gl.ts loads
// them with a scene that declares particles).

import { FORWARD_UNITS } from './forward-units.glsl.ts';

/** Uniform block bindings of the particle programs (past the frame's, the post's and the line sets'). */
export const PARTICLE_KIND_BINDING = 3;
export const PARTICLE_CLOCK_BINDING = 4;

/**
 * Texture units of the particle programs, past the forward programs' and the output pass's (renderer.ts UNIT_DOF).
 * Lit kinds read the scene's lights and ambient cube where the forward programs bound them (UNIT_LIGHTS, UNIT_AMBIENT).
 */
export const UNIT_PARTICLE_RECORDS = FORWARD_UNITS + 4;
export const UNIT_PARTICLE_ORDER = FORWARD_UNITS + 5;
export const UNIT_PARTICLE_SPRITE = FORWARD_UNITS + 6;
export const UNIT_PARTICLE_DEPTH = FORWARD_UNITS + 7;
/** Units the particle programs reach (renderer.ts checkLimits). */
export const PARTICLE_UNITS = FORWARD_UNITS + 8;
