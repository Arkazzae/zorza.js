// The portable hooks' checking, composition and translation (RFC 20), loaded on demand: hooks.ts with the WGSL subset
// checker, screen-hooks.ts, line-hooks.ts, material-shaders.ts and hook-streams.ts (the vertex streams of hooks that
// read mesh attributes) for both backends, and gl/hooks.ts with the GLSL translation for WebGL 2. A scene that registers or declares hooks (SceneOptions.hooks, screen, screenParams,
// lineHooks, shaders, or a material naming a hook or a definition) awaits loadHookTools while it loads, before
// anything is compiled; code that runs only for such content (custom variants, hooked line sets, a screen hook's
// output pipeline, their per-frame setters) then reads hookTools() synchronously. A scene without hooks never
// imports any of it.

import { EngineError } from '../core/assert.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';

/** The modules hookTools() gives, once loaded. */
export interface HookTools {
  readonly hooks: typeof import('./hooks.ts');
  readonly screen: typeof import('./screen-hooks.ts');
  readonly lines: typeof import('./line-hooks.ts');
  readonly shaders: typeof import('./material-shaders.ts');
  readonly streams: typeof import('./hook-streams.ts');
}

/** The WebGL 2 renderer's part, once loaded (loadGlHookTools). */
export interface GlHookTools extends HookTools {
  readonly gl: typeof import('./gl/hooks.ts');
  readonly glScreen: typeof import('./gl/screen-hooks.ts');
}

let tools: HookTools | null = null;
let glTools: GlHookTools | null = null;

/** Loads the hook modules (once; later calls return the same). */
export async function loadHookTools(): Promise<HookTools> {
  if (tools === null) {
    const [hooks, screen, lines, shaders, streams] = await Promise.all([
      import('./hooks.ts'), import('./screen-hooks.ts'), import('./line-hooks.ts'), import('./material-shaders.ts'), import('./hook-streams.ts'),
    ]);
    tools ??= { hooks, screen, lines, shaders, streams };
  }
  return tools;
}

/** Loads the hook modules and the WebGL 2 translation (once). */
export async function loadGlHookTools(): Promise<GlHookTools> {
  if (glTools === null) {
    const [base, gl, glScreen] = await Promise.all([loadHookTools(), import('./gl/hooks.ts'), import('./gl/screen-hooks.ts')]);
    glTools ??= { ...base, gl, glScreen };
  }
  return glTools;
}

/** The loaded hook modules; only code that runs for content whose scene awaited loadHookTools may call it. */
export function hookTools(): HookTools {
  if (tools === null) throw new EngineError('hook-tools.ts: the hook modules are used before loadHookTools');
  return tools;
}

/** The loaded WebGL 2 hook modules (after loadGlHookTools). */
export function glHookTools(): GlHookTools {
  if (glTools === null) throw new EngineError('hook-tools.ts: the WebGL 2 hook modules are used before loadGlHookTools');
  return glTools;
}

/**
 * Whether a scene's options or materials use hooks, so its load must await loadHookTools: anything of hooks, screen,
 * screenParams, lineHooks or shaders given (even malformed: the checks that refuse it are in the modules), or a
 * material naming a hook or a definition (whose refusal, without the registration, names the hook).
 */
export function usesHooks(
  options: { readonly hooks?: unknown; readonly screen?: unknown; readonly screenParams?: unknown; readonly lineHooks?: unknown; readonly shaders?: unknown },
  materials: readonly (MaterialDesc | null | undefined)[] | undefined,
): boolean {
  if (options.hooks !== undefined || options.screen !== undefined || options.screenParams !== undefined || options.lineHooks !== undefined
    || options.shaders !== undefined) return true;
  if (materials === undefined) return false;
  for (const m of materials) {
    if (m !== null && typeof m === 'object' && ((m as { hook?: unknown }).hook !== undefined || (m as { shader?: unknown }).shader !== undefined)) return true;
  }
  return false;
}
