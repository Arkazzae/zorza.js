// The unjitter re-key on WebGL 2 (view-unjitter.ts): links the custom variants' programs (their depth programs are the
// plain words', as the hook moves no vertex: programs.ts planVariant), widens the scene's hook stream slots to the
// hook's id (stream 0, the arena's alone) and moves the dynamic items, every static among them, to the custom
// variants. Load time, from the views' prepare; a second list of the same scene finds nothing left to re-key.

import { loadGlHookTools } from './hook-tools-gl.ts';
import { unjitterHook, unjitterItems, unjitterMaterials, unjitterVariants } from '../view-unjitter.ts';
import { dropVariants, ensureVariant, finishVariants, startVariants, type GlPrograms } from './programs.ts';
import type { GlRenderScene } from './scene.ts';
import { joinSceneLine } from '../scene-line.ts';

/** Re-keys the scene's opaque materials whose base colour is a view target (view-unjitter.ts). Load time. */
export async function unjitterGlScene(programs: GlPrograms, scene: GlRenderScene): Promise<void> {
  // It compiles for the scene's mode and table, which createDecals replaces: one of them at a time (scene-line.ts).
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) await place.ahead;
    if (!scene.mem.released) await unjitterNow(programs, scene);
  } finally {
    place.leave();
  }
}

async function unjitterNow(programs: GlPrograms, scene: GlRenderScene): Promise<void> {
  const materials = scene.materials, def = unjitterHook(programs.hooks);
  const rekeyed = unjitterMaterials(materials, scene.dynamic.targetMaterials, new Set(scene.viewTargets.map((t) => t.index)), def.id);
  // A scene edit re-keys the materials it adds from here on (view-unjitter.ts unjitterAdded).
  scene.unjitter = def.id;
  // gl/hooks.ts composes the custom programs' text (hookForwardGlsl), an edit's too.
  await loadGlHookTools();
  // The draws read the stream slot of their variant's hook (gl/renderer.ts): this one's is 0, the arena's alone.
  if (scene.hookSlot.length <= def.id) {
    const slots = new Uint8Array(def.id + 1);
    slots.set(scene.hookSlot);
    (scene as { hookSlot: Uint8Array }).hookSlot = slots;
  }
  if (rekeyed.length === 0) return;
  const features = scene.dynamic.features!, ggx = scene.environment.ggx, where = 'views: a material whose base colour is a view target';
  const { variants } = unjitterVariants(features, materials, scene.arena, rekeyed, def.id);
  const missing = variants.filter((v) => scene.variants[v] === undefined);
  const batch = startVariants(programs, features, missing, where, ggx, false, scene.forwardMode);
  try {
    await finishVariants(programs, batch, scene.mem);
    for (const v of missing) ensureVariant(programs, features, v, where, ggx, scene.forwardMode);
    batch.othersDone = true;
  } catch (e) {
    dropVariants(programs, batch);
    throw e;
  }
  // An edit may have released a portal and reused its slot during compilation.
  const live = rekeyed.filter(m => scene.dynamic.targetMaterials![m] !== 0);
  if (live.length === 0) return;
  unjitterItems(scene.dynamic, materials, scene.arena, live, def.id);
}
