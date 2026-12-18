# Render benchmark suite

Compares Zorza.js against three.js, Babylon.js, and PlayCanvas on identical scenes driven by one harness (`bench/harness/`).

## Engines

The default run includes 10 rows: `null` (empty-loop floor), `zorza`, `zorza-webgl2`, `three-webgpu`, `three-webgl`, `babylon-webgpu`, `babylon-webgpu:snapshot=fast`, `babylon-webgl`, `playcanvas-webgpu`, and `playcanvas-webgl`.

`zorza-webgl2` is the Zorza bundle with the page parameter `backend=webgl2`, so `createEngine` starts forced WebGL 2 (plan-0.6.0 milestone 11; `tools/bench/engines.ts`). Every Zorza row records what it ran in its adapter info (`infoAtStart` in the raw results): `backend` (`engine.backend`), `skippedBackends`, `settings` (the effective quality knobs, the internal render size and scale, and the post settings), `msaa`, `colorFormat` and `engineReports`, the messages the engine gave while it ran, such as a post setting its backend leaves out. A scene the backend cannot draw fails that row at load with the engine's reason. The performance gate counts `zorza-webgl2` as Zorza, not as a competitor, so it adds no cell to the WebGPU comparison. A WebGL row, `zorza-webgl2` included, keeps `CHROME_FLAGS` as long as they make a WebGL 2 context; only when one probe launch with them makes none does it swap `--use-angle=vulkan` for `--use-angle=gl` (`tools/bench/webgl-angle.ts`; the runner prints the renderer either way). Every launch is its own browser, so WebGPU rows keep the given flags in the same run.

Cold-load scenes use the engine rows without a parameter suffix. A named `--zorza-tree` checkout also accepts `:backend=webgl2` or `:backend=webgpu` on its own. Frame variants such as `:snapshot=fast` stay out of cold loads. `three-webgl` uses a world-space light grid and float data textures for all 500 moving point lights in `lights500`. It throws on `particles100k` (`Sprite.count` is WebGPU-only). `playcanvas` throws on `particles100k` because its particle adapter isn't wired.

## Scenes

The shared scene definitions and generated GLBs give each adapter the same geometry, transforms, colors, and lights. Motion is a pure function of the frame index (at 60 simulated frames per second), except in `particles100k`.

| Scene | Content | Per-frame work |
| --- | --- | --- |
| `static10k` | 10,000 distinct meshes (~2.6 M triangles) on a 400 m field, 7 materials (3 textured), 4 point lights | Camera flies a fixed path 5–9 m above ground |
| `static10k:fog=1` | The same field in exp² fog, density 0.008/m and linear RGB (0.25, 0.30, 0.38) | Identical flight with fog evaluated on the visible surfaces |
| `static10k:merge=0` | Same as `static10k`, with spatial static merging off in every engine | Draw-call stress test on the same camera path |
| `instances100k` | 100,000 instances of 4 small meshes, 6 tints, ground plane, 4 point lights | Every instance position and rotation rewritten |
| `skinned200` | 200 characters sharing one 5,056-triangle mesh (40-joint spine, 4 weights/vertex), ground, 4 lights | Every joint local rotation rewritten |
| `skinned200:fk=1` *(opt-in)* | Same characters, poses and camera with Zorza's original forward-kinematics palette writer | Control for Zorza's animation-world overhead |
| `animblend` *(opt-in)* | 300 characters with 60 joints and three sampled clips | Two clips crossfade under a masked upper-body layer. Graph work goes in scene update, and each renderer's own joint palette work goes in engine time |
| `lights500` | 100 m ground, 400 boxes and spheres, 500 point lights (5–8 m range) | Every light orbits its own circle |
| `materials` | 4,000 static boxes and 256 dynamic boxes, with a different 1024² texture on each of 256 materials | Every dynamic box switches to the next material on every frame |
| `blend` | 5,000 amber and blue alpha-blended panes with 2,000 interleaved foliage cards cut out by a shared RGBA texture | The camera moves sideways across the overlapping layers |
| `physics-render` | Live `pile1000`, with 1,000 half-metre crates, a floor and four walls | The shared solver steps at 60 Hz and writes transforms in `update`. Each renderer syncs and submits its own instances. |
| `anchors` | 500 boxes, each with a numbered HTML label above it | Orbit the grid, project the labels, and update their CSS positions and visibility |
| `churn` | 50,000 live crates in 25 cohorts | Despawn and respawn 2,000 instances each frame, then orbit and draw the updated population |
| `load` | 8 sculptures (~62k verts / 122k tris each), 4 PBR materials × 3 PNGs at 2048²: one 53 MiB GLB (competitors) vs. four 9–9.5 MiB `.bin` packs = 37.6 MiB (Zorza) | Cold navigation start to first completed GPU frame |
| `load:ktx2` | Same geometry, materials and placement. Competitors load one GLB with mipmapped UASTC textures. Zorza uses the same four packs as in `load` | Cold navigation, including the competitors' Basis transcode |
| `shadows` *(opt-in)* | 2,000 casters on a receiving floor, a sun and two spots | Four directional cascades over 120 m plus two spot shadow maps, all at 1024² on the high tier |
| `stream` *(opt-in)* | The same road geometry split into 16 GLBs and Zorza packs, with each asset carrying its nearby road sections | The camera flies continuously. A tile request starts four frames before the next section. The previous section can keep drawing while the next loads |
| `ambient` *(opt-in)* | The static flight lit by a diffuse sky/ground hemisphere and a shared HDR panorama, with punctual lights off | `ambient:hemi=0` keeps the panorama and `ambient:ibl=0` keeps the hemisphere |
| `glass` *(opt-in)* | Tiled room with 64 transmissive objects, plus single-sphere and opaque controls | Lateral camera move drives the glass capture and shading paths |
| `sway` *(opt-in)* | 35,781 alpha-masked foliage cards (two crossed, double-faced quads each, 1.15 M triangles) on a 120 m field under the shadow scene's sun and four cascades, none within 4 m of the camera's route | Each card sways in its own space by a closed-form function of its phase, amplitude and the frame index, in each engine's vertex shader, and the sun's shadows follow. `sway:hook=0` keeps the cards still; `sway:shadows=0` turns the shadow maps off. Engines: `zorza`, `three-webgpu`, `babylon-webgpu` |
| `particles100k` *(opt-in)* | 4 fountains × 25,000 live additive particles (100,000 total, 1.6–2.4 s life, gravity, cone spread 0.35 rad, size 0.14 to 0.05 m, orange to violet) | Each engine advances its own particle clock by 1/60 s per frame (steady state after 2.4 s) |
| `particles` *(opt-in)* | 20 plumes × 5,000 live particles, plus a separate soft-alpha emitter against a wall | Every adapter evaluates the same closed-form ballistic motion in the vertex shader at the requested frame |
| `viewer-materials` *(opt-in, Zorza rows only)* | examples/viewer's `materials` scene: a roughness × metallic sphere grid, normal-mapped props, mask, blend, emissive, a skinned capsule, spot and point lights in four layers and a baked lightmap | The viewer's own update and shot camera. plan-0.6.0's playability check runs it uncapped at 1920×1080, DPR 1, tier low (`zorza:tier=low`, `zorza-webgl2:tier=low`) |
| `post` *(opt-in)* | The static10k field, eight emissive probes, and a step edge on each of three depth planes | The camera translates sideways while bloom and depth of field run at the output resolution |

### Streaming a camera route

```sh
node tools/bench.ts --suite render --scenes stream --engines zorza,three-webgpu,babylon-webgpu,playcanvas-webgpu --out stream
node tools/bench.ts --look-parity --scenes stream --out stream-check
```

The measured flight photographs frame 16, before the next load starts. Every 24 frames the camera enters the next section. Each loader stages a replacement while the active section renders. The assets share overlapping road geometry at consistent world positions. One section draws at a time and the loaded sections stay available to replay the same frame at the end. The `null` floor uses the camera schedule without loading files. Babylon.js snapshot mode records each active tile again after its first render and pauses replay while assets stage.

Raw `streaming` records list response bytes and timestamps, preparation milestones, the intended handover frame and the first submitted frame for each tile. A missed intermediate section has no first frame. The report records which sections were ready and drawn when the timing windows ended. Chrome then waits for the remaining assets and verifies the last view and the initial view. A window that did not draw every section fails the timing cleanliness check. Zorza's stream parses and decodes sections while bytes arrive, so its completion time includes overlapping work. The GPU column measures the frames in its own sampling window. Many tiles arrive in the earlier CPU window, and the per-tile milestones and interval distribution cover that part of the flight. Look parity waits for each photographed section and compares exact camera poses at frames 60, 180 and 420.

## How timing works

The [harness](harness/main.ts) times three blocks per frame. `scene.update(frame, arrays)` writes the common scene data. `adapter.sync(frame, camera)` converts it to the engine's inputs. `adapter.render()` updates the engine and submits GPU work. **Engine CPU per frame is `sync + render`.**

For `instances100k`, the shared update writes eight floats per instance for translation, uniform scale and rotation (TRS). That layout matches Zorza's transform array, so it only marks the changed range in `sync`. The three.js, Babylon.js and PlayCanvas adapters expand TRS to 16-float matrices in `sync`. The comparison measures the cost of starting from TRS. An application that already has matrices or writes each engine's native layout directly would need a separate measurement. The [report](../tools/bench/report.ts) lists capped update, sync and render times separately.

Each engine, scene, and repetition runs two separate Chrome launches (window sizes shown as full / `--quick`):

1. **Capped** (60 Hz vsync, 1st resolution only unless `--all-modes-every-res`): calibrates the machine, advances to frame 180 for a screenshot, runs a CPU window (`480` / `300` frames for CPU split, frame-interval percentiles, and dropped frames > 25 ms), a GPU window (`240` / `150` frames), and a 900-frame heap trace (unless `--no-heap`), then re-checks frame 180 and re-calibrates.
2. **Uncapped** (`--disable-gpu-vsync --disable-frame-rate-limit`, every resolution): calibrates, screenshots frame 180, runs a throughput window (`480` / `300` frames measuring FPS and `msPerFrame` from rAF timestamps) and a GPU window (`240` / `150` frames at full GPU clocks), then re-checks frame 180 and re-calibrates.

### GPU, heap, and load measurements

For WebGPU engines, `harness/gpu-timer.ts` enables `timestamp-query` with Chrome's `--enable-webgpu-developer-features`. The GPU window stamps render and compute passes. A batch readback resolves the query pages after the last measured frame, which avoids the per-frame readbacks that saturated fast uncapped runs.

The report gives **GPU busy** as the union of each frame's pass intervals. **GPU span** includes gaps from the first pass start to the last pass end. `passSum` adds each pass's duration. A complete frame contributes to all three distributions. Raw records give the sample count, `skippedReasons` for untracked passes or unavailable timestamp pairs, and `passFrame` with a representative complete frame's relative pass times, color and depth/stencil attachments, resolve targets, and load/store operations. Attachment views with unobserved backing textures carry a `null` texture field. The WebGL rows show GPU timings as `n/a`.

The CPU window records synchronous time spent in WebGPU `getCurrentTexture` and `queue.submit`, including the number of calls. The uncapped report includes engine CPU time before and after subtracting these two durations per frame. The GPU and heap windows run without these timers.

### WebGPU resource census

`--census` collects memory and command counts on a fresh page after the timed windows. Calibration and release reports also collect it for capped launches. The page advances the same scene to frame 180 and takes a snapshot after the adapter flushes and Chrome collects garbage. The raw record supplies `census.gpuBytes` to the performance gate.

The memory figure estimates logical storage from buffer sizes and texture formats, dimensions, samples and mip levels. The tracker follows live texture views, bind groups and render bundles and removes explicitly destroyed resources. Swapchain images are outside the census. Driver layout and hidden allocations can affect actual VRAM, particularly for depth and stencil. An unrecognized texture format leaves the combined byte count unavailable. [WebGPU texture formats](https://www.w3.org/TR/webgpu/#texture-formats)

The frame counters include render and compute passes, direct draws, executed bundles and their recorded draws. Upload counts cover queue buffer and texture writes, external-image copies, and exposed ranges of write-mapped buffers. The texture total includes padding between copied rows or images. The raw record separates the upload sources and keeps a total accumulated since page load.

The heap window forces a GC (`used0`), traces 900 frames through CDP (`v8`, `devtools.timeline`), reads `used1`, then forces another GC (`used2`). Allocated bytes per frame equal `((used1 - used0) + reclaimedByTracedGCs) / 900`, and retained growth equals `(used2 + backing2) - (used0 + backing0)`.

Both cold scenes hand the asset URL to the adapter before device creation and time from navigation start until the first frame finishes on the GPU (`queue.onSubmittedWorkDone()` or WebGL `readPixels`). The driver polls `Runtime.getHeapUsage` every 20 ms for peak JS heap. A full run starts nine fresh Chrome profiles per row. Use `--quick` or `--load-reps` for functional checks. Any uncapped `msPerFrame` below `2 × null` is flagged as near-floor.

Cold load compares complete delivery paths. Zorza streams four prebuilt packs and can decode them during device creation. The other engines fetch a single GLB and parse it at runtime. The times include differences in bytes transferred, request count, decoding and GPU preparation. Offline packing and KTX2 encoding take place before the clock starts. These results cannot isolate parser speed for a common file.

For a WebGL 2 cold-load check against a second checkout, set `REF071` to its root. Use `--webgl-profile h3` on the [configured Linux host](#cross-engine-comparison-on-a-shared-linux-host). For WebGPU, select `--engines zorza,v071`. Each checkout packs the same input with its own packer. Both of its backend rows share these files. The raw report keeps the full row name, tree, source hash and pack URLs. A single repetition checks the setup.

```sh
node tools/bench.ts --suite render --zorza-tree "v071=$REF071" \
  --engines zorza-webgl2,v071:backend=webgl2 --webgl-profile hardware \
  --scenes load --res 1920x1080 --load-reps 1 --out cold-gl-check
```

```sh
sh bench/fetch-vendors.sh
KTX=/path/to/ktx node tools/bench.ts --suite render --scenes load,load:ktx2 --out cold-load
KTX=/path/to/ktx node tools/bench.ts --scenes load:ktx2 --look-parity --out cold-load-ktx2-look
```

The KTX2 variant uses KTX-Software 4.4.2 to encode the generated material maps once. Set `KTX` when `ktx` lives outside PATH. The generated GLB contains only KTX2 images and records `KHR_texture_basisu` as required. Base color is sRGB and normal and ORM are linear. The decoders come from the pinned benchmark vendor packages and are served from the same origin as the GLB. [KTX-Software 4.4.2](https://github.com/KhronosGroup/KTX-Software/releases/tag/v4.4.2), [KHR_texture_basisu](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_texture_basisu)

## Render proof and health checks

A crashed GPU process can leave a page spinning at empty-loop speed without drawing anything. To catch that, every launch does three checks:

1. Frame 180 before the timing windows must have at least 2% lit pixels (luma > 12/255, `null` exempt) and match the first valid launch's 64×36 luminance thumbnail for that cell (`correlation >= 0.98`, `MAD <= 3/255`).
2. After every window, `harness/health.ts` verifies zero WebGPU device losses, zero WebGL context losses, and zero console or page errors.
3. After the last window, `__bench.renderAt(180)` renders frame 180 twice across an animation frame (some engines like three.js WebGPU skinning apply state once per rAF) and confirms it still matches the opening screenshot.

Failed launches retry up to `--retries` (default 2) after cleaning up stray processes; repeating the same non-crash error twice stops retries immediately.

## Equalised settings and known differences

Every engine runs at `1920×1080` and `2560×1664` (DPR 1), 4× MSAA, Khronos PBR Neutral tone mapping, sRGB output, trilinear filtering with anisotropy 8, shadows and bloom off, environment and ambient off by default (`envIntensity: 0`), glTF point-light falloff `I / d² · (1 - (d/r)⁴)²`, and Lambert diffuse.

The adapters differ in these details:

- Zorza (`rg11b10ufloat`) and `three-webgpu` (half-float) render into an HDR MSAA target and tone-map in a separate output pass, while `three-webgl`, Babylon, and PlayCanvas tone-map inline into the canvas.
- PlayCanvas uses the common inverse-square range window, normalized Lambert and correlated GGX visibility through the device's GLSL and WGSL chunks. The `:punctual=stock` variant preserves the old adapter for diagnosis. [PlayCanvas ShaderChunks API](https://api.playcanvas.com/engine/classes/ShaderChunks.html)
- In timed runs, Zorza clears to `(0.012, 0.010, 0.009)`. Look parity sets the clear color to black in all rows.
- Zorza rows draw without its 8-bit dither (`engine.post.dither = 0`), because three.js, Babylon.js and PlayCanvas don't dither by default. The S6 post rows already did. This holds in look parity too. The `zorza:dither=1` row keeps Zorza's default ±1 LSB triangular dither, and the adapter's notes say which one ran. On h3 the default dither costs 0.370–0.391 ms against 0.274–0.278 ms without it on `sway:shadows=0`, when the frame draws straight into the canvas. The cost comes from the per-pixel variation of the colours written into the 4× MSAA target under the grass's overdraw, not from the noise arithmetic: the same shader with the dither amount at 0 runs as fast as no dither code. On static10k and post the difference is within noise. With the HDR scene colour, where the dither runs once per pixel in the output pass, it costs nothing measurable.
- Where the MSAA resolve averages colours, the order of tone mapping and resolve differs. `zorza-webgl2` resolves the scene radiance and tone-maps the average, as three.js's WebGPU renderer does with its half-float target. Zorza on WebGPU with `directOutput` on (off by default in 0.6.0) draws straight into the canvas when no effect needs the HDR scene colour, tone-mapping each sample before the resolve, like Babylon.js; its default HDR path resolves first, like `zorza-webgl2`. Antialiased silhouettes therefore differ while surface interiors agree. On S1 at frame 180 (h3), silhouette pixels against three.js measure −0.03 levels for `zorza-webgl2`, −2.70 for Zorza on WebGPU and −2.43 for Babylon.js. So the reference judge reports `zorza-webgl2` S1 frames 180 and 420 as `differs`, by 0.08 and 0.07 above the references' spread outside the mask edges. Over the whole frame `zorza-webgl2` is closer to Babylon.js than three.js is (4.600 against 4.653). The release gate compares WebGL 2 with WebGPU at matched settings, and there the shadows scene passes (0.90 mean, 2.60 local). Drawing straight into the canvas on WebGL 2, planned for 0.7.0, would tone-map per sample there too. [Diagnosis](results/060-gl-silhouette-resolve.md)
- WebGL 2 renders offscreen targets with y up, so its MSAA sample pattern is mirrored vertically against WebGPU's. With 4× MSAA about 22,000 silhouette pixels of a 1080p frame differ by more than 8 levels between the backends' HDR paths, with a balanced sign. With MSAA off the count is 0.
- In the opt-in `particles100k`, Zorza schedules spawns on the CPU and evaluates motion in the vertex shader with 120k ring slots and approximately 27 KB of uploads per frame. The three.js adapter schedules spawns, evaluates ballistic positions and compacts particles on the CPU, then uploads two instanced `vec4` streams to `SpriteNodeMaterial`. At 100,000 live particles that is 3.2 MB per frame. The three.js compute example demonstrates another implementation on `WebGPURenderer`, so this row measures the CPU implementation in the adapter. Independent GPU simulation would require matching the scene’s emitter schedule, lifetime, motion and blending. Babylon.js uses `GPUParticleSystem` with 120k slots, WebGPU compute or WebGL 2 transform feedback, and per-particle 8-bit tone-mapped addition. A WebGPU diagnostic with the scene warmed up recorded zero compute dispatches over two three.js frames and eight over two Babylon.js frames. It recorded 100,075 live three.js particles and a 3,202,400-byte upload for one frame. [three.js compute particles example](https://threejs.org/examples/webgpu_compute_particles.html) · [Babylon.js GPU particles](https://doc.babylonjs.com/features/featuresDeepDive/particles/particle_system/gpu_particles)
- The [cross-engine release comparison](../tools/bench/cross-engine.ts) uses [S5 `particles`](#shared-closed-form-particles). All four engines evaluate the same motion in the vertex shader. The CPU timings for `particles100k` describe a different workload and cannot establish the performance of three.js GPU simulation.

## How each adapter is set up

After `sh bench/fetch-vendors.sh`, run `node --test test/bench/adapter-types.test.ts` to check the pinned PlayCanvas and Babylon.js versions and compile their WebGPU and WebGL 2 adapters against the installed declarations. For the compiler alone, run `npx --no-install tsc -p tsconfig.adapters.json`. These checks require no browser. Shader hooks and private engine fields still need a runtime check on each backend after a version change.

The table lists the default paths. Each row's `infoAtStart` records its settings and adapter notes.

| Engine | Setup |
| --- | --- |
| [Zorza](adapters/zorza.ts) | Defaults to `tier: 'high'` and `lightCulling: 'auto'`. Statics merge per 16 m chunk and material into bundles. `instances100k` writes `scene.transforms` and calls `markMoved`. `skinned200` sends local rotations to the animation world in `sync`. `particles100k` uses `SceneOptions.particles`. |
| three.js (`adapters/three-common.ts`) | Merged static chunks (`matrixAutoUpdate = false`), frustum culling on; `InstancedMesh` with `DynamicDrawUsage` and inline matrix compose (`frustumCulled = false`); `SkinnedMesh` + `Skeleton`; WebGPU `ClusteredLighting` (32 px tiles × 24 slices); WebGPU instanced `SpriteNodeMaterial` for particles |
| Babylon.js (`adapters/babylon-common.ts`) | Right-handed CCW, `skipPointerMovePicking`, `blockMaterialDirtyMechanism`, frozen materials; frozen merged statics; thin instances (`thinInstanceBufferUpdated('matrix')`); `ClusteredLightContainer`; `:snapshot=fast` uses `SnapshotRenderingHelper` FAST mode; `GPUParticleSystem` for particles |
| PlayCanvas (`adapters/playcanvas-common.ts`) | Engine-only `AppBase` driven by harness; merged 16 m static chunks; hardware instancing per mesh (4 draws) with a per-instance colour in a custom instancing `VertexFormat` (`playcanvas-instances.ts`), matrices uploaded every frame with a ranged `VertexBuffer.unlock` and the colour once; `:instances=grouped` keeps the earlier one draw per mesh and colour (24 draws); `SkinInstance` over shared `Mesh`/`Skin`; clustered lighting (`lighting.maxLights = 501`, 24×4×24 cells) |

The Zorza adapter uses internal helpers for vertex encoding, WebGPU device access during flush and shared optics, and light cluster diagnostics. An explicit `opaqueColor` or `post:optics=shared` temporarily replaces the selected [tier record](../src/render/quality.ts). [Engine creation](../src/engine.ts) reads the record before its first await, and the adapter restores the original in `finally`. Shared optics also uses the [internal output callback](../src/render/backend.ts). In raw results, `settings.knobs.msaa` is the requested sample count and `msaa` is the count the backend used. For [S5](adapters/zorza-s5.ts), the adapter sets the internal particle clock and reads emitter counts to reproduce the same frame on replay.

The release runner includes both Babylon.js WebGPU rows. The FAST row records all eligible meshes at the initial camera pose, so moving the camera can reveal geometry after recording.

`three-webgpu:batch=1` uses one `BatchedMesh` per material. With merged statics it batches the same 16 m chunks. With `merge=0` it batches each static placement with shared geometry where possible. Record this as its own timing row to measure the cost and benefit. [three.js BatchedMesh documentation](https://threejs.org/docs/pages/BatchedMesh.html)

On `instances100k`, PlayCanvas draws once per mesh, as three.js does with `InstancedMesh.instanceColor` and Babylon.js with a thin-instance `color` buffer. `MeshInstance.setInstancing` binds one instancing vertex buffer per draw, so the colour goes into that buffer. Its `VertexFormat` is built with a vertex count, which PlayCanvas lays out as one block per element: the four matrix columns on the default instancing format's semantics (`ATTR11`, `ATTR12`, `ATTR14`, `ATTR15`, which the stock `transformInstancingVS` chunk reads), then a linear RGBA colour on `ATTR10`. Each frame rewrites the column blocks and uploads them with `VertexBuffer.unlock(0, 64 × count)`, 6.4 MB in all: the same bytes as the grouped path, three.js and Babylon.js, which also keep the colour in a static buffer. The two instanced materials carry their own GLSL and WGSL chunks (`Material.getShaderChunks`, as PlayCanvas's `instancing-custom` example does). The `litUser*` chunks pass the colour to the fragment stage, and `diffusePS` multiplies the stock albedo by it, where the grouped path's per-material colour enters too. That makes 4 instanced draws. `playcanvas-webgpu:instances=grouped` and `playcanvas-webgl:instances=grouped` keep the earlier path for A/B timing and image checks: the default instancing format and one draw per mesh and palette colour (24 draws). [PlayCanvas MeshInstance instancing](https://api.playcanvas.com/engine/classes/MeshInstance.html) · [instancing-custom example](https://playcanvas.github.io/#graphics/instancing-custom)

### Post benchmark (S6)

`--scenes post` renders the static10k field from a laterally moving camera. Eight emissive marks sit at the 12 m focus distance. Three depth-of-field test edges sit at 6 m, 12 m and 24 m. The switches `bloom=0` and `dof=0` reuse the same geometry, camera and lighting. Zorza uses its high or ultra tier for depth of field.

The adapters use Zorza's post chain, three.js `RenderPipeline` or `EffectComposer`, Babylon.js's HDR `DefaultRenderingPipeline`, and PlayCanvas's `CameraFrame`. The bloom and depth-of-field kernels, depth passes, and physical camera parameters differ across engines. The image controls measure the resulting blur and added luma.

```sh
node tools/bench.ts --scenes post --look-parity --look-engine zorza,playcanvas-webgpu --res 1920x1080 --out s6-calibrated
```

The JSON report keeps every variant's frame paths and individual effect measurements. The visual gate first checks the effects-off control against both references, then checks positive display-luma gain for bloom over the frame (5%) and four rings around each emitter (10%). For depth of field it checks full image tolerance on the focus-plane crop and 10–90% step-edge widths within one pixel on both defocused planes. The combined frame also has to differ from both single-effect controls.

The first run on Apple M5 captured all 48 WebGPU images at 1920×1080 in Chrome 158.0.8127.36. Zorza's effects-off control agreed with both references at frames 60, 180 and 420. The reference bloom gains were within 0.48% over the full frame. Some outer rings had visible gain in three.js and zero in Babylon.js. The report marks these relative differences as unbounded (`null` in JSON). The reference near-step widths were 15.57–15.89 px in three.js and 8.59–8.78 px in Babylon.js. The far-step widths were 15.77–15.87 px and 4.87–4.93 px, respectively. PlayCanvas agreed on sampled emitter and step colors. The effects-off control reached a tile error of 57.16 near the bottom of the field, against an 18.46 limit.

The calibration sets the same HDR scene weight in the four adapters during bloom. It narrows the three.js and PlayCanvas mip contribution and widens the Babylon.js Gaussian. The three.js samples follow a signed reciprocal-depth circle of confusion. The Babylon.js effect uses a wider aperture, while PlayCanvas places the 12 m probe inside its native focus interval. All PlayCanvas variants also use a unit Schlick grazing reflectance for S6.

The calibrated run at 1920×1080 captured all 48 images in the same Chrome version. Both effects-off controls passed all three frames. The worst PlayCanvas tile fell from 57.16 to 15.20. The native effects still disagree beyond the 1 px depth tolerance and 5% overall / 10% per-ring bloom limits. The table shows frame 180. The bloom columns use positive display-luma gain, averaged over the frame or over the eight probes for each ring.

| WebGPU adapter | Near / far width before (px) | Near / far width after (px) | Frame bloom gain after | Ring gains after |
|---|---:|---:|---:|---:|
| Zorza | 15.25 / 8.30 | 15.25 / 8.30 | 0.858 | 12.08 / 3.79 / 1.62 / 1.04 |
| three.js | 15.78 / 15.87 | 15.78 / 9.78 | 1.259 | 13.21 / 5.53 / 2.59 / 1.44 |
| Babylon.js | 8.75 / 4.87 | 18.80 / 8.30 | 2.179 | 32.99 / 24.23 / 14.66 / 6.79 |
| PlayCanvas | 12.88 / 35.67 | 17.64 / 7.59 | 0.998 | 13.73 / 5.85 / 2.77 / 1.43 |

S6 remains opt-in for timing. The calibrated records preserve all three verdicts and the control image paths for each candidate. [Zorza.js report](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/s6-calibrated-zorza-look-parity.json) · [PlayCanvas report](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/s6-calibrated-playcanvas-webgpu-look-parity.json)

The `post:optics=shared` WebGPU variant gives all four engines the same optical operator. Each still rasterizes and lights its own scene and supplies its own single-sample HDR color and depth. The operator averages 4×4 HDR blocks, applies a normalized separable Gaussian with an 18 px sigma at 1080p and upsamples it for bloom. Depth of field samples a fixed disk with a signed reciprocal-depth circle of confusion around the 12 m focus plane. The combined pass gathers depth of field from the HDR scene and blends in bloom from that same original scene before the shared Neutral display transform. The native measurements above used each engine's own filters and 4× MSAA.

The Zorza adapter selects the alternate output callback only for `post:optics=shared`. It passes that callback to engine creation through a one-use internal handoff keyed by its options object. The callback composes the common effects from Zorza's own resolved color and depth. Plain `post` sets the usual `engine.post` controls and follows the same `executePost` and `executeOutputPass` path as a game using `createEngine`. The native results measure production filter behavior. The shared results compare a common operator applied to each renderer's own inputs. An older checkout supplied with `--zorza-tree` can still build for bundle and native comparisons. Selecting shared optics requires a checkout with the renderer handoff. [Engine handoff](../src/render/renderer.ts) · [Benchmark adapter](adapters/zorza.ts)

Shared optics releases its textures and the adapter's color and depth targets before a replacement build and when the page closes. For the combined effect, the browser benchmark counts four compute passes (downsample, horizontal, vertical and compose) and one presentation pass on the adapter's device. The WebGPU timer and resource census capture these through the same encoder and texture calls as the scene. The native Zorza output-pass timestamp identifies the production output path. [WebGPU timer](harness/gpu-timer.ts) · [Resource census](harness/census.ts)

```sh
node tools/bench.ts --scenes post:optics=shared --look-parity --look-engine zorza,playcanvas-webgpu --res 1920x1080 --out s6-shared
```

The [native optical profiles](results/050-s6-native-optics.md) contain per-emitter annuli and edge widths. The 2 px emitter control and the GPU/CPU reference check are diagnostic.

On Apple M5 and Chrome 158.0.8127.36, the shared variant captured all 48 images at 1920×1080 with no capture errors. All six candidate comparisons passed across frames 60, 180 and 420. The largest measured bloom deviations were 2.44% over the frame and 6.38% in an annulus. Defocused step widths ranged from 15.57 to 15.69 px at 6 m and from 7.62 to 7.64 px at 24 m. The GPU agreed with the linear CPU reference to within one half-float step at peak radiance for bloom alone, depth of field alone, and both together. [Zorza.js report](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/s6-shared-zorza-look-parity.json) · [PlayCanvas report](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/s6-shared-playcanvas-webgpu-look-parity.json)

The 1080p repeat on `dev` at `38c0ee0` includes shared-optics teardown and S5 sampled-depth support. It reproduced all 48 captures with zero capture errors and passed all six comparisons. Zorza.js and PlayCanvas each passed frames 60, 180 and 420 against three.js and Babylon.js WebGPU. [Integrated Zorza.js results](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/release-050-s6-integrated-zorza-look-parity.json) · [Integrated PlayCanvas results](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/release-050-s6-integrated-playcanvas-webgpu-look-parity.json)

The 960×540 diagnostic requested five GPU timer samples on each adapter. Zorza.js, three.js and PlayCanvas recorded all five, and Babylon.js recorded four. The timer identified four compute passes and one presentation pass for shared optics on all four adapters, and each resource census counted four compute passes per frame. GPU health reported zero errors before teardown, and each texture census reached zero live textures and zero texture bytes after `pagehide`. The native Zorza.js diagnostic at 4× MSAA recorded all five samples and 17 render passes per frame, including production bloom, depth of field and output. [GPU timer and resource census](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/release-050-s6-integrated-gpu.json)

### Screen distortion (S6 `distort=1`)

`post:bloom=0&dof=0&distort=1` measures RFC 20's screen hook against each engine's own full-screen post effect. It keeps the S6 field, camera and lighting with bloom and depth of field off, and `post:bloom=0&dof=0` is its control. The pixel at canvas uv (x, y), origin top left, shows the scene at x + 0.006 · y · sin(60 · y + phase), the phase set from the frame index every frame (`bench/shared/post-scene.ts`). Zorza uses a screen hook's `distort` stage, which runs inside its output pass, with the phase a hook parameter set by `scene.screen.params.phase` (`adapters/zorza.ts`). three.js uses a `RenderPipeline` whose output node samples a 4× MSAA scene pass at the shifted uv (`three-webgpu.ts`). Babylon.js uses one `PostProcess` on the camera with a 4× MSAA input, reading the scene its materials tone-mapped (`babylon-common.ts`). The variant runs on the WebGPU adapters only.

```sh
node tools/bench.ts --scenes 'post:bloom=0&dof=0&distort=1' --look-parity --res 1920x1080 --out s6-distort
```

Status (Apple M5, Chrome 158.0.8127.36, other GPU work running, so no timing is published). Look parity at 1920×1080 passes at frames 60, 180 and 420, as the control does:

| Variant | Frame | Zorza ↔ three.js | Zorza ↔ Babylon.js | References |
|---|---:|---:|---:|---:|
| control | 60 / 180 / 420 | 1.48 / 13.14, 1.49 / 13.33, 1.49 / 12.08 | 3.07 / 8.00, 3.08 / 8.00, 3.06 / 8.00 | 3.45 / 12.17, 3.46 / 12.10, 3.45 / 13.17 |
| distort | 60 / 180 / 420 | 1.47 / 12.89, 1.47 / 13.07, 1.48 / 13.01 | 3.24 / 8.42, 3.25 / 8.27, 3.24 / 8.60 | 3.62 / 15.90, 3.63 / 15.05, 3.63 / 13.16 |

The judge sees the distortion: each engine's distorted frame differs from its own control by a mean of 16.0–17.1 and a local 47.6–59.0, against limits of 6.17 and 18.46. Zorza's control fails against the distorted references. The same control distorted on the CPU passes against them (three.js 1.66–1.67 / 13.07–13.12, Babylon.js 3.12–3.13 / 8.00–8.17), so the three engines draw the same function. Mirrored in y, it fails (mean 11.6–19.5): an engine that read uv with its origin at the bottom would not pass.

The resource census at frame 180 (`--census`) counts render passes per frame, control → distort: Zorza 2 → 2, three.js 2 → 2, Babylon.js 1 → 3. Zorza's hook runs in its output pass and three.js samples the scene pass in its own output pass, so neither adds a pass; Babylon.js's post process adds its input target's pass and its own. Zorza uploads 16 more bytes a frame, the hook's parameter block.

Timing on the quiet Linux host above, at `f442aea` (`--strict`, 3 repetitions, all launches clean), 1920×1080 uncapped, median (range), ms:

| Variant | Zorza GPU | three.js GPU | Babylon.js GPU | Zorza CPU | three.js CPU | Babylon.js CPU |
|---|---|---|---|---|---|---|
| control | 0.50 (0.47–0.50) | 0.41 (0.41–0.41) | 0.30 (0.30–0.30) | 0.078 | 2.681 | 5.952 |
| distort | 0.56 (0.52–0.56) | 0.42 (0.41–0.42) | 0.40 (0.40–0.41) | 0.081 | 1.614 | 5.884 |

The distortion costs Zorza 0.06 ms of GPU time inside its output pass, three.js 0.01 ms and Babylon.js 0.10 ms. Zorza's CPU time is 20–76× lower; its GPU time for the frame is the highest, which is under investigation on the same host.

### Glass benchmark (S13)

`--scenes glass` runs Zorza.js, three.js WebGPU, and Babylon.js WebGPU by default. Both references load the generated GLB with their glTF loaders. Zorza loads a pack with the same room and object geometry in separate models, allowing the room to use its normal static bundles. The moving camera keeps 16 thin panes, 16 attenuating spheres, 16 rough spheres (roughness 0.3–0.8), and 16 masked panes in view.

`glass:count=1` selects a smooth attenuating sphere. `glass:glass=0` uses the full grid of opaque objects at the same positions. Join scene parameters with `&`, as in `'glass:count=1&glass=0'`. The Zorza row accepts `tier=low|medium|high|ultra` and an optional `opaqueColor=exact|previous`. The latter selects the split capture or the blended stand-in for that run.

```sh
# Inspect the three rendered images before measuring.
node tools/bench.ts --suite render --scenes glass,glass:glass=0 --look-parity --res 1920x1080 --out glass-looks

# Compare the single-sphere split with the blended stand-in on each tier.
for tier in low medium high ultra; do
  node tools/bench.ts --suite render --scenes glass:count=1 --engines "zorza:tier=$tier&opaqueColor=exact,zorza:tier=$tier&opaqueColor=previous" \
    --res 2560x1664 --strict --reps 5 --uncapped-only --out "glass-split-$tier"
done

# Compare the full scene in the three engines at both resolutions.
node tools/bench.ts --suite render --scenes glass --res 1920x1080,2560x1664 \
  --strict --reps 5 --uncapped-only --out glass-references
```

Engine order rotates every repetition. Use the median of the per-launch `gpu.span.mean` values from matched clean repetitions. For opaque controls at both resolutions, run `--scenes glass:glass=0` separately at each resolution. Use [the G6 decision thresholds](../docs/design/20-custom-shaders.md#g6-benchmark-and-tier-decision) to evaluate the raw reports. The recorded low-tier attempt exhausted the quiet wait before calibration and produced zero pairs. [G6 preflight](results/050-g6-low-preflight.md)

On Chrome 158 and Apple Metal, public WebGL 2 and WebGPU draw calls reported **4 instanced draws** for per-instance color and **24** for grouped colors. The ground added one draw in each case. Each backend submitted all 100,000 instances in both modes. Frames 60, 180 and 420 at 1920 × 1080 agreed with the two reference engines for all four rows. The direct color-to-grouped comparisons passed all six checks. Mean absolute RGB differences stayed below 0.0008 on WebGL 2 and 0.0192 on WebGPU. The highest tile mean was 0.2243 of 255, and the largest individual channel difference was 137. These measurements cover the sampled frames and draw submissions.

```sh
node tools/bench.ts --scenes instances100k --look-parity --res 1920x1080 --out adapter-playcanvas \
  --look-engine 'playcanvas-webgl,playcanvas-webgl:instances=grouped,playcanvas-webgpu,playcanvas-webgpu:instances=grouped'
node bench/quality/compare-playcanvas-instances.ts bench/.runs/adapter-playcanvas/look-parity/shots/instances100k
```

In Babylon.js’s ordinary renderer, the merged static meshes keep the engine’s default bounding-sphere frustum test. In `instances100k`, each thin-instance batch spans the scene. The adapter sets `alwaysSelectAsActiveMesh` and `doNotSyncBoundingInfo` on those batches and submits all 100,000 instances. The three.js and PlayCanvas adapters also submit every instance. Babylon.js’s `snapshot=fast` variant keeps all meshes active so later camera poses can reveal content outside the first pose. That setting applies to the explicit snapshot variant. [Babylon.js mesh culling options](https://doc.babylonjs.com/typedoc/classes/_babylonjs_core.AbstractMesh) · [Babylon.js thin instances](https://doc.babylonjs.com/features/featuresDeepDive/mesh/copies/thinInstances/)

## Clean and dirty launches

The harness marks a launch dirty when foreign CPU use exceeds `1.0` core, pre-launch GPU utilization exceeds `10%`, or macOS reports a power or thermal limit. CPU and GPU reference times can exceed the reference by up to `10%` and `15%` respectively. The GPU calibration first spends at least `500 ms` on the device and then times bursts of at least `2 ms` each. Each timed burst follows an untimed lead-in of twice as many dispatches in the same submission, so it starts at the GPU's working clock: without it, a fast GPU that idles between readbacks (AMD RDNA 4) spent about 2 ms of clock ramp inside every sample, and its per-dispatch time depended on which burst size the launch picked. `gpuReference.leadIn` records the ratio. Strict mode waits up to `--quiet-wait` seconds (default 300) before initial calibration and each dirty-cell retry. `--quiet-wait 0` checks once. If the machine becomes busy during reference calibration, the driver discards that sample, waits for idle and retries within the original startup window. The first clean calibration fixes the reference for every timed cell. Other runs use the fastest calibration. In uncapped cells, neutral `update` may be up to `30%` slower than the fastest matching cell when that cell took at least `0.2 ms`.

On Linux, `machine.linux` in each raw record includes the `/proc/pressure/cpu` increase in time with at least one runnable task stalled. It also includes NVIDIA SM clock and utilization samples every `100 ms` if the NVIDIA driver is loaded, and otherwise each DRM card's `gpu_busy_percent` (amdgpu) every `100 ms`, without clocks. The pre-launch GPU utilization is the busiest GPU's median. The phase labels identify the reference and the CPU, GPU, heap and cold-load windows. For each GPU, the harness compares the median SM frequency at `50%` utilization or above with the working frequency from the loaded reference. It marks the launch dirty below `90%` of that frequency. An active Gamescope process outside the benchmark's process tree also marks the launch dirty. Foreign CPU leaves out the launch's own processes: the driver and every process whose command line names the launch's Chrome profile, which includes the Xvfb server `tools/chrome-xvfb.sh` starts for it. The Gamescope probe samples before launch, once a second during the run, and at its end.

Missing telemetry appears as `null` values or a probe error in the raw record. Pressure is diagnostic. Use `--launch-when '! pgrep -x gamescope >/dev/null'` to wait for other Gamescope sessions to finish. `--cpus` records the effective CPU list in the launch's `chrome.cpuList` when the kernel exposes it.

> [!NOTE]
> Reports prefer clean launches and mark a cell `DIRTY` when it falls back to dirty launches. Strict runs wait for quiet before retrying dirty cells and exit with code 2 if failed or dirty launches remain. The paired gate uses clean launches only.

## Performance gate

For 0.7.0 use the [amended gates](../docs/development/plan-0.7.0.md#rules-as-amended-on-12-december-2026) and [qualification queue](qualification-070.md). The full 3D comparison described here runs separately after this release.

A calibration run adds `zorza-aa1` and `zorza-aa2`, both using the same build and parameters as `zorza`. The first control fixes the margin at the greater of 5% or the p90 absolute paired deviation for each scene and metric. The second control must tie in at least 95% of its cells before the margin file can qualify a later run.

```sh
node tools/bench.ts --merge candidate --strict --gate dev --gate-columns engine-cpu,gpu-busy \
  --gate-margins bench/.runs/r1/render/gate-margins.json --out candidate-gate
```

The development gate uses five pairs, and the release gate uses nine. Measurements must share a source, scene, resolution, phase and repetition. Each win needs the fixed margin and the planned sign count of 5/5 or 8/9. A tied frame cell passes at the floor only when both rows stay within 1.25 times the median uncapped `null` frame, each capped p99 stays within the 60 Hz frame budget plus 0.1 ms with zero dropped frames, and allocation and GC stay at or below the largest matching `null` samples.

The macOS profile uses 1080p and 2560×1664. WebGL gates engine CPU, uncapped frame time and cold load. The report also shows its other measurements. WebGPU gates GPU busy when either row's median GPU-to-frame-time ratio is at least 85%. The Linux profile is available for other runs at 1080p, 4K and 720p. Required measurements with missing pairs or a missing validated margin report `incomplete`.

Bundle sizes are deterministic. Each compressor compares one pair of byte counts at a fixed 5% margin. Both A/A controls must match exactly. The default calibration and release profiles include both cold scenes and bundle sizes. For cold load, the Linux profile expects 1080p and macOS expects 1080p and 2560×1664, including WebGL. The visual, physics, and first-use checks live in the release plan. Zorza.js 0.5.0 release gate

### Collecting the macOS release data

For 0.7.0, use the [resumable M5 qualification queue](qualification-070.md) to keep clean scene groups and their evidence together across sessions.

R1, R2 and F2 use the same [20-entry macOS render manifest](../tools/bench/gate.ts). It includes the standard frame scenes, the qualified additions, both cold-load scenes and the bundle measurement. `--macos-release` selects the manifest for capture. The macOS release gate selects it by default. Physics timing uses the [separate physics suite](physics/README.md).

Three.js WebGL is included in `lights500`. Its standard material reads the 500 moving point lights from data textures and passed all three 1080p frames against both references. The timed row still needs both release resolutions. [Lights and fog recheck](https://github.com/Arkazzae/zorza.js/blob/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results/release-050-gl-fog-lights-look-parity.json)

S5 `particles` enters the manifest after 36/36 comparisons using rendered opaque depth. S1 `shadows` and native S6 `post` still have reference image differences above tolerance. Shared S6 passes its separate WebGPU image check. S9 is a separate 720p low-tier diagnostic. S13 `glass` has a separate G6 cost run and unresolved full-scene reference images. S14 `aurora` depends on the analytic sky. Scene status and capture records

For the full comparison, run the phases in order on the release Mac. Prepare the vendor packages and KTX2 tool as described under [cold load](#gpu-heap-and-load-measurements). R1 adds `zorza-aa1`, `zorza-aa2` and `zorza-aa3` to `zorza`. It calibrates with `zorza` versus `zorza-aa1`, validates with the independent `zorza-aa2` versus `zorza-aa3` pair, and writes `bench/.runs/r1/render/gate-margins.json`. R2 uses the default comparison rows, including `null` and Babylon WebGPU FAST. F2 adds `zorza-aa2` to the comparison rows and reads the validated R1 margins. Every judged Mac F2 cell checks its live candidate A/A replay at the same scene, resolution and phase. Timed replay needs nine clean pairs, identical candidate build and browser settings, and a tie with the median inside the calibrated margin. Bundle replay must match exactly. A missing or failed replay leaves the comparison incomplete even if the underlying performance looks like a win or a floor tie.

```sh
node tools/bench.ts --suite render --macos-release \
  --gate calibrate --gate-platform darwin --engines zorza --census --strict --out r1
node tools/bench.ts --suite render --macos-release --reps 5 --census --strict --out r2
node tools/bench.ts --suite render \
  --gate release --gate-platform darwin --gate-margins bench/.runs/r1/render/gate-margins.json \
  --census --strict --out f2
```

Each phase runs capped and uncapped frames at 1920×1080 and 2560×1664. R1 and R2 use five frame repetitions and F2 uses nine. Each cold row starts nine fresh profiles at each resolution. The R1 gate uses the first five cold pairs to set the margin. The release manifest uses cold engine IDs without parameter suffixes. Bundle measurement runs once per engine and has no screen size.

R2 and F2 add `three-webgpu:batch=1` alongside the ordinary Three.js WebGPU path on `static10k` and `static10k:merge=0`. B6 passed all six look comparisons for these two scenes. A focused diagnostic captures both paths with Zorza at both sizes. Use the full backend set on those two scenes for the final R2 report.

```sh
node tools/bench.ts --suite render --macos-release --scenes static10k,static10k:merge=0 \
  --engines null,zorza,three-webgpu --reps 5 --census --strict --out r2-b6-check
```

The release report marks missing mandatory scene, backend or resolution combinations as `incomplete`, including entirely absent scenes. Both cold scenes and the WebGPU bundle comparisons are required. Optional frame scenes use the engines present in their raw data and require both sizes. R1 validates A/A margins for the groups it receives, so compare the completed R1 sources with the manifest before using its margins for F2.

### Splitting a long run by scene

The driver writes `bench/.runs/<name>/render/raw/runs.json` after each attempted launch. For a strict Apple M5 release capture, the [0.7.0 qualification queue](qualification-070.md) saves each complete counterbalanced repetition for eligible scene rows. Restart the queue with the same name and pinned inputs to reuse those repetitions. The driver checks the new calibration against the original reference and revalidates the saved runs. An interrupted repetition starts over in full.

The manual commands below use `--skip-build` and run each part without a checkpoint. Each fresh strict capture acquires its own reference. Keep interrupted raw files for diagnosis and repeat the affected part with a new name.

Build once per phase and keep the checkout, `bench/.out`, vendor packages, Chrome version and flags fixed across its parts. Archive `git rev-parse HEAD` and `bench/.out/build-info.json` with the raw data. `--skip-build` reuses the saved output and build metadata. For the main checkout it trusts the saved metadata, so keep other builds out of that worktree and check the recorded `engineHash` and `builtAt` in the parts.

```sh
node tools/bench.ts --suite render --macos-release --build-only

run_render_part() {
  name=$1 scenes=$2 reps=$3
  shift 3
  node tools/bench.ts --suite render --macos-release --scenes "$scenes" \
    --reps "$reps" --load-reps 9 --census --strict --skip-build --out "$name" "$@"
}

mac_frames=$(node --input-type=module -e '
  import { MAC_RELEASE_MANIFEST } from "./tools/bench/gate.ts";
  console.log([...MAC_RELEASE_MANIFEST.frameEngines.keys()].join(","));
')
f2_engines=$(node --input-type=module -e '
  import { RENDER_COMPARISONS } from "./tools/bench/gate.ts";
  console.log(["null", "zorza", ...RENDER_COMPARISONS, "zorza-aa2"].join(","));
')
```

For each phase, run complete scene groups with its engine list. Keep the two resolutions, both frame modes, all repetitions and all required control rows together for each scene. The parts use plain render captures with the same census settings as the full commands. Bundle can be its own part and runs without Chrome. For example, split R1 into frame, cold and bundle parts, then grade them together.

```sh
run_render_part r1-frames "$mac_frames" 5 --engines zorza,zorza-aa1,zorza-aa2,zorza-aa3
run_render_part r1-cold load,load:ktx2 5 --engines zorza,zorza-aa1,zorza-aa2,zorza-aa3
run_render_part r1-bundle bundle 5 --engines zorza,zorza-aa1,zorza-aa2,zorza-aa3

node tools/bench.ts --merge r1-frames,r1-cold,r1-bundle \
  --strict --gate calibrate --gate-platform darwin --out r1
node tools/bench.ts --merge r2-frames,r2-cold,r2-bundle --strict --out r2
node tools/bench.ts --merge f2-frames,f2-cold,f2-bundle \
  --strict --gate release --gate-platform darwin \
  --gate-margins bench/.runs/r1/render/gate-margins.json --out f2
```

Use the default engine list with five frame repetitions for R2. Use `--engines "$f2_engines"` and nine repetitions for F2. Smaller groups down to one scene are supported. List only the complete accepted source for each scene in the final merge. An overlapping input replaces the display row by engine and scene across resolutions and repetitions. The earlier rows remain in the report as `engine@source` and can still affect the gate. The gate pairs launches within each source, so overlapping partial sources cannot complete each other's repetitions.

`--merge` reads the named raw files and writes the JSON and Markdown reports without building or launching Chrome. Generate the final reports on the release Mac from the capture checkout so the report's host and vendor metadata describe that environment. `--strict` checks each recorded reference and rejects missing references on timed rows or unsuperseded failed or dirty launches. The R1 merge also writes the margins file. A release-only `--gate-rerun <source>` can rejudge a qualifying cell after a dirty launch or A/A failure with nine complete pairs and matching scene, resolution, engine hash, browser version, flags and CPU affinity. It records the initial verdict. An unsuperseded dirty launch still makes the strict merged report incomplete.

### Cross-engine comparison on a shared Linux host

`tools/bench/cross-engine.sh` collects the nine-repetition comparison of the five standard frame scenes and S5 `particles` at 1920×1080 on a host that other sessions share, such as h3. Each batch is one `tools/bench.ts` launch group with `--strict --reps 1 --no-heap --requeue 0` for one repetition, scene and backend, run under the host's lock with a 19-minute limit. The WebGPU batch holds `null`, `zorza` (A), `zorza-aa1` (B), `zorza-aa2` (C), `zorza-aa3` (D) and the four WebGPU competitors. The WebGL 2 batch holds `zorza-webgl2` and its three controls with `backend=webgl2`, and the three WebGL competitors. The rows rotate by repetition. Before each batch the runner waits outside the lock until no other session's `tools/bench.ts` runs and the harness's quiet check passes. A repetition's refused launches run again at its end, and once more after the last repetition. A resumed run starts only the launches it has not kept. Create `STOP` in the run directory to stop before the next batch. The run ends with a `DONE` file that gives the final status and any missing launches.

Use Bash in a clean, dedicated clone containing the target commit and its pinned `bench/.vendor` dependencies. The runner can switch that clone to the requested commit and reuse its build. Copy the three runner files outside it. Give the run a private scratch directory because cleanup covers every `zorza-bench-*` profile there. On a configured h3 host the following commands check a single capped launch before a one-scene WebGL 2 pilot.

```bash
export XC_HOME="$HOME/zorza-bench" XC_CLONE="$(pwd -P)"
export XC_ENV="$XC_HOME/env-gpuperf.sh" XC_LOCK="$XC_HOME/bench.lock"
export XC_GL_PROFILE=h3
tool=$(mktemp -d "$XC_HOME/xc-tools-XXXXXXXX")
export XC_TMP="$tool/profiles"
cp tools/bench/{cross-engine.sh,cross-engine.ts,gate.ts} "$tool/"
runner="$tool/cross-engine.sh"
sha=$(git rev-parse HEAD)
name="pilot-gl-${sha:0:12}"
state="$XC_CLONE/.xc/runs/$name"

"$runner" diag --name "check-gl-${sha:0:12}" --scene static10k --engine three-webgl &&
  "$runner" run --name "$name" --commit "$sha" --backends webgl2 --scenes static10k --reps 1
"$runner" status --name "$name"
"$runner" analyse --name "$name" --json "$state/paired.json" --markdown "$state/paired.md"
```

Check for 14 clean pilot launches and inspect the renderer labels in `renderers.json` and the raw records. A one-repetition pilot gives no timing verdict. For the full comparison use a fresh name and run `"$runner" run --name "paired-${sha:0:12}" --commit "$sha" --backends webgpu,webgl2 --reps 9`. Use that name for status and analysis. To pause, create `STOP` in the run directory and wait for `DONE`. Remove `STOP` and repeat the same command with the original profile, flags and device selection to resume.

`--scenes`, `--backends`, `--reps` and `--extra-engines` select workloads and adapter variants. Raw launches are stored in `bench/.runs/<run>--r<rep>--<backend>--<scene>--p<part>/render/raw/runs.json` in the clone. `progress.log`, `params.json`, `batches.jsonl`, per-batch logs and `DONE` are in `.xc/runs/<run>/`.

On h3, GL-backed ANGLE under Xvfb selects llvmpipe, while Vulkan ANGLE draws WebGL on the R9700, so the default keeps `--use-angle=vulkan` there. `XC_GL_PROFILE=h3` adds two things: it never falls back to `--use-angle=gl`, and it requires the R9700's RADV renderer. The host's `CHROME_FLAGS` (or `XC_GL_FLAGS` for WebGL batches) must enable Vulkan and WebGPU in windowed Chrome. This profile requires the unmasked Vulkan RADV renderer on the R9700. The default `hardware` profile retains the host's normal ANGLE selection. The same options work directly with `tools/bench.ts --webgl-profile h3` or `--webgl-profile hardware`.

On each start and resume the runner probes every WebGL row. If any probe fails, a WebGL-only run exits with an error. A mixed run continues with the requested WebGPU rows and records the missing WebGL rows. With `--webgl-profile`, each frame launch checks the active canvas before calibration. A cold launch checks it after recording the completed first frame and heap usage. Both record `webglProfile` and `infoAtStart.glRenderer`. Missing, masked and software labels invalidate the launch even when the initial probe passed. A merge with this option rechecks the recorded renderer. A checkpoint pins the profile.

The analysis (`tools/bench/cross-engine.ts analyse`) assigns each launch to its batch's repetition. It refuses failed, superseded and dirty launches. It also refuses a launch whose calibration is more than 10% (CPU) or 15% (GPU) slower than the quietest strict reference of the whole run, a launch with a different build, browser or flags, and a WebGL launch without a recorded hardware renderer. The host load at the start of each launch is reported, and `--max-load` refuses launches above a chosen load. For each scene, backend and metric, the first five A/B pairs set the margin with `noiseMargin`. C/D validates it over five pairs and replays it over nine, as in `browser-pair-gate.ts`. Each competitor is then judged against A with `judgePairedRatios` over nine pairs. A win is reported as `ahead`, a loss as `behind` and a tie as `tie within margin`; a tie whose median lies beyond the margin with too few favourable pairs says so. Missing pairs or an unvalidated margin give `undecided`. The metrics are capped engine CPU, uncapped GPU busy (WebGPU only), uncapped frame time, the capped p99 frame interval and capped dropped frames.

Every timing verdict also requires matching image evidence for the measured commit, scene, backend and exact competitor, including standard rows. Store `quality.json` in the run directory next to `params.json`. Its `commit` is the full measured SHA. Each entry in `rows` contains `scene`, `backend`, `engine`, a boolean `matches` and a nonempty `evidence` reference to the [look-parity reports](#look-parity). Check the corresponding Zorza row as well as the competitor against the same references. A missing check or a mismatch leaves the verdict `undecided`. The JSON field `protocol` records timing statistics alone. Re-run `analyse` after adding evidence.

### Measuring bundle sizes

```sh
node tools/bench.ts --scenes bundle --out render-bundle-sizes
```

This command runs without Chrome. For each engine it measures the render adapter and its JavaScript imports, including the code it uses to load scene files. The raw report records byte counts for minified ES2022 ESM, gzip level 9 and Brotli quality 11. Engine variants that use the same code share an artifact. With `--zorza-tree`, each named checkout uses its own engine source with the shared adapter. The browser uses its normal module layout for timed launches. Separate decoder files and scene assets are outside the bundle column.

That column is one file per engine, with every dynamic import inlined: for Zorza.js it holds both backends and every lazily loaded module, as a consumer who bundles without code splitting gets them. The census also builds Zorza.js with esbuild's code splitting (ESM, `bench/.out/bench/bundles/zorza-split/` with its metafile) and reports, per row, the entry with its static imports, what a start of each backend downloads (the entry's graph plus that backend's dynamically imported chunk and its static imports, each file compressed on its own) and every chunk together (`tools/bench/bundles.ts` splitCensus). A checkout older than 0.6 has no backend chunk, so its start is its entry. The bench page loads that build as engine `zorza-split` (add `backend=webgl2` to the page's query to force WebGL 2), and a browser's requests match the metafile's account file for file.

#### Minimal-app downloads (`tools/size.ts`)

```sh
node tools/size.ts --bundler vite,rollup,esbuild
```

`tools/size.ts` writes the same minimal scene for each engine, the way each engine's documentation recommends (`bench/size/apps`). The scene is a metallic ball over a floor, a shadowing sun, a sky and ground ambient light, tone mapping, a camera and resize. The tool builds each app, opens it in Chrome on each backend and counts what the page downloads until it has drawn 30 frames. The count comes from the browser's own requests: each file once, compressed on its own (gzip -9, brotli 11). It also records the JS heap after a forced collection.

A real application's bundler decides how the engine is split into chunks, so `--bundler` takes one or more of:

- `vite`: a `vite build` with Vite's defaults, using the Vite and Rolldown versions pinned by `tools/check-package.ts`.
- `rollup`: Rollup with node resolution, each chunk minified by esbuild. This is Vite 7's pipeline.
- `esbuild`: esbuild alone. This is the default.

Every engine is built by the same bundler, and `sh bench/fetch-vendors.sh` pins all of them. `--build-only` builds the apps without opening a browser.

The Vite row is the release gate: on each backend, Zorza.js's start must be below the smallest alternative's in brotli bytes. In CI, `tools/check-package.ts` holds the package's own start under `tools/start-ceiling.json`. The Rollup and esbuild rows are published beside it as targets. The 0.6.0 results are in [results/060-size.md](results/060-size.md).

### Look parity

```sh
node tools/bench.ts --look-parity --scenes static10k,instances100k,load --out parity
```

The comparison captures frames 60, 180 and 420 at 1080p, with an opaque black clear color. The load scene contributes its first completed frame. The report uses the glTF quality suite's display RGB measures with fixed limits of 6.17 mean and 18.46 local. While three.js and Babylon.js are within those limits of each other, the Zorza.js frame must be within them of both.

Where the references miss a limit against each other, the frame is judged by their spread. On what they miss, Zorza.js may be no further from either reference than they are from each other. On what they meet, the fixed limit stands. The mean is compared over the whole picture and the local measure tile by tile, so a dispute on one tile leaves every other tile at 18.46. A frame that lies between the two references passes, and one that is off where they agree does not. The report prints such a pass as `agrees, within the references' spread`, never as a plain `agrees`. It lists the frame with its three differences (Zorza.js to each reference, and the references to each other) and counts it in `withinSpread`. A miss is `differs`. A missing picture still leaves the comparison unqualified.

The controls of the effect checks (shadows off, effects off, hook off, depth off) keep the plain rule: references that miss a limit there leave the frame as a `reference disagreement`. S6 and S16 judge their effects by their own rules, described in their sections.

Pass a comma-separated `--look-engine` list to compare several candidates to the same reference captures. For example, `--look-engine zorza,playcanvas-webgpu,three-webgl,babylon-webgl,playcanvas-webgl` opens each browser in turn and writes one report per candidate under `<name>-<candidate>-look-parity`.

Results are stored in `bench/.runs/<name>/look-parity/report.{json,md}` with PNGs under `bench/.runs/<name>/look-parity/shots/`. A custom `--res` supplies a diagnostic frame size.

Use `--look-engine` to audit another adapter against the same reference frames. Examples include `three-webgpu:batch=1`, `babylon-webgpu:snapshot=fast`, and `playcanvas-webgpu`.

For S1, `--scenes shadows --look-parity` also captures the same frame and lighting with the shadow maps disabled. The control must pass the normal RGB limits. The report compares visible masks at the same pixels using half the unshadowed luminance as the cutoff. It requires 98% agreement and applies the RGB limits outside tiles that touch a mask edge. Where the references' masks agree on less than 98%, or their colours outside those tiles miss a limit, the spread rule above applies: Zorza.js's mask must agree with each reference's at least as well as theirs agree with each other, and its colours may differ from each by what the references differ by. The control is judged without the spread rule, and references of which one draws no shadow leave the frame unqualified. Running `shadows:shadows=0` on its own measures the control. [three.js WebGPU cascades](https://threejs.org/docs/pages/CSMShadowNode.html), [Babylon.js cascades](https://doc.babylonjs.com/features/featuresDeepDive/lights/shadows_csm)

### Comparing Zorza.js checkouts

```sh
node tools/bench.ts --scenes static10k --res 1920x1080 --reps 5 --strict \
  --zorza-tree baseline=../zorza-baseline --zorza-tree candidate=../zorza-candidate \
  --engines null,candidate,baseline --out static10k-ab
```

Each named checkout supplies `src/` and `shaders/`. All rows share the current harness, scenes, adapter and Chrome configuration. The report stamps the checkout's source hash on each result. The ordinary `zorza` row serves as the comparison when present. For alternate-only runs the first named row in the engine order serves as the comparison.

The timing driver rotates the engine order each repetition. Cold loads use the same generated GLBs and build each checkout's packs with its own packer. `--skip-build` requires an existing build of the specified checkout content. Select the same named row with `--look-engine` to check visual parity separately.

### HTML anchors

`--scenes anchors --look-parity` captures frames 60, 180 and 420. Before each capture the harness checks the text and visibility of all 500 DOM labels and each visible position against the scene camera within 0.12 CSS pixels. Zorza uses `scene.addAnchor`. The other adapters use their active view-projection matrices. Every adapter uses the same DOM writer and 0.1 px movement threshold. The `null` presentation control clears the canvas.

### Instance churn

S8 starts with 50,000 live crates. From frame 1, every frame retires one cohort of 2,000 live handles before creating 2,000 replacements. Zorza uses `Scene.add` and `Instance.remove`. Three.js, Babylon.js and PlayCanvas compact the live rows of their hardware instance buffers, change the draw count as handles leave and enter, and upload the affected matrix range. The rows use deterministic logical IDs. Native handles may be assigned differently when a frame is restored.

Before each image capture the harness checks that the population went down to 48,000 and recovered to 50,000, that exactly 2,000 instances left and entered, and that the live IDs match the expected fingerprint. After capturing frames 60, 180 and 420 it reconstructs frame 60. The replay must restore the live IDs and match the first image within one RGB level per channel.

```sh
node tools/bench.ts --suite render --scenes churn --look-parity \
  --look-engine zorza,three-webgl,babylon-webgl,babylon-webgpu:snapshot=fast,playcanvas-webgpu,playcanvas-webgl \
  --res 1920x1080 --out s8-churn
```

### Portable hooks (S16 sway)

S16 measures RFC 20 rung 1's portable vertex hook against each engine's own way to deform instanced geometry in the vertex shader, shadows included. Each engine draws the cards its own way. Zorza uses statics with a vertex hook on the foliage material, with each card's phase and amplitude as its `user` values and the time as a hook parameter (`bench/adapters/zorza-sway.ts`). three.js uses one `InstancedMesh` with a `MeshStandardNodeMaterial` `positionNode`, which its shadow pass reuses (`three-sway.ts`). Babylon.js uses thin instances with a PBR material plugin at `CUSTOM_VERTEX_UPDATE_POSITION` and a `ShadowDepthWrapper`, so that its shadow generator runs the plugin's code too (`babylon-sway.ts`). The time comes from the frame index, so a seek reproduces the pose in every engine.

The cards stand on a 200 × 200 grid. A card is dropped when its swept bounds, its height and its half-width plus the sway's reach at its scale, come within 4 m of the camera at any of the 2,048 frames a launch can draw (`SWAY_CLEARANCE`, `sway-scene.ts`). Every card still draws its random numbers in grid order, so the 35,781 that stay keep the values they had among the grid's 40,000. The corridor keeps the camera's nearest card at least as far away as at frames 60 and 180 (4.15 and 4.5 m), which qualified before it. Without it, at frame 420 the eye dips to 2.68 m and passes cards 2.9–3.2 m away. three.js and Babylon.js draw self-shadow acne across those cards' faces, and their colours disagree there.

The scene drops the shadow scene's two spot lights. Babylon.js's PBR fragment stage for a thin-instanced, textured, alpha-tested receiver under three shadowed lights needs 17 inputs, one past WebGPU's 16, so its pipeline fails and it draws nothing.

Every engine draws the cards in batches of one 16 m chunk, culled by their bounds widened by the sway's reach: Zorza's static chunks, one `InstancedMesh` a chunk in three.js and one thin-instance mesh a chunk in Babylon.js. Each Babylon.js chunk is its own mesh: a clone of a mesh with thin instances shares state with it, and the shadow pass then draws one chunk's instance count against another chunk's matrix buffer, which WebGPU refuses.

Look parity judges how the deformation moves the shadows (`bench/quality/sway-parity.ts`). The shadow scene's per-pixel mask agreement cannot qualify S16: three.js and Babylon.js agree with each other on 92.7–96.7% of the thin cards' shadow pixels, and larger, solid cards still leave them at 95.8–97.6%, because each engine filters the cards' thin shadow edges its own way. So the look-parity run also captures `sway:hook=0` and `sway:hook=0&shadows=0`, and each engine's change is the set of pixels whose shadow state differs between `sway` and `hook=0`, each judged against its own shadows-off frame by the shadow judge's half-luminance rule. Two engines' changes agree when, over the pixels both compare:

- their Dice with a 4 px tolerance is at least 80%. A change pixel counts as matched when the other engine changed a pixel within 4 px in x and y (exact Dice between the references is 58–63%);
- the correlation of the share of changed pixels per 32 px tile is at least 0.75.

A change below 0.1% of the compared pixels is no motion and scores 0, so a shadow that does not move fails. The references must agree with each other first, then Zorza with each. The two shadows-off controls must pass the ordinary render judge, and the colours must stay within the render tolerance outside tiles that touch a shadow edge of the swaying frames. Mask agreement is still reported.

```sh
node tools/bench.ts --scenes sway --look-parity --res 1920x1080 --out s16-gate2
```

Status at `4727c6e` (Apple M5, Chrome 158.0.8127.36): look parity at 1920×1080 passes at frames 60, 180 and 420. Before that commit Zorza's thin cards cast less than half the card-on-card shadow the references do, and frame 420's colour against Babylon.js failed (local 21.07); `4727c6e` fixes the WebGPU shadow filter and bias, and the change masks moved to the references:

| Frame | Change, Zorza ↔ three.js | Change, Zorza ↔ Babylon.js | Change, references | Changed px (Zorza / three.js / Babylon.js) | Colour, Zorza ↔ three.js / Babylon.js (mean / local) | Verdict |
|---:|---:|---:|---:|---:|---:|---|
| 60 | 95.6% / 0.947 | 94.1% / 0.917 | 93.8% / 0.893 | 82,529 / 96,613 / 96,920 | 1.80 / 4.87, 4.54 / 11.51 | agrees |
| 180 | 97.0% / 0.972 | 92.2% / 0.904 | 92.3% / 0.888 | 76,059 / 84,762 / 95,188 | 1.93 / 5.28, 4.40 / 12.32 | agrees |
| 420 | 96.7% / 0.945 | 94.1% / 0.914 | 92.7% / 0.884 | 106,294 / 119,394 / 120,629 | 1.54 / 5.30, 4.49 / 10.04 | agrees |

Zorza agrees with each reference on the change at least as well as the references agree with each other. Shadow-mask agreement, reported only: Zorza and three.js 97.2–98.7%, Zorza and Babylon.js 94.4–96.6%, the references 92.9–96.4%.

Negative controls on the same captures:

- Zorza's `hook=0` frames standing in for a Zorza whose hook does nothing fail at the shadows-off control.
- A change mask with no motion, which is what a shadow pass ignoring the hook would give, scores 0% / 0.
- Zorza's change at one frame against a reference's at another scores 34.2% / 0.12–0.23.

Before the corridor (`--out s16-gate`, 40,000 cards), frame 420 was a reference disagreement: three.js and Babylon.js differed by 21.72 local where a card 2.9 m from the camera filled the bottom-right tile with acne.

Timing on a quiet Linux host at `f442aea`, before the shadow fix (AMD Ryzen 9 9900X, Radeon R9700 on RADV, Chrome 158.0.8127.107, Xvfb per launch; `--strict`, 3 repetitions, all launches clean): 1920×1080 uncapped, median (range), ms.

| Variant | Zorza GPU | three.js GPU | Babylon.js GPU | Zorza CPU | three.js CPU | Babylon.js CPU |
|---|---|---|---|---|---|---|
| sway | 0.84 (0.81–0.84) | 0.59 (0.59–0.60) | 1.20 (1.20–1.20) | 0.446 | 0.627 | 2.046 |
| sway:hook=0 | 0.55 (0.54–0.55) | 0.62 (0.62–0.62) | 0.73 (0.72–0.73) | 0.279 | 0.485 | 0.850 |
| sway:shadows=0 | 0.46 (0.45–0.47) | 0.32 (0.31–0.34) | 0.26 (0.25–0.26) | 0.125 | 0.196 | 0.321 |

The deformation adds 0.29 ms of GPU time in Zorza, −0.03 ms in three.js and 0.47 ms in Babylon.js. Zorza's CPU time is the lowest in every variant; its GPU time is the highest without shadows, which is under investigation.

A shadow-casting animated hook stops Zorza's static shadow cache, so every cascade is redrawn every frame.

### Shared closed-form particles

S5 creates 20 bursts of 5,000 live particles and a separate one-particle alpha control. Fixed spawn records use the same seeded box offsets and initial speeds on every adapter. A frame index gives the shader age at 60 Hz within an eight-second loop, so seeking to frame 60 restores the original particle positions without simulation warm-up. Zorza uses its native particle renderer. The reference backends use instanced quads and compute the same position in their vertex shaders.

The soft particle moves towards opaque geometry and fades over 0.95 m. Zorza uses its existing opaque depth texture. Both [three.js backends](adapters/three-s5.ts) rasterize opaque geometry in a separate single-sample depth pass with the particle layer disabled. Babylon.js uses its camera-space depth renderer and PlayCanvas uses the CameraFrame depth prepass. Each reference samples the resulting depth in the soft particle fragment shader. Depth production and sampling are part of the measured frame. Mode `soft=0` keeps the same geometry, time and alpha blending and disables the depth fade.

The [Babylon.js adapter](adapters/babylon-s5.ts) stores each four-float spawn record in the first column of a static 64-byte thin-instance matrix. The [three.js](adapters/three-s5.ts) and [PlayCanvas](adapters/playcanvas-s5.ts) records occupy 16 bytes each. The adapters update the clock each frame and reuse those buffers. In WebGPU FAST snapshot mode, the Babylon.js adapter also refreshes the depth renderer's camera uniforms through internal draw wrappers.

Look parity checks frames 60, 180 and 420, then renders frame 60 again for each control. It also checks a shifted wall with a nearer panel behind the left half of the billboard. The left probe must darken by at least two display-luma levels with soft particles enabled. The right probe faces the wall beyond the fade range and must stay within one level of the hard control. The original [18 Mac image comparisons](results/050-s5-particle-parity.md) used the analytical reference wall depth.

```sh
node tools/bench.ts --suite render --scenes particles --look-parity \
  --look-engine zorza,three-webgl,babylon-webgl,playcanvas-webgpu,playcanvas-webgl,babylon-webgpu:snapshot=fast \
  --res 1920x1080 --out release-050-s5-depth
```
