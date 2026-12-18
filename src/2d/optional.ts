import { prepareScene } from './scene-features.ts';
import { fail } from '../core/assert.ts';
import type { EngineOptions2D } from './engine.ts';
import type { RendererOptions2D } from './renderer.ts';

/** Validate and start just the modules selected by this engine. Surface and shader features belong to scene.ready. */
export async function loadOptions({
  text = false, transparent = false, spriteHooks, renderTargets = false, bloom: glow, timestamps,
}: EngineOptions2D) {
  if (typeof text !== 'boolean') fail('2D engine: text must be a boolean');
  if (typeof renderTargets !== 'boolean') fail('2D engine: renderTargets must be a boolean');
  if (typeof transparent !== 'boolean' || (transparent && (glow || spriteHooks?.length))) fail('2D transparency requires stock shaders without bloom');
  if (transparent) renderTargets = true;
  const [textModule, targets, bloom, registration] = await Promise.all([
    text ? import('./text.ts') : undefined,
    renderTargets ? import('./targets.ts') : undefined,
    glow === undefined ? undefined : import('./bloom-options.ts'),
    spriteHooks === undefined || (Array.isArray(spriteHooks) && !spriteHooks.length) ? undefined : import('./sprite-hooks.ts'),
  ]);
  const definitions = registration?.checkSpriteHooks(spriteHooks!);
  const hooks = definitions && registration!.sceneHooks(definitions);
  const rendererOptions: RendererOptions2D = {
    timestamps, transparent, spriteHookDefinitions: definitions, renderTargets, bloom: bloom?.bloomConfig(glow!),
  };
  return { prepareScene, rendererOptions, targets, bloom, hooks, textModule };
}

export type Optional2D = Awaited<ReturnType<typeof loadOptions>>;
