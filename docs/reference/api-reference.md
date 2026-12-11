# API reference

Module-by-module signatures, types, options, and default values for `zorzajs`.

For a single-screen cheat sheet, see [API digest](api-digest.md). For task-oriented walkthroughs, see [Guides](../README.md#guides).

## Modules

| Reference page | Package entry | Covers |
| --- | --- | --- |
| [Engine, Scene, Camera, Post, Anchors](api/engine-and-scene.md) | `zorzajs` | `createEngine`, `checkSupport`, `Engine`, `SceneOptions`, `Scene`, `SpawnOptions`, `AttachOptions`, `Camera`, `Orbit`, `Post`, `Anchors` |
| [2D renderer](api/2d.md) | `zorzajs/2d` | `createEngine2D`, camera, atlas sprites, runtime RGBA8 textures, and line overlays |
| [Content, Geometry, Models, Normal Maps](api/content-and-geometry.md) | `zorzajs`, `zorzajs/geometry` | `SceneContent`, `MaterialDesc`, `TextureDesc`, `LightDesc`, `buildMesh`, `buildMeshes`, `geometry.*`, `createModel`, `normalMapFromHeight` |
| [Diffuse GI](api/gi.md) | `zorzajs/gi`, `zorzajs` | Standalone diffuse-light solver and scene irradiance grids |
| [Particles](api/particles.md) | `zorzajs` | `Particles`, `EmitterOptions`, `ParticleKindDesc` |
| [World streaming](api/streaming.md) | `zorzajs` | `createWorldStreamer`, `distancePolicy`, `heightPolicy`, `createSceneStreamTarget`, `WorldStreamer`, `EditStreamTarget` |
| [Pack Reader](api/packs.md) | `zorzajs`, `zorzajs/asset` | `fetchPackStream`, `openPack`, `openPackStream`, `placeModel`, `packLevel`, `Pack`, `PackContent`, `PackLevel`, `PackError` |
| [Physics](api/physics.md) | `zorzajs/physics` | `World`, bodies, colliders, shapes, joints, queries, events, `CharacterController`, builders, `debugDraw` |
| [Physics 2D](api/physics2d.md) | `zorzajs/physics2d` | `World2D`, XY rigid bodies, shapes, sensors, queries, circle CCD, and replay snapshots |
| [Animation, Audio, Input, Core](api/modules.md) | `zorzajs/anim`, `/audio`, `/input`, `/core` | Entry points and primary exports for standalone subsystems |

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
