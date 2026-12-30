# Zorza.js 0.9.0 release notes

[Upgrade from 0.8.2](../guides/migrating-to-0.9.0.md) · [Implementation and checks](status-0.9.0.md) · [Verification record](release-record-0.9.0.md) · [Previous release](release-notes-0.8.2.md)

0.9.0 adds tools for building and running large levels. You can stream a room into a running scene, give it its own lighting and move a limited number of shadows between lamps as the player walks. The [developer tools](../reference/api/devtools.md) show which draws cost time and which resources hold GPU memory.

## What changes in your project

- **Water.** Remove `water` from `createScene` and replace `createWater` with [`await createWaters(scene, [desc])`](../reference/api/water.md) from `zorzajs/water`. The scene must exist before you make the surfaces.
- **Shader hooks.** Material hooks without `fn vertex` cast shadows by default. Set [`castShadows: false`](../reference/api/shaders-and-hooks.md#portable-shader-hooks) to keep the previous look. Vertex hooks receive the same transformed UVs as surface hooks. Remove any duplicate transform.
- **Lighting.** Check [lit particles](../reference/api/particles.md#lit-particles) near lamps and in sun shadows. [Separate occlusion maps](../guides/materials.md#separate-occlusion-maps) can darken corners even in models you packed earlier.
- **Packs.** Update the reader before deploying [0.9.0 packs](../guides/migrating-to-0.9.0.md#packs). A 0.8.2 reader can reject the compressed directory or show only one copy of shared geometry.
- **Replays.** Regenerate [3D physics replays](../guides/migrating-to-0.9.0.md#physics-replays) that depend on contact order. Version 1 [input recordings](../guides/migrating-to-0.9.0.md#input-recordings) still play. Version 2 preserves held actions and pointer slots when recording starts during play.

## Large levels

[Scene edits](../guides/world-streaming-and-edits.md) can add meshes with vertex attributes and materials that use hooks, typed textures or view targets. Use `budgetMs` to spread preparation across frames. [Shared libraries](../reference/api/packer.md#shared-libraries) let zones reuse textures. [`fetchPack`](../reference/api/pack-reader.md) reads and inflates packs in a worker.

Use [a shared position grid](../reference/api/packer.md#a-grid-that-meshes-share) to keep adjacent mesh edges together. [Cluster meshes](../reference/api/cluster-lod.md) load detail in groups. Set [size and distance limits](../reference/api/scene-options.md) to fade small or distant objects. A [clip plane](../guides/views-portals-and-temporal.md) cuts a mirror or portal view at its surface.

On WebGPU, [occlusion culling](../reference/api/occlusion.md) skips statics behind other objects. Measure your own scene before enabling it. In the [five-track comparison](measurement-tracks.md#five-track-visibility-and-reconstruction-checks), culling reduced GPU time in the city and increased it indoors.

## Light

- [Probe boxes](../reference/api/probe-boxes.md) light individual rooms. [Reflection probes](../reference/api/reflection-probes.md) blend their captures across doorways.
- [`createShadowDirector`](../reference/api/shadow-slots.md) assigns shadows by distance, visibility, brightness and priority across players. WebGL 2 uses [clustered lighting](../guides/lights-and-shadows.md#clustered-lighting-many-lights) from 12 lamps.
- [Area lights and IES profiles](../reference/api/lights.md) control light distribution. [Volumes](../reference/api/volumes-and-atmosphere.md) can receive shadows and use their own light masks. [Volume hooks](../reference/api/volume-hooks.md) describe the medium in WGSL.
- [GPU global illumination](../reference/api/gi-gpu.md) adds path tracing, lightmap baking and probe updates on WebGPU. The [background](../guides/backgrounds.md) can differ from the environment that lights the scene.

## Materials and shaders

[glTF materials](../guides/materials.md) support sheen, anisotropy, iridescence and diffuse roughness on both backends. Switch [variants](../reference/api/variants.md) per object. Use [decals](../guides/decals.md) across mesh boundaries and [alpha coverage or hashing](../guides/materials.md#softer-cut-edges) for leaves and hair.

[Hooks](../reference/api/shaders-and-hooks.md) can share textures and values across a scene, read compact attributes and sample [3D and array textures](../reference/api/texels.md). WebGPU [compute passes](../guides/compute.md) can write buffers and 3D textures.

## The picture

[Temporal upscaling](../guides/post-processing-and-quality.md#temporal-upscaling-webgpu) reconstructs each canvas view from lower-resolution frames. The [gallery and rotunda measurements](measurement-tracks.md#gallery-and-rotunda) show where this saved GPU time. Simpler scenes can cost more.

Chain [screen passes](../reference/api/shaders-and-hooks.md#screen-pass-lists), give each view its own [exposure and effects](../reference/api/camera-and-views.md#values-by-view), or draw hands and weapons with a separate [first-person camera](../reference/api/first-person.md). Both backends support [video textures](../reference/api/video.md) and [colour readback](../reference/api/readback.md).

## Characters, simulation and sound

- [Navigation](../guides/navigation.md) supports doors, one-way links and area costs. [Animation](../guides/animation.md) adds directional blends, additive clips and glTF animation pointers.
- [Cloth](../guides/cloth.md) can drive several skinned meshes and change detail with distance. [Particles](../guides/particles.md) respond to local forces and appear in each camera view.
- In [3D](../reference/api/physics.md) and [2D](../reference/api/physics2d.md), `body.removeColliders(ids)` updates mass once for the batch. [Marching cubes](../guides/world-streaming-and-edits.md#digging-marching-cubes-chunks) turn an editable field into a surface.
- [Room audio](../guides/audio.md#sound-in-rooms) supports up to eight reverbs. [Split-screen audio](../guides/audio.md#sound-for-several-players) supports up to four listeners.

## Tools for building

[Select and move objects](../guides/editing.md), copy groups with [prefabs](../reference/api/prefabs.md) and save a scene as [JSON](../guides/saving-scenes.md). [Export glTF](../reference/api/exchange.md) or exchange [OBJ, PLY and STL](../reference/api/model-files.md). Use `zorzajs analyze` to inspect asset size and `zorzajs fbx` for static FBX models.

[`zorzajs/ui`](../guides/menus.md) adds menus, layout and localisation. [HTML labels](../guides/html-in-the-scene.md) can follow scene objects. For a slow frame, the [advisor](../guides/find-what-makes-a-frame-slow.md) measures the effect of individual settings.

## Repairs you may notice

- [Frame scheduling](../reference/api/engine.md) keeps the current frame's callback when an update starts another scene. Switching [2D scenes](../reference/api/2d.md#picking-and-pointer-events) releases captures and hides the previous scene's labels. Drawing to a texture leaves input with the canvas scene.
- With fixed steps, [menus](../reference/api/ui.md) read each frame's presses once. A click must begin and end on the same item, even if both events arrive together.
- Animation markers fire at the start of a clip and on each loop crossed by a long step. Stopping an actor keeps wildcard transitions from restarting it.
- WebGPU indexed draws account for meshes starting beyond vertex 65,535, including morph targets. glTF export decodes compact vertex attributes before writing their values.
- Failed [subtree copies](../reference/api/snapshot.md) restore shared material values and hook parameters. [Streamed packs](../reference/api/pack-reader.md#releasing-sections) reject outstanding reads of released sections.
- [Audio](../reference/api/modules.md#sound) delivers `onEnd` even if the raw event queue fills. Hiding and showing the page preserves a game pause.
- [2D collision events](../reference/api/physics2d.md#events) include fast impacts that bounce apart within one tick. In 3D, collision detection takes account of impulses applied before a step.

## Size

With Vite 8.4.0, the 0.9.0 package at `3c893e7c1` loads 108,406 bytes for WebGPU or 74,747 for WebGL 2 to start a 3D engine, measured with [the package check](../../tools/check-package.ts) after Brotli compression. A 2D start takes 21,061 or 19,696 bytes respectively. Scenes load the storage and update code for custom instance fields only if they declare fields.

The [verification record](release-record-0.9.0.md#startup-bytes) separates startup from the first drawn frame and lists the revisions it covers.

## Known limits

- The [hardware record](release-record-0.9.0.md#hardware-limits) covers specific development revisions. The Linux test GPU lacked native ASTC and ETC2 sampling. The fallback checks used PNG. Check the formats on your target devices.
- WebGL 2 can start with [six fragment texture units](../start/requirements.md#texture-units-on-webgl-2). A colour map needs seven. Listen to `onError` for maps omitted to fit the device.
- Occlusion culling, temporal upscaling, [ambient occlusion and screen reflections](../reference/api/screen-effects.md#ambientocclusion-and-screenreflections), GPU compute and the GPU bake require WebGPU.
- [Fast cloth folds](benchmarks-and-quality.md#moving-curtain) can cross. Water surfaces stay flat. [Cut-out shadows](../guides/lights-and-shadows.md#shadows) use the alpha of `colorTexture` and ignore alpha from hooks or vertex colours.
- APIs marked experimental in the reference can change in a later minor version. These include water, volume hooks, GPU global illumination, navigation and worker-based pack loading.
