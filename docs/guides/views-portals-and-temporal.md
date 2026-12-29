# Camera views, portals, and temporal rendering

`engine.frame(scene, camera, now)` renders one camera to the whole canvas. Pass the timestamp from `requestAnimationFrame` as `now`. For split-screen, picture-in-picture, security monitors, portals, or temporal antialiasing (TAA) per view, prepare a view list with `engine.prepareViews` and draw it with `engine.frameViews`.

```ts
const width = canvas.width, height = canvas.height, halfW = Math.floor(width / 2);

let views = await engine.prepareViews(scene, [
  { camera: leftCam, rect: { x: 0, y: 0, width: halfW, height } },
  { camera: rightCam, rect: { x: halfW, y: 0, width: width - halfW, height } },
]);

// In your frame loop:
engine.frameViews(scene, views, performance.now());

// Release GPU state when done or before replacing the list:
views.release();
```

The left camera fills the left half of the canvas and the right camera the rest.

## Draw the list every frame

`engine.start` draws one camera, so draw a view list from your own `requestAnimationFrame` loop:

```ts
function loop(now: number): void {
  requestAnimationFrame(loop);
  engine.frameViews(scene, views, now, (dt, time) => {
    // Your game update: move cameras and objects here.
  });
}
requestAnimationFrame(loop);
```

`now` is in milliseconds: pass the `requestAnimationFrame` timestamp, as `engine.start` does. The `update` callback runs once per frame, before any view draws. It receives `dt`, the seconds since the last frame (0 on the first frame, at most 0.1), and `time`, the sum of every `dt` so far. With `createEngine(canvas, { fixedDt })`, `dt` is always `fixedDt`.

## Split-screen and canvas views

Prepare a `ViewList` once with `await engine.prepareViews(...)` and reuse it every frame. Each `CameraView` has its camera, an optional `rect` and an optional visibility `mask`.

`rect` is in output pixels from the top left of the destination, in whole numbers. Without it, the view fills the whole destination. The engine sets each camera's aspect from its view's rectangle every frame, so you do not set it.

Later views draw over earlier ones. For picture-in-picture, put a full-canvas view first and a view with a small `rect` after it.

### Resizing

A view without `rect` follows the canvas when it resizes. A view's `rect` stays as you gave it. A `rect` that no longer fits inside the canvas throws `EngineError` in `frameViews`.

`engine.resize(cssW, cssH, dpr)` sets `canvas.width` and `canvas.height` before it returns. Each is the CSS size times `min(dpr, engine.knobs.maxDpr)`, rounded, and at least 1. Read them right after the call and prepare a new list with new rectangles:

```ts
import type { ViewList } from 'zorzajs';

let resizes = 0;

async function onResize(): Promise<void> {
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  const mine = ++resizes;
  const w = canvas.width, h = canvas.height, half = Math.floor(w / 2);
  const next = await engine.prepareViews(scene, [
    { camera: leftCam, rect: { x: 0, y: 0, width: half, height: h } },
    { camera: rightCam, rect: { x: half, y: 0, width: w - half, height: h } },
  ]);
  if (mine !== resizes) { next.release(); return; } // a later resize replaces it
  views.release();
  views = next;
}
addEventListener('resize', () => void onResize());

// Skip the frame while a rectangle of the old list lies outside the canvas.
const fits = (list: ViewList): boolean => list.views.every(({ rect }) =>
  !rect || (rect.x + rect.width <= canvas.width && rect.y + rect.height <= canvas.height));

function loop(now: number): void {
  requestAnimationFrame(loop);
  if (fits(views)) engine.frameViews(scene, views, now);
}
```

The old list keeps drawing until the new one resolves, so the canvas does not go blank. Only when the canvas shrinks below a `rect` would `frameViews` throw, and `fits` skips those frames. The counter drops a list whose resize a later one has overtaken. Release the old list only when the new one replaces it: `frameViews` throws on a released list.

A view whose rectangle changes size starts its TAA history again.

## Split screen for several players

Give each player a canvas view with its own `rect` and camera. Where players see different things, give each a mask bit of their own. Hands and weapons take [a first-person layer for each player](../reference/api/first-person.md#several-layers).

A player's exposure, focus distance, screen pass parameters and shared hook values are fields of the view: see [values by view](../reference/api/camera-and-views.md#values-by-view).

The views share the rest:

- `engine.post`, except the fields a view replaces. TAA runs in a view only with `temporalScale: 1`.
- The sun's cascades are fitted to each camera, so the sun is drawn again for each view. One or two cascades, or `fixedSphere`, keep that cheap.
- Lamp shadows are shared. A shadow director takes the cameras of all players: `director.update([first, second], dt)`.
- HTML labels follow the last canvas view.
- The speakers. `createListeners(audio)` gives each player a listener: see [sound for several players](audio.md#sound-for-several-players).
- The processor's time for culling, light clusters and draws is paid once a view.

One mirror target can serve four players: four views with `destination: 0` and a `rect` each, then the views that sample it. Views with a `rect` into one target keep each other's parts.

## Portals and view targets

A view can render into a texture target that a material in the scene samples in the same frame.

1. Check the device limit first. `engine.caps.viewTargetMaxSize` is the largest target side in pixels. It is `0` on WebGL 2 when the device cannot render to float colour (`EXT_color_buffer_float`).
2. Declare the target in `SceneContent.textures`, with `usage: 'color'` or `'emissive'` and `target: { width, height }`.
3. Render the target view first. Point it at `destination: 0`; targets are numbered from `0` in their declaration order. Leave the portal mesh out of its `mask` so the view does not draw it.
4. Render the main camera second. It draws to the canvas, the default destination, and sees the target rendered this frame.

```ts
const limit = engine.caps.viewTargetMaxSize ?? 0;
const width = 1024;
const height = 512;

const portalTex = width <= limit && height <= limit
  ? { name: 'portal', usage: 'color' as const, target: { width, height } }
  : null;

const scene = await engine.createScene({
  meshes: [roomMesh, portalScreenMesh],
  textures: portalTex ? [portalTex] : [],
  materials: [
    { name: 'room', color: [0.7, 0.7, 0.7] },
    portalTex
      ? { name: 'portal', unlit: true, colorTexture: 0 }
      : { name: 'portal', unlit: true, color: [0.1, 0.15, 0.2] },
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

The portal screen has `visibility: 2`, and the portal camera's `mask: 1` leaves it out. View 0 draws the room into target 0. View 1 draws the room and the screen, whose material shows target 0.

For a security monitor, declare the target with `usage: 'emissive'` and show it in the monitor material's `emissiveTexture`. Set `emissive`, which multiplies the texture and defaults to `[0, 0, 0]`:

```ts
import type { MaterialDesc } from 'zorzajs';

const monitor: MaterialDesc = { name: 'monitor', emissiveTexture: 0, emissive: [1, 1, 1] };
```

> [!NOTE]
> In a scene with display-space fog (`fog.space: 'srgb'`), `prepareViews` throws for a view that draws into a target, on both backends. Allocate large targets up front with the scene so memory failures surface at load time.

## Read a target's pixels

`zorzajs/readback` gives a view target's colors to your code, a few frames after the frame that drew them.

```ts
import { createReadback } from 'zorzajs/readback';

const readback = createReadback(engine, scene);
const read = readback.read({ texture: 0 }); // the target's index in content.textures
engine.frameViews(scene, views, now);
const { data, width } = await read; // Float32Array, linear RGBA, top row first
```

Without `texture` it reads the canvas, as bytes. See [Readback](../reference/api/readback.md) for depth, rectangles and cancellation.

## Draw hands and a weapon

`zorzajs/first-person` gives the instances of chosen visibility bits an angle of view of their own and keeps walls from cutting them.

```ts
import { createFirstPersonLayer } from 'zorzajs/first-person';

const hands = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 });
scene.add('rifle', { visibility: 2 });
```

The weapon is lit and shadowed like any object at its place. See [First-person layer](../reference/api/first-person.md) for what draws it and its limits. On a split screen, make [one layer for each player](../reference/api/first-person.md#several-layers), with a mask bit of its own. The layer's own things shade each other in the world's maps only coarsely; [shadows of its own](../reference/api/first-person.md#shadows-of-its-own) give the layer its own maps.

## Per-view temporal antialiasing and upscaling

A prepared view draws without sub-pixel jitter unless it sets `temporalScale`, so it does not disturb single-camera history. To give a view TAA with its own history, check `engine.caps.taa` and set `temporalScale` on that `CameraView`:

| Destination | `temporalScale` | Effect |
| --- | --- | --- |
| Canvas | `1` | TAA at the engine's render scale, with the view's own history |
| Texture target | `1` | TAA at the target's full size |
| Texture target | `0.5` to `1` | Renders at that fraction of the target size and reconstructs the full rectangle before the next view samples it |
| Any | omitted | No jitter and no TAA |

Any other value throws `EngineError` in `prepareViews`. On WebGL 2, `temporalScale` also needs float colour targets, as `engine.caps.taa` reports.

In a view list, `temporalScale` alone decides which views get TAA. `engine.post.taa` neither turns it on nor off for them. A temporal view reads `engine.post.taaBlend`.

A view into a texture at `temporalScale: 1` is a little softer on WebGPU than on WebGL 2. WebGPU draws the copy into the target with a filter of five texels, which calms thin edges before another view samples them. WebGL 2 copies the view as it is, with a blit that has no shader to filter in.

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

When view `i` teleports or changes shots, call `views.cut(i)` so TAA drops its old history. [`views.record(i)`](../reference/api/camera-and-views.md#camera-views-and-portals) says whether each history is usable, and why it last was not. Called inside the `update` callback of `frameViews`, the cut applies to the same frame, because `update` runs before the views draw. Call `engine.cut()` when you go back to single-camera `engine.frame` after a cut.

`views.framesSince(i)` counts frames since the list was made, the last cut, or the last change of the view's rectangle size. `views.temporal(i)` returns `{ historyFrames, jitterX, jitterY, renderWidth, renderHeight }`, or `null` when the view has no TAA.

With a temporal view in the list, an opaque material whose `baseColor` is a view target samples it without the frame's jitter, so the portal stays sharp. `prepareViews` throws if that material also uses a `hook`, `animatedUv` or `secondaryUv`.

From 0.9.0 a [scene edit](world-streaming-and-edits.md) may add materials that sample a view target, and statics that draw with them. They are treated as the scene's own: instances, the upscaler's marks and the temporal views know them, and an edit refuses the same combinations. The targets are still made with the scene: an edit cannot release or replace one.

Other materials that sample a target still sample it with jitter: masked, blended, additive, glass and impostor materials, a target in the emissive slot only, and geometry with morph targets or a secondary UV set.

See [Camera views and portals](../reference/api/camera-and-views.md#camera-views-and-portals) for the full contract.
