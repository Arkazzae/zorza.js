# Zorza.js 0.7.2 release notes

[Upgrade from 0.7.1](#changes-for-existing-scenes) · [Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Previous release](release-notes-0.7.1.md)

Turn a `.glb` into a pack inside the page with `zorzajs/pack`, and pack meshopt-compressed GLB files with the CLI. Read full error messages while you develop. Opt in to screen-space water, time-driven weather, diffuse GI with sky, bounced light and emission, a temporal resolve per camera view with portal upscaling, and displacement that follows the camera. Existing packs work unchanged, and the new rendering features add no pass to a scene that does not ask for them.

> [!NOTE]
> **Arriving before the release.** These belong to 0.7.2 but are not described below yet:
>
> - ASTC and ETC2/EAC texture variants, with their encoders in the CLI.
> - Draco and Basis Universal decoders in the packer. Until then the packer still refuses `KHR_draco_mesh_compression` and `KHR_texture_basisu`.
> - The rest of the temporal view work: a Catmull-Rom upsample and an unjittered lookup of view targets.
> - A ray-tracing proxy for diffuse GI, cut from the cluster LOD hierarchy.
> - A whole-view switch mode for the cluster LOD benchmark's WebGL 2 cuts.

## Install

```sh
npm install zorzajs@0.7.2
```

If your project already accepts `^0.7.0`, run `npm update zorzajs` and check your lockfile for 0.7.2.

## Try a local build

From a clean source checkout with development dependencies installed, build and check the package. The second command keeps the tested tarball in the specified directory.

```sh
node tools/build-package.ts
node tools/check-package.ts --out .shots/package-072
```

In a separate test project, replace the path below with the path to that tarball. This leaves the project's manifest and lockfile unchanged.

```sh
npm install --no-save --package-lock=false /path/to/zorzajs-0.7.2.tgz
```

For registry installs, see [Installing](../start/installing.md).

## Changes for existing scenes

- **Error messages in development.** Every package entry gained a `development` export condition that loads a second copy of the library from `dist/dev/`, whose errors carry the full message instead of a code. The Vite dev server, `node --conditions=development` and esbuild with `--conditions=development` load it. `vite build`, plain Node and other bundlers keep the production files, which are byte-identical to a build without the copy. A `vite build` run with `NODE_ENV` set to anything but `production` also takes the development copy, so check the variable in your build scripts. Load one copy per program: each has its own `EngineError` class and module state, so tests or server-side rendering under Node beside the Vite dev server need the same conditions on both sides. The packed tarball grew by about a third, from 1,704,738 to 2,266,432 bytes, when the copy was added. See [Error messages](../start/installing.md#error-messages).
- **Diffuse GI probes inside geometry.** `createDiffuseGi` now moves a probe whose rays mostly reach the back of single-sided meshes out of that geometry, by at most 0.45 of a probe spacing on each axis, and solves it there. A probe that cannot get out publishes zero distance moments, and the receiver leaves it out of the interpolation. Grids without such probes keep their bits. Add `offsets: gi.grid.offsets` to every `scene.updateIrradianceGrid` call for a producer whose meshes move, because an update without `offsets` keeps the offsets the scene already holds. A precomputed grid whose probe has all-zero distance moments on its ±X lobes is now read as a probe inside geometry. See [Rendering the grid](../reference/api/gi.md#rendering-the-grid).
- **Diffuse GI tracing.** The probe solver traces triangles stored in f32, as a GPU tracer reads them. On every GI test fixture the probe data stayed within 1e-4 relative of the previous tracer. GI mesh positions must now be finite and below 2^126 in magnitude (code `ZESKIGG` replaces `ZEF6CUQ`), and a mesh that f32 rounding leaves without a triangle of nonzero area is refused (`ZECB20P`). A probe exactly on an edge of geometry at coordinates f32 cannot represent may see either face. Author such geometry at f32-exact coordinates or keep probes off its edges. A producer keeps about 113 bytes per triangle, down from about 128.
- **The packer reads meshopt.** `npx zorzajs pack` accepts `EXT_meshopt_compression` and `KHR_meshopt_compression`, which it refused before, and packs a compressed model as it packs the same model stored plainly. A broken stream fails with a message that names the file and the buffer view. Packs from inputs the CLI already accepted keep their bytes.
- **Packer sources and errors.** The packer's modules moved from `tools/pack/` to `src/pack/`. The `zorzajs pack` command and `node tools/pack.ts` are unchanged; a script that imported a module under `tools/pack/` should import `zorzajs/pack` or the module under `src/pack/`. `GlbError` now extends `PackError`, and 18 diagnostics about the input that threw a plain `Error` throw `GlbError`. An impostor option error now reads `box.glb: impostor: tile 3 is not a power of two from 4 to 512` instead of wrapping the text in `malformed glTF (…)`, and an unreadable PNG density sheet names the sheet. The packer's messages keep their full text in every build and have no error codes.
- **Joints on bodies with locked axes.** Ball, hinge, fixed and cone joints now hold a body whose translation or rotation is locked. Before, a singular block in the joint solver was skipped: a 1 m pendulum on a planar body ended 78 m from its pivot, and fixed and slider joints let such bodies turn freely. Jointed bodies without locks keep bit-identical states.
- **Overridden centre of mass.** A body with `centerOfMass` now takes its inertia about the centroid and then shifts it to the given point. Before, the inertia could turn negative: a sphere of radius 0.5 with its centre 0.4 lower got −31.4 instead of 136.1 and reached 400 m/s at rest on the ground. Bodies without the override keep their numbers.
- **Local server.** `tools/serve.ts` ignores a range request with an unknown unit or a reversed range and returns the whole body, as RFC 9110 allows, instead of answering 206.
- **Startup bytes.** Measured with Vite 8.4.0 on the installed package, minified and Brotli with chunk hashes zeroed, a page importing only `createEngine` starts with 366,986 / 114,084 B on WebGPU (0.7.1: 366,940 / 113,987) and 232,628 / 77,046 B on WebGL 2 (0.7.1: 232,939 / 77,099). The 2D starts are unchanged at 54,869 / 19,868 B and 49,299 / 17,562 B. A page that uses none of water, weather, depth hooks, temporal views or the packer downloads none of their code at start; the water shader, the depth hook pass and the temporal resolve load on first use.

Single-camera TAA and screen hooks without `depth` are unchanged. Diffuse GI without `sky` or `bounces` changes only as described above. The new error codes are in the [error table](../reference/errors.md).

## New in 0.7.2

| To use | Start here |
| --- | --- |
| [Packing in the page](../guides/packing-in-the-browser.md) | **Experimental.** `buildPack(inputs, options?)` from `zorzajs/pack` turns GLB files into one pack in a browser, a worker or Node, with its own inflate and deflate and no WebAssembly. Open the bytes with `openPack`. The content matches the CLI's pack from the same files; the bytes differ where compression differs. A Zstandard-supercompressed KTX2 variant needs a `zstdDecompress` codec of your own ([Codecs](../reference/api/pack.md#codecs)). `buildPack` is synchronous, so pack large files in a worker. |
| [Water over an opaque bed](../reference/api/engine-and-scene.md#water-over-an-opaque-bed) | **Experimental.** `await createWaterScreen({ bounds, height, ... })` returns `screen` and `screenParams` to spread into `createScene`'s options. Supply the bed and banks as opaque geometry. The surface reflects by marching the scene's depth and refracts and absorbs through the bed. `reach` only limits how far a reflection looks. |
| [Shared atmosphere](../reference/api/engine-and-scene.md#shared-atmosphere) | **Experimental.** `createAtmosphere(options)` fills one density box with ground fog and a cloud layer driven by wind, growth and up to two fronts. Call `update(seconds, scene)`; it seeks from time zero. Set `budget: true` to bound the CPU work per update; the published field then trails the requested time, and `fieldTime` reports the time the published field shows. |
| [Dynamic diffuse GI](../reference/api/gi.md#spatial-updates) | **Experimental.** `createDynamicDiffuseGi` re-solves only the probes a moved mesh, a changed light, sky or emission can reach, up to a budget per update. Both producers take `sky` (one radiance for rays that leave the scene), `bounces` (0 to 8 generations of [bounced light](../reference/api/gi.md#bounced-light)) and `setMeshEmission`. A producer given a `sky` marks its grid `includesSky`, and the receiver then replaces the scene's ambient with the grid instead of adding to it. |
| [Temporal camera views](temporal-0.7.2.md) | Set `temporalScale: 1` on a view of `engine.prepareViews` for its own TAA resolve, or 0.5 to 1 on a texture view to render a portal at a lower raster and reconstruct its full rectangle. `list.temporal(i)` reports history age, jitter and raster size; `list.cut(i)` restarts one view's history. Check `engine.caps.taa` first. Lower raster scales keep full-size histories, so they do not save memory. |
| [Camera-adaptive subdivision](../reference/api/content-and-geometry.md#camera-adaptive-subdivision) | `tessellate` takes a `projection` and splits edges longer than `maxEdgePixels` on screen. `createTessellationController(mesh, { prepare, release })` from `zorzajs/geometry` keeps one published surface for a moving camera, rebuilds it only when a split decision moves beyond `hysteresis`, and validates the mesh and options once, when it is created. |
| [Depth in a screen hook](../reference/api/engine-and-scene.md#depth-in-a-screen-hook) | Set `depth: true` on a screen hook to read `sceneDepthAt`, `sceneWorldAt` and `sceneProject`. Such a hook runs as its own draw at render size, before the temporal resolve, depth of field and bloom, and cannot declare `fn display`. A scene with one pays one scene-colour copy and one extra draw per frame. |

## Experimental and known limits

`zorzajs/pack`, `createWaterScreen`, `createAtmosphere` and the diffuse GI producers and options are marked `@experimental` in their declarations, and their options may change in a minor release. Temporal camera views are an experimental opt-in. None of them adds a pass or a download to a scene that does not use it.

- **Water.** One layer of depth cannot show an underwater camera, overlapping transparent surfaces, a curved waterfall sheet or a reflector hidden from the camera. The water writes no depth, so depth of field blurs it by the depth of the bed, and blended surfaces, particles and volumes drawn before it are tinted and refracted as if they lay on the bed. A surface narrower on screen than the march's step at its distance can be missed. Where the reflection is under 1/32 of a pixel's colour, as in a steep view at the default reflectance, the sky colour stands in for it, which moves a pixel by at most 0.034 of the difference between the reflected surface and the sky. The scene-colour copy and the extra draw run also when the water is out of view.
- **Atmosphere.** Without `budget`, each changed time regenerates the whole grid on the CPU: about 7 ms for 64³ cells in Node on an Apple M5 under load. With `budget: true` an update took about 0.35 ms for 64³, and at 60 updates per second the field trails the requested time by 0.35 to 0.7 s. The acceleration of a front is constant and uncapped. A changed field uploads its whole R8 grid.
- **Diffuse GI.** The producers trace rigid proxy geometry with one constant albedo and emission per mesh and one sky radiance for every direction. Shadow rays replayed from a fully cached bake of the benchmark room take about 1.18 times as long on the new tracer as on the one it replaced; matching the previous bake time in that room is open release work ([status](status-0.7.2.md)). Six lobe-averaged distance moments can let light through a thin wall.
- **Temporal views.** Thin lines lose contrast below full scale. On the portal probe's stationary rails, unjittered output measured 84.78 and a 50% view 36.66 on WebGPU and 27.94 on WebGL 2 ([measurements](temporal-0.7.2.md#reproducing-the-comparison)). Test 75% first when detail matters, and keep the unjittered option.
- **Adaptive subdivision.** The controller subdivides on the CPU, synchronously, when a rebuild is needed. Shared edge decisions apply within one mesh, so separately authored terrain tiles need a common boundary policy.
- **Cluster LOD** stays a benchmark in [`bench/cluster-lod`](../../bench/cluster-lod/README.md), outside the package and the renderer. It now builds a hierarchy of clusters and groups with its own quadric simplifier, culls and draws it on the GPU with one indirect draw per bucket on WebGPU, and draws fixed-error cuts through the engine's discrete LOD on WebGL 2. On 100 instances of a one-million-triangle mesh the WebGPU path took 0.063 times the full mesh's GPU time but 1.63 times that of per-instance fixed cuts, so it does not yet beat ordinary discrete levels. See [Cluster LOD in 0.7.2](cluster-lod-0.7.2.md).

Startup byte counts and single timing runs do not establish a frame-rate improvement for an application.
