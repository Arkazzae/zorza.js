# API reference

Module-by-module signatures, types, options, and default values for `zorzajs`.

See the [API digest](api-digest.md) for common calls and the [guides](../README.md#guides) for worked examples.

For the export names available from each package entry, see the [runtime export index](runtime-exports.md).

## Modules

| Reference page | Package entry | Covers |
| --- | --- | --- |
| [Engine, Scene, Camera, Post, Anchors](api/engine-and-scene.md) | `zorzajs` | `createEngine`, `checkSupport`, `Engine`, `SceneOptions`, `Scene`, `SpawnOptions`, `AttachOptions`, `Camera`, `Orbit`, `Post`, `Anchors` |
| [A small 3D scene](api/simple.md) | `zorzajs/simple` | `createApp`, boxes, a directional light, camera, resizing and frame loop |
| [2D renderer](api/2d.md) | `zorzajs/2d` | `createEngine2D`, cameras, sprites, data textures, palettes, shape batches, tiled surfaces, hooks, bloom, targets and capture |
| [Content, Geometry, Models, Normal Maps](api/content-and-geometry.md) | `zorzajs`, `zorzajs/geometry` | `SceneContent`, `MaterialDesc`, `TextureDesc`, `LightDesc`, `buildMesh`, `buildMeshes`, `geometry.*`, `createModel`, `normalMapFromHeight` |
| [Diffuse GI](api/gi.md) | `zorzajs/gi`, `zorzajs/gi/worker`, `zorzajs` | **Experimental.** Synchronous and worker-backed diffuse GI producers and irradiance grids |
| [Water and screen depth](api/engine-and-scene.md#depth-in-a-screen-hook) | `zorzajs` | Experimental `createWaterScreen`, view depth, world reconstruction and projection |
| [Volumetric media](api/engine-and-scene.md#volumetric-media) | `zorzajs` | **Experimental. Unqualified in 0.7.0.** Density fields, `createAtmosphere`, shadows, local lights, glass and volume packs |
| [Particles](api/particles.md) | `zorzajs` | `Particles`, `EmitterOptions`, `ParticleKindDesc` |
| [World streaming](api/streaming.md) | `zorzajs` | `createWorldStreamer`, `distancePolicy`, `heightPolicy`, `createSceneStreamTarget`, `WorldStreamer`, `EditStreamTarget` |
| [Material looks](api/materials.md) | `zorzajs/materials` | **Experimental.** `matcap`, `toon` and `rim`: ready-made looks as portable shader hooks |
| [Packer](api/pack.md) | `zorzajs/pack` | **Experimental.** `buildPack`, `PackInput`, `PackBuildOptions`, `PackResult`, `PackCodecs`, `GlbError` |
| [Pack Reader](api/packs.md) | `zorzajs`, `zorzajs/asset` | `fetchPackStream`, `openPack`, `openPackStream`, `placeModel`, `packLevel`, `Pack`, `PackContent`, `PackLevel`, `PackError` |
| [Physics](api/physics.md) | `zorzajs/physics` | `World`, bodies, colliders, shapes, joints, queries, events, `CharacterController`, builders, `debugDraw` |
| [Physics 2D](api/physics2d.md) | `zorzajs/physics2d` | `World2D`, XY rigid bodies, shapes, sensors, queries, circle CCD, and replay snapshots |
| [Animation, Audio, Input, Core](api/modules.md) | `zorzajs/anim`, `/audio`, `/input`, `/core` | Standalone subsystems and the [fixed-rate Stepper](api/modules.md#fixed-rate-stepping) |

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
