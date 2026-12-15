# Camera views, portals, and temporal rendering

A single `engine.frame(scene, camera)` renders one camera to the whole canvas. When you need split-screen, picture-in-picture, security monitors, portals, or independent temporal antialiasing (TAA) per view, prepare a view list with `engine.prepareViews` and draw it with `engine.frameViews`.

## Split-screen and canvas views

Prepare a `ViewList` once with `await engine.prepareViews(...)` and reuse it every frame. Each `CameraView` specifies its camera, destination rectangle in output pixels (from the top left), and optional visibility `mask`.

```ts
const views = await engine.prepareViews(scene, [
  { camera: leftCam, rect: { x: 0, y: 0, width: halfW, height } },
  { camera: rightCam, rect: { x: halfW, y: 0, width: width - halfW, height } },
]);

// In your frame loop:
engine.frameViews(scene, views, performance.now());

// Release GPU state when done or before replacing the list:
views.release();
```

## Portals and view targets

A view can render into an offscreen texture target that another material in the scene samples on the same frame.

1. **Check the device limit first.** `engine.caps.viewTargetMaxSize` is `0` when the backend cannot render to view targets (for example, WebGL 2 without `EXT_color_buffer_float`).
2. **Declare the target in `SceneContent.textures`.** Use `usage: 'baseColor'` or `'emissive'` and `target: { width, height }`.
3. **Render the target view first.** Point the first view at `destination: 0` (targets are numbered from `0` in their declaration order) and exclude the portal mesh via `mask` so it does not draw itself.
4. **Render the main camera second.** The consuming view draws to the default canvas destination and sees the freshly rendered target.

```text
  View 0: portalCam (mask: 1, excludes portal mesh)
        │  [optional: temporalScale 0.5–1.0]
        ▼
  Texture Target 0 (usage: 'baseColor')
        │  sampled unjittered by opaque portal material
        ▼
  View 1: mainCam (destination: CANVAS) ──► Canvas
```

```ts
const limit = engine.caps.viewTargetMaxSize ?? 0;
const width = 1024;
const height = 512;

const portalTex = width <= limit && height <= limit
  ? { name: 'portal', usage: 'baseColor' as const, target: { width, height } }
  : null;

const scene = await engine.createScene({
  meshes: [roomMesh, portalScreenMesh],
  textures: portalTex ? [portalTex] : [],
  materials: [
    { name: 'room', baseColorFactor: [0.7, 0.7, 0.7, 1] },
    portalTex
      ? { name: 'portal', unlit: true, baseColorTexture: 0 }
      : { name: 'portal', unlit: true, baseColorFactor: [0.1, 0.15, 0.2, 1] },
  ],
  statics: [
    { mesh: 0, position: [0, 0, 0] },
    { mesh: 1, position: [0, 1.5, -4], visibility: 2 },
  ],
});

const views = portalTex
  ? await engine.prepareViews(scene, [
      { camera: portalCam, destination: 0, mask: 1 },
      { camera: mainCam },
    ])
  : null;
```

> [!NOTE]
> WebGPU rejects view targets when display-space fog (`fog.space: 'srgb'`) is enabled. Allocate large targets up front with the scene so memory failures surface at load time.

## Per-view temporal antialiasing and upscaling

By default, prepared views draw without sub-pixel jitter so they do not disturb single-camera history. To enable independent TAA on a view, check `engine.caps.taa` and set `temporalScale` on that `CameraView`:

- `temporalScale: 1` enables full-resolution TAA with its own history buffer.
- On a texture target view, `temporalScale` in `[0.5, 1]` renders at a fixed reduced raster scale and temporally reconstructs the full destination rectangle before the consuming camera samples it.
- On a canvas view, `temporalScale: 1` keeps the engine's active render scale.

```ts
const views = await engine.prepareViews(scene, [
  {
    camera: portalCam,
    destination: 0,
    mask: 1,
    temporalScale: engine.caps.taa ? 0.75 : undefined,
  },
  {
    camera: mainCam,
    temporalScale: engine.caps.taa ? 1 : undefined,
  },
]);
```

### Handling camera cuts and sharp portals

- **Camera cuts.** Call `views.cut(i)` whenever view `i` teleports or changes shots so TAA discards stale history (and call `engine.cut()` when resuming single-camera `engine.frame` after a cut).
- **Inspecting history.** `views.framesSince(i)` counts frames since the last resize or cut; `views.temporal(i)` returns `{ historyFrames, jitterX, jitterY, renderWidth, renderHeight }` or `null` if the view is unjittered.
- **Unjittered portal sampling.** When a view list contains a temporal view, `prepareViews` automatically samples opaque `baseColor` view-target materials without the consuming frame's jitter so portals stay crisp. Masked, blended, additive, glass, emissive-slot, morphed, and secondary-UV materials still sample jittered, and `prepareViews` rejects a `baseColor` target material that also uses a `hook`, `animatedUv`, or `secondaryUv`.

See [Camera views and portals](../reference/api/engine-and-scene.md#camera-views-and-portals) for the full contract.
