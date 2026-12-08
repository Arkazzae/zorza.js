// The WebGL 2 impostor text (shaders/gl/impostor-draw.glsl.ts and its view grid), loaded only by a scene that draws a
// baked impostor (gl/scene.ts, before its programs start), as WebGPU loads its own (forward.wgsl.ts loadImpostorText).

import { fail } from '../../core/assert.ts';

type ImpostorText = typeof import('../../../shaders/gl/impostor-draw.glsl.ts');

let text: ImpostorText | null = null;

/** Loads the impostor text once. */
export async function loadGlImpostorText(): Promise<void> {
  text ??= await import('../../../shaders/gl/impostor-draw.glsl.ts');
}

/** The loaded impostor text; a variant drawing an impostor is started only after loadGlImpostorText. */
export function glImpostorText(): ImpostorText {
  return text ?? fail('impostor: the WebGL 2 impostor text was not loaded before its program started');
}
