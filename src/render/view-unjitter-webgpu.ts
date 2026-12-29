// The unjitter re-key on WebGPU (view-unjitter.ts): compiles the custom variants for the scene's frame sets, points
// them at the plain depth pipelines, moves the static chunks' recorded draws and the dynamic items to them, and records
// the chunks' opaque bundles again. Load time, from prepareRenderViews; a second list of the same scene finds nothing
// left to re-key.
//
// What stays as recorded: the chunks' depth bundles and the direct bundles (direct-pass.ts), whose pipelines are the
// ones the custom variants share (the depth) or the frames that draw them never jitter (the direct way).

import { DEPTH_FORMAT, ensureForwardVariants } from './forward-pipelines.ts';
import { D_BIND_GROUP, D_PIPELINE, DRAW_FIELDS } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import { loadHookTools } from './forward-variants.ts';
import { joinSceneLine } from './scene-line.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { fillShadowDepth } from './shadow-pipelines.ts';
import { unjitterHook, unjitterItems, unjitterMaterials, unjitterVariants } from './view-unjitter.ts';

/** Re-keys the scene's opaque materials whose base colour is a view target (view-unjitter.ts). Load time. */
export async function unjitterScene(r: Renderer, scene: RenderScene): Promise<void> {
  // It compiles for the scene's frame set and records the chunks with its group: no other load may move them meanwhile.
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) await place.ahead;
    if (!scene.mem.released) await unjitterNow(r, scene);
  } finally {
    place.leave();
  }
}

async function unjitterNow(r: Renderer, scene: RenderScene): Promise<void> {
  const materials = scene.materials, def = unjitterHook(r.forward.hooks);
  const rekeyed = unjitterMaterials(materials, scene.dynamic.targetMaterials, new Set(scene.viewTargets.map((t) => t.index)), def.id);
  // A scene edit re-keys the materials it adds from here on (view-unjitter.ts unjitterAdded).
  scene.unjitter = def.id;
  if (rekeyed.length === 0 && scene.edits == null) return;
  // hooks.ts composes the custom variants' text (hookForwardWgsl).
  await loadHookTools();
  if (rekeyed.length === 0) return;
  const { variants, byPlain } = unjitterVariants(r.forward.features, materials, scene.arena, rekeyed, def.id);
  // Drawing straight into the canvas, prepared later, needs these variants too.
  for (const v of variants) scene.directVariants?.add(v);
  await ensureForwardVariants(r.forward, variants, scene.frameSet);
  if (scene.direct !== null) await ensureForwardVariants(r.forward, variants, scene.direct.frame);
  // Their depth pipelines are the plain words' (it moves no vertex), stretch twin rows the stretch ones.
  const sp = r.shadowPipelines;
  if (sp !== null) {
    sp.hookDepth.set(def.id * 2, sp.byBase as GPURenderPipeline[]);
    if (sp.stretchDepth.length > 0) sp.hookDepth.set(def.id * 2 + 1, sp.stretchDepth);
    fillShadowDepth(sp);
  }
  // An edit may have released a portal and reused its slot during compilation.
  // Only original samplers remain eligible. Publish their changes synchronously.
  const live = rekeyed.filter(m => scene.dynamic.targetMaterials![m] !== 0);
  if (live.length === 0) return;
  const groups = new Set(live.map((m) => materials.bindGroupOf[m])), w = scene.world;
  for (let c = 0; c < w.chunkCount; c++) {
    const list = w.casterLists[c], d = list.data;
    let moved = false;
    for (let i = 0; i < list.count; i++) {
      const o = i * DRAW_FIELDS, v = byPlain.get(d[o + D_PIPELINE]);
      if (v !== undefined && groups.has(d[o + D_BIND_GROUP])) { d[o + D_PIPELINE] = v; moved = true; }
    }
    if (!moved) continue;
    const label = `static.chunk${c}.opaque`;
    const resources = scene.edits?.statics.chunkResources[c] ?? w.resources;
    const enc = r.device.createRenderBundleEncoder({ label, colorFormats: resources.pipelines.inputs?.formats(scene.colorFormat) ?? [scene.colorFormat], depthStencilFormat: DEPTH_FORMAT, sampleCount: r.forward.sampleCount });
    encodeDraws(enc, list, 0, list.count, resources);
    w.opaqueBundles[c] = [enc.finish({ label })];
  }
  unjitterItems(scene.dynamic, materials, scene.arena, live, def.id);
}
