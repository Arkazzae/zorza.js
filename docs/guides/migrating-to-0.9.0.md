# Migrating to 0.9.0

Most 0.8.2 projects run without a change. This page lists what a project of 0.8.2 can notice, and what to do about it. Coming from 0.7.2, read [Migrating to 0.8.0](migrating-to-0.8.0.md) first.

## Pictures

| 0.8.2 | 0.9.0 |
| --- | --- |
| A material hook without `fn vertex` casts no shadow unless asked | It casts. [`castShadows: false`](../reference/api/shaders-and-hooks.md#portable-shader-hooks) on the hook keeps the old picture. |
| A vertex hook's `uv` is the stored value from 0 to 1 | It is the [`uv` a surface hook gets](../reference/api/shaders-and-hooks.md#portable-shader-hooks), placed and offset. Remove a hook's own correction for that. |
| A `lit` particle takes the ambient light and the sun | It also takes [point and spot lights and the irradiance grid](../reference/api/particles.md#lit-particles), and a casting sun shadows it. The emitter's `lightMask` chooses its lights. |
| A separate occlusion map is left out, with a warning | It is [drawn](materials.md#separate-occlusion-maps), also from old packs. If a warning names a UV set the pack lacks, pack the model again. |
| A material with a hook, glass or shader definition, from a pack that holds a separate occlusion map | It is drawn without the map, as before. The development copy names the material in the console. |
| The edges of still things flicker in a view with `temporalScale` | They hold still. There is nothing to do. |
| A wall exactly on the bounds of an [irradiance grid](global-illumination.md) can lose the light it throws back | It keeps it, so such a room can get brighter. |
| After `edit.replaceMesh` a static with a lightmap shows the whole atlas | It keeps its own place in the atlas. |
| On WebGPU a clear coat over glass with all seven maps is drawn without its normal map, with a warning | It [keeps the map](materials.md) on a device that samples more than 16 textures, as most do. |
| A model loses sheen, anisotropy, iridescence, diffuse roughness and clips of factors | A model loaded with `loadGlb`, or packed again, [keeps them](../reference/gltf-support.md) and looks closer to its glTF. It can have more clips, so name a clip instead of `clips[0]`. |

## Code

| 0.8.2 | 0.9.0 |
| --- | --- |
| `createWater(options)`, `water` of `createScene` | After `createScene`, `await createWaters(scene, [desc])` of [`zorzajs/water`](../reference/api/water.md). It takes a list. |
| `Water`, `WaterOptions` of `zorzajs` | `Water` and `WaterDesc` of `zorzajs/water` |
| A water without a `sky` reflects a fixed blue | It reflects the scene's environment. `sky: [0.32, 0.51, 0.74]` gives the old reflection. |
| `sky` of a water also colours the water itself | It is only reflected, and `scatter` colours the water. Set `scatter` to your `sky` times `[0.04, 0.23, 0.21]` to keep the old colour. |
| Water covers glass, blended surfaces, particles and volumes | They are [drawn over the water](../reference/api/water.md). |
| A light hook builds `LightHookIn` itself | The struct ends with [`index`, `kind` and `dist`](../reference/api/shaders-and-hooks.md#the-light-in-a-light-hook), so fill them too. |
| `scene.add` of a mesh with vertex attributes that one static places, in a scene with hooks | The mesh is merged now. Set [`SceneOptions.keepMergedSources`](../reference/api/scene-options.md) to keep adding it. |
| An edit adds or replaces a mesh with `stretch: true` | The [edit throws](../reference/api/scene.md). Give the mesh to `createScene`, or leave `stretch` off. |
| WebGL 2 sorts a blended static by its position, even when its mesh lies far from there | It [sorts by the middle of the mesh](materials.md#alpha-modes). Among such statics, place instances the same way: build the mesh about its middle and give it a `position`. |
| WebGL 2 draws a material that reads a second UV set the mesh lacks | It is refused, as on WebGPU. |
| `engine.stats.shadowStaticRenders` on WebGL 2 counts the views whose statics changed | It counts every view drawn with its statics. `shadowDraws` shows whether there is more work. |
| A clip marker at the place its state starts, such as time 0, is not sent the first time | It is sent with the first step off that place. |
| A particle burst asked for while `scene.particles.timeScale` is 0 spawns at once and hangs in the air | It [waits](../reference/api/particles.md) and spawns in the first frame in which the clock runs again. |
| A `'*'` transition of `setGraph`'s graph can undo `stop()` | `'*'` means the graph's own states, so the actor stays stopped until `play()` or `setGraph()`. |
| `zorzajs/input` and 2D sprite events count page pixels on a canvas that a transform or zoom scales, and from the outer edge of its border | They count in the canvas's own CSS pixels, inside the border, as the controls do. |
| `createOrbit` takes a `NaN` option | The development copy [throws](../reference/api/camera-and-views.md#orbit-camera), also for a pose or speed that is not finite. |
| An engine, scene or light option, or a material field given to `createApp3D`, that does not exist is ignored | The development copy throws and names the closest option. The production copy still ignores it. |
| Two engines draw into one canvas | The development copy refuses the frames of the older one until the newer one is destroyed. |
| A hook declares a function, constant or texture with a name of the engine's, such as `fragDepth`, `hookSharedOf`, `toneMap`, `fogFactor` or `prev` | `createScene` refuses the hook. Rename yours. |

## Types

These unions have new members. Add a case where your `switch` must name each one.

| Type | New in 0.9.0 |
| --- | --- |
| `AlphaMode` | `'multiply'`, `'premultiplied'` |
| `MotionDesc` | [directional 2D blends](animation.md#blend-movement-from-two-axes) |
| `ClipMotionDesc.reference` | `'none'` |
| `TextureDesc`, `EditTextureDesc` | [3D and 2D-array textures](../reference/api/texels.md) |
| `SecondaryUvSlot`, `MaterialDesc.secondaryUv` | `'occlusion'`, `'bump'` |
| `pick` of `MeshDesc`, `MeshInput`, `BakedMeshInput` | `'posed'` |
| `IrradianceGridSource`, `IrradianceGridChange` | [probe boxes](../reference/api/probe-boxes.md) |
| `TextureMimeType` of `zorzajs/asset` | `'image/avif'` |
| `usage` of `TextureDesc`, `EditTextureDesc`, `TextureOptions` | `'data'` |
| `TextureUsage` of `zorzajs/asset` | the maps of the new material lobes and bump |

## Packs

0.9.0 opens every older pack. Do not ship a pack made with 0.9.0 to a game on 0.8, which refuses much of what is new in the format.

| A 0.9.0 pack with | A game on 0.8 |
| --- | --- |
| a table of contents of 4 KiB or more, stored compressed | refuses it. Pack with `--no-toc-compression`, or [`compressToc: false`](../reference/pack-format.md). |
| a [library](../reference/api/packer.md#shared-libraries), a [compact attribute](../reference/api/shaders-and-hooks.md#compact-attribute-formats), an AVIF image or a map of a new lobe or bump | refuses it |
| a clip that moves only a factor, a light, a camera or a visibility | refuses it |
| `sharedGeometry` | opens it, but shows each repeated model once |

The packer uses `unorm8x4` for attributes of two or more normalized bytes.

## Physics replays

Record your replays again. The contacts of moving bodies are found in another order, so a replay made with 0.8.2 plays differently. This is about `zorzajs/physics`; replays of `zorzajs/physics2d` change only through the last point below.

These bodies also move differently on purpose:

- A hull whose origin lies outside it no longer falls through a triangle mesh.
- Boxes and hulls come to rest on uneven triangle ground.
- A joint made between two bodies that already touch ends their contact, unless it sets `collideConnected: true`. After a joint is removed or breaks, its bodies collide again from the next step.
- A moving body that gains or loses colliders keeps its motion. The velocity follows the centre of mass to its new place, so what stays moves on as before.

## Running

| 0.8.2 | 0.9.0 |
| --- | --- |
| Slices of an edit follow each other, so frames wait however small `budgetMs` is | One slice for each frame the engine draws, so a small `budgetMs` publishes later. Raise it on a loading screen. |
| A prepared edit that no frame publishes waits 50 ms | With no frame for 50 ms before it is ready, it publishes at once. |
| The 3D engine on WebGL 2 needs 16 fragment texture units | It starts with [6](../start/requirements.md#texture-units-on-webgl-2), and a material with a colour map needs 7. Other maps that do not fit are left out in a fixed order and reported through `onError`. |
| `engine.post.directOutput = true` in a running scene | The first frames still take the HDR way while the pipelines compile. |
| With `msaa: 1` a particle kind's `soft` did nothing | It [fades](../reference/api/particles.md). While such a kind is in view on `high` or `ultra`, the main pass splits and copies the depth. Set `soft: 0` for the old look and cost. |

## Cloth in development builds

The [cloth entry](../reference/api/cloth.md) first ships in 0.9.0. If you tried the earlier development version, use `running` to pause a sheet and `world.removeCapsule(body)` to retire a collider. Use `fabric: { ...fabrics.cotton, drag: 1.3 }` to change the weave or air resistance. Old compliance and damping settings have no direct conversion. Start from a preset and check the motion again.

`cloth.positions` now holds the interpolated world pose. `world.fixedStep()` advances by one tick with the same interpolation as `step(world.timestep)`. Keep `clothMesh` and `clothSkin` for single meshes. For over 256 points, follow the [large curtain example](cloth.md#a-large-curtain).
