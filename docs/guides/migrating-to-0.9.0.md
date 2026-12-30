# Migrating to 0.9.0

If you use 0.8.2, check [water and shader hooks](#code) before you build. Upgrade the game before you deploy [packs](#packs) from the 0.9.0 packer. Keep your [input recordings](#input-recordings), but regenerate [physics replays](#physics-replays) that depend on the old contact order.

Coming from 0.7.2, read [Migrating to 0.8.0](migrating-to-0.8.0.md) first. See the [release notes](../development/release-notes-0.9.0.md) for the new features.

## Pictures

| 0.8.2 | 0.9.0 |
| --- | --- |
| Material hooks without `fn vertex` cast shadows only on request | They cast by default. Set [`castShadows: false`](../reference/api/shaders-and-hooks.md#portable-shader-hooks) to opt out. |
| Vertex hooks read stored UVs | They receive the [surface hook's transformed UVs](../reference/api/shaders-and-hooks.md#portable-shader-hooks). Remove any duplicate transform. |
| `lit` particles receive ambient light and sunlight | They also receive [local lights, irradiance and sun shadows](../reference/api/particles.md#lit-particles). Choose lights with the emitter's `lightMask`. |
| Separate occlusion maps produce a warning | The engine [draws them](materials.md#separate-occlusion-maps) even from older packs. Repack if a warning identifies a missing UV set. |
| A hook, glass or shader definition uses a separate occlusion map | These materials still skip the map. The development build names them in the console. |
| Still edges can flicker with `temporalScale` | Check your reference images for changes to stationary edges. |
| A wall on the boundary of an [irradiance grid](global-illumination.md) can lose bounced light | The wall contributes light and the room may brighten. |
| `edit.replaceMesh` can expose the whole lightmap atlas | Each static keeps its atlas region. |
| WebGPU drops the normal map on glass with clear coat and seven maps | It [keeps the normal map](materials.md) on devices supporting more than 16 sampled textures per stage. |
| glTF import skips some material properties and clips | `loadGlb` and repacked models [keep more properties](../reference/gltf-support.md), including sheen and iridescence. Choose clips by name because their order can change. |

## Code

Remove `water` from the scene options. Replace `createWater(options)` with `createWaters` from `zorzajs/water`. After scene creation, use `const waters = await createWaters(scene, [desc])`. Change the first surface through `waters.list[0]`. Check the [required render settings and WebGL 2 extension](../reference/api/water.md).

| 0.8.2 | 0.9.0 |
| --- | --- |
| `Water`, `WaterOptions` from `zorzajs` | `Water`, `WaterDesc` from `zorzajs/water` |
| Water without `sky` reflects a fixed blue | It reflects the scene environment. Set `sky: [0.32, 0.51, 0.74]` for the previous reflection. |
| `sky` also colours the water | Use `scatter` for the water colour. To match 0.8.2, multiply the three `sky` channels by `[0.04, 0.23, 0.21]` respectively. |
| Water covers glass, blended surfaces, particles and volumes | The engine draws these [over water](../reference/api/water.md). |
| A light hook constructs `LightHookIn` | Supply the trailing [`index`, `kind` and `dist`](../reference/api/shaders-and-hooks.md#the-light-in-a-light-hook) fields. |
| `scene.add` reuses a mesh with vertex attributes placed by one static in a scene with hooks | The engine can merge that mesh. Set [`keepMergedSources`](../reference/api/scene-options.md) to keep adding it. |
| An edit adds or replaces a mesh with `stretch: true` | The [edit throws](../reference/api/scene.md). Pass the mesh to `createScene` or leave `stretch` off. |
| WebGL 2 sorts blended statics by position | It [sorts by mesh centre](materials.md#alpha-modes). Centre the mesh locally and place each instance with `position`. |
| WebGL 2 accepts a material that reads a missing UV set | Both backends reject it. Supply the second UV set. |
| WebGL 2 counts views with changed statics in `engine.stats.shadowStaticRenders` | It counts every view that draws statics. Check `shadowDraws` for extra work. |
| Animation can skip a marker at the starting time | The first step sends it. Crossing several loops can send the same marker several times. Check `events.dropped` on your animation queue. |
| Particle bursts spawn with `scene.particles.timeScale` at 0 | They [wait](../reference/api/particles.md) until the particle clock resumes. |
| A wildcard graph transition can undo `stop()` | The actor stays stopped until `play()` or `setGraph()`. |
| Input and 2D sprite events use page pixels on a scaled or bordered canvas | They use the canvas's own CSS pixels inside its border. Remove any extra correction. |
| Multiple 2D scenes can receive the same click | Only the last [canvas scene](../reference/api/2d.md#picking-and-pointer-events) receives sprite events. Switching scenes releases captures and hides the previous scene's labels. |
| `createOrbit` accepts `NaN` | The development build [rejects non-finite options, poses and speeds](../reference/api/camera-and-views.md#orbit-camera). |
| Unknown engine, scene or light options and unknown `createApp3D` material fields are ignored | The development build throws and suggests the closest name. Production still ignores them. |
| Two engines share a canvas | The development build rejects frames from the older engine until you destroy the newer one. |
| A hook declares an engine name such as `fragDepth`, `hookSharedOf`, `toneMap`, `fogFactor` or `prev` | `createScene` rejects the hook. Rename your function, constant or texture. |

## Types

Update exhaustive `switch` statements for these union members.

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

If you implement an `Action` test double, add the read-only boolean `pressedThisFrame`. See [input recordings](#input-recordings) for replay behaviour.

A custom `AudioOptions.fetch` receives `(url, { signal })`. A one-argument callback still works. Forward the signal to `fetch` to cancel the download when the last user releases it.

## Packs

The 0.9.0 reader accepts the 0.8.2 format. It [rejects directories that request the same bytes excessively](../reference/api/pack-reader.md#opening-a-pack). Keep the 0.8.2 packer for games that still use the 0.8.2 reader.

| A 0.9.0 pack with | A game on 0.8 |
| --- | --- |
| a table of contents of 4 KiB or more, stored compressed | refuses it. Pack with `--no-toc-compression`, or [`compressToc: false`](../reference/pack-format.md). |
| a [library](../reference/api/packer.md#shared-libraries), a [compact attribute](../reference/api/shaders-and-hooks.md#compact-attribute-formats), an AVIF image or a map of a new lobe or bump | refuses it |
| a clip that moves only a factor, a light, a camera or a visibility | refuses it |
| `sharedGeometry` | opens it, but shows each repeated model once |

The packer uses `unorm8x4` for attributes of two or more normalized unsigned bytes. Turning off table compression alone leaves the other format changes in place.

For a streamed pack, finish reading a section before you [release it](../reference/api/pack-reader.md#releasing-sections). Pending and future reads of a released section reject with `PackError`. Other sections keep loading.

## Input recordings

`zorzajs/input` writes version 2 recordings. A recording started between frames keeps the held duration of an action, pending tick presses and each live pointer's slot and press origin. Create the same action maps, contexts and bindings in the same order before replay. Match `fixedStep` and pointer capacity.

Version 1 recordings still play with device and control checks. Re-record sessions starting with a held key or touch to capture action history and slot numbers. [Version 2](input.md#recording-and-replay) also checks action values and transitions. Update saved `input.stateHash()` expectations for action maps.

With [fixed steps](input.md#fixed-time-steps), read `action.pressedThisFrame` after `input.beginFrame()`. Call `menu.update()` once per frame. The first simulation tick still receives the press through `action.pressed` after `input.beginTick()`.

## Physics replays

Regenerate 3D physics replays and expected hashes. The order of contacts between moving bodies has changed. Check these changes in `zorzajs/physics`.

- At 100 Hz and normal speed, `world.step(0.03)` runs three ticks when the step limit permits.
- A hull whose origin lies outside it no longer falls through a triangle mesh.
- Boxes and hulls come to rest on uneven triangle ground.
- A joint made between two bodies that already touch ends their contact, unless it sets `collideConnected: true`. After a joint is removed or breaks, its bodies collide again from the next step.
- Continuous collision detection accounts for velocity changes and impulses before the step. A force acts across every collision substep.

In both 2D and 3D, adding or removing colliders adjusts velocity at the new centre of mass. Check replays in which a moving body changes shape.

In `zorzajs/physics2d`, a [continuous collision](../reference/api/physics2d.md#events) can produce a contact event even when the bodies bounce apart immediately. The next tick reports the end if the pair is still apart. Remove any extra hit you generated to compensate.

Keep the [shape](../reference/api/physics.md#shapes) object you pass to a 3D body. The world can reuse its slot after the last collider goes away. A shape captured by a physics snapshot stays in that world for its lifetime.

## Running

Pass a scene to the [engine](../reference/api/engine.md) that created it. Calling `engine.start()` inside an update selects the next frame. The current frame keeps its own `after` callback.

If you pause audio with `suspendContext()`, call `resumeContext()` when play resumes. Showing the tab again only lifts the page pause. Keep calling `audio.update()` to deliver [sound callbacks](../reference/api/modules.md#sound).

| 0.8.2 | 0.9.0 |
| --- | --- |
| Slices of an edit follow each other, so frames wait however small `budgetMs` is | One slice for each frame the engine draws, so a small `budgetMs` publishes later. Raise it on a loading screen. |
| A prepared edit that no frame publishes waits 50 ms | With no frame for 50 ms before it is ready, it publishes at once. |
| WebGL 2 needs 16 fragment texture units in 3D | It starts with [6](../start/requirements.md#texture-units-on-webgl-2). A colour map needs 7. The engine drops optional maps in a fixed order and reports them through `onError`. |
| `engine.post.directOutput = true` in a running scene | Frames use the HDR path until the pipelines finish compiling. |
| With `msaa: 1` a particle kind's `soft` did nothing | It [fades](../reference/api/particles.md). While such a kind is in view on `high` or `ultra`, the main pass splits and copies the depth. Set `soft: 0` for the old look and cost. |

## Cloth in development builds

If you tried an earlier [cloth](../reference/api/cloth.md) build, use `running` to pause a sheet and `world.removeCapsule(body)` to remove a collider. Replace compliance and damping settings with a fabric preset such as `fabric: { ...fabrics.cotton, drag: 1.3 }`. Check the resulting motion.

`cloth.positions` now holds the interpolated world pose. `world.fixedStep()` advances by one tick with the same interpolation as `step(world.timestep)`. Keep `clothMesh` and `clothSkin` for single meshes. For over 256 points, follow the [large curtain example](cloth.md#a-large-curtain).
