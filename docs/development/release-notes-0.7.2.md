# Zorza.js 0.7.2 release notes

[Changes for existing scenes](#changes-for-existing-scenes) · [Implementation and checks](status-0.7.2.md) · [Previous release](release-notes-0.7.1.md)

Start a project from a template, pack GLB files in the page or on workers, read full error messages in development and opt in to water, weather, dynamic GI and per-view temporal rendering. Some fixes change results in existing scenes. Read the [changes for existing scenes](#changes-for-existing-scenes) before you upgrade. The [verification record](status-0.7.2.md) lists the checked revisions, the release qualification and the limits.

## Install

```sh
npm install zorzajs@0.7.2
```

If your project already accepts `^0.7.1`, run `npm update zorzajs` and check your lockfile for 0.7.2.

## Try a local build

From a clean source checkout with development dependencies installed, use Node 24 or later. The second command keeps the tested tarball in the specified directory.

```sh
node tools/build-package.ts
node tools/check-package.ts --out .shots/package-072
```

In a separate test project, replace the path below with the path to that tarball. This leaves the project's manifest and lockfile unchanged.

```sh
npm install --no-save --package-lock=false /path/to/zorzajs-0.7.2.tgz
```

The plain JavaScript cube uses the installed package, and interactive browser examples live on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/). [Cube](../../README.md#spin-a-cube-in-javascript) · [Examples](https://zorzajs.vercel.app/examples/)

The [standalone browser modules](../start/standalone.md) can be built and checked locally. When a GitHub release is published, a workflow builds and checks the ZIP and attaches it to that release.

## Starting a project

`npx zorzajs init my-game` offers six templates in JavaScript and TypeScript. See the [project generator](../guides/init.md), which also shows how to [try it from a source checkout](../guides/init.md#try-the-development-build).

## Changes for existing scenes

- **Diagnostics.** The installed package has a `development` export condition. Use `node --conditions=development` or a bundler that selects it for full messages. Production uses [diagnostic codes](../reference/errors.md), including packer errors and warnings. The CLI keeps full messages. Keep one condition throughout a program so that error classes and module state agree. `GlbError` extends `PackError`.
- **Pack inputs.** Code importing files under `tools/pack/` should move to `zorzajs/pack`. The packer now checks declared sizes and work per input. Invalid compressed data or a budget overrun can fail before conversion. Existing packs can still be opened with `openPack` from `zorzajs/asset`.
- **Older readers.** A 0.7.1 reader [rejects the entire pack](../reference/pack-format.md#compatibility-for-astc-and-etc2-variants) if it contains an ASTC or ETC2/EAC variant, even when the original image is present. For clients still on 0.7.1, ship images alone or add only BC variants.
- **GI grids.** Probes inside closed geometry can move by up to 0.45 of the grid spacing per axis. Probes that cannot escape are excluded from interpolation. Pass `offsets: gi.grid.offsets` when calling `scene.updateIrradianceGrid` after moving geometry. Omitting it retains the previous offsets. Precomputed probes with zero distance moments on both X lobes count as inactive. Tracing uses f32 triangle data and rejects non-finite positions, magnitudes of 2¹²⁶ or more and meshes with no remaining triangle of nonzero area.
- **Rendering.** Rough glass now samples mips built from the rendered rectangle, including offset views. Volume silhouettes use consistent depth texels. Destroyed scenes are released from temporal state and prepared views. At equal depth, the order in which instances enter a draw can affect the visible colour. At 1:1 scale, the limited WebGL 2 output path recovers the sampled sRGB8 values before range expansion.
- **WebGL 2 instance scale.** A static with a per-axis or negative scale no longer lets the game's instances of its mesh take one; that needs the mesh in `SceneOptions.stretch`.
- **WebGPU temporal textures.** When a view renders to a texture at `temporalScale: 1`, its copy now filters neighbouring pixels before another view samples it. Fine detail can look softer. With `w = taaBlend` in `(0, 1]`, the current frame's base weight before history rejection is `9w / (4 + 5w)`. The default 0.1 gives 0.2 and 1 still gives 1. Canvas output, lower temporal scales and WebGL 2 keep their previous resolve and copy paths.
- **Physics.** Hinges on locked bodies solve anchor separation and alignment together. A rotation lock restricts inertia to the free axes before inversion. Hinge alignment impulses leave the free axis alone, which can change replay results even on bodies without locks. An overridden centre of mass shifts inertia from the centroid. [Extreme offsets](status-0.7.2.md#physics-diagnostics) can make angular impulse responses unreliable. Anisotropic bodies regain gyroscopic correction. Character step-up checks respect the slope limit, and mesh colliders reject non-finite vertices.
- **Cone joints.** Angular corrections also act at the anchor. The [ragdoll diagnostic](status-0.7.2.md#physics-diagnostics) showed lower angular errors alongside a larger peak anchor gap and greater final body overlap. Check settling and contact depth in scenes that rely on these joints.
- **Local server.** `tools/serve.ts` processes byte ranges on GET requests only. Unknown units and reversed ranges return the full body.

### TypeScript migration

- **Reading data.** `BlockFormat` now includes ASTC and ETC2/EAC. Extend exhaustive format tables or check for a supported BC format before indexing a BC-only table. Arrays still work with `outline` and `extrude`. Helpers that index rings can accept `readonly Vec2Like[]` or sample the new inputs with `getPoints` for paths and `extractPoints` for shapes.
- **Mocks and wrappers.** Type a test double by the methods it uses, for example `Pick<ViewList, 'framesSince' | 'cut'>`. Full implementations need `ViewList.temporal`, the picking and Y-up pose methods on `Scene2D`, and `World2D.writePoses`. The experimental `DiffuseGi` interface also requires `setSky` and `setMeshEmission`.

## Pack a model

[Browser packing](../guides/packing-in-the-browser.md) works in a page, a worker or Node. Given a GLB as a `Uint8Array` called `bytes`, the following returns the pack, its table of contents, statistics and warnings.

```ts
import { buildPack } from 'zorzajs/pack'

const packed = buildPack([{ file: 'level.glb', bytes }])
```

`buildPack` is synchronous. The built-in codecs handle meshopt buffer views (EXT and KHR), Draco geometry and Basis Universal textures (ETC1S and UASTC), including Zstandard-compressed KTX2 levels. The library supplies its own inflate, deflate and SHA-256. The CLI uses Node's zlib, so compressed bytes can differ.

To pack without blocking the page, [pack on workers](../reference/api/packer.md#packing-on-workers). Create dedicated workers that import `zorzajs/pack/worker` and pass them to `createPackWorkers` from `zorzajs/pack`. `await packer.build(inputs, options)` returns the pack `buildPack` makes, byte for byte. The first idle worker of a build is its builder: it reads the inputs, cuts the textures into bands and writes the pack. The bands travel in batches, and each batch goes to whichever worker is free. It needs no `SharedArrayBuffer`, and the engine creates no worker, so it runs under a strict CSP and in an opaque-origin iframe. Input bytes are copied unless `transferInputs` moves them. A worker that fails is reported once through `onWorkerError` and not used again. The batch it held is encoded again on the builder, and the pack is the same. A build whose builder fails, or that has no worker left, is refused with a `PackError`. The pool does not close a failed worker: terminate it in `onWorkerError`, since messages it keeps posting stay queued outside the JS heap until then. Call `dispose()` and terminate the workers when done.

To add variants for different GPU families from a source checkout, repeat `--compress`.

```sh
node tools/pack.ts level.glb --compress bc --compress astc --compress etc2 \
  --astc-block 6x6 --threads 2 --out level.bin
```

The installed command is `npx zorzajs pack`. BC, ASTC LDR and ETC2/EAC variants keep their fallback image by default. `--no-image-fallback` can make the pack unusable on hardware without a suitable format. A supplied ETC2 RGB8 variant cannot stand in for an image whose alpha a material needs. `--budget-bytes` and `--budget-steps` override the default per-input limits for accounted array bytes and loop work. The library equivalents are `budget.bytes` and `budget.steps` on `PackBuildOptions`.

Pack reports keep the first 1,000 distinct warnings in order and suppress repeats of those messages. Every occurrence of a message outside that list increments the omitted count, including repeats. The ASTC and EAC RG11 encoder changes preserve the bytes of the checked vectors. [Texture encoding checks](status-0.7.2.md#texture-encoding)

## Rendering and geometry

| Feature | How to use it |
| --- | --- |
| [Depth in a screen hook](../reference/api/shaders-and-hooks.md#depth-in-a-screen-hook) | Set `depth: true` for `sceneDepthAt`, `sceneWorldAt` and `sceneProject`. This uses a scene-colour copy and a draw at render size before the temporal resolve, depth of field and bloom. The hook cannot declare `fn display`. |
| [Water](../reference/api/shaders-and-hooks.md#water-over-an-opaque-bed) | Spread the `screen` and `screenParams` returned by `await createWaterScreen({ bounds, height })` into scene options. Supply an opaque bed and banks. `reach` limits reflection distance. |
| [Atmosphere](../reference/api/volumes-and-atmosphere.md#shared-atmosphere) | Call `createAtmosphere(options)` and then `update(seconds, scene)` with absolute time. Ground fog and clouds share wind and up to two fronts. Set `budget: true` to spread CPU work over updates. `fieldTime` reports the last complete field. |
| [Diffuse GI](../reference/api/gi.md) | `createDynamicDiffuseGi` updates affected probes under a work budget. Static and dynamic producers support mesh emission, `bounces` from 0 to 8, and a constant `sky`. A grid solved with a sky replaces scene ambient light. |
| [GI workers](../reference/api/gi.md#worker-backed-producers) | Import `zorzajs/gi/worker` in a dedicated module worker. Pass workers to `createWorkerDiffuseGi` or `createWorkerDynamicDiffuseGi` from `zorzajs/gi`. Await `settle()` for a complete field. After an edit, call it again to wait for the new work. Call `dispose()` and terminate the application-owned workers. |
| [Temporal camera views](temporal-0.7.2.md) | Check `engine.caps.taa`. Set `temporalScale: 1` on a prepared canvas view or 0.5–1 on a texture view. Each has its own history. Use `list.temporal(i)` to inspect it and `list.cut(i)` to reset it. Lower scales use clamped Catmull–Rom reconstruction. Opaque view-target lookups use unjittered coordinates. |
| Material presets | Import `matcap`, `toon` or `rim` from `zorzajs/materials`. Register the returned hook in `SceneOptions.hooks` and select it through `MaterialDesc.hook`. Surface hooks have access to the camera's right and up axes. |
| Paths and extrusion | `zorzajs/geometry` exports `path` and `shape`. The outline type is `OutlineShape`. `extrude` supports `steps`, `bevelEnabled` and `extrudePath`. Leave out `depth` when using a path. Bevels are off by default. Acute corners use bounded mitres. A direction that cannot be represented is rejected. |
| [Adaptive displacement](../reference/api/content-and-geometry.md#camera-adaptive-subdivision) | Give `tessellate` a `projection` and `maxEdgePixels`. For a moving view, use `createTessellationController` from `zorzajs/geometry` and call `update(projection)`. Hysteresis limits rebuilds and the controller follows the latest requested view. |

## 2D scenes

[Draw a square in JavaScript](../guides/2d.md#draw-a-square-in-javascript) and move it with the mouse and keyboard. The example uses a shape batch and works with 0.7.1.

- Set `text: true` on `createEngine2D`, then reserve `textCapacity` and `glyphCapacity` on the scene for bitmap or canvas fonts. Changing a label uploads the span between the first and last changed quad. A single changed glyph uses 56 bytes plus four each for texture batching and emission when enabled. Atlas uploads count separately. A failed glyph upload throws and the affected atlas rebuilds on demand. Scenes using other fonts can continue rendering. A scene with `batchTextures: true` can batch adjacent sprites and lines across up to 16 textures.
- Set `picking: true` on both engine and scene for `pick`, `pickAll` and `pickRect`. Use `await createPointerEvents2D(...)` for camera-aware pointer routing. A removed sprite loses its captures. With `capture: false`, releasing over empty space sends no `up` event. Destroy the subscription when done.
- `await loadSpriteTools2D()` exposes `createGroup`, `nineSlice`, `tile` and `createMask`. A group can rotate, but `setClip` needs axis-aligned children in group space. `setHitMask` affects picking only. `createMask` can share coverage between the drawn texture and picking.
- For Y-up physics poses, pair `World2D.writePoses` with `Scene2D.setSpritePosesYUp`, or use `setSpritePoseYUp` for one sprite.

## Experimental and known limits

The packer, material presets, water, atmosphere and diffuse GI APIs are experimental. Treat per-view temporal rendering as an opt-in while its quality is under review.

- Water sees one layer of opaque depth and writes no depth. Hidden reflectors, transparent overlaps and an underwater camera need other techniques. Depth of field uses the bed depth.
- Budgeted atmosphere updates may lag the requested time. A completed field uploads the full R8 grid.
- GI uses rigid proxies with constant albedo and emission per mesh. Thin walls can leak light. Worker failure or timeout sends work back to the main thread.
- Pack workers trust the size of each batch the builder worker sends: the pool does not hold a batch to `bandTexels`. A builder that misbehaves can send a batch an honest worker cannot encode within `timeoutMs`, and the pool then drops that healthy worker. Work on it is planned for 0.8.0.
- Reduced temporal scale keeps full-size histories and can soften thin lines. Compare with an unjittered view. Adaptive tessellation rebuilds on the CPU and shares edge decisions within a single mesh.
- [Cluster LOD](../../bench/cluster-lod/README.md), its whole-view WebGL 2 cuts and the [GI proxy experiment](../../bench/cluster-lod/proxy/README.md) remain in the benchmark. The renderer does not enable them automatically.

Six further limits apply to 0.7.2. Work on each is planned for 0.8.0.

- [ASTC encoding](status-0.7.2.md#texture-encoding) can exceed its target of 3× the KTX 4.4.2 reference time. With the `a26f44aa` encoder, single-threaded on an AMD Ryzen 9 9900X, 18 of 30 profiles exceeded it with the PSNR-matched preset, up to 11.87× for UI at 6 × 6. This affects how long packing with ASTC variants takes, not how a pack loads.
- The [esbuild application](../../bench/results/060-size.md) of the size benchmark loads more files at startup than its target of at most ten. Through frame 30, Chrome on the Apple M5 loaded 72 files for WebGPU and 68 for WebGL 2 with `d00fb4d7` and the measurement fix `f703f6fd` ([first frame](status-0.7.2.md#first-frame)). The startup and first-frame byte limits are separate and still apply.
- With per-view temporal rendering, a residual trail can still be visible after a light goes off or an occluder is removed. With the render trees in `a26f44aa`, the four WebGPU light-off and occluder-removal cases reduced the eight-frame trail sum by 1.3% to 39.2% against `d00fb4d7`. The WebGL 2 values were unchanged ([temporal flight and trails](status-0.7.2.md#temporal-flight-and-trails)).
- No phone test or Safari browser replay result is recorded for 0.7.2. Desktop emulation cannot establish phone support. The JavaScriptCore shell on macOS and Node each matched all 539 replay digests from 17 scenes at `d00fb4d7`.
- A material cannot have both `clearcoat` and `glass` ([materials](../guides/materials.md#glass-specular-clearcoat-and-vertex-colors)). The engine refuses such a material with [`ZEIH9QZ`](../reference/errors.md#zeih9qz). A packed glTF material with a coat over transmission loads without the coat, with a warning.
- On WebGPU, the instances a game spawns of a mesh that has a glass or volume-faded static with a per-axis or negative scale can take a per-axis or negative scale without the mesh in `SceneOptions.stretch`. WebGL 2 refuses them, as the option documents. Aligning WebGPU with WebGL 2 is planned for 0.8.0.

Native ASTC and ETC2 depend on GPU support. The tested AMD adapter lacked both formats.

The 0.7.2 qualification leaves out the timing and long-run checks: the performance comparison of five render workloads, cold load, the 900-frame heap windows, the two-resolution temporal flight, the GI room check and the combined-scene review. They are planned for 0.8.0. This release makes no speed claim. See [release qualification](status-0.7.2.md#release-qualification).
