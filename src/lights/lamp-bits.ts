// The bits of a scene's shaped lights: bits 16-18 and 24 of the second feature word (bits 0-11 are the material lobes',
// 12-15, 19-23 and 25 the material states' (render/state-layout.ts)). No material sets them. The same numbers are the
// scene's forward frame set bits (WebGPU, forward-frame.ts) and forward mode bits (WebGL 2); there gl/programs.ts hands
// them on as the second word, so a program's key holds them. A light's header names its type by the same number.

export const LAMP_AREA = 1 << 16;
export const LAMP_IES = 1 << 17;
export const LAMP_PROJECTOR = 1 << 18;
/** A lamp whose light does not fall off with the square of the distance (decay.ts). */
export const LAMP_DECAY = 1 << 24;
