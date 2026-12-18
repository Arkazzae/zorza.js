// Material, mesh and line hooks share a registry and load together. Screen hooks have a separate
// registry and compilation path. Both renderers load them independently, including for validation.

import { EngineError } from '../core/assert.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';

/** The modules hookTools() gives, once loaded. */
export interface HookTools {
  readonly hooks: typeof import('./hooks.ts');
  readonly lines: typeof import('./line-hooks.ts');
  readonly shaders: typeof import('./material-shaders.ts');
  readonly streams: typeof import('./hook-streams.ts');
}

let tools: HookTools | null = null;

/** Loads the hook modules (once; later calls return the same). */
export async function loadHookTools(): Promise<HookTools> {
  if (tools === null) {
    const [hooks, lines, shaders, streams] = await Promise.all([
      import('./hooks.ts'), import('./line-hooks.ts'), import('./material-shaders.ts'), import('./hook-streams.ts'),
    ]);
    tools ??= { hooks, lines, shaders, streams };
  }
  return tools;
}

/** The loaded hook modules; only code that runs for content whose scene awaited loadHookTools may call it. */
export function hookTools(): HookTools {
  if (tools === null) throw new EngineError('hook-tools.ts: the hook modules are used before loadHookTools');
  return tools;
}

interface HookOptions {
  readonly hooks?: unknown;
  readonly screen?: unknown;
  readonly screenParams?: unknown;
  readonly lineHooks?: unknown;
  readonly shaders?: unknown;
}

/** Parameters without a screen still need the screen module's diagnostic. */
export function usesScreenHook(options: HookOptions): boolean {
  return options.screen !== undefined || options.screenParams !== undefined;
}

/** Include malformed registrations and material references to undeclared hooks for validation. */
export function usesGeometryHooks(
  options: HookOptions,
  materials: readonly (MaterialDesc | null | undefined)[] | undefined,
): boolean {
  if (options.hooks !== undefined || options.lineHooks !== undefined
    || options.shaders !== undefined) return true;
  if (materials === undefined) return false;
  for (const m of materials) {
    if (m !== null && typeof m === 'object' && ((m as { hook?: unknown }).hook !== undefined || (m as { shader?: unknown }).shader !== undefined)) return true;
  }
  return false;
}
