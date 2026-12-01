# bench — Zorza.js against three.js, Babylon.js and PlayCanvas

The same scenes, built from one engine-neutral description, rendered by every
engine on the same machine, measured by one harness. The suite tests whether
Zorza is faster than the established engines, and its reports show the cases
where it is not.

## Running

```
sh bench/fetch-vendors.sh                 # once: competitors + esbuild into bench/.vendor (git-ignored)
node tools/bench.ts                       # everything (≈4 h on a loaded machine): rendering (every scene and engine, 2 resolutions, 3 reps, load), then physics
node tools/bench.ts --suite render        # rendering only (≈2.5 h); --suite physics for physics only
node tools/bench.ts --quick               # 1 rep, 1920×1080, shorter windows
node tools/bench.ts --scenes instances100k,load --engines zorza,three-webgpu --reps 5
node tools/bench.ts --suite quality       # pictures, not timings (≈10 min): see "Quality suite" below; not part of the default
```

Options: `--scenes a,b` (`static10k,instances100k,skinned200,lights500,static10k:merge=0,load`;
`particles100k` runs only when named),
`--engines a,b` (`null,zorza,three-webgpu,three-webgl,babylon-webgpu,babylon-webgpu:snapshot=fast,babylon-webgl,playcanvas-webgpu,playcanvas-webgl`),
`--res 1920x1080,2560x1664`, `--reps N`, `--load-reps N`, `--quick`,
`--no-load`, `--no-heap`, `--capped-only`, `--uncapped-only`, `--all-modes-every-res`,
`--retries N` (failed launches, default 2), `--requeue N` (dirty cells, default 1),
`--strict` and `--quiet-wait S` (see *Clean and dirty launches*),
`--inject-fault kill-browser@N,kill-gpu@M` (tests the harness),
`--skip-build` (reuse `bench/.out` and the engine hash recorded when it was
built), `--out <name>`, `--merge a,b --out c` (one report from earlier raw
runs; for each engine the last listed source that has it wins, so a later
re-run of one engine replaces its runs), `--probe engine,scene --eval <expr>`
(opens one page and evaluates expressions; development aid). A name may carry
URL parameters after a colon: `babylon-webgpu:snapshot=fast`,
`static10k:merge=0`.

Output: `bench/results/<date>.json` (metadata, aggregated medians and spread,
every run), `bench/results/<date>.md` (tables), raw per-run records in
`bench/results/raw/<date>/` and screenshots in `bench/.shots/<date>/`. All of
it is git-ignored; a result meant for publication is added on purpose with
`git add -f`. Needs Node 24+ and Google Chrome (`CHROME=/path` to override);
Chrome runs headless on the real GPU on macOS. On Linux, headless Chrome has
only a software WebGPU adapter, so the driver needs the gamescope set-up in
[CONTRIBUTING.md](../CONTRIBUTING.md) (`CHROME`, `CHROME_HEADLESS=0`,
`CHROME_FLAGS`). Before the first cell the driver asks the empty page for its
adapter, prints it, records it as `machine.gpu` in the results and stops when it
is a software one: such a run would time the CPU rasteriser. With those flags
(`--use-angle=vulkan`) none of the three WebGL backends can create a context
(Chrome 148 and 158, NVIDIA), so only the WebGPU engines have been measured on
Linux. With `--use-angle=gl` instead the WebGL backends start, but in the one
launch tried Zorza's GPU span in `static10k` rose from 0.21 to 1.09 ms, so the
two flag sets are not interchangeable and WebGL figures from Linux need their
own runs.

## Results

No results are committed yet. They will be measured on this repository's tree
and published with the methodology below. Take published runs on a quiet
machine: every results file records the background load, and each report keeps
the engine tree hash, the browser, the vendor versions and the machine.

## Layout

| Path | Role |
| --- | --- |
| `shared/` | Engine-neutral scene description (`types.ts`), procedural meshes and textures, seeded RNG, the frame scenes (`scenes.ts`), the load scene's lights and camera, the spatial static merge (`merge.ts`) and the TRS→mat4 conversion every competitor uses (`math.ts`). |
| `harness/` | The page: owns the frame loop for every engine, times the three parts of a frame, the GPU timer (`gpu-timer.ts`), the `__bench` API the driver calls. |
| `adapters/` | One adapter per engine (`zorza.ts`, `three-common.ts`, `babylon-common.ts`, `playcanvas-common.ts`) and one bundle entry per backend; `null.ts` is the floor. |
| `pages/index.html` | The single page (`?engine=…&scene=…&w=…&h=…`). |
| `gen/load-glb.ts` | Writes the ~55 MB load scene (one GLB, plus four part GLBs that `tools/pack.ts` packs). |
| `geometry/three-primitives.ts` | The primitive generators of `src/asset/primitives.ts` against three.js's geometry classes in Node, call by call (`node bench/geometry/three-primitives.ts`; `--write` writes the fingerprints of three's arrays that `test/asset/primitives.test.ts` checks without the vendored engines). |
| `fetch-vendors.sh` | Recreates `.vendor/` with exact versions. |
| `../tools/bench.ts` | Build, serve, drive Chrome, aggregate, report. |

Nothing outside `bench/` imports a competitor (`test/asset/primitives.test.ts` and `model.test.ts` call `geometry/three-primitives.ts`, which loads the vendored three.js when `.vendor/` is there, for a live comparison they skip otherwise). `tools/bench.ts` type-strips
`src/`, `shaders/` and `bench/` with `tools/build.ts`'s `build()` into
`bench/.out` (not `dist/`), then bundles each competitor adapter with the
vendored esbuild (minified ESM, `production` condition), the way a user of
that engine ships it. Zorza.js is served as the type-stripped ES modules
`tools/build.ts` produces, its normal form.

## Scenes

All content is generated from `shared/scenes.ts` with fixed seeds; every
engine receives the same positions, normals, UVs, indices, transforms, colours
and lights. All motion is a function of the frame index (60 frames per
simulated second), so capped, uncapped and screenshot runs see the same state
at the same frame.

| Scene | Content | Per frame |
| --- | --- | --- |
| `static10k` | 10,000 distinct meshes (spheres, tori, boxes, cylinders, capsules with varying tessellation; ≈2.6 M triangles) on a 400 m field, 7 materials (3 textured), 4 point lights | camera flies a fixed path 5–9 m above the field |
| `instances100k` | 100,000 instances of 4 small meshes, 6 tint colours, ground plane, 4 point lights | every instance's position and rotation rewritten (rotation recurrences, identical code) |
| `skinned200` | 200 characters sharing one capsule-like mesh (5,056 triangles, 40-joint spine chain, 4 weights per vertex), ground, 4 point lights | every joint's local rotation rewritten (sines per joint, identical code) |
| `lights500` | 100 m ground, 400 boxes and spheres, lit only by 500 point lights of 5–8 m range | every light moves on its own circle |
| `static10k:merge=0` | `static10k` with every static drawn on its own (no spatial merge in any engine): the draw-call stress case | as `static10k` |
| `load` | 8 sculptures × ≈62k vertices / 122k triangles, 4 PBR materials × 3 PNG textures at 2048² (base colour, normal, ORM); one 53 MiB GLB, or four packs of 9–9.5 MiB (37.6 MiB) made by `tools/pack.ts` from the same models | first correct frame |
| `particles100k` | 4 particle fountains over a 60 m ground, 1 point light: each spawns 12,500 particles a second living 1.6–2.4 s (25,000 alive per fountain, 100,000 in all), leaving in a cone of half-angle 0.35 rad around +Y at 6–9 m/s, falling under gravity (no drag, no collision); size 0.14 → 0.05 m and colour orange → violet (alpha 1 → 0) linear over the life; additive; camera-facing round soft dot, alpha (1 − r²)² | nothing in the shared update: each engine moves its own particles (engine work, timed in sync or render); the camera swings slowly |

`particles100k` is the one scene whose motion is not a function of the frame
index: every engine's particle clock advances 1/60 s per rendered frame and
keeps running, and the random draws are each engine's own. All engines start
empty at build and reach the steady state after 2.4 s, so frame 180 (3 s) and
the frame rendered again after the windows show the same statistically
stationary field, not the same pixels. With 25,000 small particles per
fountain the 64×36 thumbnails below still match closely. In the first runs
(Linux, RTX 4070 SUPER, 24 launches) the frame rendered again after the
windows matched with correlation ≥ 0.999 and a mean absolute difference
≤ 0.34 of 255. Babylon's unseeded launches matched each other within 0.31 of
255.

## What is measured

The harness calls, every `requestAnimationFrame`:

1. `scene.update(frame, arrays)` — the scene's own arithmetic, identical code for every engine (**update**);
2. `adapter.sync(frame, camera)` — the engine-imposed conversion of the neutral arrays: TRS → mat4 for three/Babylon/PlayCanvas, bone rotations through the engine's API, light positions, camera (**sync**);
3. `adapter.render()` — the engine's own per-frame update and render submission (**render**).

**Engine CPU per frame = sync + render.** `performance.now()` is read with
the page cross-origin isolated (the bench server sends COOP/COEP), which
resolves 5 µs instead of 100 µs, and every figure is a mean over hundreds of
frames.

Per engine × scene × repetition, Chrome launches:

- **capped** (normal 60 Hz vsync), first resolution: run to frame 180 and take
  the screenshot; then a 480-frame CPU window (CPU split, frame-interval
  percentiles, dropped frames = intervals over 25 ms); then a 240-frame GPU
  window; then a 900-frame heap window.
- **uncapped** (`--disable-gpu-vsync --disable-frame-rate-limit`), every
  resolution: run to frame 180 and photograph it, a 480-frame throughput
  window (frames per second from `requestAnimationFrame` timestamps — the
  fairest single number across engines), then a 240-frame GPU window at full
  GPU clocks.

The CPU split does not depend on the backing-store size, so at the second
resolution only the uncapped launch runs (`--all-modes-every-res` runs both).
Scene variants run at the first resolution only.

### Every launch proves it rendered

A browser that crashed, a GPU process that restarted or a lost device can
leave a page that runs its loop without drawing, near the empty page's frame
rate. So every launch, capped or uncapped:

1. photographs frame 180 before the windows: it must have at least 2 % lit
   pixels and match this engine's frame 180 from its first valid launch of the
   same scene and resolution (64×36 luminance thumbnails, correlation ≥ 0.98
   and mean absolute difference ≤ 3 of 255; every scene is a function of the
   frame index, so the picture is the same in every launch; `particles100k`
   shows a field with the same statistics, see *Scenes*);
2. after each window, checks that no WebGPU device was lost, no WebGL context
   was lost and the page logged no error (`bench/harness/health.ts` watches
   every device and context the engine creates; uncaptured WebGPU errors are
   counted and recorded);
3. after the last window, renders frame 180 again out of order
   (`__bench.renderAt`, twice, the second time in the next animation frame,
   because an engine may apply part of a frame's state once per animation
   frame — three.js's WebGPU skinning does) and
   photographs it: it must match the first picture, so the engine was still
   drawing the scene when the windows ended.

A launch that fails any of these is retried (`--retries N`, default 2), after
killing any helper process its browser left behind; the same non-crash
failure twice in a row stops the retries (an engine limit, not an accident).
A cell that never succeeds is recorded as failed: what it measured is moved to
`discarded` in the raw record and never reaches a report. The `null` engine is
exempt from the picture checks. In the tables, **near floor** marks an
uncapped figure under twice the `null` page's frame time in the same run;
none of the scenes is that cheap, so such a figure needs a look before it is
believed. `--inject-fault kill-browser@N,kill-gpu@M` kills the browser or its
GPU process during the N-th launch, to test all of this.

**GPU time** comes from one timer for every WebGPU engine
(`harness/gpu-timer.ts`), not from each engine's own profiler: it adds
`timestamp-query` to whatever device the engine requests and, only during the
GPU window, writes a begin/end timestamp into every render and compute pass
that has none. Reported: span = last pass end − first pass begin per frame
(passes overlap on tile GPUs), median over the window, at full clocks
(uncapped run). Chrome is started with `--enable-webgpu-developer-features` so
timestamps are not quantised to 100 µs. Zorza's own timestamps are
switched off (`timestamps: false`) so it is measured by the same timer.
WebGL backends have no timestamp queries in Chrome: their GPU time is not
reported; the uncapped frame time is an upper bound for it.

**JS heap** (heap window): forced GC, `used₀`; 900 frames traced with the
DevTools `devtools.timeline` category; `used₁` without GC; forced GC, `used₂`.
Allocated per frame = (`used₁ − used₀` + bytes reclaimed by the traced
MinorGC/MajorGC events) / 900. Retained growth = (`used₂ + backing stores`) −
(`used₀ + backing stores`). GC counts and GC time are from the same trace. The
`null` engine (harness + scene update + one empty WebGPU pass) gives the floor.
WebGPU's own wrapper objects (`GPUCommandEncoder`, `GPURenderPassEncoder`,
`GPUCommandBuffer`, `GPUTextureView` …) are JS allocations every engine makes
every frame.

**Load**: the harness hands the file URL to the adapter before the device is
created (`prefetch`), so downloading overlaps device creation and pipeline
compilation as an application would arrange it; Zorza.js also decodes
its packs during that time (the pack reader needs no device). The other
engines' loaders then parse the downloaded bytes (three `GLTFLoader.parseAsync`,
Babylon `AppendSceneAsync` with the bytes, PlayCanvas
`loadFromUrlAndFilename` with a blob URL). Measured: navigation start → the
first frame with every texture uploaded and
pipeline compiled, rendered and finished on the GPU
(`queue.onSubmittedWorkDone()`, or `readPixels` on WebGL), measured with
`performance.now()` (whose origin is navigation start). A screenshot is taken
at that instant (no further frames are rendered). The JS heap peak is sampled
by the driver every ~20 ms during loading (a sampled peak, not exact). The
local server sends files with `Cache-Control: no-store`, a fresh Chrome
profile per run: no HTTP cache, no network shaping.

**Visual check**: the first repetition saves a screenshot at frame 180 (capped
launch at the first resolution, uncapped launch at the others); the driver
computes mean luminance, the lit fraction (pixels brighter than 12/255) and a
64×36 luminance thumbnail, and reports each engine's correlation and mean
absolute difference against Zorza's shot of the same scene. A
black or half-empty frame shows up there before anyone reads a timing.

**Background load**: the 1-minute load average and the six busiest processes
are recorded before every run; engines are interleaved and their order
rotates each repetition; medians and min–max over repetitions are reported.

## Equalised settings

| Setting | Zorza | three WebGPU | three WebGL | Babylon WebGPU / WebGL2 | PlayCanvas WebGPU / WebGL2 |
| --- | --- | --- | --- | --- | --- |
| Backing store | 1920×1080 or 2560×1664, DPR 1 | same | same | same | same |
| MSAA | 4× | 4× (`antialias`) | 4× (default framebuffer) | 4× (`antialias`) | 4× (`antialias`) |
| HDR scene target | yes (rg11b10ufloat) + output pass | yes (half float) + output pass | no, inline | no, inline | no, inline |
| Tone mapping | PBR Neutral | `NeutralToneMapping` | `NeutralToneMapping` | `TONEMAPPING_KHR_PBR_NEUTRAL` | `TONEMAP_NEUTRAL` |
| Output | sRGB | sRGB | sRGB | sRGB | sRGB |
| Texture filtering | trilinear, anisotropy 8 | trilinear, anisotropy 8 | same | same | same |
| Shadows, bloom, environment, ambient | off (`envIntensity 0`, `engine.post` effects off) | none | none | none | none |
| Point-light falloff | I/d² · (1 − (d/r)⁴)² | same (`decay 2`, `distance = r`) | same | same (`useGLTFLightFalloff`) | 16/(d²+1) · window (engine's only inverse-square form) |
| Diffuse | Lambert | Lambert | Lambert | Lambert (`baseDiffuseModel`, default would be EON) | Lambert without 1/π |

Where an engine cannot match:

- **HDR target.** Zorza and three's WebGPURenderer render into an HDR MSAA
  target and resolve through an output pass; the others tone-map inside the
  material shader and write the canvas directly, which costs less bandwidth.
  That is each engine's normal path, so it is kept and recorded.
- **Environment.** Zorza has a procedural environment cube; at
  `envIntensity 0` its shader skips both lookups (a uniform branch), so, like
  the other engines, it does no environment work.
- **PlayCanvas light units.** Its inverse-square falloff is 16/(d²+1) and its
  Lambert term has no 1/π, so its intensities are the others' ÷ 16π (diffuse
  matches for d ≫ 1 m; its specular is relatively π× dimmer). PlayCanvas also
  raises intensities below 1 to the power 2.2, which the adapter undoes.
  Colours are passed in sRGB because PlayCanvas linearises them.
- **Background.** Zorza clears its HDR target to (0.012, 0.010, 0.009), its
  default `Scene.clearColor` (the adapter keeps the default), which reads back as about
  (12, 5, 2) of 255 in the screenshots; the others clear to black. It is the
  whole of the brightness gap in the load scene's screenshots, where 87 % of
  the frame is background (mean luma 17 against 11–12, correlation 1.00).
- **Dither.** Zorza dithers its output by ±1 LSB (its default); the others do not.
- **Particles: blending.** Babylon tone-maps and gamma-encodes each particle in
  its fragment shader, then adds it into the 8-bit canvas. Zorza and three add
  linear colour in their HDR target and tone-map the sum. So Babylon's dense
  fountain cores clip to white, and its faint violet fringe reads paler. That is
  its normal path (as for every Babylon material here), so it is kept.
- **Particles: colours.** Babylon's particle shader treats colour as
  gamma-encoded (it applies pow 2.2 before image processing). The adapter
  passes pow(c, 1/2.2) through a 17-stop colour gradient, so the colour stays
  linear over the life in linear space; alpha is passed unchanged.
- **Particles: cone.** Babylon's cone emitter takes the direction from a start
  point spread uniformly in radius over the cone's disc, so tan θ is uniform.
  Zorza and three are uniform in solid angle. The edge angle is the same (0.35
  rad), but Babylon's spray has a denser core: the median angle is 0.18 rad,
  against 0.25. The `direction1`/`direction2` alternative spans a box of
  unnormalised directions (a square spray, with speed growing towards the
  corners), so it was not used.
- **Particles: integration.** Babylon integrates with an explicit Euler step
  per frame (position += velocity × dt, then velocity += gravity × dt), which
  leaves a particle about ½·g·t·dt higher than the exact path at age t: 0.16 m
  at 2 s. Zorza and three evaluate p₀ + v₀t + ½gt² exactly. Babylon also
  starts all of a frame's new particles together at age 0; Zorza and three
  spread them over the frame's interval at the rate.
- **Particles: randomness.** Each engine draws its own random numbers. Zorza
  and three are seeded, so every launch draws the same field. Babylon's come
  from random textures and `Math.random` seeds, so each launch draws a
  different field with the same statistics.
- **Particles: what is drawn and uploaded per frame.** three draws exactly the
  live particles (≈100,000 instances) and uploads all of them (≈3.2 MB).
  Babylon draws all 120,000 slots, the dead ones culled in the vertex shader,
  and uploads only uniforms. Zorza draws its emitters' ring windows (120,000
  instances, the dead ones degenerate) and uploads only the new particles'
  spawn records (≈27 KB). Zorza computes the dot in the shader; three and
  Babylon sample a 64×64 RGBA8 texture with mipmaps.

## How each engine is used (competent practice, not strawmen)

The rule: what that engine's documentation and examples recommend for this
kind of content. If a competitor result looks bad, the adapter was checked
against that engine's performance guidance before the number was kept.

**Zorza.js** (`adapters/zorza.ts`, public API only). Statics merged
per 16 m chunk × material into chunk render bundles, chunks culled on the CPU
(the default). Instances: `scene.spawn` with a tint; the shared update writes
the engine's own `scene.transforms` array (the neutral layout is the engine's
layout), so sync is `markMoved(0, N)`; the engine culls every instance by
bounding sphere on the CPU and uploads the transforms. Skinning: the adapter does
not use `src/anim`; it computes
forward kinematics and joint × inverse-bind in flat typed-array code and writes
3×4 rows into `scene.joints`; **this is counted as engine CPU (sync)**, because
in every other engine the same work happens inside the engine. Lights:
`setLightPosition` per light; `lightCulling` left at `auto` (clustered from 12
local lights, flat below). Tier `high`.

**three.js** (`adapters/three-common.ts`; WebGPURenderer and the classic
WebGLRenderer). Statics merged per chunk × material (the same groups,
`shared/merge.ts`), `matrixAutoUpdate = false`, three's per-object frustum
culling. Instances: one `InstancedMesh` per mesh with `instanceColor`,
`DynamicDrawUsage`, the matrices written with one tight inline compose into
`instanceMatrix.array` (no `setMatrixAt`/Object3D per instance),
`frustumCulled = false` because each instanced mesh spans the scene.
Skinning: `SkinnedMesh` + `Skeleton` per character (shared geometry and
material), bones driven through `bone.quaternion.set` (what `AnimationMixer`
writes too); three does the hierarchy and bone matrices. Many lights:
WebGPU uses the `ClusteredLighting` addon (Forward+ clustered, 32 px tiles × 24
slices, 128 lights per cluster). The WebGLRenderer has no many-light path: with
500 point lights its programs fail to link ("FRAGMENT shader uniforms count
exceeds MAX_FRAGMENT_UNIFORM_VECTORS(1024)") and it draws a black frame, so
`three-webgl` fails `lights500` and has no numbers there.

**Babylon.js** (`adapters/babylon-common.ts`; WebGPUEngine with WGSL core
shaders and the WebGL2 Engine). Right-handed scene, counter-clockwise
`sideOrientation`, `skipPointerMovePicking`, `blockMaterialDirtyMechanism` and
frozen materials after setup. (Not `performancePriority = Intermediate`: it
also makes every new mesh `alwaysSelectAsActiveMesh`, which switches frustum
culling off — the first runs of this suite drew all 3,734 chunk meshes.) Statics merged
per chunk × material, `freezeWorldMatrix`, `doNotSyncBoundingInfo`, not
pickable, Babylon's per-mesh frustum culling. Instances: thin instances per
mesh (dynamic matrix buffer, static colour buffer),
`thinInstanceBufferUpdated('matrix')` per frame, `alwaysSelectAsActiveMesh`.
Skinning: a mesh clone and a `Skeleton` per character, bones driven with
`bone.setRotationQuaternion` (local space, a reused quaternion); Babylon
composes and uploads the bone texture. Many lights: `ClusteredLightContainer`.
Babylon's documented WebGPU fast path, snapshot rendering, is measured as its
own row, `babylon-webgpu:snapshot=fast` (`SnapshotRenderingHelper`, FAST mode:
the frame's command list is recorded once and replayed, the helper pushes
transform updates; no per-frame culling). Its frame-180 screenshots are
pixel-identical to the default renderer's in all four frame scenes, including
the moving instances, bones and lights, so it is a valid configuration here.

**PlayCanvas** (`adapters/playcanvas-common.ts`; WebGPU and WebGL2 devices,
engine-only `AppBase` with the render, camera and light systems; the harness
calls `app.update` + `app.render` once per frame instead of the app's own
loop). Statics merged per chunk × material (what a static Batcher group with
`maxAabbSize 16` produces), per-mesh-instance culling. Instances: hardware
instancing (`setInstancing` with a dynamic mat4 vertex buffer); the default
instancing format has no per-instance colour, so instances are grouped per
mesh × colour (24 draws, each with its own material). Skinning: an entity,
bone `GraphNode`s and a `SkinInstance` per character over a shared `Mesh` and
`Skin`, bones driven with `setLocalRotation`. Lights: clustered lighting (on
by default in PlayCanvas 2.x; shadows, cookies and area lights off). For
`lights500`, `lighting.maxLights` is raised to 501: PlayCanvas's default of 255
silently drops the remaining lights (the first run of this suite showed dark
holes); 24×4×24 cells, 255 lights per cell.

**Particles (`particles100k`).** Each engine draws the fountains its own usual
way, and its particle clock advances 1/60 s per rendered frame:

- **Zorza.js**: its particle module (ARCHITECTURE §18): one particle kind with
  the scene, `addEmitter` per fountain. The CPU writes only the new particles'
  spawn records into a ring per emitter; the vertex shader computes the motion
  in closed form. One draw per emitter; the dot is computed in the shader (no
  texture). The engine clock is `fixedDt: 1/60`.
- **three.js** (WebGPURenderer): three has no particle system, so the adapter
  does what three users do: it simulates on the CPU every frame, in `sync`,
  counted as engine CPU. Per fountain a ring of spawn records (birth time,
  life, start velocity; seeded RNG, directions uniform in the cone's solid
  angle) is filled on the rate's time schedule. Every live particle's
  closed-form position, size and colour are then written, compacted, into two
  instanced `vec4` attributes (position + size, RGBA), uploaded with
  `addUpdateRange` over the live part: 32 B × 100,000 ≈ 3.2 MB a frame. They
  are drawn as one instanced `Sprite` (`count` = live particles) with a
  `SpriteNodeMaterial` (`positionNode`, `scaleNode`, `colorNode` = the dot
  texture × the colour attribute), `AdditiveBlending`, `depthWrite` off, and
  `frustumCulled` off. That is the CPU-driven form of the instanced-sprite
  pattern in three's `SpriteNodeMaterial` documentation; `Sprite.count` exists
  only in the WebGPURenderer, so `three-webgl` throws on this scene (not
  measured).
- **Babylon.js**: one `GPUParticleSystem` per fountain. On WebGPU it runs
  `ComputeShaderParticleSystem` (a compute pass updates the particles); on
  WebGL2 it would run `WebGL2ParticleSystem` (transform feedback). Settings:
  `capacity` 31,000 with `emitRateControl` (30,000 slots = `emitRate` ×
  `maxLifeTime`; every particle lives its own life and dead slots are culled in
  the vertex shader, so 25,000 are alive). In the default mode, without it,
  every dead particle would respawn at once and all 31,000 would be alive. The
  rest: `createConeEmitter(1, 2 × spread)` with `emitFromSpawnPointOnly` and
  `radiusRange` 1, `minEmitPower`/`maxEmitPower` = the speed range, `gravity`,
  a size gradient (0.14 → 0.05), a colour gradient, `BLENDMODE_ADD`, billboard
  mode ALL, and the dot as a `RawTexture`. Babylon steps particles by
  `updateSpeed` × the scene's animation ratio, which follows real frame time.
  So `scene.useConstantAnimationDeltaTime` fixes the ratio at 0.96, and
  `updateSpeed` = 1/57.6 makes one frame 1/60 s whatever the frame rate.
  `babylon-webgpu:snapshot=fast` was not run on this scene.
- **PlayCanvas**: its particle system is not wired into the adapter; the
  adapter throws on this scene (not measured).

### Clean and dirty launches

The same cell can measure very differently from one run to the next on a
shared laptop. On the reference machine (a fanless MacBook Air, M5 with 4
performance and 6 efficiency cores), Zorza's uncapped `instances100k` frame is
main-thread work: the shared scene update plus the engine's own transform and
cull passes, whose measured time accounts for the whole render call. How fast
that thread runs moves between launches: the identical shared update took 2.3
to 5.6 ms per frame and a fixed arithmetic loop on the same thread 2.5 to
8.6 ms, depending on other load, on the core the thread lands on and on the
heat. In one series of launches, ten or four busy processes cost 15–25 % of
the frame rate and another process rendering on the GPU 15–50 %; a killed GPU
process before the launch and the engine that ran before it made no visible
difference (that series ran in a fixed order, so heat and contention were not
separated). So every launch records the state of the machine around it:

- **other processes' CPU**: CPU time every other process used during the
  launch, from `ps` before and after (cores on average, and the busiest ones);
- **GPU busy before the launch**: the GPU driver's utilisation while none of
  our browsers runs (macOS IOAccelerator statistics);
- **power limits**: a CPU speed limit, a thermal warning, battery power or low
  power mode reported by the OS;
- **reference workloads** (`bench/harness/calibrate.ts`): a fixed loop on the
  page's main thread and a fixed GPU compute burst (timed with timestamp
  queries), right before and right after the windows, with the loop paused;
- **the shared scene update** in uncapped windows: identical code in every
  engine, run on the main thread every frame, so a probe of the thread's speed
  during the window itself (capped windows are left out: under vsync a lightly
  loaded CPU clocks down on its own).

A launch is **dirty** when other processes used more than 0.5 cores, the GPU
was more than 10 % busy before it, the OS reported a limit, a reference
workload ran more than 10 % (CPU) or 15 % (GPU) slower than the best of the
run, or (uncapped, where the update costs at least 0.2 ms) the shared update
ran more than 30 % slower than in the same engine's best launch of that scene
and resolution (per engine: what an engine does on the same thread changes the
update's cost through the caches). A dirty cell is measured once more at the end of its repetition
(`--requeue N`, default 1); a clean result replaces it. The report judges
every launch against the best reference of the whole run, uses clean launches
only, marks a cell with no clean launch **DIRTY** together with what was
wrong, and counts the dirty launches in its header.

`--strict` is for publishable runs: it refuses to start unless the machine is
quiet for 3 s (the same limits, every other process counted), takes the
reference from the empty page before the first cell, and never keeps a dirty
figure: it waits for the machine to become quiet again (`--quiet-wait`
seconds, default 300) and measures the cell again, and stops the run if that
does not happen.

## Reading the numbers

- Ratios in the summary are competitor ÷ Zorza for times and Zorza ÷
  competitor for frame rates: **> 1× means Zorza.js is better**.
- In a merged report (`--merge`) every ratio uses the Zorza row measured in
  the same run as the competitor (marked `ref`). Rows from different runs are
  not compared directly: the machine's state moves between runs (the `null`
  rows show by how much). On the reference machine the shared scene update,
  which is identical code, has measured 2–4× slower in the capped launches of a
  quieter re-run while every uncapped frame rate rose, which fits the CPU clocking down
  under vsync when the machine is idle (inferred, not measured).
- Many competitor cells span 2–5× between repetitions; treat frame-rate
  differences under about 1.5× whose ranges overlap as ties.
- Engine CPU in a capped run is the clean CPU cost. Uncapped frame rate folds
  CPU and GPU together (whichever bounds the frame, plus Chrome's own
  presentation work); the GPU column says which side is heavier.
- The M5 GPU clocks down when lightly loaded, so capped GPU times are
  inflated; the uncapped GPU column is the one to compare.
- The GPU span (first pass begin to last pass end) is only an exclusive
  per-frame cost when the scene is GPU-bound. At high frame rates successive
  passes and frames overlap on this tile-based GPU, the span exceeds the frame
  interval (static10k: 1.1 ms span at 0.23 ms per frame) and the timer gets few
  samples (it skips frames whose readback is still busy). Check `msPerFrame`,
  `gpuPassSum` and the sample count in the JSON before leaning on a GPU ratio;
  where `msPerFrame` ≈ span (instances100k, roughly skinned200) it is solid.
- The machine these numbers come from may be shared; check the background
  load recorded in the results before trusting small differences.

# Physics suite (`bench/physics/`)

The engine's rigid-body module (`src/physics`, TypeScript) against Rapier 3D
(`@dimforge/rapier3d-compat` and its SIMD build `@dimforge/rapier3d-simd-compat`),
Havok (`@babylonjs/havok`, the WebAssembly build Babylon.js uses), Jolt
(`jolt-physics`, single-threaded `wasm-compat` build) and cannon-es (pure
JavaScript). The engine's module runs through `physics/adapters/engine.ts`
(engine id `engine`); its download size is that of `physics/entries/engine-size.ts`,
which bundles the module's whole public entry point. Same entry point:

```
node tools/bench.ts --suite physics [--physics-engines a,b] [--physics-scenes a,b] [--physics-phases tune,node,heap,browser,profile,settle] [--reps 3] [--no-browser]
node tools/bench.ts --suite all          # rendering, then physics (the default)
node tools/bench.ts --suite render       # rendering only
```

Output: `bench/results/<name>-physics.json` and `.md`, raw runs and the tuning
log in `bench/results/raw/<name>-physics/`.

**Licences.** Rapier: Apache-2.0. Havok: the npm package `@babylonjs/havok`
1.3.14 is published under the MIT licence (its `LICENSE` file, © 2023
Babylon.js); its WebAssembly binary is only ever fetched into the git-ignored
`bench/.vendor/` and copied into the git-ignored `bench/.out/`, never committed.
Jolt (JoltPhysics.js): MIT. cannon-es: MIT.

| Path | Role |
| --- | --- |
| `physics/scenes.ts` | The neutral scene description: bodies (box, cylinder, sphere), poses, masses, velocities, ball joints, ray sets, outcome checks. |
| `physics/runner.ts` | One run, the same in Node and the browser: build (not timed), step N × 1/60 s timing every step and the ray casts separately, evaluate the checks, hash the final poses. |
| `physics/adapters/*.ts` | One adapter per engine; `entries/*.ts` bundle them for the browser. |
| `physics/node-run.ts` | One run per Node process (`--expose-gc`), JSON on stdout. |
| `physics/page.ts`, `pages/physics.html` | The browser page. |
| `physics/suite.ts` | Tuning, Node and browser runs, heap, profile, settle analysis, report. |
| `physics/overlap.ts` | Residual interpenetration from final poses, one routine for every engine (tested in `test/bench/overlap.test.ts`). |

**Scenes** (real-world scale: metres, kilograms, gravity 9.81; one friction
and one restitution per scene for every body — 0.5 and 0 unless the list below says
otherwise — so every engine's combine rule gives the same coefficient; fixed
step 1/60 s):

| Scene | Content | Steps |
| --- | --- | --- |
| `pile1000` | 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a walled 10 m pen | 600 |
| `rest2000` | 2,000 boxes resting on the ground, not touching each other (sleeping and idle cost) | 600 |
| `cylinders200` | 200 thin cylinders (radius 19.5 mm, height 3.3 mm, 11.5 g) poured onto a 2 m slab | 600 |
| `pour` | the same thin cylinders, 200 of them poured in random orientations from 15–25 cm into one dense heap on a 1 m slab with a 4 cm rim: ten every sixth step from step 0, thrown down at 1 m/s; friction 0.5, restitution 0.2 | 1,200 |
| `bin` | 1,000 boxes (0.5 m, 125 kg) dropped as ten 10×10 layers into an 8 m bin with 4 m walls (7.5 m inside), about five layers deep once settled; friction 0.6 | 1,200 |
| `cylinderstack20` | a stack of 20 of those cylinders: does it stand after 10 s, how far did the top move, did it sleep | 600 |
| `boxstack10` | a stack of 10 boxes, same questions | 600 |
| `disc`, `disc-ccd` | a 4 cm disc (4 mm thick, 12 g) thrown face-first at 10 m/s at a 2 cm plate 1 m away, continuous collision off / on | 60 |
| `rays1000` | 100 ray casts per step among 500 static boxes and 500 falling spheres | 300 |
| `chain20` | 20 links (0.2 m, 0.5 kg) on ball joints from a fixed anchor carrying a 20 kg weight, released horizontally | 600 |

"Stands" = the top element moved less than half a cylinder radius (cylinders) or an
eighth of a box (boxes) sideways, the stack lost less than two elements of
height (sinking and interpenetration included) and nothing tilted more than
10°. The disc tunnels when its centre ends beyond the plate's far face.

**Shapes.** Every engine has a native cylinder except cannon-es, whose
`Cylinder` is a 16-sided convex polyhedron. Jolt's cylinder has a convex
radius; it is set to 0.5 mm because Jolt's default (5 cm) is larger than the
cylinder.

**Configurations.** `default`: each engine's documented defaults for solver
iterations and substeps. `tuned`: the cheapest setting, in a fixed list of
increasing cost per engine (`CANDIDATES` in `suite.ts`), at which both stacks
stand and the disc does not tunnel (with the engine's continuous-collision
option on where it has one). The lists include each engine's iteration and
substep knobs, and for Rapier (`lengthUnit`) and Jolt (`mPenetrationSlop`) the
documented tolerances for small objects, because their metre-scale defaults
are coarser than a 3.3 mm cylinder. Havok's flat `HP_*` interface exposes no
solver or continuous-collision setting, so it has one configuration;
cannon-es has no continuous collision.

**Measured.** Milliseconds per step (median, p95, max, and the median of the
second half of the run, when piles have settled), in Node (one fresh process
per run) and in headless Chrome (default settings, the performance scenes);
ray-cast time separately; time to first step (Node: module load +
WebAssembly instantiation + scene build + first step; browser: from navigation
start, download included); JS heap and ArrayBuffer (WebAssembly memory) growth
over 2,000 steps of `pile1000` between forced GCs (Node); download size
(minified bundle plus separate `.wasm`, gzip -9); whether repeated runs give
bit-identical final poses (FNV hash of every dynamic body's float32 pose);
where the engine's step time goes (V8 CPU profile, self time per function of
`src/physics`). Engines are interleaved with a rotating order and every
measurement is repeated (`--reps`, default 3).

The final-pose hashes compare runs within one environment, not Node with the
browser: the scenes compute start rotations with `Math.sin`, `Math.cos` and
`Math.hypot` in the environment that runs them, and Node 26 and Chrome 158
round some sines and cosines differently in the last bit. Built in Chrome 158,
58 of `pile1000`'s 1,000 boxes, 14 of `cylinders200`'s 200 cylinders and 77 of
`bin`'s 1,000 boxes start from a pose that differs from Node 26's, so those
runs end elsewhere; every other scene starts identical (measured 2026-12-01).
Given the same start poses as numbers, Zorza's module ends bit-identical in
both (ARCHITECTURE.md §12, Determinism).

**Settling piles** (`pour`, `bin`, and the same columns for `pile1000`,
`cylinders200` and `rest2000`; phase `settle`). Per engine, in its default
configuration and in its tuned one — or, where no candidate passes the
tuning, the strongest one tried; on the box scenes, a configuration that sets
a small-object tolerance (Rapier's `lengthUnit`, which also scales its sleep
threshold, or Jolt's `slop`) runs once more without it — one analysis run reads every body's pose
after every step, outside any timing, and `--reps` timing runs measure the
steps. The analysis run splits the timing runs' steps into the **active**
phase (from the first impact until every body sleeps) and the **settled**
phase (every body asleep by the engine's own state), median and p95 each. It
also reports: the last impact (a body's velocity changing by more than 0.3 m/s
in one step; free fall changes it by 0.16 m/s); how long after it every body is
asleep for good by the engine's own sleep state, and, independently of the
engine, by speed alone (every body under 5 mm/s and 0.05 rad/s from then on,
from pose differences between steps); bodies awake at the end; where bodies
ended that are not resting inside: entirely below the floor's top (through
it), with the centre below it (sunk into it), past a wall after crossing it
below the wall's top (through it), outside after crossing above the wall's top
(over it — in `bin`, boxes of the top layers that start overhanging a wall's
inner face can land on its top edge and topple out), or off the floor; and the
residual interpenetration of the final poses. The settled-phase step time is the cost
of an asleep world (`rest2000` gives it for 2,000 bodies that all sleep).

**Over many seeds** (phase `seeds`, not run by default: `--physics-phases
tune,seeds --seeds 12 --seed-timing 3 --physics-jobs 4`). A settled pile is
chaotic at the 0.1 mm level — a start position moved by 1e-12 m can change its
deepest residual overlap by half — so one draw cannot say whether an engine
reaches a threshold. `pour`, `bin`, `pile1000` and `cylinders200` take a seed:
seed 1 is the scene as defined (for `pour` and `bin`, identical to the
engine's own acceptance scenes); the others draw other start positions and
orientations from the same rules (`bin`: each box moved up to ±2 cm sideways
and yawed within the same ±1 rad) and shuffle the creation and drop order.
Per engine, in its default configuration and in its tuned one, the report
gives each measure's median, 10th–90th percentile and worst case over the
seeds, and the fraction of seeds that meet each threshold: deepest overlap
≤ 0.1, 0.5 and 1 mm, everything asleep within 3 s of the last impact, nothing
lost. It also says which configurations keep both stacks standing, since a
configuration that lets the 20-cylinder stack fall is no equal-correctness
reference. Analysis runs measure no time and may run side by side
(`--physics-jobs`); the step times come from separate timing runs of the first
`--seed-timing` seeds, one process at a time.

**Residual interpenetration** (`physics/overlap.ts`) is measured from the
final poses alone, with one routine for every engine and against the scene's
nominal shapes: for each pair of bodies whose bounding spheres touch, the
penetration depth — the shortest translation that separates them, i.e. the
minimum over unit directions n of h_A(n) + h_B(−n) with exact support
functions. For two boxes the minimum lies on one of the 15 separating-axis
candidates and is computed exactly; for pairs with a cylinder the minimum is
found numerically (642 well-spread seed directions plus the shapes' own axes,
refined by Nelder–Mead on the sphere with restarts). Every evaluated
direction is an upper bound of the true depth, so this can only over-report;
`test/bench/overlap.test.ts` checks it to 0.001 mm on hand-built overlaps of
known depth (box face on face, box edges crossing, a box corner in a face,
thin cylinders cap on cap, cap on a box face, rim into a face, side against
side, rim against rim) and against the exact box result on 400 random box
pairs. The report gives the deepest pair and the number of pairs deeper than
0.1, 0.5 and 1 mm, and the same over flat contacts only (face on face, cap on
cap or on a face), where rounded collision shapes play no part.

Engines do not all collide the nominal shapes. The suite probes it, per
configuration: a plate resting flat on three box faces, on three upward box
corners and on three upward thin-cylinder rims, and how far below the nominal
top it settles. On the faces every engine stays within 0.05 mm; on the box
corners Jolt's plate settles 17–20 mm lower (depending on its solver
settings) and Havok's 11 mm, Rapier's and cannon-es's within 0.06 mm. Jolt
rounds box collision shapes by a convex radius (5 cm by default), and the
Havok result suggests a rounding of its own; the probe measures the effect,
not its cause. Corner and edge contacts of those two engines therefore show
that much overlap against the nominal boxes even with a perfect solver, which
is why the flat-contact columns are given separately.

The `pour` and `bin` definitions reproduce the engine's own acceptance scenes
of the same names exactly (body count, sizes, masses, initial poses and
velocities, the spawn schedule), except that `pour`'s rim takes friction 0.5
like everything else (the original gives it 0.6, which combines to 0.55 with
the cylinders under a geometric-mean rule); a cylinder only reaches the rim if
it is thrown out of the heap. Both definitions start with overlaps: `pour`
spawns some cylinders of a batch inside each other (46 pairs deeper than
0.1 mm, up to 19 mm) and `bin` places the outermost boxes of the shifted
layers up to 5 cm into a wall (41 pairs). Every engine starts from the same
state and has to resolve them; the report prints these initial overlaps.

# Quality suite (`bench/quality/`)

The benchmark measures speed; this suite measures the picture. A set of public
glTF test models, each chosen because it isolates one feature, is drawn by
Zorza and by two reference engines under the same camera, lights and tone
mapping, and the pictures are compared pixel by pixel. Its job is to show
where Zorza's picture differs from the references', feature by feature;
nothing in it is timed, so machine load only makes a run slower.

```
sh bench/fetch-models.sh                               # once: the models into bench/.models (git-ignored, 48 MB)
node tools/bench.ts --suite quality                    # all 44 cases × 3 engines, ≈10 min
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

Options: `--models a,b` (names from `quality/models.ts`; default all),
`--res WxH` (default 1280x960), `--out <name>`, `--retries N` (failed launches,
default 2), `--skip-build`, `--tolerance-from <run>` (judge by the tolerance an
earlier run of the same size derived, for a run with fewer than five
calibration models), `--previous <run>` (name the reference pictures that
differ from that run's: *Pictures that change between runs*, below),
`--launch-when '<shell command>'` (every browser launch waits until the
command exits 0, for a GPU that other work shares), `--references a,b` (the
two engines Zorza is compared with and with each other, default
`three-webgpu,babylon-webgpu`; `three-webgl` is the one other the page draws,
for the measurement in *Fog*, below, and is not a reference). Output:
`bench/results/<name>-quality.json` and `.md`, the three screenshots and three
difference images of every model in `bench/.shots/<name>-quality/<model>/`
(more for an engine marked unsteady: `<engine>-2.png`, `-3.png` and their
differences), and the per-model records as they are made in
`bench/results/raw/<name>-quality/models.json`, which alone keep each
comparison's per-tile sums. The suite is not part of
`--suite all`, which is the timing suites. The header of every report records
the machine, the GPU adapter, the browser and its flags, the hash of `src/`,
`shaders/` and `tools/pack/`, the vendor versions and the models' commit. A
software adapter is reported and warned about, not refused: all three engines
draw on the same adapter, so the pictures still compare, but they are not this
machine's GPU.

| Path | Role |
| --- | --- |
| `quality/models.ts` | The model list: name, the feature it tests, why it is in the set, the view, which models calibrate the tolerance and which engines are unsteady on which model; the cases that draw a listed model again with copies at depth and fog, or side by side and scaled per axis; the extensions that cannot change the picture; the pinned commit. |
| `fetch-models.sh`, `quality/glb-from-gltf.ts` | Downloads the listed models, each with its `LICENSE.md` and `metadata.json`, at that commit; assembles the GLB of a model that exists only as `.gltf` (tested in `test/bench/quality-glb-from-gltf.test.ts`). |
| `quality/fit.ts` | Camera, lights, animation moment and the copies (at depth, or side by side and scaled per axis), computed in Node from the GLB itself (tested in `test/bench/quality-fit.test.ts`, `quality-fog.test.ts` and `quality-scale.test.ts`). |
| `quality/fog.ts`, `quality/fog-recipe.ts` | The fog each reference adapter gives its engine; the fog colour an HDR-mixing engine needs to match three.js's WebGLRenderer, and what it cannot match (`node bench/quality/fog-recipe.ts`; tested in `test/bench/quality-fog.test.ts` and `quality-fog-recipe.test.ts`). |
| `quality/adapters/*.ts`, `quality/entries/*.ts` | One adapter per engine and one bundle entry per reference, and one for three.js's WebGLRenderer, which only a run with `--references` draws. |
| `quality/page.ts`, `pages/quality.html` | The page: one engine, one model, one still picture. |
| `quality/metrics.ts`, `quality/verdict.ts`, `quality/report.ts` | Picture comparison, tolerance and verdicts, the report (tested in `test/bench/quality-*.test.ts`). |
| `quality/suite.ts` | The driver: pack, launch, photograph, compare, judge, write. |

**Models.** The Khronos glTF Sample Assets
(https://github.com/KhronosGroup/glTF-Sample-Assets) at the commit pinned in
`quality/models.ts`. Nothing of them is committed: each model has its own
licence (CC0-1.0, CC-BY-4.0, one part of one model CC-BY-NC-4.0, some with
Khronos or Cesium trademarks), which the report lists per model from the
model's `metadata.json`. Only the binary variant is used, because
`tools/pack.ts` reads GLB and all three engines must get the same file; a
model that exists only as `.gltf` would be rejected for its container, which
says nothing about its feature. One such model is in the set,
`TextureTransformTest` (`container: 'gltf'` in `quality/models.ts`):
`fetch-models.sh` downloads its `.gltf` and the files it names and assembles a
GLB from them byte for byte (`quality/glb-from-gltf.ts`), and all three
engines get that GLB. The 41 models cover plain metallic-roughness
PBR, normal maps and tangent handedness, texture coordinates and sampler
settings, alpha modes, emissive strength, unlit, texture transform, vertex
colours, clearcoat, transmission, volume, ior, specular, negative scale and
orientation, node animation, skinning, morph targets, a second UV set,
`EXT_mesh_gpu_instancing`, and one file that lists material extensions as
required. Models Zorza is expected to fail are in the set on purpose. Four
more cases draw three of these files again under other conditions (`model` in
`quality/models.ts`, which names the file; nothing more is fetched): three
copies at depth, without fog and with exponential-squared fog (*Fog*, below),
and four copies side by side, each scaled per axis, mirrors included
(*Per-axis scale*, below).

**Engines.** Zorza through `tools/pack.ts` and its public API (the pack reader,
`createScene`, `src/anim` for skinned models), as `adapters/zorza.ts` of the
benchmark uses it. The pack is made again in every run, by running
`tools/pack.ts` as a user does, and its warnings, the pack reader's warnings
and, when it refuses a file, its error are part of the result. The references
are three.js (`WebGPURenderer`, `GLTFLoader`) and Babylon.js (`WebGPUEngine`,
its glTF loader with every extension registered) on the GLB. Two references on
purpose: where they agree with each other and Zorza is further from them than
they are from each other, the difference is Zorza's; where they disagree with
each other, the model cannot judge.

**Equal conditions.** Everything an engine is given is computed once in Node
from the GLB (`quality/fit.ts`) and handed to the three pages as numbers, so no
engine's own idea of the model moves the camera.

- Camera: the nearest one that holds the eight corners of the box of the
  file's `POSITION` bounds (through node transforms, instances and joints),
  moved back by 12 %; 30° vertical field of view; the direction is per model
  (head-on for flat test cards, three quarters otherwise). Near and far planes
  one bounding-sphere diameter before and behind the centre.
- Lights: three point lights placed relative to the camera (a warm key from
  the upper right, a cool fill from the left, a white rim from behind), with
  the falloff of the benchmark's equalised settings, I / d² · (1 − (d/r)⁴)²,
  and Lambert diffuse. They stand four bounding radii from the centre, with
  intensity ∝ distance², so a model of any size gets the same irradiance at
  its centre. No environment, no ambient light, no shadows. Lights and
  cameras stored in a file are left out.
- Tone mapping Khronos PBR Neutral at exposure 1, sRGB output, black
  background, 1280×960 at device pixel ratio 1, 4× MSAA, anisotropy 8
  (`GLTFLoader` leaves textures at 1 and Babylon's loader at 4; the adapters
  set 8).
- The two differences the benchmark only records are removed: Zorza's
  background is set to black (`Scene.clearColor`) and its output dither is off.
- Animated models are photographed at one fixed time, 35 % of the animation's
  length (not a round fraction, where key frames tend to sit), with the same
  seconds given to every engine: three.js through `AnimationMixer.setTime`,
  Babylon.js through a paused animation group and `goToFrame`, Zorza by
  advancing an animation graph with one layer per clip, each after the first
  masked to the joints its clip moves (`clipMask`), so a file that animates
  each object on its own plays all of them. Babylon's loader would otherwise
  start the first animation on its own clock; that is switched off.
- Culling is off in the references, so a pose that leaves its rest bounds is
  still drawn.

Two settings were found by running the suite, not known beforehand:

- **Light distance.** Every engine stops the inverse-square falloff from
  growing below some distance, and not the same one: three.js below 0.1 units
  (`LightUtils.js` clamps d² at 0.01), Zorza below 0.01 (`forward.wgsl.ts`
  clamps d² at 1e-4). `MetalRoughSpheresNoTextures` and `BoomBox` are a few
  centimetres across; with lights four radii away, three.js's pictures had
  6.1 % and 5.8 % of the frame lit against 26.1 % and 7.8 % in Babylon.js, and
  the two references differed by a mean of 79.72 and 30.72. No light now stands
  nearer than 1 unit, and they differ by 3.87 and 4.22.
- **Babylon's specular anti-aliasing.** Its glTF loader turns on
  `enableSpecularAntiAliasing` for every material, which widens highlights
  where the normal-mapped normal varies within a pixel. three.js widens by the
  geometry normal only. Zorza widened by the geometric normal with another
  formula when this was measured; it now averages the distribution over the
  pixel and leaves roughness alone (ARCHITECTURE §7).
  With it on, the references differed on the twelve calibration models by up
  to mean 6.84 and local 32.61 (`NormalTangentTest` 32.61,
  `NormalTangentMirrorTest` 25.84), and Babylon lit a red triangle of the base
  colour on `DamagedHelmet`'s visor that three.js and Zorza leave dark. With
  it off they differ by up to 6.17 and 18.46 (those two models: 13.30 and
  12.02) and the triangle is dark in all three. The adapter switches it off.
  On a file with transmission the loader's transmission helper turns it on
  again from a deferred callback; the adapter waits for that callback before
  switching it off, and a frame drawn with it on fails the launch
  (*Pictures that change between runs*, below).

**What could not be equalised.** Each of these stays as the engine has it; the
report lists them too.

- Where MSAA is resolved: Zorza and three.js resolve the HDR samples and
  tone-map the result; Babylon.js tone-maps every sample in the material and
  resolves display values. It acts on edge pixels.
- Scene colour: Zorza renders into `rg11b10ufloat`, three.js into half
  floats, Babylon.js straight into the 8-bit canvas.
- Vertex data: Zorza quantises positions and UVs to 16 bits of the mesh's
  range and normals and tangents to 16-bit octahedral pairs; the references
  keep the file's floats.
- Mipmaps: each engine builds its own mip chain.
- The multiple-scattering compensation of the specular term. All three
  multiply the direct specular term by 1 + f0 (1 / E − 1), E the directional
  albedo of the specular lobe (Turquin 2019), and each gets E its own way:
  three.js from a 16×16 half-float table (`DFGLUT.js`, used by
  `PhysicalLightingModel.js`), Babylon.js from a 256×256 8-bit RGBD image
  (`brdf.useEnergyConservation`, on by default), Zorza from an analytic fit
  (ARCHITECTURE §7). Measured against E integrated numerically
  (`tools/brdf-fit.ts`) as the share of uniform light a white metal reflects
  with each, which is 100 % for an exact E: 88.8–113.0 % with three.js's
  table read with bilinear filtering (too little at roughness 1 and N·V 1,
  where it clamps to its last texel centre; at most 100.8 % for N·V ≥ 0.1),
  98.5–110.6 % with Babylon's decoded as its shader code reads it (at most
  101.7 % for N·V ≥ 0.1; reconstructed offline, not checked against its
  pictures), 97.6–99.98 % with Zorza's fit for N·V ≥ 0.003, which is never
  below E by construction.
- Highlights narrower than a pixel. three.js widens roughness where the
  geometry normal varies within a pixel, Babylon.js does where the
  normal-mapped normal does (switched off, above), Zorza averages the GGX
  distribution over the normals the pixel holds, from the geometric normal
  (ARCHITECTURE §7).
- The far plane: Zorza's projection has none; the references get the fitted
  far distance.
- Zorza's culling of chunks and of dynamic instances cannot be switched off
  through its public API.
- Blend order: each engine sorts blended surfaces by its own rule.
- Animation sampling and skinning are each engine's own code.
- No engine has an environment. A material feature that shows mostly in
  reflections (clearcoat, a smooth metal) is tested only by what three point
  lights reveal of it; most of `DamagedHelmet` is black in all three pictures.

They were not measured one by one. Their combined effect between the two
references is the noise floor below. One was seen on its own: on
`DamagedHelmet`'s dark visor Babylon.js reads 6–9 of 255 where three.js and
Zorza read 1–3 (green and blue of two sampled patches), while on three lit
patches of `CesiumMan`, a non-metal, the three engines read within 2.1 of 255
of each other.

**Every launch proves it rendered.** One Chrome launch per model and engine.
A launch gives a picture only when the page reported no error, no WebGPU
device was lost (`harness/health.ts`), the frame has at least 0.2 % lit
pixels, and the same moment drawn and photographed again gives the same
picture (no channel of any pixel more than 2 of 255 apart; up to four
pictures are taken, which a texture that uploads late would need). Each
picture is drawn twice across an animation frame first, for the reason the
benchmark's end check does it. A failed launch is retried (`--retries`), the
same failure twice in a row is taken as the engine's answer, and a model with
a picture missing is never compared as if it had one: its verdict is `no
picture`. In the first full runs (119 launches each) no launch failed, and
the least lit picture had 5.9 % of the frame lit.

**Measures.** All in display values, 0–255 per channel, at full resolution
(`quality/metrics.ts`). A pixel is *covered* when it is lit (luminance over
12, the benchmark's measure) in at least one of the two pictures.

- **mean**: mean absolute channel difference over the covered pixels. The
  background is black in every engine, so a mean over the whole frame falls as
  the model fills less of it; this one does not.
- **local**: the highest mean absolute difference of any 32×32 tile. A
  feature that fails on one part of a model moves the mean little and this a
  lot: `MorphStressTest`, whose morph targets Zorza ignores, has mean 2.04 and
  local 56.94 against three.js.
- Reported beside them: the shares of covered pixels whose largest channel
  difference exceeds 8, 32 and 96, the largest difference, and over the whole
  frame the mean, the RMS and the PSNR.
- A difference image per pair: |a − b| per channel, times 4.

**Tolerance and verdicts.** Twelve models are marked as calibration models in
`quality/models.ts`, by feature and before any picture existed: static models
that use only core glTF 2.0 features, which both reference loaders implement
(the metallic-roughness, normal-map, texture-coordinate, sampler and
alpha-mode models). On those both references are right, so what they show
between themselves is what two correct renderers have. (The twelve pairs of
pictures of the first run were looked at: the two references show the same
result for the feature on every one. Where they differ visibly is the size of
highlights on smooth metal: on a metal sphere of `NormalTangentTest` Babylon.js
has 2 pixels brighter than 128, three.js 194 and Zorza, which widened
roughness then (ARCHITECTURE §7), 304, and `BoomBox`'s aerial, a thin metal
rod, is a bright line in three.js and Zorza and all but invisible in
Babylon.js.) The tolerance is the
largest value in that sample, measure by measure, with nothing added
(`quality/verdict.ts`). A run with fewer than five calibration models has no
tolerance of its own and takes one from an earlier run (`--tolerance-from`).
First full run (2026-11-30, i7-12700K, RTX 4070 SUPER, Chrome 158 on Linux,
three 0.187.0, Babylon 9.38.0), three.js against Babylon.js:

| calibration model | mean | local |
| --- | ---: | ---: |
| MetalRoughSpheresNoTextures | 3.87 | 12.26 |
| MetalRoughSpheres | 3.47 | 9.86 |
| DamagedHelmet | 6.17 (limit) | 16.61 |
| BoomBox | 4.22 | 18.46 (limit) |
| NormalTangentTest | 2.24 | 13.30 |
| NormalTangentMirrorTest | 2.09 | 12.02 |
| CompareNormal | 2.04 | 7.64 |
| TextureCoordinateTest | 3.17 | 4.85 |
| TextureSettingsTest | 2.49 | 5.48 |
| TextureLinearInterpolationTest | 0.49 | 3.71 |
| TextureEncodingTest | 1.79 | 7.85 |
| AlphaBlendModeTest | 1.91 | 6.19 |

So a pair agrees when its mean is at most 6.17 and its local at most 18.46.
The pictures are deterministic: a second run gave identical numbers for all
118 pairs of pictures (one model's reference picture was later seen to
change between runs, `CompareIor` in Babylon.js, until the adapter pinned
the cause: *Pictures that change between runs*, below). Per model and
reference:

- **agrees**: Zorza is within the tolerance of this reference wherever this
  reference judges it (everywhere, when the references agree on every tile;
  *Where the references disagree*, below); the model as a whole agrees when
  that holds for both, and is marked `†` when that went through a group of
  disputed tiles.
- **differs**: the model is judged and Zorza is not within the tolerance of
  this reference where it judges it.
- **reference disagreement**: the references differ from each other by more
  than the mean limit, or on every covered tile, or on a group of tiles that
  no reference whose loader handles the file's extensions can judge. The
  model cannot judge; the note gives the distances.
- **not packed**: `tools/pack.ts` refused the file; its error is in the row.
- **no picture**: one of the three launches gave no valid picture. With one
  reference missing, the pair that exists is still measured and reported, but
  one reference alone cannot say whose a difference is.
- **not judged**: the run has no tolerance (fewer than five calibration
  models, and none taken from an earlier run).

**Where the references disagree** (owner decisions 18 and 19 in
ARCHITECTURE; `quality/verdict.ts` `judge`). Two references that differ by
more than the tolerance over part of a picture leave the rest of it
judgeable, and their disagreements are mostly local: in the release
0.2.0 run, `TransmissionTest`, `CompareTransmission`, `CompareVolume` and
`CompareIor` had 3, 12, 3 and 0 tiles on which three.js and Babylon.js
were more than local 18.46 apart, 0.6, 3.1, 0.7 and 0 % of their covered
pixels, and on `CompareTransmission` the largest group lies on the
alpha-blended bowl, which the two engines blend differently, not on the
transmissive one. The rule, in the order it is applied:

1. The references against each other over the whole picture: a mean
   above the mean limit gives `reference disagreement`, as before.
2. A 32×32 tile, the local measure's, is *disputed* when the references'
   mean difference on it exceeds the local limit (a sliver at the frame's
   edge, which the local measure skips, never is). Disputed tiles that
   touch, corners included, form a group. The references' pictures alone
   decide this, before Zorza's is looked at.
3. Every covered tile disputed: `reference disagreement`, since nothing in
   the picture shows that the engines drew the same scene under the same
   conditions. A tile is covered when it holds a covered pixel.
4. Outside the disputed tiles Zorza is judged against each reference as
   before: the mean over the covered pixels there, the local over the
   tiles there, against the tolerance.
5. Each group has as candidates the references whose loader handles every
   extension in the file's `extensionsUsed` that can change the picture
   (all but `KHR_xmp`, `KHR_xmp_json_ld`, `KHR_lights_punctual`, whose
   lights the suite leaves out, and `KHR_materials_variants`, whose default
   the suite draws; `quality/models.ts` `NEUTRAL_EXTENSIONS`). Each adapter
   reports what its loader registered: three.js the names in its parser's
   `plugins` and `extensions`, Babylon.js `registeredGLTFExtensions`, which
   `quality/entries/babylon-webgpu.ts` hands it. No candidate: `reference
   disagreement`, naming the groups and the extensions. Otherwise the
   group is judged against the candidate Zorza is nearer to by the mean
   over the group's covered pixels, and its pixels and tiles count in that
   reference's mean and local only. A tie in that mean is broken against
   Zorza, as decision 19 makes every open choice: the candidate it is
   further from by the local takes the group, and on a tie in both the
   first in the suite's order (three.js). Zorza's two comparisons seldom
   cover exactly the same pixels, so a tie is rare in a run; one arises
   where the references agree on a group's covered pixels and differ only
   on its unlit ones.
6. Per reference, `agrees` when everything judged against it is within the
   tolerance; the model agrees when both do. An agreement that went
   through a group is marked `†`, and its note gives each group (tiles,
   first tile, the reference taken, Zorza's local there) and the groups'
   share of the covered pixels, which is measured in the references'
   comparison. A model that differs gets the same note, unmarked.

On a disputed tile one reference is the odd one out, and Zorza within the
noise floor of the other is two independent renderers agreeing, which is
what the tolerance was read from; the third engine is missing as a
witness, hence the mark, and ARCHITECTURE §11's rule that a `†` agreement
counts for a feature only when the change lists each group, the reference
taken and what the two references draw differently there. Where Zorza's
code follows one reference's (its planned glass follows three.js's
refraction), a group taken with that reference agrees by construction;
it still counts, because a model on which both references agree on the
same feature guards it (`AttenuationTest` for the glass), and the change
names those groups. A group is one
dispute with one cause (blend order on one bowl, transmission on another),
so the reference is chosen per group, not per model, and the nearer one is
taken so that the pictures fix the choice rather than a search for a
passing one. Nothing is loosened: outside the groups the rule is the old
one, inside a group the bar is the full tolerance against one reference,
and a model that was not judged now is, on most of its picture.
`PotOfCoalsAnimationPointer` (not packed today) shows the extension rule
at work: three.js's loader has no `KHR_animation_pointer`, so it draws the
dome's texture transforms unanimated; the references are local 65.23
apart on 8 tiles where the dome refracts the coals (3.3 % of the covered
pixels; their mean, 6.07, is 0.10 under the mean limit), and those tiles
are judged against Babylon.js alone (synthetic pictures test it, since the
packer still refuses the file). Replayed on the release run's pictures the
rule gives exactly the figures above and turns `TransmissionTest`,
`CompareTransmission` and `CompareVolume` from `reference disagreement`
into `differs` (Zorza draws their glass opaque, local 54–164 outside the
groups), and changes no other verdict.

The first full run under it (2026-11-30, the machine and versions of the
first full runs) did the same. Every whole-picture pair of first pictures
gave the release run's numbers, the tolerance was again mean 6.17 and
local 18.46, and against the rule before, which the report prints beside
each verdict, only those three models changed: `TransmissionTest` has 3
disputed tiles in one group, taken by Babylon.js (Zorza local 28.80 there,
the references 22.85), and is judged outside them at mean 5.25, local
56.30 against three.js and 5.15, 53.89 against Babylon.js;
`CompareTransmission` 12 in three groups (one taken by Babylon.js on the
transmissive sphere, two by three.js on the blended bowl, where Zorza is
local 0.68 and 1.33 from three.js), judged outside at 16.07, 163.68 and
19.16, 161.12; `CompareVolume` 3 in one group taken by Babylon.js, judged
outside at 30.78, 163.52 and 31.85, 160.86. `CompareIor` differs under
both rules and has no disputed tile (one of its Babylon.js pictures agrees
with three.js within the tolerance on every tile), and no model agrees
through a group (no `†`). A second full run on the next engine tree, which
draws morph targets (later on 2026-11-30), gave the same three changes and
one more: all three of `CompareIor`'s Babylon.js pictures were the
commoner one, on which the references are local 23.88 apart on one tile,
so the rule before gives `reference disagreement` and the tile rule
`differs` (the tile taken by three.js, Zorza local 143.75 there); in the
first run its first Babylon.js picture was the rarer one and both rules
gave `differs`. The three morph models went from `differs` to `agrees`
under both rules, which is the engine's change, not the rule's.

**Pictures that change between runs.** Every picture's SHA-256 (of its RGB
bytes, `quality/suite.ts` `pictureHash`) is in the result record, and
`--previous <run>` names the reference pictures that differ from that
run's when both runs have the same models' commit, the same three.js,
`@babylonjs/core` and `@babylonjs/loaders` versions and the same size;
a different browser or GPU adapter is named beside the list, not refused,
and Zorza's pictures, which change with the engine, are not compared. A
run recorded before pictures were hashed has its pictures hashed from
disk, while they are there. A model whose reference picture changed is
marked `unsteady: [{ engine, seen }]` in `quality/models.ts` by whoever
reads the report; the suite then launches that engine three times for it
(`UNSTEADY_LAUNCHES`), each launch with its own stability check and
retries, and compares every pair of pictures. One launch that gives no
picture leaves the engine with none: a verdict on fewer pictures would
leave a choice open in Zorza's favour. Every choice the pictures leave
open is made against Zorza: its distance to that reference, per tile and
in the mean, is the largest over the pictures; the references' distance
to each other, for step 1 and for the disputed tiles of step 2, the
smallest over the pairs of pictures, so a tile is disputed only when it
is disputed in every pairing, and covered (step 3) when it is covered in
any. A changing picture therefore never disputes a tile, never fires a
gate that sets the model aside and never lowers Zorza's distance to a
reference (tested on random pictures), and a model that one of its
pictures alone would set aside can be judged. The verdict is not always
the strictest that one picture alone would give, though: a tile disputed
in one pairing only can be what joins two disputed tiles into one group,
and without it the two are groups of their own, each taken by the
reference Zorza is nearer to there. `test/bench/quality-verdict.test.ts`
builds the case: with one picture a row of three disputed tiles is one
group, which one reference takes, and the model differs; with both
pictures the middle tile is not disputed, the two ends go to different
references and the model agrees, as it does with the other picture
alone. Averaging was rejected: the per-pixel median of a picture with
two values is whichever came up more often, so it changes too.

`CompareIor` in Babylon.js was the first such model, marked `unsteady`
from 2026-11-30 until the cause was pinned (below). Over 45 launches in
fifteen runs made while the tile rule was built (2026-11-30; the two full
runs, and runs of that model alone) Babylon.js
gave two pictures: `8ab01582b08b…` 39 times (mean luminance 14.115,
three.js and Babylon.js local 23.88 apart) and `4a2b8cbb879d…` 6 times
(14.164, the release run's picture, local 13.77), in no order: of a run's
three launches the rarer picture came first in two runs, last in two, and
first and second in the first full run. The suspected cause was ruled out.
It was a race in the transmission helper of Babylon.js's glTF loader: it
sorts each mesh into an opaque or a transparent list in a deferred
callback (`Tools.SetImmediate` in `_addMesh`, `transmissionHelper.js` line
197), and a sphere sorted before its material's transmission was set would
be drawn into its own refraction texture. The adapter records the two
lists beside each picture's hash, and they were the same under both
pictures (the checker opaque, both spheres transparent). The pictures
differ only in the highlights of the sphere with ior 2.42, which are wider
in the rarer one, nearer three.js's. Of the 471 plain properties of the
three materials, their sub-surface settings and their textures, read in
one launch of each picture, one differs besides a counter of material
changes: `enableSpecularAntiAliasing`, on for the ior sphere's material
and the checker in the rarer picture and off everywhere in the other (the
counter, `_drawCacheVersion`, is one higher on those two materials, one
change more). The adapter switches it off after loading (above, *Babylon's
specular anti-aliasing*). The cause is in the same deferred callback, and
was traced: with a setter on those materials that logged its call stack
(an experiment, removed), the one launch of fifteen that gave the rarer
picture turned the property on for both materials from the helper's
callback, through `_classifyMeshMaterials` and `_getOrCreateAdapter` into
the constructor of `PBRMaterialLoadingAdapter`, which turns specular
anti-aliasing on (`pbrMaterialLoadingAdapter.js` line 37), under
Babylon.js's `setTimeout` batch of deferred callbacks. The helper keeps
material loading adapters of its own, so its first look at a material
makes a new one; when that callback runs after `AppendSceneAsync` has
resolved and the adapter has set its materials, the switch is undone for
the materials the helper looks at then. The adapter records the
materials that had it on when the picture was taken
(`specularAntiAliasingOn` in each launch's info): before the pin, every
launch that gave the rarer picture and recorded it (4 of the 6) named
those two materials, and no other launch that recorded it named any (84
of them in the two full runs). The race is not `CompareIor`'s alone,
since every file with transmission gets the helper (the five
transmission, volume and ior models and `PotOfCoalsAnimationPointer`),
but it showed on no other model; no calibration model uses transmission,
so the tolerance does not depend on it. Waiting for one
`Tools.SetImmediate` tick after `AppendSceneAsync` before setting the
materials (Babylon.js runs its pending callbacks in order from one queue,
so the helper's run first), tried as an experiment on the five
transmission, volume and ior models, gave `8ab01582b08b…` in all 15
`CompareIor` launches and left the other four models' reference pictures
unchanged.

The adapter pins it since 2026-12-01, the step a Babylon.js user who
switched the feature off and saw it come back would take: when the file
has a transmission helper, `load()` waits after `AppendSceneAsync` until
the helper has sorted every mesh that has a material (one tick at least,
more while a mesh is unsorted, an error in the page after ten) and sets
the materials only then. A sorted mesh is one whose material the helper
has made its loading adapter for, so no later callback makes another.
Files without transmission take the path they took before. Each launch
records the meshes still to sort when the loader resolved and the
materials whose anti-aliasing that sorting turned on (`deferredSorting`
in its info, `turnedAntiAliasingOn`): without the wait, those would have
it on in the picture. And `render()` throws, naming the materials, when
a material has specular anti-aliasing on after a frame, so a Babylon.js
version that turns it on some other way gives no picture rather than
another picture (seen to fire with one material's switch forced on after
loading). With the pin, on the machine and versions of the full runs:

- `CompareIor` gave `8ab01582b08b…` in all 24 launches of eight runs.
  In 4 of them the helper had the ior sphere and the checker still to
  sort when the loader resolved, and its sorting turned anti-aliasing on
  for their two materials (`glTF Logo Transmission IOR`, `checker`), the
  rarer picture's pair, at about the rate that picture came up before (6
  of 45); the wait put both off again before the first frame.
- A run of the twelve calibration models, the five transmission, volume
  and ior models and `PotOfCoalsAnimationPointer` gave each of the 36
  first reference pictures of the release 0.2.0b run to the bit, and
  derived the tolerance again: mean 6.173969898840365, local
  18.456705729166668, the release run's.

So `CompareIor`'s references are local 23.88 apart on one tile in every
run, the rule before gives `reference disagreement` and the tile rule
`differs` (the tile taken by three.js, Zorza local 143.75 there). The
`unsteady` mark was taken out after the eight runs in a row gave one
picture, so the suite launches Babylon.js once for it again; no model is
marked now, and the mark and the three launches stay for the next one.

The suite as built: `quality/metrics.ts` keeps per-tile sums and
covered-pixel counts in each `Difference` (`tiles`) and measures any set
of tiles (`regionDistance`; over every tile it is the covered mean and
the local measure, to the last bit); `quality/verdict.ts` has
`disputedTiles`, `tileGroups` (8-connected) and the steps above in
`judge`, with every picture pair's tile data and each reference's
extension list as input and the groups and the distances each reference
judged by in the judgement, and keeps the rule before as `judgeWhole`;
`quality/report.ts` the mark `†` and its footnote, the notes, a section
*Disputed tiles* with a row per model that has groups and the verdicts
the rule changed, a table of groups in each model's section, a line
"Rule before → after" for every model (the rule before on the first
picture of each engine), each picture's hash and the list of changed
reference pictures; `quality/suite.ts` the hashes, `--previous` and the
three launches; `quality/models.ts` `unsteady`, `UNSTEADY_LAUNCHES` and
`NEUTRAL_EXTENSIONS`; the three.js and Babylon.js adapters their
extension lists. The raw records keep the tile sums, the result file the
groups. Each step has a test on synthetic pictures
(`test/bench/quality-verdict.test.ts`: disputed tiles, slivers and
pairings; groups, corners and row ends; a group taken by each reference;
a tie in the mean, settled by the local and by the order; a group Zorza
is nearer to through a reference whose loader lacks an extension; each
gate; the mark and its note; a tile disputed in one pairing only, the
largest distance over an unsteady reference's pictures, the smallest
references' mean over its pairs, a tile covered in one pairing only, a
random check of them, and the split group above), and on 48 random models without a disputed tile the
two rules give the same verdict, note and distances.
`test/bench/quality-metrics.test.ts` checks the tile sums by hand and
`regionDistance` over every tile against the whole-picture measures at
five frame sizes, `test/bench/quality-report.test.ts` the report's new
parts, `--previous` and the model list's rules for `unsteady`.

**Fog.** Exponential-squared fog (three.js `FogExp2`, Babylon.js
`FOGMODE_EXP2`) is judged on cases that draw a listed model three times at
depth, so one picture holds the same materials under light, middle and heavy
fog. A case names the file it draws (`model`), its copies and its fog
(`quality/models.ts`); the fog is a colour, linear Rec. 709 and
scene-referred, and a density, with the materials drawn without fog
(`quality/fit.ts` `FogSpec`). The copies stand 1.5 bounding diameters apart
along the horizontal direction the camera looks in (`fit.ts` `copyOffsets`),
seen from above the horizon at a pitch where each shows above the one in
front (`test/bench/quality-fog.test.ts` checks that their boxes do not
overlap on screen), and camera and lights are fitted to the box of all three.
Only a model without animation can be copied. No case is a calibration model,
and the tolerance is still derived from the twelve (below).

| case | file, view | fog: density, colour (linear) | fog factor at the copies' centres | what it shows |
| --- | --- | --- | --- | --- |
| `AlphaBlendModeTestRow` | `AlphaBlendModeTest`, pitch 15° | none | – | the control: the placement alone, which all three engines must agree on |
| `AlphaBlendModeTestFog` | `AlphaBlendModeTest`, pitch 15° | 0.027 per unit, (0.25, 0.30, 0.38); `MatCutoff75` without fog | 0.300, 0.594, 0.817 | opaque (the bed and the opaque column), blended and masked materials; one masked material opted out |
| `UnlitTestFog` | `UnlitTest`, pitch 24° | 0.032 per unit, (0.25, 0.30, 0.38) | 0.344, 0.538, 0.707 | `KHR_materials_unlit` surfaces, fogged like lit ones |

Fully fogged, Khronos PBR Neutral shows the colour as sRGB (126, 139, 158). The background stays black: no engine fogs it.

What each engine does, read in the vendored sources (paths under
`bench/.vendor/node_modules/`; three 0.187.0, `@babylonjs/core` 9.38.0, WGSL
shaders, as WebGPUEngine runs them):

| | three.js WebGLRenderer | three.js WebGPURenderer (the reference) | Babylon.js WebGPUEngine, PBR material (every glTF material) |
| --- | --- | --- | --- |
| factor | f = 1 − exp(−density² d²), `fog_fragment.glsl.js:6` | f = 1 − exp(−density² d²), `nodes/fog/Fog.js:61`, built by `NodeManager.js:878-883` | visibility v = 1 / 2.71828^(d² density²), clamped to 0…1 (`ShadersWGSL/ShadersInclude/fogFragmentDeclaration.js:14-16`), then **v^2.2** for PBR materials (`fogFragment.js:6-8`, `toLinearSpace` = pow 2.2 unless `useExactSrgbConversions`, `helperFunctions.js:26-31`; off by default, `Engines/abstractEngine.pure.js:1236`); f = 1 − v^2.2 |
| distance d | view depth: `vFogDepth = - mvPosition.z` per vertex (`fog_vertex.glsl.js:4`) | view depth: `positionView.z` negated (`Fog.js:28`) | distance from the camera: `length` of the view-space position (`fogVertex.js:6`, `fogFragmentDeclaration.js:10`) |
| where it is mixed | after tone mapping and the sRGB encode, in display values: `meshphysical.glsl.js:227-232` and `meshbasic.glsl.js:108-113` run `tonemapping_fragment`, `colorspace_fragment`, `fog_fragment`, `premultiplied_alpha_fragment`, `dithering_fragment`; with a render target (post-processing) tone mapping is not inline (`WebGLPrograms.js:179-185`), the output colour space is the linear working space (:217) and so is the fog colour (`UniformsUtils.js:128-147`): the mix is in linear scene colour | before tone mapping, in linear scene colour: `NodeMaterial.setupOutput` (`NodeMaterial.js:1206-1222`, called at :539) mixes into the material output; with tone mapping or sRGB output the scene is drawn into a linear half-float target (`Renderer.js:1886-1906`, `needsFrameBufferTarget` :2932-2938) and a separate output pass tone-maps and encodes it (`_renderOutput` :2293) | before exposure, tone mapping and the encode, in linear scene colour: `pbr.fragment.js` :633-636 (`fogFragment` before `pbrBlockImageProcessing`; `imageProcessingFunctions.js:29-48`) |
| fog colour | converted to the output colour space, sRGB on the canvas (`WebGLMaterials.js:27`, `getUnlitUniformColorSpace`, `UniformsUtils.js:128-147`): a hex colour is mixed as its own display value, so full fog shows the hex exactly | the `Color`'s stored linear-sRGB values (`reference('color')`): full fog shows the tone-mapped colour | `scene.fogColor` taken as gamma-encoded and decoded with pow 2.2 for PBR (`materialHelper.functions.js:39-49`, `BindFogParameters(…, true)` at `pbrBaseMaterial.pure.js:1803`; `Color3.toLinearSpaceToRef`, `Maths/math.color.pure.js:601-611`, is pow(c, 2.2) unless exact, :6-8 and `Maths/math.constants.js:10`) |
| opt-out | `material.fog = false` (`WebGLPrograms.js:325`; default true, `MeshStandardMaterial.js:402`, `MeshBasicMaterial.js:231`) | `material.fog = false` (`NodeMaterial.js:77`; copied from a glTF material by `NodeLibrary.fromMaterial`) | `material.fogEnabled = false` or `mesh.applyFog = false` (`materialHelper.functions.js:595-596, 616`; `pbrBaseMaterial.pure.js:1456`) |
| unlit | fogged (`meshbasic.glsl.js:111`) | fogged (every node material, `setupOutput`) | fogged (`KHR_materials_unlit` is a PBR material with `unlit`; the power 2.2 applies too) |
| blended | rgb mixed, alpha kept, premultiplied after | rgb mixed, alpha kept (`Fog.js:95`), premultiplied after | rgb mixed, alpha kept (`fogFragment.js:9`), premultiplied after (`pbrBlockImageProcessing.js:12-13`) |
| background | not fogged; the clear colour is written in the output colour space (`WebGLBackground.js:239-241`): a hex shows as itself | not fogged (the background mesh has `fog = false`, `Background.js:125`); the clear colour goes into the linear target (`Background.js:68`) and is tone-mapped like a fogged surface | not fogged; `scene.clearColor` written to the canvas as it is (`scene.pure.js:4438-4440`) |

The two references therefore draw the same fog only when Babylon.js is given
density ρ / √2.2 (its visibility (exp(−(ρ d)² / 2.2))^2.2 is exactly
exp(−(ρ d)²)) and colour c^(1/2.2) (decoded back to c), which its adapter
does and records (`quality/fog.ts` `babylonFog`; it refuses a Babylon.js with
exact sRGB conversions, whose curve no density undoes). three.js gets
`FogExp2` with the colour set as linear sRGB. What stays different is the
distance: Babylon's is longer off the view axis, by up to 9.5 % in the corners
of a 4:3 frame at 30° (√(1 + tan²15° (1 + (4/3)²)) = 1.0952), which moves the
fog factor by at most 0.067 there (where ρ · depth = 0.955, computed in Node)
and by at most 0.007 at the copies' centres. The Zorza adapter places the copies
and records "fog requested, not supported yet" as a warning, so its verdict on
a fog case is honestly `differs` until the engine draws fog.

Measured on 2026-12-01 (i7-12700K, RTX 4070 SUPER, Chrome 158 on Linux), in one run
with the twelve calibration models; an earlier run of the three cases alone
gave the same pictures, by hash:

| case | three.js vs Babylon.js: mean, local | Zorza vs three.js | Zorza vs Babylon.js | verdict |
| --- | --- | --- | --- | --- |
| `AlphaBlendModeTestRow` | 1.71, 4.05 | 0.50, 0.82 | 1.79, 4.25 | agrees |
| `AlphaBlendModeTestFog` | 1.14, 2.81 | 23.44, 53.88 | 23.92, 53.17 | differs |
| `UnlitTestFog` | 1.84, 2.67 | 28.70, 56.60 | 29.94, 56.89 | differs |

The same run proves the tolerance untouched: with the twelve calibration
models it derived mean 6.173969898840365, local 18.456705729166668, the
release run's, and their 24 reference pictures were those of the release
0.2.0b run to the bit (hashed from that run's pictures, as `--previous` does
for a record without hashes). On both fog cases the references are far
inside the tolerance (mean 1.14 and 1.84, local 2.81 and 2.67, against 6.17
and 18.46), so the distance they do not share does not show on these scenes;
computed in Node it moves the fog factor by at most 0.007 at the copies'
centres.
Given each engine's own convention instead, as an experiment that is not
kept (Babylon.js given density ρ and the colour sRGB-encoded, as its API
takes a colour), they differed by mean 12.89, local 26.69 on
`AlphaBlendModeTestFog` and 22.49, 25.29 on `UnlitTestFog`, both `reference
disagreement`; three.js's pictures were the same in both runs (by hash), so
the whole change was Babylon's fog, and its power 2.2 on the visibility is the
cause: Babylon.js at density ρ is three.js at ρ √2.2 = 1.48 ρ (the pow 2.2
decode of an sRGB-encoded colour moves full fog by under 2 of 255). three.js
(both renderers) and Zorza's planned fog follow one convention, f = 1 −
exp(−(ρ · depth)²); Babylon.js's PBR materials another, radial distance and
the visibility to the power 2.2.

**WebGLRenderer against WebGPURenderer.** three.js's two renderers mix fog in
different places, so the same `FogExp2` differs between them even at full fog,
by the tone mapper: full fog of (0.25, 0.30, 0.38) is (137, 149, 166) in
WebGLRenderer and (126, 139, 158) in WebGPURenderer (computed). `--references
three-webgpu,three-webgl` draws WebGLRenderer in Babylon's place
(`quality/entries/three-webgl.ts`, a measurement only, not a reference), with
the fog colour Neutral(c), so that no fog and full fog agree and what remains
is where the two mix (`fog.ts` `webglHorizonColor`). WebGL contexts fail here
with `--use-angle=vulkan`, so that run used `--use-angle=gl`; three.js
WebGPURenderer's and Zorza's pictures were the same as under Vulkan, by hash.

| case | three-webgpu vs three-webgl: mean, local | covered pixels > 8 apart |
| --- | --- | --- |
| `AlphaBlendModeTestRow` (no fog: the two renderers' own difference) | 2.17, 6.55 | 7.9 % |
| `AlphaBlendModeTestFog` | 5.83, 22.34 | 40.1 % |
| `UnlitTestFog` | 8.50, 11.05 | 100 % |

Computed in Node for `UnlitTest`'s two unlit colours at the copies' fog
factors, the two mixes differ by a mean of 9.1–10.9 of 255 on the orange and
5.0–7.1 on the blue, as measured.

**The colour recipe** (`quality/fog-recipe.ts`, `node bench/quality/fog-recipe.ts
[exposure]`). A scene written for WebGLRenderer with tone mapper T₃ at
exposure e and fog colour C (sRGB) shows mix(encode(T₃(e, L)), C, f): full fog
is C, whatever T₃ is. An engine that mixes fog in linear scene colour before
its exposure E and tone mapper T shows encode(T(E · mix(L, F, f))), so full
fog shows C when F = T⁻¹(decode(C)) / E. Zorza's tone mappers
(`src/render/post-tonemap.ts`, applied after the exposure in the output pass,
`shaders/output.wgsl.ts:103-104`):

- ACES (Hill's fit) is three.js's `ACESFilmicToneMapping` exactly: the same
  matrices, rational fit and clamp (`tonemapping_pars_fragment.glsl.js:35-74`
  against `ACES_INPUT_ROWS`, `ACES_OUTPUT_ROWS`, `ACES_FIT`), except that
  three.js multiplies by exposure / 0.6 first. three.js's exposure 0.96 is
  Zorza's 1.6 (tested on 500 random colours to 1e-12), and then unfogged
  pixels are identical. The inverse is closed: F = M_in⁻¹ · fit⁻¹(M_out⁻¹ ·
  decode(C)) / E, fit⁻¹ the root of a quadratic. It exists for every C whose
  M_out⁻¹ · decode(C) lies in the fit's range [−0.00038, 1.0165) and whose
  M_in⁻¹ · v has no negative channel, which an unsigned scene colour cannot
  hold; white is reached at a finite input (16.04 at E = 1.6), saturated
  colours are not (#ff4000 misses by 24.8 of 255, #20ff20 by 194.6, #0040ff
  by 138.5, with the negative channel set to 0).
- Khronos PBR Neutral (the default) is three.js's `NeutralToneMapping` at the
  same exposure. Its inverse is closed too (`fog-recipe.ts`
  `neutralInverse`), but its peak never reaches 1 and is desaturated towards
  white near it: no channel of C can be 255 and a bright saturated C is out
  of reach.
- AgX: Zorza's is the minimal fit with sRGB-primaries matrices, three.js's is
  Filament's through Rec. 2020: different curves (up to 20.1 of 255 apart
  unfogged on the lit colours of the tables). Its inverse is solved per channel between the matrices; white
  and saturated colours are out of reach.
- Linear: F = decode(C) / E, exact for every C. three.js's `NoToneMapping`
  has no exposure and no clamp before the fog mix (the 8-bit canvas clamps
  after it); Zorza's linear mapper at exposure 1 matches it unfogged.

| fog C (sRGB) | F for ACES, three.js exposure 0.96 → Zorza ACES at 1.6 | F for Neutral at 0.96 |
| --- | --- | --- |
| #9fb4c8 | (0.2695, 0.3935, 0.5695) | (0.4028, 0.5171, 0.6433) |
| #808080 | (0.1894, 0.1894, 0.1894) | (0.2665, 0.2665, 0.2665) |
| #3a4250 | (0.06150, 0.07321, 0.09638) | (0.08574, 0.09842, 0.1252) |
| #c8b496 | (0.5506, 0.3891, 0.2342) | (0.6433, 0.5171, 0.3594) |
| #e0e8f0 | (0.8882, 1.271, 1.903) | (0.9019, 0.9742, 1.050) |

Between no fog and full fog no colour makes the two agree: mixing linear
light and then encoding is not encoding and then mixing. The largest
difference over the five fog colours above, per lit colour, for three.js
ACESFilmic at 0.96 against Zorza's ACES at 1.6 with the recipe colour (0–255
per channel; the script prints the other pairings):

| lit colour (linear) | f 0.1 | f 0.25 | f 0.5 | f 0.75 | f 0.9 |
| --- | ---: | ---: | ---: | ---: | ---: |
| black | 101.51 | 129.80 | 102.42 | 54.14 | 22.05 |
| dark grey 0.02 | 90.82 | 116.98 | 92.98 | 49.32 | 20.11 |
| mid grey 0.18 | 35.72 | 50.68 | 43.37 | 23.81 | 9.83 |
| light grey 0.6 | 9.80 | 22.80 | 37.54 | 36.33 | 20.97 |
| white 1 | 13.38 | 32.02 | 56.43 | 61.26 | 39.31 |
| red (0.5, 0.05, 0.02) | 84.49 | 109.18 | 87.25 | 46.40 | 18.94 |
| green (0.05, 0.4, 0.05) | 64.40 | 85.00 | 69.36 | 37.26 | 15.27 |
| blue (0.02, 0.05, 0.5) | 75.62 | 97.48 | 82.79 | 45.61 | 18.87 |
| highlight 4 | 18.27 | 45.25 | 87.93 | 120.72 | 112.21 |
| warm emissive (8, 3, 0.5) | 19.70 | 49.17 | 96.95 | 140.26 | 146.92 |

The worst cases are dark surfaces in light fog, where the HDR mix is brighter
(the encode is concave: a black surface half fogged is C / 2 in display values
and 0.54–0.93 C in HDR for the five fog colours), and bright highlights and emissive in heavy fog,
which the HDR mix keeps above the tone mapper's shoulder while the display
mix pulls them straight towards C. The largest over every fog colour, lit
colour and factor is 146.92 (the dark fog #3a4250 on the warm emissive at
f 0.9); for the light fog #e0e8f0 129.80 (black at f 0.25). Only mixing in
display values reproduces WebGLRenderer at every distance.

**Per-axis scale.** One case draws a listed model four times side by side, each
copy scaled per axis about the file's origin, mirrors included
(`CompareNormalStretch`; `copies.scales` in `quality/models.ts`, `fit.ts`
`CopiesSpec`): copy k is translate(offset k) · scale(s k) · the file's scene,
which every engine gets as `SceneSpec.copies` and `copyScales`. The copies
stand in the plane through the file's box centre that faces the camera
(`copyOffsets` with layout `'across'`, two columns), cells one bounding
diameter of the largest scaled box apart, each scaled copy centred on its
cell, all at one distance; the camera is framed by the copies' own boxes
(`fitCamera` with `parts`), and `test/bench/quality-scale.test.ts` checks that
the copies do not overlap on screen. The file is `CompareNormal`: a smooth and
a normal-mapped glossy sphere side by side, without tangents in the file
(three.js and Babylon.js derive the tangent frame from screen derivatives,
the packer generates MikkTSpace tangents), so a normal or tangent frame
carried wrongly through the scale shows in the highlights and the relief, and
a mirror's winding in which faces are drawn. Seen from yaw 30°, pitch 20°, so
the stretch along z shows.

| copy | scale (x, y, z) | what it shows |
| --- | --- | --- |
| top left | (1.5, 0.7, 1) | stretched along x, squashed along y |
| top right | (0.8, 1.3, 2.2) | stretched along z and y |
| bottom left | (−1, 1.4, 0.8) | mirrored on x (the two spheres change sides), stretched along y |
| bottom right | (−1.2, −0.8, −1.5) | mirrored on all three axes, by unequal amounts |

Each reference scales the copy's root node, not an instance matrix: both
engines choose the winding per mesh from its world matrix's determinant (read
in the vendored sources, not run), so neither three.js's `InstancedMesh` nor
Babylon.js's thin instances would turn it for one mirrored instance. three.js multiplies `Object3D.scale` of each clone; its
pipeline takes `frontFace` from the sign of the world matrix's determinant
(`renderers/webgpu/utils/WebGPUPipelineUtils.js` `_getPrimitiveState`, also in
the render object's cache key, `WebGPUBackend.js`), and normals go through
`mat3(modelWorldMatrix).inverse().transpose()` (`nodes/accessors/Normal.js`
`transformNormal`). Babylon.js multiplies `scaling` of each clone of
`__root__`; a mesh whose world matrix has a negative determinant flips its
side orientation (`Meshes/mesh.pure.js`), and the children take the root's
non-uniform scaling state (`Meshes/transformNode.pure.js` `computeWorldMatrix`)
and with it the inverse-transpose normal matrix (`NONUNIFORMSCALING`). Zorza
lists the model's meshes in `SceneOptions.stretch`, spawns them once per copy
and places each with `Scene.setTransformAxes` (offset, identity rotation, the
copy's scale), so every copy draws through the stretch and mirror twin
pipelines (ARCHITECTURE §5); placed statics would be merged, their scale
baked on the CPU by the packer's rule. The case is not a calibration model.

Run on the RTX 4070 SUPER (Chrome 158, Linux), tolerance from release-0.2.0b
(mean 6.17, local 18.46): Zorza agrees with both references, mean and local
difference 1.64 and 6.67 against three.js and 2.57 and 6.17 against
Babylon.js, the references 2.13 and 4.91 apart (`CompareNormal` itself: 0.92
and 4.98, 2.28 and 7.60, the references 2.04 and 7.64). Its 40 pipelines are
the 32 of `CompareNormal` and 8 more: the stretch and mirror twins of its two
materials and the 4 stretch depth pipelines, none compiled late. The case catches
each of these faults put into the stretch path for one run (both references
differ): the normal carried as a vector (n ⊙ r instead of the cofactor), mean
22.00 and 21.45, local 53.97 and 51.77; the mirror twins' front faces left
counter-clockwise, 27.96 and 28.26, 149.57 and 147.64; the normal not negated
for a mirror, 41.27 and 40.53, 173.27 and 171.45; the bitangent sign not
flipped for a mirror, 4.93 and 5.59 (within the mean), local 27.48 and 26.70.

**Reading a report.** A verdict is about the picture, not about the feature
the model is named after.

- A model can differ for a reason other than its feature. In the first run
  `SimpleInstancing` differed although every instance stood where the
  references put it: the file has no material, glTF's default is a rough
  white metal, and on three sampled patches Zorza's red channel read 31–72 of
  255 where three.js's read 84–130 and Babylon.js's 90–134. With Babylon's
  `brdf.useEnergyConservation` switched off
  as an experiment, its picture came within mean 2.27, local 7.07 of Zorza's
  (60.65 and 93.12 with it on). Zorza had no multiple-scattering compensation
  then; with it (ARCHITECTURE §7) the model agrees, mean 4.66 and local 8.33
  against three.js, 1.38 and 5.76 against Babylon.js.
- Eight models were decided by how Zorza treats a highlight narrower than a
  pixel, which is not equalised. While it widened roughness (until
  2026-11-30), `MetalRoughSpheresNoTextures`, `MetalRoughSpheres`,
  `DamagedHelmet`, `BoomBox`, `NormalTangentTest`, `NormalTangentMirrorTest`,
  `NegativeScaleTest` and `CompareClearcoat` differed: on their smooth curved
  metal its highlights were the largest of the three, 192 pixels brighter
  than 128 on the smoothest metal sphere of `MetalRoughSpheresNoTextures`
  against 48 in three.js's picture and 3 in Babylon.js's (11 with Zorza's
  widening bypassed in the shader, which made seven of the eight agree and
  left small highlights to flicker). Since it averages the distribution over
  the pixel instead (ARCHITECTURE §7) that sphere has 28 and all eight agree:
  on `MetalRoughSpheresNoTextures` local 21.07 → 11.68 against three.js and
  24.73 → 6.94 against Babylon.js, whose widening the adapter switches off.
  The two runs, before and after on one machine, gave 17 agree, 20 differ,
  3 reference disagreement and 1 not packed, then 25, 11, 4 and 1; no model
  that agreed differs.
- The references' pictures were not always the same from run to run. In
  those two runs every pair of reference pictures gave the same numbers but
  `CompareIor`'s: Babylon.js's picture changed (mean luminance 14.16 and
  14.12), the references were local 13.77 apart in one run and 23.88 in the
  other, and the verdict went from `differs` to `reference disagreement` with
  Zorza's own distance unchanged (local 205). *Pictures that change between
  runs*, above, gives its cause, which the adapter now pins, and how such a
  picture is handled.
- A model can agree although its feature is missing. In the first run
  `CesiumMilkTruck` agreed while the packer still ignored the node animation
  that turns its wheels: the turn moved a few bolt holes, a local difference
  of 5.73, under the tolerance. The packer now animates them (ARCHITECTURE §8)
  and the difference is local 0.96 against three.js. An `agrees`
  on a file the packer or the reader warned about is marked `*` in the report:
  read the warnings before counting it.
- The tolerance is as wide as the references' own differences, and the widest
  of those are highlights on smooth metal under point lights. A missing effect
  that is only a highlight a few pixels wide (the coat of `ClearCoatTest`,
  local 10.41 and 8.31) stays under it.
- On the four transmission, volume and ior models that have a backdrop, the
  references differ from each other by local 22.85–25.62, just over the
  tolerance, and the rule before gave `reference disagreement`; Zorza, which
  draws those surfaces opaque, differs from each by local 54–205. Under the
  rule of *Where the references disagree* they are judged outside their few
  disputed tiles, and all four differ (`CompareIor` has one disputed tile
  since its Babylon.js picture is pinned; with the rarer picture of the
  release 0.2.0 run it had none and differed as a whole); the section
  *Disputed tiles* of the report gives the groups and the line "Rule before
  → after" in each model's section the change.
