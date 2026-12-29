// The programs of a running scene go to the driver one after another, with frames between them (scene edits). ANGLE on
// OpenGL (compileJobIsThreadSafe and linkJobIsThreadSafe false, renderergl_utils) compiles and links on the thread
// that serves every GL call, so a batch stops the page for the sum of its links; on Direct3D 11, Metal and Vulkan it
// links in sub-tasks on worker threads. createScene links all at once: a loading screen only counts the sum.

import { contextLost } from '../../gpu/gl.ts';
import type { GpuMemory } from '../../gpu/resources.ts';
import type { EditPlan } from '../../scene-contract/edit-plan.ts';
import { checkSceneOpen } from '../backend.ts';
import { frameYield } from '../edit-slice.ts';
import type { FeatureTable } from '../forward-variants.ts';
import { dropVariants, ensureVariant, finishVariants, glVariantTable, startVariants, type GlPrograms } from './programs.ts';

/**
 * How many variants link at once, by the renderer string: a few where ANGLE links on threads of its own, one on
 * OpenGL and wherever the browser does not say.
 */
export function variantsAtOnce(renderer: string): number {
  return /Direct3D|Metal|Vulkan/.test(renderer) ? 4 : 1;
}

/** The last link asked of each engine's programs. */
const turns = new WeakMap<GlPrograms, Promise<void>>();

/**
 * Links `variants` (none of them in the table yet) a few at a time between frames, after every earlier call on these
 * programs, so two edits never link at once nor one program twice. An abort, a destroyed scene or a lost context
 * starts no further program; those already linked stay for the engine.
 */
export function linkInTurn(
  programs: GlPrograms, features: FeatureTable, variants: readonly number[], where: string, ggx: boolean, glassMip: boolean, forwardMode: number,
  mem: GpuMemory, renderer: string, plan: Pick<EditPlan, 'cancellation' | 'nextFrame' | 'noLoop'>,
): Promise<void> {
  const { signal } = plan.cancellation, at = variantsAtOnce(renderer);
  const run = async (): Promise<void> => {
    const pause = frameYield(plan.nextFrame, signal, plan.noLoop), table = glVariantTable(programs, ggx, forwardMode);
    let linked = false;
    for (let from = 0; from < variants.length; from += at) {
      const part = variants.slice(from, from + at).filter((v) => table[v] === undefined);
      if (part.length === 0) continue;
      if (linked) await pause();
      signal.throwIfAborted();
      checkSceneOpen(mem, where);
      if (programs.gl.isContextLost()) contextLost(where);
      const batch = startVariants(programs, features, part, where, ggx, glassMip, forwardMode);
      linked = batch.forward.length + batch.depth.length > 0;
      try {
        await finishVariants(programs, batch, mem, signal);
        signal.throwIfAborted();
        for (const v of part) ensureVariant(programs, features, v, where, ggx, forwardMode);
        batch.othersDone = true;
      } catch (e) {
        dropVariants(programs, batch);
        throw e;
      }
    }
  };
  const done = (turns.get(programs) ?? Promise.resolve()).then(run);
  turns.set(programs, done.catch(() => {}));
  return done;
}
