# Engine API

Support checks, `createEngine` and its options, the `Engine` object, its backends and GPU pacing, exported from `zorzajs` (`src/index.ts` / `src/engine.ts`).

## Start a 3D app

`await createApp3D(canvas)` returns an engine, an empty scene and a camera. Pass `objects` to place one instance per key. TypeScript keeps those names on `app.objects`.

```ts
import { createApp3D, geometry } from 'zorzajs';

const canvas = document.querySelector('canvas')!;
const app = await createApp3D(canvas, {
  camera: { position: [0, 2, 4], target: [0, 0, 0] },
  objects: {
    cube: { geometry: geometry.box(), material: { color: '#cb613f', unlit: true } },
  },
});
await app.start(dt => { app.objects.cube.rotation.y += dt; });
```

The camera is ready for picking at the initial canvas size before the first frame. Use `app.start(update?)` to schedule drawing, `app.stop()` to pause and `app.destroy()` to release the engine. The update receives the step and elapsed time in seconds.

The options are `AppOptions3D`. Choose `backend` at the top level or inside `engine`. Pass [scene options](scene-options.md) in `scene`. Each object key names its mesh and material. For loaded models, water or other scene content, use `app.engine.createScene` or start with `createEngine`.

## Engine and support checks

```ts
createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options?: EngineOptions): Promise<Engine>
checkBackendSupport(options?: { powerPreference?: GPUPowerPreference }): Promise<BackendSupport>
checkSupport(options?: { powerPreference?: GPUPowerPreference }): Promise<WebGPUSupport>
isWebGPUAvailable(): Promise<boolean>
```

`checkBackendSupport()` reports both backends and the choice that `backend: 'auto'` would make. Import it and the
`Backend`, `BackendPreference` and `BackendSupport` types from `zorzajs` or `zorzajs/2d`.

`checkSupport()` tests adapter availability without throwing and returns `{ supported, status, message }` (`status` is `'ok' | 'fallback-adapter' | 'insecure-context' | 'no-webgpu' | 'no-adapter'`). `isWebGPUAvailable()` returns `(await checkSupport()).supported`.

## `EngineOptions`

<!-- members: zorzajs EngineOptions -->
| Field | Type | When left out | Meaning |
| --- | --- | --- | --- |
| `backend` | `'webgpu' \| 'webgl2' \| 'auto'` | `'auto'` | The renderer to start. See [Backends](#backends) |
| `tier` | `'low' \| 'medium' \| 'high' \| 'ultra'` | `'high'` | Selects [quality knobs](../../guides/post-processing-and-quality.md#quality-tiers) |
| `knobs` | `Partial<QualityKnobs>` | the tier's | Single settings changed once at the start, such as one shadow cascade on `low`. See [Quality tiers](../../guides/post-processing-and-quality.md#single-settings-of-a-tier). From 0.9.0 |
| `msaa` | `1` | the tier's | `1` draws the main pass with one sample. [Temporal upscaling](upscale.md) needs it. Any other value throws. From 0.9.0 |
| `fixedDt` | `number` | `0` | Finite and nonnegative. Positive values advance the clock by exactly that many seconds per frame |
| `timestamps` | `boolean` | `true` | GPU timing where WebGPU has `timestamp-query` or WebGL 2 has `EXT_disjoint_timer_query_webgl2`; `false` turns it off |
| `transparent` | `boolean` | `false` | Shows the page through the canvas where nothing is drawn. See [Transparent canvas](#transparent-canvas) |
| `onError` | `(message: string) => void` | `console.error` | Uncaptured GPU errors and device loss; bad values found in a live record during a frame (`scene.ambient`), once per bad value, without throwing |
| `gpu` | `{ powerPreference?, disableFeatures? }` | `'high-performance'`, none | Optional device overrides. `disableFeatures` lists WebGPU features, or WebGL 2 extensions on that backend, to treat as absent |

`gpu` is a `GpuOptions` without `onError`, which `EngineOptions.onError` covers.

## Transparent canvas

`createEngine(canvas, { transparent: true })` lets the page show through the canvas where nothing is drawn, on both backends. The scene is cleared to alpha 0, so `scene.clearColor` is not used. Opaque surfaces cover the page, blended surfaces cover it by their alpha and antialiased edges by their coverage. The canvas receives premultiplied color (WebGPU `alphaMode: 'premultiplied'`; a WebGL 2 context with `alpha: true`).

The output pass divides each scene sample by its coverage, applies exposure, tone mapping, the LUT, grain and dither to that color, and multiplies the result by the coverage again. A covered pixel therefore looks as it does on an opaque engine, except where an effect reads neighboring pixels across the edge of what was drawn. There it finds nothing instead of `scene.clearColor`: upscaling sharpening and depth of field near the edge, bloom (the uncovered area adds no glow) and rough glass, whose blurred view reaches further. Post effects do not spread coverage: bloom and depth of field stop at the edge of what was drawn. Automatic exposure weights the frame by coverage, so it meters only what was drawn, where an opaque engine also meters its background. Glass shows black where nothing was drawn behind it. Additive surfaces and additive particles cover nothing, and the engine never writes color above alpha, so they add light only over what was drawn and do not show over the page. On WebGPU a transparent engine keeps the scene in `rgba16float`, even where `rg11b10ufloat` is renderable. An opaque engine keeps its passes and pixels.

## `Engine`

| Member | Type / Signature | Meaning |
| --- | --- | --- |
| `backend`, `skippedBackends` | readonly properties | The backend that started, and each backend `'auto'` skipped with the stage that failed and the reason |
| `stats`, `knobs`, `caps`, `clock`, `post`, `destroyed` | readonly properties | Preallocated [stats](../stats.md), tier knobs, adapter caps, frame clock, mutable `PostSettings`, teardown state |
| `setColorLut(lut)` | `(lut: ColorLut \| null) => void` | Upload 3D color LUT (`null` = neutral); load-time call |
| `cut()` | `void` | A camera cut: the next frame's temporal antialiasing (`post.taa`) starts its history afresh. Camera views cut one view with `ViewList.cut` |
| `createEnvironment(source, options?)` | `Promise<Environment>` | Bake diffuse irradiance and specular reflections from [HDR or sRGB pixels](../../guides/lights-and-shadows.md#reflection-environments) |
| `defaultEnvironment` | `Environment` | The engine-owned studio shared by scenes that use the default |
| `createScene(content, options?)` | `Promise<ModelScene<K>>` | Uploads [SceneInput](content-and-geometry.md#scene-content-scenecontent) and compiles pipelines. Set `pick` and `stretch` on meshes first. Keys `K` select the [packed model](scene.md#packed-models) overload of [scene.add](scene.md#instance). |
| `createCamera({ position?, target?, up?, projection?, fovY?, height?, near?, far?, mask? })`, `createCamera(fovY?, near?)` | `Camera` | Default `projection` = `'perspective'`, `fovY` = `50°` in radians, `near` = `0.05` m; orthographic `height` = `10` m, `far` = `1000` m, `mask` = every bit. See [Orthographic projection](camera-and-views.md#orthographic-projection) |
| `resize(cssW, cssH, dpr)` | `void` | Stops automatic sizing permanently. Updates canvas backing store (capped by `knobs.maxDpr`) and label CSS viewport |
| `frame(scene, camera, nowMs, update?)` | `void` | Advances the clock and renders one frame. A stale or invalid timestamp contributes zero wall-clock time and preserves the last valid timestamp |
| `caps.viewTargetMaxSize` | `number` | Maximum width or height of a camera view target in pixels. Zero means the device cannot render one. The field is optional in the shared `Caps` type and present on both 3D backends. |
| `caps.bc`, `caps.astc`, `caps.etc2` | `boolean` | The block-compressed texture families the device samples: BC7 and BC5 (WebGPU's `texture-compression-bc`; WebGL 2's `EXT_texture_compression_bptc` and `EXT_texture_compression_rgtc`), ASTC (`texture-compression-astc`; `WEBGL_compressed_texture_astc`), ETC2 and EAC (`texture-compression-etc2`; `WEBGL_compressed_texture_etc`). WebGPU guarantees `bc`, or both `astc` and `etc2`; WebGL 2 promises none. Pass `engine.caps` as a pack's `compression` to load its [variants](../pack-format.md#texture-variants), and choose [one pack per family](../pack-format.md#one-family-per-pack) by them. On WebGL 2 an extension is enabled when a texture needs it |
| `prepareViews(scene, views)` | `Promise<ViewList>` | Check the ordered camera views and allocate their targets and passes. Call during loading. |
| `frameViews(scene, list, nowMs, update?)` | `void` | Runs `update` once, then moves followers and advances model animations before resolving attachments. Every camera draws the same scene state. |
| `start(scene, camera, update?, after?)` | `void` | Runs a `requestAnimationFrame` loop until the scene is destroyed or you call `stop()`. Calls `after()` once the frame is submitted. |
| `stop()`, `destroy()` | `void` | Stops loop; `destroy()` frees all live scenes, engine resources, and `GPUDevice` (idempotent) |

`createEnvironment` takes `EnvironmentOptions`: `size` (specular face, a power of two from 16 to 256; the tier's), `rotation` (yaw about +Y, radians; 0) and `maxRadiance` (above 0 and at most 65504, the default).

Pass each scene to the engine that created it. `frame`, `frameViews`, `prepareViews` and `start` reject a scene from another engine before updating it. Calling `start` from inside `update` selects the next frame. The submitted frame still runs its own `after` callback.

`frame` and `frameViews` take a timestamp in milliseconds. Use the timestamp from `requestAnimationFrame`. Both methods and `start` call `update(dt, time)` with **seconds**. The first `dt` is zero. Later frames cap `dt` at 0.1 seconds. If you set a positive `fixedDt`, every frame uses that value, including the first. `time` is the sum of those steps.

## Viewport and on-demand rendering

Import `onResize` and `createRenderLoop` from either `zorzajs` or `zorzajs/2d`. They work with both engines.

`onResize(engine, callback)` returns a function that removes the listener. It reports the current positive size on registration and changes after the engine applies them. In 3D the engine applies automatic changes at the start of a frame, before the update. A manual `resize` notifies immediately.

The callback receives CSS width, CSS height, backing width and backing height. A change to the backing size alone also counts. If a listener throws during a resize, the engine notifies the other listeners before propagating the first error. Destruction removes all listeners.

Use `createRenderLoop(engine, scene, camera, update?)` to decide when to draw. It starts idle. Give one loop control of an engine at a time.

```ts
import { createRenderLoop } from 'zorzajs';

const loop = createRenderLoop(engine, scene, camera, (dt, time) => {
  // Update the scene here. Both values are in seconds.
});
loop.invalidate();
canvas.addEventListener('pointermove', loop.invalidate);
```

- `invalidate()` requests one animation frame. Repeated calls before the frame share the request. After this first request, viewport changes also wake the loop to redraw a still.
- `start()` draws continuously. The first update on each start and every still have a zero step.
- `stop()` cancels a pending request and stops watching for resizes. It keeps elapsed update time. An update already in progress finishes its frame unless it destroys the scene or engine.

The loop sums its own steps, capped at 0.1 seconds. Pauses add no time. A 3D engine still receives the original animation timestamp and advances its own simulation clock on every draw, including stills. With `fixedDt`, continuous updates use that step up to the cap.

Use `onResize` to update layout. The loop handles the redraw, including a 3D canvas that applies its size at the start of the frame. The loop stops on device loss. On teardown call `loop.stop()` and remove any event listeners you added.

## Backends

`createEngine(canvas, { backend })` defaults to `'auto'`: it tries WebGPU first, including a software adapter, then falls back to WebGL 2 if WebGPU fails before it takes the canvas. `'webgpu'` and `'webgl2'` force one renderer, and `engine.backend` tells which one started. A forced backend either starts or throws an error that gives the reason. A canvas keeps the first context type it is given, so to retry with a different backend, create a new canvas.

The WebGL 2 renderer supports most 3D features, with specific limits compared to WebGPU:

- **Materials & geometry.** Draws metallic-roughness and unlit materials (opaque, alpha-tested, blended, and additive) with base color, normal, ORM, and emissive textures (base colour animated via `setTextureTransform`, non-base slots on secondary UV sets), `KHR_materials_specular`, vertex colors, and `MaterialDesc.glass` (refraction, roughness blur, and dispersion; without `EXT_color_buffer_float` glass falls back to blended without refraction). Supports static and skinned meshes, morph targets, per-axis and mirrored instance scale, and [points and lines](scene.md#points-and-lines).
- **Lighting & shadows.** Supports point, spot, and directional lights with layers, channels, and shadow maps (spot, point, and cascaded directional from the same atlas layout; the static shadow cache is made only for views with many still casters), baked lightmaps (`SceneContent.lightmaps`), hemisphere ambient light, and the studio or custom environment (`createEnvironment` requires `EXT_color_buffer_float` and throws without it).
- **Post-processing, fog, and particles.** Renders at tier `renderScale` or frame-time-driven dynamic resolution. Supports depth of field, bloom, and auto exposure (when `EXT_color_buffer_float` is present; otherwise reported once via `onError`), plus CAS sharpening, exposure, tone mapping, 3D LUTs (`setColorLut`), vignette, grain, dither, and debug ramp. Without `EXT_color_buffer_float` the scene target is 8-bit with reversible range compression (slightly shifting blended veils and saturating bright overlapping additives sooner). Fog (`SceneOptions.fog`) works on surfaces and lines (display-space `srgb` requires `EXT_color_buffer_float`). Particles (`SceneOptions.particles`) draw after blended surfaces with soft fading where depth is kept.
- **Limits & rejections.** `createScene` rejects unsupported features and names the material or option and backend. Per-scene tables (instances, joints, materials, lights) are stored as 1,024-texel-wide textures up to `MAX_TEXTURE_SIZE` rows. The joint table uses 3 texels per joint and doubles on growth; `allocateJoints` throws and keeps existing joints if growth would exceed that limit.

## GPU completion and pacing

`await engine.prepareFrameQueue?.()` loads an experimental two-slot queue once. Use it with an application-owned loop. `Engine.start` keeps its normal animation-frame scheduling. `queue.trySubmit(() => engine.frame(scene, camera, now), signal)` draws synchronously when a slot is free. A null result means the draw did not run. Wait for one of the outstanding promises before trying again. A completion measures GPU work submitted so far. Display refresh and presentation latency are separate.

A promise resolves to `complete`, `cancelled`, `destroyed`, `lost` or `unavailable`. Aborting a wait still leaves submitted work in the queue until its fence passes. Stop submitting in hidden tabs and on pause. Resume on the next visible animation frame. A missing fence disables the queue and ordinary animation frames remain available. On device loss recreate the engine. Destruction closes all outstanding waits.
