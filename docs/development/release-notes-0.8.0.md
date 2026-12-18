# Zorza.js 0.8.0 release notes

[What breaks](#what-breaks) · [Implementation and checks](status-0.8.0.md) · [Migrating to 0.8.0](../guides/migrating-to-0.8.0.md) · [Previous release](release-notes-0.7.2.md)

Scene instances, sprites, actions, sounds and physics bodies are objects. A material can put a clearcoat over glass, and distant transparent surfaces blend in depth order. On WebGPU, the scene decides which pipelines to compile for its first picture.

0.8.0 makes no speed claim from the [short checks against 0.7.2](plan-0.8.0.md#11-checks-carried-from-072).

## What breaks

### 3D scenes

Replace `scene.spawn` with [`scene.add`](../guides/migrating-to-0.8.0.md#scene-objects). Keep the returned instance and change its pose directly. This example turns a mesh named `crate` and keeps an HTML element above it as you orbit the camera.

```ts
import { createLabels, createOrbit } from 'zorzajs';

const crate = scene.add('crate', { position: [0, 0.5, 0] });
const labels = createLabels(scene);
labels.add(element, { follow: crate, offset: [0, 1, 0] });
const orbit = createOrbit(camera, canvas, { distance: 6 });
engine.start(scene, camera, (dt, time) => {
  crate.rotation.set(0, time * 0.8, 0);
  orbit.update(dt);
});
```

[Orbit controls](../guides/migrating-to-0.8.0.md#orbit-camera) attach to the canvas at creation. Call `orbit.remove()` to detach them. The engine positions [HTML labels](../guides/migrating-to-0.8.0.md#html-labels) after drawing.

- To drive the pose from physics, replace the rotation update with a single `crate.follow(body)` before starting the loop. Call `crate.follow(null)` to take control again.
- Set `pick: true` on a mesh before scene creation to receive pointer events. Read `hit.object` in place of `hit.handle`. A static, a bulk instance or a miss gives you `null`.
- Use `crate.remove()` in place of `scene.despawn`. Check `crate.alive` before using a saved pose after another part of the game may have removed the crate.
- For [a block of instances](../reference/api/scene.md#many), call `changed(i, 1)` for each isolated edit. Two distant edits now skip the upload between them. Returning a single caster to its pose before a bulk edit refreshes its cached spot shadow.

On [animated models](../reference/api/scene.md#packed-models), switching graphs inside a listener preserves the names of queued markers. A clip started from a marker or `end` listener can send its own `end` no earlier than the next update. Removing a model with its parent releases its player in the same frame.

### 2D scenes

`addSprite`, `addLine` and `addText` return objects. Replace `angle` with `rotation` in clockwise radians. Split RGBA into `tint` and `alpha`. To turn a ship and its heading line together, [put them in a group](../guides/2d.md#move-a-group).

```ts
const ship = scene.addGroup();
const hull = ship.addSprite({ texture, width: 24, height: 24, anchor: 0.5 });
ship.addLine({ x0: 12, y0: 0, x1: 32, y1: 0 });
hull.on('click', () => { ship.rotation += Math.PI / 2; });
```

In [a sprite block](../guides/2d-advanced.md#move-a-crowd), `changed(first, count)` skips uploads for empty or hidden ranges. If an invalid pose throws, the next render still shows the valid poses applied before the error.

With [`batchTextures: true`](../reference/api/2d.md#texture-batches), WebGL 2 can draw up to 32 different RGBA8 textures in one batch on devices with at least 32 fragment texture units. Other devices and WebGPU keep the limit of 16. Sprite order stays the same.

Pass [`transparent: true`](../reference/api/2d.md#render-targets-and-capture) to `createEngine2D` to preserve alpha in the canvas, render targets and captures. This mode supports ordinary alpha blending without bloom, emission or shape batches. On compatible WebGL 2 contexts, opaque scenes without bloom draw directly to an sRGB canvas.

For a [scrolling background](../guides/2d.md#scroll-a-repeating-background), register `tiledSpriteHook` and call `addTiledSprite`. A 32 × 32 atlas region fills 1920 × 1080 with one sprite slot. The existing `tile()` helper uses 2,040 slots for the same panel at zero offset.

Moving a sprite or changing a digit in a bitmap label can now reuse the rest of the batch. The [2D measurements](status-0.8.0.md#2d-comparisons-with-pixijs) cover both individual sprites and large blocks with different rotation patterns. For a first project, start with the [2D guide](../guides/2d.md). The [advanced guide](../guides/2d-advanced.md) covers large sprite blocks and the [physics guide](../guides/physics2d.md) shows how to move sprites with bodies.

### Materials and textures

Split `baseColorFactor` into `color` and `alpha`. For translucent red, use `{ color: '#f00', alpha: 0.6, alphaMode: 'blend' }`. Hex colours are sRGB. Numeric triples stay linear.

Rename `roughnessFactor` to `roughness` and `metallicFactor` to `metallic`. The texture slot `'baseColor'` becomes `'color'`, including in animation tracks. Existing packs load without repacking. [Material migration table](../guides/migrating-to-0.8.0.md#materials)

### Input

`map.action()` returns an action. Read `jump.pressed` in place of `map.pressed(jump)`. To enable a context, set `menu.enabled = true`.

Use names such as `'KeyW'` and `'left'` for keys and mouse buttons. An unknown name throws. The integer ids and event queue move to `zorzajs/input/raw`. [Input migration table](../guides/migrating-to-0.8.0.md#zorzajsinput)

### Audio

`audio.play('door')` returns a `Sound`. If playback is refused, the sound has `playing` set to false. Check that property in place of testing the old handle against zero. Set `sound.volume`, `sound.pan` and `sound.pitch` directly. The `rate` option becomes `pitch`.

Replace `audio.music` and `audio.dialogue` with `createMusic(audio)` and `createDialogue(audio)`. Import event codes from `zorzajs/audio/raw`. [Audio migration table](../guides/migrating-to-0.8.0.md#zorzajsaudio)

### Physics

`world.createBody()` returns a `Body` in [3D](../guides/migrating-to-0.8.0.md#zorzajsphysics) and a `Body2D` in [2D](../guides/migrating-to-0.8.0.md#zorzajsphysics2d). Pass the object wherever you passed its handle. In 2D, replace `world.writeDebugLines(out)` with `debugDraw2D(world, out)`.

In 3D, create joints and water volumes with `createJoint(world, …)` and `createWaterVolume(world, …)`. Read `world.snapshotSize` again after adding the first joint or the first water volume. Each adds state to the snapshot.

In 2D and 3D, calling `body.remove()` inside a contact listener stops the remaining listeners for that body. If you remove the other body, later listeners on this body see `hit.other` as `null`.

In 3D, if a contact listener throws, dispatch stops for that batch. You can still read `world.events`. The next step resumes without replaying the completed tick or its callbacks. Wait until the listener returns before stepping, clearing events, taking a snapshot or restoring one.

`restore` rejects 0.7.2 snapshots. Before restoring a 0.8.0 snapshot with joints or water into a fresh world, call `prepareJoints(world)` or `prepareWater(world)` as needed.

The [character controller](../reference/api/physics.md#character-controller) can walk on triangle meshes and heightfields. Characters and shape casts meet only the front of a triangle. Wind floor triangles counterclockwise as seen from above. Replace `character.setPosition(x, y, z)` with `character.position.set(x, y, z)` to teleport.

### Rendering

- **[Multiple views](../guides/views-portals-and-temporal.md).** `engine.frameViews(scene, views, now, update)` runs `update` once, moves physics followers and advances model animations before resolving attachments. All cameras see the same pose.
- **WebGPU start.** If a shared engine pipeline fails, every `createScene` call rejects and `onError` reports the failure once. Handle the rejection at `createScene` even if `createEngine` succeeded.
- **Instance scale.** A mirrored or stretched glass or volume-faded static used to allow other instances of its mesh to stretch on WebGPU. On both backends, set `stretch: true` on the mesh before creating the scene to allow a negative or per-axis scale.
- **Canvas size.** With `ResizeObserver`, a page canvas without width or height attributes follows its CSS size and pixel ratio. Calling `engine.resize` switches it to manual sizing for good.
- **[Water](../guides/migrating-to-0.8.0.md#water)** (experimental). Replace `createWaterScreen` with `createWater` and rename `slope` to `waves`. Pass the result as `water` beside `meshes` when you create the scene. You can then change `water.height` directly.
- **Screen hooks.** Replace `scene.setScreenParam('gain', value)` with `scene.screen!.params.gain = value` for a hook with an `f32` parameter named `gain`. Without a custom hook, `scene.screen` is null.
- **Custom shaders.** If a portable hook declares `halfVector` at module scope, rename it. The engine reserves that name.

## First picture on WebGPU

`createEngine` starts the shared pipelines without waiting for them. The scene compiles the forward variants it needs. This removes the fixed set of twelve variants from the initial pipeline count.

For bloom, auto exposure or depth of field in the first picture, [turn the effect on before creating the scene](../guides/post-processing-and-quality.md#effects-in-the-first-picture-webgpu). Otherwise the engine prepares those pipelines in the background, one per frame. An effect you enable later can take a few frames to appear.

In [nine cold pairs](plan-0.8.0.md#10-time-to-the-first-picture) on a Radeon AI Pro R9700 in Chrome 158, the median saving to the first presented frame was 184 ms for `scene` and 189 ms for `gltf-typical`. The comparison isolates the pipeline change at `6118bafe` against `6186f66f`.

## Materials and lighting

- **Secondary UVs.** WebGL 2 now honours the UV set chosen separately for transmission and thickness maps on glass. On both backends, double-sided materials orient UV1 normal maps correctly on back faces, including mirrored UVs.
- **Clearcoat over glass.** WebGPU and WebGL 2 draw the coat over the glass. The packer keeps a glTF coat over transmission. If texture slots run out, the engine drops the coat's normal map first, then its roughness map, then the coat. [Glass limits and comparison](plan-0.8.0.md#5-clearcoat-over-glass)
- **Blend order.** In 0.7.2, blended items beyond 4,096 m shared a sort key and drew in submission order. The [distance key](plan-0.8.0.md#7-blend-order-at-any-distance) has no such cutoff. Equal keys still keep submission order.
- **[Cluster LOD](../reference/api/cluster-lod.md)** selects detail per camera on WebGPU and WebGL 2. Build the hierarchy offline, stream complete levels and use the same geometry to trace indirect light.
- **[Diffuse GI](../reference/api/gi.md)** supports a directional sky, spotlights, worker updates and [HDR lightmap baking](../reference/api/gi.md#baking-lightmaps). Update the main and worker bundles together. See the [migration guide](../guides/migrating-to-0.8.0.md#zorzajsgi).
- **[Interior lighting](../reference/api/materials.md#interior-lighting)** adds planar and local reflections, wet tiles, caustics and contact shading. Water attenuates a submerged view until the ray leaves the water volume.

## Load a GLB in the browser

[`loadGlb`](../reference/api/packer.md#loadglb) in the experimental packer fetches a file, packs it and opens the pack. Inside your async setup function, call `loadGlb` with the model URL.

```ts
import { loadGlb } from 'zorzajs/pack';

async function loadHero() {
  const hero = await loadGlb('models/hero.glb');
  return hero.pack.content();
}
```

By default, the loader starts a worker and closes it before returning. If the browser blocks the worker or the bundler omits its file, the loader warns and packs on the page's main thread. You can supply [your own worker pool](../reference/api/packer.md#start-the-pool) with `{ worker: pool }`.

## Packing on workers

Terminate a failed worker in `onWorkerError`. A worker that keeps sending messages can still consume memory. The development build warns once if the pool has no handler.

| Case | What the pool does |
| --- | --- |
| A builder has yet to prepare a build after 60 minutes | Fails the builder. A retry on another port gets its own 60 minutes. |
| A builder sends a batch larger than `bandTexels` | Fails the sender and keeps the receiving worker. |
| A builder answers `other` to every build | Retries once on another port. If that port prepares the build, the pool reports the first builder once and removes it. |
| Inputs have inherited fields or class getters | Reads each documented field by name once at `build()`. A throwing getter rejects the call with the thrown value. |
| A typed array arrives on a same-thread port | Reads `byteLength` and `buffer` through the built-in accessors. |

See [packing on workers](../reference/api/packer.md#packing-on-workers) for the full rules.

## Bundling with esbuild

The package groups lazy imports at startup. In the [3D comparison at `94eafeb3`](plan-0.8.0.md#2-a-start-in-at-most-ten-files-under-esbuild), the file count fell from 72 to 28 on WebGPU and from 70 to 34 on WebGL 2. Both exceed the ten-file target.

## Known limits

- **Devices.** Phones and Safari remain untested. The two Linux adapters lacked native ASTC and ETC2 support. Both formats [passed on an Apple M5](status-0.8.0.md#gpu-coverage) on WebGPU and WebGL 2. BC and fallback textures passed on both Linux adapters.
- **Temporal trails.** A trail can persist after a light goes out or an occluder leaves a view seen through another view's portal. [Temporal cases](plan-0.8.0.md#3-residual-temporal-trails)
- **ASTC encoding.** Only 14 of 30 profiles met the [encoding time target](plan-0.8.0.md#1-astc-encoding-time).
- **Ragdoll joints.** Hinge and cone limits reuse angles within velocity passes. [The step hashes and snapshots matched](status-0.8.0.md#joint-limits-and-step-time) across six seeds. The median peak gap between anchors remains 6.061 mm, above the 2.275 mm target.
- **Dense 2D pile.** The revised contact solver preserved the replay results in [five benchmark scenes](plan-0.8.0.md#9-the-dense-2d-pile). For about the first 200 ticks of the pile, the columns still creep and each tick uses all 32 sweeps.
- **Occlusion maps.** The loader warns and drops a separate occlusion map. [Combine compatible PNG maps before packing](../guides/materials.md#keep-a-separate-occlusion-map) to preserve occlusion under indirect light.
- **Reference models.** On `PotOfCoalsAnimationPointer`, the packer computes missing tangents with MikkTSpace. Both references use screen-space derivatives, so the copper pot looks different. [The comparison](plan-0.8.0.md#6-the-last-reference-model-that-differs) also covers a WebGL 2 difference on `EnvironmentAndLights`.
