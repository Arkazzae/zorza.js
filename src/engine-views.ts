// Camera view lists are optional. The engine loads their lifecycle code on first prepareViews.

import { fail } from './core/assert.ts';
import { tick, type Clock } from './core/clock.ts';
import type { ViewHistory } from './render/temporal-view.ts';
import type { CameraView, Scene, ViewList } from './engine.ts';
import type { FrameTime, RenderBackend, ViewListCore } from './render/backend.ts';
import { resolveAttachments } from './scene/attachments.ts';
import { flushRemovals } from './scene/lifecycle.ts';
import { ALL_VISIBILITY, CANVAS } from './scene-contract/views.ts';

export interface EngineViews {
  prepareViews(scene: Scene, views: readonly CameraView[]): Promise<ViewList>;
  frameViews(scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void;
  releaseScene(scene: Scene, renderer: RenderBackend): void;
}

export function createEngineViews(
  backend: () => RenderBackend | null, clock: Clock, time: FrameTime, syncMemory: (renderer: RenderBackend) => void,
  publishEdits: () => void,
): EngineViews {
  // Prepared view lists, so a released scene or engine releases what its lists made.
  const viewLists = new Map<ViewListCore, Scene>();

  const prepareViews = async (scene: Scene, views: readonly CameraView[]): Promise<ViewList> => {
    const r = backend()!;
    const vb = r.views;
    if (vb === undefined) fail('prepareViews: this backend draws no camera views');
    if (!Array.isArray(views)) fail('prepareViews: expected an array of views');
    const specs = views.map((v) => ({ camera: v?.camera, destination: v?.destination ?? CANVAS, rect: v?.rect ?? null, mask: v?.mask ?? ALL_VISIBILITY, temporalScale: v?.temporalScale }));
    const core = await vb.prepare(scene.internal, specs as Parameters<typeof vb.prepare>[1]);
    if (backend() === null || scene.destroyed) { vb.release(core); fail('prepareViews: the engine or the scene was destroyed while the views were prepared'); }
    viewLists.set(core, scene);
    const history = (core as unknown as { slots: readonly { history: ViewHistory }[] }).slots;
    const list: ViewList = {
      views: Object.freeze(views.slice()),
      get rects() { return core.plan.rects; },
      framesSince: (i) => history[i]?.history.frames ?? fail(`framesSince: view ${i} out of range`),
      temporal: (i) => history[i] ? history[i].history.temporal : fail(`temporal: view ${i} out of range`),
      cut: (i) => {
        if (!(Number.isInteger(i) && i >= 0 && i < history.length)) fail(`cut: view ${i} out of range (the list has ${history.length})`);
        history[i].history.frames = 0;
      },
      release: () => {
        if (core.released) return;
        viewLists.delete(core);
        const current = backend();
        if (current !== null) { vb.release(core); syncMemory(current); }
      },
      get released() { return core.released || backend() === null; },
    };
    viewListCores.set(list, core);
    syncMemory(r);
    return list;
  };
  const viewListCores = new WeakMap<ViewList, ViewListCore>();

  const frameViews = (scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void => {
    const r = backend()!;
    const stats = r.stats;
    const core = viewListCores.get(list);
    if (core === undefined || core.released) fail('frameViews: the view list was released, or is not this engine\'s');
    if (viewLists.get(core) !== scene) fail('frameViews: the view list was prepared for another scene');
    tick(clock, now);
    const t0 = performance.now();
    if (update) {
      update(clock.dt, clock.time);
      if (backend() === null || scene.destroyed) return;
    }
    const t1 = performance.now();
    // One edit publication and one lifecycle pass for every view.
    publishEdits();
    const rs = scene.internal, dyn = rs.dynamic, att = scene.attachments;
    if (dyn.pendingCount > 0 || att.count > 0 || att.visited !== 0 || dyn.parentMoves !== 0) {
      flushRemovals(dyn, rs.arena, att);
      resolveAttachments(att, dyn);
    }
    rs.exposure = scene.exposure;
    rs.envIntensity = scene.envIntensity;
    time.time = clock.time; time.dt = clock.dt; time.frame = clock.frame;
    r.views!.render(core, time);
    if (core.released) return;
    const t2 = performance.now();
    // Anchors project through one camera: a view list leaves them unprojected (Scene.anchors.visible 0).
    scene.anchors.visible = 0;
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.total = t2 - t0;
    r.finishFrameStats(clock);
  };

  return {
    prepareViews, frameViews,
    releaseScene(scene, renderer) {
      for (const [core, owner] of viewLists) {
        if (owner !== scene) continue;
        viewLists.delete(core);
        renderer.views?.release(core);
      }
    },
  };
}
