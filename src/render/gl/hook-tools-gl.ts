// The WebGL 2 part of the hook loader (forward-variants.ts loadHookTools): gl/hooks.ts with the GLSL translation, loaded
// on demand beside the hook modules both backends use. Apart from that file, which both starts load, so that WebGL 2's
// modules are imported only from WebGL 2 code and arrive with its renderer.

import { EngineError } from '../../core/assert.ts';
import { loadHookTools, type HookTools } from '../forward-variants.ts';

/** The WebGL 2 renderer's part, once loaded (loadGlHookTools). */
export interface GlHookTools extends HookTools {
  readonly gl: typeof import('./hooks.ts');
}

let glTools: GlHookTools | null = null;

/** Loads the hook modules and the WebGL 2 translation (once). */
export async function loadGlHookTools(): Promise<GlHookTools> {
  if (glTools === null) {
    const [base, gl] = await Promise.all([loadHookTools(), import('./hooks.ts')]);
    glTools ??= { ...base, gl };
  }
  return glTools;
}

/** The loaded WebGL 2 hook modules (after loadGlHookTools). */
export function glHookTools(): GlHookTools {
  if (glTools === null) throw new EngineError('hook-tools-gl.ts: the WebGL 2 hook modules are used before loadGlHookTools');
  return glTools;
}
