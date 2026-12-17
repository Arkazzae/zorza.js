// The WebGL 2 part of hook-tools.ts: gl/hooks.ts with the GLSL translation and gl/screen-hooks.ts, loaded on demand
// beside the hook modules both backends use. Apart from hook-tools.ts, which both starts load, so that WebGL 2's modules
// are imported only from WebGL 2 code and arrive with its renderer.

import { EngineError } from '../../core/assert.ts';
import { loadHookTools, type HookTools } from '../hook-tools.ts';

/** The WebGL 2 renderer's part, once loaded (loadGlHookTools). */
export interface GlHookTools extends HookTools {
  readonly gl: typeof import('./hooks.ts');
  readonly glScreen: typeof import('./screen-hooks.ts');
}

let glTools: GlHookTools | null = null;

/** Loads the hook modules and the WebGL 2 translation (once). */
export async function loadGlHookTools(): Promise<GlHookTools> {
  if (glTools === null) {
    const [base, gl, glScreen] = await Promise.all([loadHookTools(), import('./hooks.ts'), import('./screen-hooks.ts')]);
    glTools ??= { ...base, gl, glScreen };
  }
  return glTools;
}

/** The loaded WebGL 2 hook modules (after loadGlHookTools). */
export function glHookTools(): GlHookTools {
  if (glTools === null) throw new EngineError('hook-tools.ts: the WebGL 2 hook modules are used before loadGlHookTools');
  return glTools;
}
