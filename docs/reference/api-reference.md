# API reference

Module-by-module signatures, types, options, and default values for `zorzajs`.

See the [API digest](api-digest.md) for common calls and the [guides](../README.md#guides) for worked examples.

For the export names available from each package entry, see the [runtime export index](runtime-exports.md).

## Modules

| Reference page | Package entry | Covers |
| --- | --- | --- |
| [Engine](api/engine.md) | `zorzajs` | `createEngine`, `checkSupport`, `EngineOptions`, `Engine`, backends, GPU completion and pacing |
| [Scene options](api/scene-options.md) | `zorzajs` | `SceneOptions`, fog |
| [Scene](api/scene.md) | `zorzajs` | `Scene`, `SpawnOptions`, `AttachOptions`, mesh picking, scene edits, points and lines, simulation helpers |
| [Camera, views and anchors](api/camera-and-views.md) | `zorzajs` | `Camera`, `Orbit`, follow camera, camera views and portals, `Anchors` |
| [Camera controls](api/controls.md) | `zorzajs/controls` | Flight, map and arcball cameras |
| [Post-processing](api/post-processing.md) | `zorzajs` | `Post`, LUT helpers |
| [Exposure meter and film curve](api/tone.md) | `zorzajs/tone` | `createExposureMeter`, `createFilmCurve` |
| [2D renderer](api/2d.md) | `zorzajs/2d` | `createEngine2D`, cameras, sprites, data textures, palettes, shape batches, tiled surfaces, hooks, bloom, targets and capture |
| [Marching Cubes](api/marching-cubes.md) (experimental) | `zorzajs/marching-cubes` | `createFieldChunk`, `editFieldChunks`, `chunkMeshInput`, `chunkRanges`, `marchingCubes` |
| [Wireframe](api/wireframe.md) (experimental) | `zorzajs/wireframe` | `wireframeLines` |
| [Content, Geometry, Models, Normal Maps](api/content-and-geometry.md) | `zorzajs`, `zorzajs/geometry`, `zorzajs/exr`, `zorzajs/svg`, `zorzajs/font` | `parseExr`, `svgShapes`, `textShapes`, `SceneContent`, `MaterialDesc`, `TextureDesc`, `LightDesc`, `buildMesh`, `buildMeshes`, `geometry.*`, `createModel`, `normalMapFromHeight` |
| [Asset exchange](api/exchange.md), [Model files](api/model-files.md) | `zorzajs/exchange` | glTF and GLB export; **experimental** OBJ, PLY and STL import and export |
| [Cluster LOD](api/cluster-lod.md) | `zorzajs/cluster-lod` | Per-camera detail, depth culling, paged meshes and GI proxies |
| [Diffuse GI](api/gi.md) | `zorzajs/gi`, `zorzajs/gi/worker`, `zorzajs` | Synchronous and worker-backed diffuse GI producers, lightmap baking and irradiance grids |
| [GPU ray queries](api/gi-rays.md) | `zorzajs/gi/rays` | **Experimental.** The tracing core's scene traced by a WGSL compute shader |
| [Shaders and hooks](api/shaders-and-hooks.md) | `zorzajs` | Portable material hooks, custom material definitions, screen hooks and depth hooks |
| [Water](api/water.md) | `zorzajs/water` | Flat waters with their own shapes, rings and reflections (experimental) |
| [Volumetric media](api/volumes-and-atmosphere.md#volumetric-media) | `zorzajs` | **Experimental.** Density fields, `createAtmosphere`, shadows, local lights, glass and volume packs |
| [Particles](api/particles.md) | `zorzajs` | `Particles`, `EmitterOptions`, `ParticleKindDesc` |
| [World streaming](api/streaming.md) | `zorzajs` | `createWorldStreamer`, `distancePolicy`, `heightPolicy`, `createSceneStreamTarget`, `WorldStreamer`, `EditStreamTarget` |
| [UI](api/ui.md) | `zorzajs/ui` | Menus, row and column layout and localisation |
| [Devtools](api/devtools.md) | `zorzajs/devtools` | `createTrace`, `attach`, `watchQueue`, `statistics`, `exportTrace`, `readTrace`, `openOverlay`, `createFrameDebugger`, `inspectMemory`, `diffMemory`, `inspectShaders`, `createCapture`, `replayCapture`, `createDiagnostics`, `freezeCulling`, `bvhHeat` |
| [Material looks](api/materials.md) | `zorzajs/materials` | **Experimental.** Portable hooks for surface shading, contact lighting and local and planar reflections |
| [Packer](api/packer.md) | `zorzajs/pack`, `zorzajs/pack/worker` | **Experimental.** `buildPack`, `PackInput`, `PackBuildOptions`, `PackResult`, `PackCodecs`, `GlbError`, `createPackWorkers`; the worker entry's `servePack` |
| [Asset analyzer](api/analyzer.md) | `zorzajs/pack/analyze` | **Experimental.** `analyzeAsset`, `formatAnalysis`: what an asset holds and where its bytes go |
| [Pack Reader](api/pack-reader.md) | `zorzajs`, `zorzajs/asset` | `fetchPackStream`, `openPack`, `openPackStream`, `placeModel`, `packLevel`, `Pack`, `PackContent`, `PackLevel`, `PackError` |
| [Physics](api/physics.md) | `zorzajs/physics` | `World`, bodies, colliders, shapes, joints, queries, events, `CharacterController`, builders, `debugDraw` |
| [Physics 2D](api/physics2d.md) | `zorzajs/physics2d` | `World2D`, XY rigid bodies, shapes, sensors, queries, circle CCD, and replay snapshots |
| [Navigation](api/navigation.md) | `zorzajs/navigation` (experimental) | `createNavMesh`, `RouteFinder`, `RouteFollower` |
| [Animation, Audio, Input, Core](api/modules.md) | `zorzajs/anim`, `zorzajs/audio`, `zorzajs/audio/raw`, `zorzajs/input`, `zorzajs/input/raw`, `zorzajs/core` | Standalone subsystems and the [fixed-rate Stepper](api/modules.md#fixed-rate-stepping) |

## Importing

In a game project (`npm install zorzajs`):

```ts
import { createEngine, lookAt, fetchPackStream, placeModel, EngineError } from 'zorzajs';
import { World, boxShape } from 'zorzajs/physics';
import { vec3, quat } from 'zorzajs/core';
```

Inside this repository's `examples/` pages (no bundler):

```ts
import { createEngine, lookAt } from '../../src/engine.ts';
import { fetchPackStream, placeModel } from '../../src/asset/pack-reader.ts';
```

`EngineError` is exported by `zorzajs` and `zorzajs/core` (and defined in `src/core/assert.ts`). Match it via `err instanceof EngineError` or `err.name === 'EngineError'`.
