# Zorza.js 0.9.0 release notes

[What changes in your project](#what-changes-in-your-project) · [Implementation and checks](status-0.9.0.md) · [Verification record](release-record-0.9.0.md) · [Previous release](release-notes-0.8.2.md)

0.9.0 is for large places with many rooms and lamps, and for building them. A level can leave out what stands behind its walls, light each room from probes of its own and hand its few shadows to the lamps near the player. You can edit, copy and save a scene while it runs, and find what makes a frame slow.

Most of this is in new entries such as `zorzajs/occlusion` and `zorzajs/navigation`. A page that does not import an entry downloads none of its code.

## What changes in your project

Most 0.8.2 projects run without a change. These points are the most likely to meet you. [Migrating to 0.9.0](../guides/migrating-to-0.9.0.md) lists all of them, with the changes of types, physics replays and WebGL 2.

- **Water.** `createWater` and the `water` field of `createScene` are gone. Await [`createWaters`](../reference/api/water.md) of `zorzajs/water` after `createScene`.
- **Shadows of surface hooks.** A material hook without `fn vertex` casts shadows. Set [`castShadows: false`](../reference/api/shaders-and-hooks.md#portable-shader-hooks) to keep the old picture.
- **Vertex hooks.** `uv` is now the one a surface hook gets, [placed and offset](../reference/api/shaders-and-hooks.md#portable-shader-hooks). Remove a hook's own correction for that.
- **Lit particles.** A `lit` kind takes [lamps and the irradiance grid](../reference/api/particles.md#lit-particles), and a casting sun shadows it. Smoke beside a lamp gets brighter.
- **Occlusion maps.** A [separate occlusion map](../guides/materials.md#separate-occlusion-maps) is drawn, also from old packs, so corners get darker.
- **Packs.** 0.9.0 opens every older pack. Do not ship a pack made with 0.9.0 to a game on 0.8: [it refuses or misreads much of what is new](../guides/migrating-to-0.9.0.md#packs).

## Large levels

- **[Occlusion culling](../reference/api/occlusion.md)** (WebGPU). `createOcclusionCulling(scene)` leaves out statics hidden behind others, tested against the depth of the frame being drawn. It pays where the GPU spends much of a frame on hidden statics. In our [test scenes](measurement-tracks.md#what-the-culling-costs) it took 11% off the GPU time of a dense city and added 11% in a building of small rooms. Compare `engine.stats.gpuMsMean` with and without it.
- **[Size and distance cutoffs](../reference/api/scene-options.md).** Small and far statics stop drawing at limits you set, and `fade: true` dissolves them instead of cutting. In a scene of a thousand static chunks and more, culling walks a hierarchy instead of testing each one.
- **[Scene edits](../guides/world-streaming-and-edits.md).** An edit can add materials that use the scene's hooks, typed textures and view targets, meshes with vertex attributes, and more statics of its glass and volume-faded materials. On WebGPU the work before an edit appears is cut into slices of `budgetMs`, now also inside a chunk. So are the copies for picking, on both backends. An edit that replaces many meshes copies the scene's tables once, not once for each.
- **[Levels that stream in](../guides/world-streaming-and-edits.md#materials-a-level-streams-in).** On WebGL 2 added meshes no longer stall a frame while a buffer grows, and an edit's programs link one after another. [`materialPairs`](../reference/api/scene-options.md#programs-per-material) makes programs only for the meshes and materials you pair.
- **[Packs for many zones](../reference/api/packer.md#shared-libraries).** Several packs share textures through a library. [`zorzajs/fetch-pack`](../reference/api/pack-reader.md) reads and inflates packs in a worker while the game draws.
- **[Levels without cracks](../reference/api/packer.md#a-grid-that-meshes-share).** Separate meshes that meet can share one grid of positions, `--position-step 1/2048` in the packer and `buildAlignedMesh` in code. No line of background shows between two walls then.
- **[Dense meshes](../reference/api/cluster-lod.md).** Cluster meshes load their detail group by group, and `shadowError` lets them cast from a coarser cut.
- **[Views](../guides/views-portals-and-temporal.md).** `CameraView.clip` cuts a view at a plane, so a mirror or a door shows nothing that stands before it. `volumes: false` keeps the mist out of a view. A prepared view can change its mask without losing its history. Without views, [`camera.mask`](../reference/api/camera-and-views.md) hides what you mark and keeps its shadow.

## Light

- **[Probe boxes](../reference/api/probe-boxes.md).** One box of irradiance probes for each room, turned any way, arriving and leaving with the zones of a level. They also light particles.
- **[Reflection probes](../reference/api/reflection-probes.md).** A room reflects itself. You capture a picture for its box, and the engine moves it to fit the walls and blends it across doorways. Replace one alone, for example when a lamp goes out.
- **[Moving shadows between lamps](../reference/api/shadow-slots.md).** `createShadowDirector` chooses which of your lamps cast, by distance, view, brightness and a priority of yours, and fades each change. On a split screen it weighs the lamps for every player.
- **[Many lamps on WebGL 2](../guides/lights-and-shadows.md#clustered-lighting-many-lights).** From 12 lamps on, a pixel walks only the lamps near it, as on WebGPU, and so do volumes and lit particles. Name `maxLights` if you add the lamps while the scene runs. A shadow view with many still casters [draws again only what moves](../guides/lights-and-shadows.md#static-shadow-cache).
- **Shadows at rest.** The shadow of a lamp that no moving object reaches costs next to nothing in a frame, on both backends. With several cameras, a lamp that only some of them see is no longer drawn again in every frame.
- **[Area lights, IES profiles and projected pictures](../reference/api/lights.md)**, from `zorzajs/lights`. `withDecay` gives a lamp another fall-off than the square of the distance, as three.js's `decay` does.
- **[Global illumination on the GPU](../reference/api/gi-gpu.md)** (WebGPU). A path tracer, a lightmap bake with filtering and seam blending, and probe updates in bounded batches.
- **[Captured environments](../guides/captured-environments.md) and [backgrounds](../guides/backgrounds.md).** Reflections can show the scene itself. The sky you see can be an image, a turning panorama or a hook, apart from the environment that lights the scene.
- **[Volumes](../reference/api/volumes-and-atmosphere.md).** Lamps can cast shadows inside a box, and a box takes its own ambient colour and its own choice of lights. You can add a box to a running scene. With [`volumeHook`](../reference/api/volume-hooks.md) a WGSL function gives the medium: flames, veils, moving mist.

## Materials and shaders

- **[Material lobes](../guides/materials.md).** Sheen, anisotropy, iridescence and diffuse roughness from glTF, on both backends.
- **[Surfaces on surfaces](../guides/materials.md#paint-and-stamps-that-lie-on-a-surface).** `depthBias`, `depthTest`, `depthWrite` and the alpha modes `'multiply'` and `'premultiplied'`.
- **[Leaves and hair](../guides/materials.md#softer-cut-edges).** `alphaToCoverage` smooths cut edges under multisampling, and `alphaHash` keeps their density far away.
- **[Decals](../guides/decals.md).** `createDecals` marks whatever lies in a box, across edges and pipes, from a fixed pool while the game runs.
- **[3D and array textures](../reference/api/texels.md)** for hooks and screen passes. One texture can [serve every hook of a scene](../reference/api/shaders-and-hooks.md#textures-every-hook-shares), and so can [a value such as the wind](../reference/api/shaders-and-hooks.md#values-every-hook-shares). A picture can be [compressed into blocks](../guides/assets-and-packs.md) as it loads.
- **[Surface hooks](../reference/api/shaders-and-hooks.md)** can write the ambient and reflected light, keep a reflection of their own where the screen's would replace it, hand two values to the light function and read compact attributes. A blended one [reads the depth of the scene](../reference/api/shaders-and-hooks.md#the-scene-behind-a-blended-surface) behind it, for soft edges at a wall.
- **[Compute passes](../guides/compute.md)** (WebGPU) over buffers, drawn as points or lines, and over 3D textures that material hooks and screen passes sample.
- **[Waters](../reference/api/water.md).** Up to 16 pools in one scene, each at its own height and with its own look. `ripple(x, z)` starts a ring where a drop falls, and a mirror view that you draw shows what the screen does not hold.
- **[Live materials](../guides/materials.md#change-a-material-while-the-game-runs).** Colour, alpha, metallic and roughness change while the scene runs, and the [variants](../reference/api/variants.md) of an imported model switch object by object.

## The picture

- **[Temporal upscaling](../guides/post-processing-and-quality.md#temporal-upscaling-webgpu)** (WebGPU). The scene is drawn below the canvas size and rebuilt from several frames, also while dynamic resolution changes that size. Each canvas view keeps its own history. Reconstructing 1080p from 720p [saved 38% and 47% of GPU time](measurement-tracks.md#gallery-and-rotunda) on two tracks with expensive lighting. It cost 28% more in a simpler scene.
- **[Lists of screen passes](../reference/api/shaders-and-hooks.md#screen-pass-lists).** Passes read each other, the depth, the picture before the volumes and their own last frame, and one can rest while you do not need it. [Antialiasing and motion blur](../reference/api/screen-effects.md) are ready to use.
- **[Ambient occlusion and screen reflections](../reference/api/screen-effects.md#ambientocclusion-and-screenreflections)** (WebGPU). Corners and contacts darken in ambient light alone. Smooth floors reflect what is on screen, and the environment where a ray finds nothing.
- **[First-person layer](../reference/api/first-person.md).** Hands and a weapon take an angle of view of their own and never sink into a wall. The world's lamps light them and shadow them, and [maps of the layer's own](../reference/api/first-person.md#shadows-of-its-own) let a weapon shade the hand. On a split screen each player has a layer of their own.
- **[Exposure and tone curve](../reference/api/tone.md).** Meter by the middle of the picture, and draw your own film curve.
- **[Values by view](../reference/api/camera-and-views.md#values-by-view).** Each player of a split screen has an exposure, a focus distance, screen effects and hook values of their own. The view's object is read every frame.
- **[Video textures](../reference/api/video.md) and [reading pixels back](../reference/api/readback.md)**, on both backends.
- **[Single settings of a tier](../guides/post-processing-and-quality.md#single-settings-of-a-tier).** `createEngine({ knobs })` keeps `low` and changes one value of it.

## Characters, simulation and sound

- **[Route finding](../guides/navigation.md)** over a prepared mesh, with doors, one-way links and areas of different cost. The same calls give the same route on every machine.
- **[Animation](../guides/animation.md).** Directional 2D blends, clips that hold differences, glTF animation pointers, and fewer poses for characters that are small on screen.
- **[Cloth](../guides/cloth.md).** Sheets can change simulation detail with distance, fold over other sheets and drive several skinned meshes. Give a sheer curtain a [partial shadow](../guides/materials.md) that moves with it.
- **[Particles](../guides/particles.md)** take lamps and probes, stand in the shadow of a casting sun, and appear in every camera view. Soft ones fade with `msaa: 1` too, so also beside the upscaler. A kind with `forces: true` gives way to [pushes and swirls](../guides/particles.md#dust-that-gives-way) that the game sets.
- **[Breaking things](../reference/api/physics.md).** `removeColliders(ids)` takes any number of shapes off a body with one update of its mass, and what stays moves on as before. Falling rubble costs less: with 60 pieces of wall breaking up over 4,000 buildings, the mean step takes 1.6 ms instead of 2.6.
- **[Digging](../guides/world-streaming-and-edits.md#digging-marching-cubes-chunks).** `zorzajs/marching-cubes` turns a field into a surface that the game changes.
- **[Sound in rooms](../guides/audio.md#sound-in-rooms).** Up to eight reverbs with a send for each sound, a distance curve, a low-pass, and your answer to what is blocked.
- **[Sound for several players](../guides/audio.md#sound-for-several-players).** `createListeners(audio)` gives a split screen up to four listeners. A sound in the world plays once, as loud as the player nearest to it hears it.

## Tools for building

- **[Editing](../guides/editing.md).** Rectangle selection, outlines and a transform gizmo. [Prefabs](../reference/api/prefabs.md) copy a group, and [snapshots](../guides/saving-scenes.md) save a scene as JSON and open it again.
- **[Developer tools](../reference/api/devtools.md).** A timeline of frames, one frame draw by draw, who holds the GPU memory, a shader inspector and views of overdraw or light counts. The advisor [tries your switches one at a time](../guides/find-what-makes-a-frame-slow.md) and reports what each one saves.
- **[Files](../reference/api/exchange.md).** Export glTF, and read or write [OBJ, PLY and STL](../reference/api/model-files.md). [Text, SVG paths and rounded boxes](../guides/geometry-in-code.md) become meshes. `zorzajs analyze` says where the bytes of an asset go, and `zorzajs fbx` converts static FBX models.
- **[Mistakes named at once](../start/installing.md#error-messages).** While you develop, a misspelt engine, scene or light option, a common three.js material name such as `map` or `opacity`, a scene that was not awaited and a second engine on one canvas each stop with a message that says what to change.
- **[Interfaces](../guides/menus.md).** Menus, layout and localisation in `zorzajs/ui`, and [HTML elements that stand in the scene](../guides/html-in-the-scene.md).
- **[Cameras](../reference/api/controls.md).** Flight, map and arcball controls, and a stereo pair.

## Repairs you may notice

- **Phones with few texture units.** The 3D engine starts on WebGL 2 with fewer than 16. One Android phone with Brave reported 13. A material that needs more [gives up maps in a fixed order](../start/requirements.md#texture-units-on-webgl-2), and one message says so.
- **Temporal antialiasing.** A new object no longer takes the motion of the one whose place it got. A single broken pixel no longer spreads. Still edges flicker less in camera views. On cards that cut a colour off when they store it, the picture no longer ends up a fraction of a level too dark, and motion blur leaves a still pixel exactly as it was.
- **Pointers.** On a canvas that CSS scales, or one with a border, the controls, `zorzajs/input` and the events of objects and sprites find the right place.
- **Animation.** A marker at the very start of a clip is sent, the events of a crossfade are not lost, and a stopped actor stays stopped. A look-at or a spring chain that was off starts afresh when it comes on again. Hands, heads and springs of a mirrored skeleton, such as one with a scale of −1, now turn the right way.
- **Bounced light.** Walls that stand exactly on the bounds of an irradiance grid throw their light back into the room.
- **Far from the origin.** Volumes stay in place when the camera is far from the origin of the world.
- **Levels baked into world coordinates.** On WebGL 2, statics whose meshes lie far from their own origin are left out of the view and the shadow maps like any others. Before, each was drawn in every frame. Panes of glass among them sort by the middle of their mesh.
- **Scene edits.** On WebGPU, an edit that places a mesh with `stretch` a second time no longer draws it from another mesh. An object that takes the place of a removed static no longer shows its baked light. The shadow of a cut-out follows an edit of its texture.
- **Refused objects.** When `scene.add` refuses an object because the material's hook cannot draw its mesh, the scene stays as it was. Before, the frames after it could fail.
- **React's strict mode.** It starts a second engine on the canvas and destroys the first. On WebGPU that no longer stops the second one from drawing.
- **Sound.** A sound with a start time that found no free channel begins at its time, not as soon as a channel is free.
- **Physics.** Boxes and hulls come to rest on uneven triangle ground, and hulls whose origin lies outside them no longer fall through. A joint made between touching bodies ends their contact, and bodies collide again as soon as their joint is gone. A chain of joints that the solver cannot hold may still fly about, but it no longer breaks the world with numbers that are not finite. [Record your replays again](../guides/migrating-to-0.9.0.md#physics-replays).
- **Slow first draw.** The engine tests a new WebGPU device with one small draw. When you ask for `backend: 'webgpu'` it now gives a busy machine ten seconds for it, not two. The automatic choice still moves to WebGL 2 after two.
- **Damaged packs.** What a pack can make its reader do is bounded by its size, so a broken or hostile file ends in an error.

## Size

With all of the above, a 3D page that uses none of it downloads less than before, and a 2D page as much. These are the scripts a page needs up to its first frame, built with Vite and compressed with Brotli:

| Page | 0.8.2 | 0.9.0 |
| --- | --- | --- |
| A 3D scene on WebGPU | 132.1 kB | 127.8 kB |
| A 3D scene on WebGL 2 | 116.0 kB | 113.1 kB |
| 2D sprites on WebGPU | 21.2 kB | 21.2 kB |
| 2D sprites on WebGL 2 | 19.9 kB | 19.9 kB |

## Known limits

- **Devices.** The checks of this release ran on one NVIDIA card under Linux. Single pages, ASTC compression among them, also ran on an Apple M5 in Chrome. Phones and Safari are untested.
- **[Cloth](benchmarks-and-quality.md#moving-curtain).** The solver can miss contact when folds move quickly. Test your fastest motion before relying on separation.
- **WebGPU only.** Occlusion culling, temporal upscaling, ambient occlusion, screen reflections, compute passes and the GPU bake have no WebGL 2 version. A compute pass can bring a CPU function for it.
- **New and experimental.** Volume hooks and the new options of volumes, GPU global illumination, height maps, surfaces on surfaces, `alphaToCoverage` and `alphaHash`, waters, the first-person layer, wireframes, route finding, marching cubes, HTML in the scene, `fetchPack`, model files, `zorzajs analyze` and `zorzajs fbx`. Their names, defaults and pictures may change in a later minor release.
- **Shadows of cut-outs** follow the alpha of `colorTexture`. An alpha from a surface hook or from vertex colours cuts the picture [and not the shadow](../guides/lights-and-shadows.md#shadows).
- **Waters** are flat: they draw no waterfall and no displaced wave.
