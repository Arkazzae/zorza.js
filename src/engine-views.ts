// Camera view lists are optional. The engine loads their lifecycle code on first prepareViews.

import type { Viewport } from './core/viewport.ts';
import { updateCameraSize } from './scene-contract/camera.ts';
import { fail } from './core/assert.ts';
import type { Clock } from './core/clock.ts';
import type { ViewHistory } from './render/temporal-view.ts';
import type { GpuViewSample } from './gpu/gpu-sample.ts';
import type { ViewRecordWriter } from './render/taa-math.ts';
import type { CameraView, Scene, ViewList } from './engine.ts';
import type { FrameTime, RenderBackend, ViewListCore } from './render/backend.ts';
import { ALL_VISIBILITY, CANVAS, type PointerViews, type ViewPlan } from './scene-contract/views.ts';

/** CameraView's fields that view-values.ts draws. */
const OWN_VALUES = ['exposure', 'hookShared', 'screenParams', 'post'] as const;

export interface EngineViews {
  prepareViews(scene: Scene, views: readonly CameraView[]): Promise<ViewList>;
  frameViews(scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void;
  releaseScene(scene: Scene, renderer: RenderBackend): void;
}

export function createEngineViews(
  backend: () => RenderBackend | null, clock: Clock, time: FrameTime, syncMemory: (renderer: RenderBackend) => void,
  advanceScene: (scene: Scene, now: number, update?: (dt: number, time: number) => void, list?: ViewList) => number | null,
  view: Viewport, showCanvas: (scene: Scene, shown: PointerViews) => void,
): EngineViews {
  // Prepared view lists, so a released scene or engine releases what its lists made.
  const pointers = new WeakMap<ViewListCore, PointerViews>();
  const viewLists = new Map<ViewListCore, Scene>();

  const prepareViews = async (scene: Scene, views: readonly CameraView[]): Promise<ViewList> => {
    const r = backend()!;
    const vb = r.views;
    if (vb === undefined) fail('prepareViews: this backend draws no camera views');
    if (!Array.isArray(views)) fail('prepareViews: expected an array of views');
    // Keep cameras live. Reusing the caller's descriptor must not move labels or hits away from the rendered view.
    const given = [...views];
    const prepared = Object.freeze(views.map((v, i) => {
      const view = Object.defineProperty({ ...v, rect: v?.rect ? Object.freeze({ ...v.rect }) : v?.rect },
        'mask', { enumerable: true, get: (): number => specs[i].mask });
      // The caller's own object says whether the view draws volumes, so the list's view reads it too.
      if (v?.volumes !== undefined) Object.defineProperty(view, 'volumes', { enumerable: true, get: (): boolean => given[i].volumes !== false });
      for (const key of OWN_VALUES) if (v?.[key] !== undefined) Object.defineProperty(view, key, { enumerable: true, get: (): unknown => given[i][key] });
      return Object.freeze(view);
    }));
    // Loaded with the first list that clips a view.
    const clip = given.some(v => v?.clip !== undefined) ? await import('./render/view-clip.ts') : null;
    // Loaded with the first list in which a view has values of its own.
    const values = given.some(v => OWN_VALUES.some(key => v?.[key] !== undefined)) ? await import('./render/view-values.ts') : null;
    const specs = prepared.map((v, i) => ({
      pointerMatrix: scene.pickBytes > 0 && (v?.destination ?? CANVAS) === CANVAS ? new Float32Array(16) : undefined,
      get hideVolumes(): boolean { return given[i]?.volumes === false; },
      camera: v?.camera, destination: v?.destination ?? CANVAS, rect: v?.rect ?? null, mask: given[i]?.mask ?? ALL_VISIBILITY, temporalScale: v?.temporalScale, upscale: v?.upscale,
      clip: v?.clip === undefined ? undefined : clip!.createViewClip(scene.internal, v.camera, v.clip, i, (v.destination ?? CANVAS) === CANVAS, v.temporalScale !== undefined),
      values: !OWN_VALUES.some(key => given[i]?.[key] !== undefined) ? undefined
        : values!.createViewValues(scene.internal, r.post, given[i], i, (v.destination ?? CANVAS) === CANVAS),
    }));
    const core = await vb.prepare(scene.internal, specs as Parameters<typeof vb.prepare>[1]);
    if (backend() === null || scene.destroyed) { vb.release(core); fail('prepareViews: the engine or the scene was destroyed while the views were prepared'); }
    viewLists.set(core, scene);
    if (specs.some(v => v.destination === CANVAS)) {
      pointers.set(core, { views: specs, plan: core.plan as ViewPlan, width: core.canvasWidth, height: core.canvasHeight });
    }
    const history = (core as unknown as { slots: readonly { history: ViewHistory; gpu: GpuViewSample | null; record: ViewRecordWriter }[] }).slots;
    const list: ViewList = {
      views: prepared,
      get rects() { return core.plan.rects; },
      framesSince: (i) => history[i]?.history.frames ?? fail(`framesSince: view ${i} out of range`),
      temporal: (i) => history[i] ? history[i].history.temporal : fail(`temporal: view ${i} out of range`),
      gpu: (i) => history[i] ? history[i].gpu : fail(`gpu: view ${i} out of range`),
      record: (i) => history[i] ? history[i].record : fail(`record: view ${i} out of range`),
      cut: (i) => {
        if (!(Number.isInteger(i) && i >= 0 && i < history.length)) fail(`cut: view ${i} out of range (the list has ${history.length})`);
        history[i].history.frames = 0;
        history[i].record.invalidate('cut');
      },
      setMask: (i, mask) => {
        if (core.released || backend() === null) fail('setMask: the view list was released');
        core.setMask(i, mask);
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
    const t0 = advanceScene(scene, now, update, list);
    if (t0 !== null) r.views!.render(core, time);
    const rendered = t0 !== null && !core.released;
    if (rendered) {
      stats.cpuMs.total = performance.now() - t0;
      r.finishFrameStats(clock);
      const shown = pointers.get(core);
      if (shown) {
        shown.width = core.canvasWidth; shown.height = core.canvasHeight;
        shown.plan = core.plan as ViewPlan;
        showCanvas(scene, shown);
      }
    }
    const labels = scene.destroyed ? null : scene.labelHost.labels;
    stats.anchors = labels?.count ?? 0;
    stats.anchorsVisible = 0;
    if (labels !== null && rendered) labelsInViews(view, stats, labels, list, core.canvasWidth, core.canvasHeight);
  };

  /** The labels of a view list's frame move with the last view that drew into the canvas, inside its rectangle. */
  const labelsInViews = (view: Viewport, stats: { anchors: number; anchorsVisible: number }, labels: NonNullable<Scene['labelHost']['labels']>, list: ViewList, bufferWidth: number, bufferHeight: number): void => {
    const views = list.views;
    for (let i = views.length - 1; i >= 0; i--) {
      if ((views[i].destination ?? CANVAS) !== CANVAS) continue;
      // The rectangle is in output pixels, the actual drawing buffer, which WebGL may clamp.
      const r = list.rects[i], kx = view.width / bufferWidth, ky = view.height / bufferHeight;
      const camera = views[i].camera;
      // A later texture pass may have overwritten the same camera's projection.
      let last = views.length - 1;
      while (last > i && views[last].camera !== camera) last--;
      if (last === i) {
        labels.frame(camera, r.x * kx, r.y * ky, r.width * kx, r.height * ky, view.width, view.height);
      } else {
        const final = list.rects[last];
        try {
          updateCameraSize(camera, r.width, r.height);
          labels.frame(camera, r.x * kx, r.y * ky, r.width * kx, r.height * ky, view.width, view.height);
        } finally {
          updateCameraSize(camera, final.width, final.height);
        }
      }
      stats.anchors = labels.count;
      stats.anchorsVisible = labels.visible;
      return;
    }
    // A texture-only list advances removals without changing the last canvas projection.
    labels.prune();
    stats.anchors = labels.count;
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
