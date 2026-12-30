# Zorza.js architecture contract

This document is the high-level contract for the codebase: hard invariants, module boundaries, and system conventions. Detailed subsystem internals live in [`docs/architecture/`](docs/architecture/gpu-and-shaders.md), and upcoming module RFCs live in [`docs/design/`](docs/design/README.md).

> [!IMPORTANT]
> If a change needs to deviate from this contract, update the relevant section in the same commit.

See the [proposal for resource ownership and frame boundaries](docs/architecture/ownership-and-frames.md) for the next steps across modules.

## 1. Ground rules

These rules apply across the repository and are enforced automatically wherever possible by `node tools/check-architecture.ts`:

- Stay game-agnostic. Nothing in the repo knows about a specific game, art pipeline, or custom schema; input is standard glTF 2.0, and every feature must serve at least two unrelated game genres unchanged.
- Stay measurably faster than alternatives. Rendering is judged in [`bench/`](bench/README.md) against three.js, Babylon.js, and PlayCanvas on identical scenes; physics against Rapier, Havok, Jolt, and cannon-es; 2D rendering against PixiJS and Canvas2D, and 2D physics against Rapier.
- The engine and published CLI have zero runtime dependencies and use no WebAssembly (see [Clean-room implementations and specifications](docs/architecture/clean-room.md)). Repository checks and package builds use TypeScript and Node types from `devDependencies`. Node 24+ runs `.ts` directly, the browser gets type-stripped ES modules, and competing engines live only in git-ignored `bench/.vendor/`.
- Erasable TypeScript only. Don't use `enum`, `namespace`, constructor parameter properties, or decorators. Every relative import ends in `.ts`, and files use `lower-kebab-case.ts`.
- Compute-free base paths. WebGPU is the primary backend, but every feature's base path must work without compute shaders so the WebGL 2 renderer (`src/render/gl/`) can run the same game code and packs. A feature it does not draw yet is refused at load or reported as having no effect. Shader struct and binding declarations come from single-source TypeScript tables.
- Zero frame-loop allocations. Don't allocate objects, arrays, closures, or strings in steady-state frames. Math functions write into `out` buffers, and runtime state lives in pre-sized typed arrays. Allocate only at load time and resize. Two exceptions are known. The first is GPU timing on WebGPU (`EngineOptions.timestamps`, on where the adapter has `timestamp-query`). Each frame's readback gets a promise from `mapAsync`, the promise its `.then` returns and a new `ArrayBuffer` from `getMappedRange`, all made by the API, and the engine adds one `Uint32Array` view to read it, 104 B on Node 26. `test/gpu/timestamps-alloc.test.ts` holds the engine's part to that one view. A camera view has a readback of its own, so a list allocates this once per view; its two empty marker passes are pass encoders, as every pass is. WebGL 2's timer queries allocate nothing. Measure a whole frame's allocations with `timestamps: false`. The second is tracked for 0.7.0. In Chrome, each of `renderFrame`'s five `performance.now()` reads for `stats.cpu` can return a fresh number while V8 runs the frame without TurboFan's fast API call, about 60–70 B a frame. Node's `performance.now()` is plain JavaScript, and the same frame allocates nothing there.
- No shader compilation after loading. Compile every pipeline asynchronously during `createEngine` or `createScene`, before frame one. `stats.lateCompiles` must stay `0`. On WebGL 2 a scene's programs go to the driver as one batch before any is checked, and compile while its textures decode; with `KHR_parallel_shader_compile` the load waits on them without blocking.
- Validate at load, not per frame. Bad meshes, materials, packs, or options fail immediately with `EngineError` or `PackError`; the frame loop assumes valid data.
- Write code and comments in English (explain constraints and invariants, not what the next line does). Unit tests live in `test/<area>/<name>.test.ts` and run with `node --test`.

## 2. Conventions

| Property | Contract |
| --- | --- |
| Units | Meters, seconds, radians, kilograms |
| Coordinate frame | Right-handed: **+X right, +Y up, -Z forward** (matches glTF) |
| Matrices | Column-major `Float32Array(16)`, column vectors (`mat4.mul(out, a, b)` computes `a * b`) |
| Instance transforms | `2 × vec4` (32 B): `(px, py, pz, uniformScale)` plus unit quaternion `[x, y, z, w]`. Per-axis scale keeps `max |s|` in word 3 and 3 ratios in the trailing stretch region (§5) |
| Joint matrices | Row-major 3×4 (`3 × vec4`, 48 B); uniform scale assumed for joint normals |
| Clip space and depth | WebGPU NDC `z ∈ [0, 1]`, reverse-Z with infinite far plane (near maps to 1, far to 0); an orthographic camera keeps reverse-Z between near and a finite far, linear in view depth. Shaders read view depth and direction from `frame.proj` (`shaders/view.wgsl.ts`; `proj[3][3]` is 1 only under orthographic). `depth32float`, cleared to `0`, compare `greater-equal` |
| Winding | Counter-clockwise front faces; mirrored instances (odd negative scale axes) use CW twin pipelines |
| UVs and normal maps | Top-left UV origin (glTF, never flipped). Normal maps are +Y (green up); shaders reconstruct Z. Tangents follow the glTF/MikkTSpace convention (`bitangent = sign * cross(normal, tangent)`); generated ones are close to, not identical with, MikkTSpace |
| Color | Linear scene-referred HDR shading; `baseColor`, `emissive`, and `specular` textures are sRGB; `normal` and `orm` are linear |

## 3. Module map and ownership

```
src/
  core/      math, pools, handles, clock, asserts, the fixed-rate `Stepper`, a triangle BVH, shading constants (no internal deps)
  gpu/       WebGPU device and WebGL 2 context, backend selection, support checks, caps, memory scopes, pipeline/BGL cache,
             mipmap upload, GPU timers; hooks/ the portable WGSL subset, its GLSL translation and reserved words
  2d/        the 2D renderer: orthographic camera, sprites, data textures and colour maps, sprite hooks, shapes, lines,
             bloom, render targets and capture, chunked surfaces
  render/    forward PBR, shadows, clustering, ambient light and environments, post-processing and TAA, dynamic draws,
             fog, shader hooks and the pass of screen hooks that read depth (`screen-depth-pass.ts`), compute passes over
             declared buffers (`compute-plan.ts`, `compute-webgpu.ts`), lines, impostors,
             camera views and their per-view temporal resolves (`temporal-view.ts`), the scene-edit backend, volumetric
             media and their R8 density writes (`volume-density.ts`), the irradiance grid, the atmosphere producer
             (`atmosphere.ts`), flat waters (`water.ts`, `water-shape.ts`, `water-webgpu.ts`), the outline pass (`outline-pass.ts`), stats,
             irradiance probes in many turned boxes (`probe-boxes.ts`, the `zorzajs/probe-boxes` entry) over a cell table
             of boxes that other box probes can use (`probe-cells.ts`), the edges of a mesh as lines (`wireframe.ts`, the
             `zorzajs/wireframe` entry); gl/ the WebGL 2 renderer
  reflection-probes/   the optional `zorzajs/reflection-probes` entry: a box-projected light for each room, in one array
             texture, read by the specular ambient light of the forward shader
  water/     flat waters in a scene (`zorzajs/water`), which loads `render/water-webgpu.ts` or `render/gl/water.ts`
  scene-contract/   camera, views, shared scene content and edit records, geometry feature bits
  scene/     visual guides (line sets), safe-area framing, orbit and follow cameras, flight, map and arcball controls and the stereo pair (`zorzajs/controls`),
             rectangle selection, selected-object outlines and the transform gizmo (`zorzajs/editing`),
             instance lifecycle flush, attachments,
             picking, groups, prefabs (`zorzajs/prefabs`), material variants (`zorzajs/variants`), LOD, body bindings, scene edits (RFC 22), world streaming (RFC 24)
  anim/      skeletons, clips, layered state graphs, IK, look-at, springs, clip compression, material tracks
  asset/     ZRZ1 pack format and reader (read in a module worker by `zorzajs/fetch-pack`), vertex streams, RGBE images; mesh builder, primitives, outlines, curves,
             tessellation and models (the `zorzajs/geometry` entry); Marching Cubes surfaces and editable field chunks
             (`zorzajs/marching-cubes`, experimental); OpenEXR images (`zorzajs/exr`),
             SVG outlines (`zorzajs/svg`) and TrueType glyph outlines (`zorzajs/font`)
  exchange/  OBJ, PLY and STL read into scene content and written from it (`zorzajs/exchange`); pure code for Node,
             workers and the page; static glTF 2.0 export from content descriptions and a list of nodes
  materials/ ready-made looks as portable shader hooks (`zorzajs/materials`, experimental): hook descriptions only,
             which the renderer composes like any hook
  pack/      the glTF packer (`zorzajs/pack`, experimental): prepared GLBs in, one ZRZ1 pack out, with its own inflate
             and deflate or the codecs its caller passes (the CLI, tools/pack.ts, passes Node's zlib); of the
             package entries outside zorzajs/pack* only `zorzajs/exchange` reaches it, for its PNG writer and
             compressor
  css3d/     the optional `zorzajs/css3d` entry (experimental): HTML elements placed in a 3D scene by one CSS matrix
             each. Main thread only. It takes the scene's label slot, which the frame calls; the engine never imports it
  snapshot/  versioned JSON of a live scene and back (`zorzajs/snapshot`); it reads the scene through one hook on
             src/scene/many-hook.ts and uses pack/sha256.ts for asset hashes. The engine never imports it
  physics/   deterministic 3D rigid bodies, joints, queries, character controller, water volumes and buoyancy
  physics2d/ deterministic XY rigid bodies, contacts, sensors, queries, and CCD
  cloth/     the optional `zorzajs/cloth` entry: nets of points stepped as the bodies are (XPBD), each point a joint of
             a skinned mesh (type imports of physics and the engine). The engine never imports it
  navigation/ the optional `zorzajs/navigation` entry (experimental): cheapest routes over a prepared mesh with links
             and a follower that walks a character controller (type import of physics only). The engine never imports it
  audio/     Web Audio buses, voices, spatializer, music, dialogue, reverbs, occlusion
  input/     frame-snapshotted devices, action maps, look, touch, gestures, picking, replay
  fx/        GPU billboard particles (a WebGPU and a WebGL 2 module)
  gi/        CPU producers of diffuse irradiance grids (`zorzajs/gi`), the full sweep and the dynamic one that re-solves
             what a change reaches (`schedule.ts`), traced on their own two-level BVH in gi/trace: f32 triangle records
             and nodes, one buffer each. `gi/rays.ts` (`zorzajs/gi/rays`) puts that scene on WebGPU for the compute
             queries of `shaders/ray-query.wgsl.ts`; the host and the WGSL load on the first `createGpuRays`. `gi/gpu.ts`
             (`zorzajs/gi/gpu`, with `gi/path/`) runs diffuse light transport on those queries over the producer's
             meshes, lights and sky (`shaders/path-*.wgsl.ts`)
  compute/  the optional `zorzajs/compute` entry: createCompute; the plan and runtimes are render/compute-*
  video/     the optional `zorzajs/video` entry: scene textures that follow a video
  readback/  the optional `zorzajs/readback` entry: the pixels of a frame as a promise
  lights/    lights with a shape (`zorzajs/lights`): rectangular area lights, IES profiles and projected pictures, as
             light descriptions that carry their own loader; their data sits behind the light list's slots
  volume-hooks/  the optional `zorzajs/volume-hooks` entry: volumes whose medium is a WGSL function, edited into
             the march shaders of its boxes; the volume passes hold only the calls
  texels/    the optional `zorzajs/texels` entry: 3D and 2D-array textures for hooks and screen passes
  occlusion/ the optional `zorzajs/occlusion` entry: GPU occlusion culling of static instances (render/occlusion.ts)
             (`zorzajs/tone`, a game's own exposure meter and film curve, is render/tone.ts with a half per backend)
  pass-times/ the optional `zorzajs/pass-times` entry: GPU times of screen pass lists and of view lists' passes
  decals/    the optional `zorzajs/decals` entry: a pool of boxes the forward shader reads from clusters of their own
  first-person/  the optional `zorzajs/first-person` entry: hands and a weapon with their own angle of view
  screen-effects/  the optional `zorzajs/screen-effects` entry: antialiasing, motion blur, ambient occlusion and reflections
  devtools/  the optional `zorzajs/devtools` entry: a bounded frame trace, its statistics and JSON file, collection
             through the engine's public methods and stats, a frame debugger and diagnostic views that wrap the engine,
             device or context for the frame they record (what they allocate goes through the ledger), and an overlay
             loaded on its own. It is also the public home of the GPU memory inspector (`gpu/memory-inspector.ts`).
             The shader inspector installs a watch in gpu/pipeline-cache and gpu/gl while it runs. The performance
             advisor (`advisor.ts`) runs timed trials of one switch at a time and takes each back. The engine imports
             none of it
  ui/        HTML anchors: instances and world points projected to CSS pixels from a 3D or 2D camera; the optional
             `zorzajs/ui` entry: localisation, row and column layout and a menu (type imports of 2D and
             input only)
  engine.ts  renderer orchestration and public engine entry; engine-scene.ts, engine-views.ts and engine-edits.ts
             hold the scene methods, view lists and scene edits it loads by dynamic import on first use
             engine-frame-queue.ts loads GPU completion and submission pacing on request
  index.ts   npm package entry (`zorzajs`)
shaders/     WGSL modules (explicitly typed as `string`); gl/ GLSL ES 3.00 for the WebGL 2 renderer
tools/       Node CLI tools (`build`, `serve`, `shot`, `gpu-pass`, `pack`, `bench`, `check-architecture`, ...)
examples/    browser test pages and examples; test/ unit tests; bench/ cross-engine benchmarks
```

The main dependency chain is `core` ← `gpu` ← `render` ← `engine`. Scene code uses the renderer's dynamic set for lifecycle updates, attachments and edits. The renderer and scene code share camera, view, content and edit records through `scene-contract`. It depends on `core` at runtime and imports texture level types from `gpu`. Geometry feature bits come from the same module on both sides.

Run `node tools/check-architecture.ts --exceptions` to list imports outside that chain. The mip generator in `gpu` imports the mip shader. Shader modules import the renderer's declaration tables.

Physics, 2D physics, GI and HTML anchors depend on `core`; `css3d` also reads the camera record of `scene-contract`; `zorzajs/gi/rays` and `zorzajs/gi/gpu` also use `gpu` and their shaders; the latter reads the tone mapping numbers of `render`. Audio has no imports from other subsystems. Picking and particles use the shared camera type. The exchange module depends on `core` and `asset`, and on content types through `import type`. Asset builders import shared content types from `src/scene-contract/content-types.ts`. Animation reads asset types and uses the pack format's quantisers for offline compression. The packer depends on `core`, `asset` and `anim`, and reads the renderer's line kinds through `import type` only. Animation, physics, audio, input, assets, geometry, the packer, GI and core run without the renderer.

Both factories choose a backend once, at creation (`backend: 'auto' | 'webgpu' | 'webgl2'`), and load that backend's renderer by dynamic import. Package entries and the WebGL 2 renderers (`src/render/gl/`, `shaders/gl/`, `src/2d/webgl2.ts`) load no WGSL module through static imports (checked), so what both 3D renderers share (feature words and variant numbers, the dynamic set, scene records) lives in modules without WGSL. The opt-in subsystems the check lists stay out of each backend's start and arrive by dynamic import once a scene or engine declares them (checked): in 3D, among others, particles, hooks, scene edits, camera views, lines, impostors, volumes, the irradiance grid and WebGL 2's post effects; in 2D, bloom and sprite hooks.

The 2D entry uses `core` and `gpu` directly. Each 2D backend loads only its own shading language. The shaders live in `src/2d/*-webgpu-shaders.ts` and `src/2d/*-gl-shaders.ts` modules, and the WebGPU renderer loads no GLSL module through static imports (checked). Its optional bloom modules load the shared downsample and tent filters from `shaders` in the selected backend's shading language. The renderer draws on the caller's canvas and orders visible items by layer and creation order. Consecutive quads on the same texture and blend mode share a draw. Bloom adds a separate filter and presentation chain. Its camera maps XY with +Y down into CSS pixels, and the engine fits it to a world rectangle, clamps it to world bounds and zooms it about a screen point. Scenes declare the variants they draw. A game awaits `scene.ready` before drawing those variants. Stock scenes are ready immediately.

The renderer loads the optional variant module for the selected backend when needed. Timers, bloom and sprite hooks also load on demand. A colour map or sprite hook can read `r8`, `rg8`, `r16uint` and `r32float` textures. Sprites, lines and shapes support alpha, additive and multiply blending and can emit light for bloom. Scenes own shape batches. Render targets and capture require `renderTargets: true`. Chunked surfaces upload dirty tiles. See the [2D API](docs/reference/api/2d.md).

`src/` never imports `node:` builtins, and `tools/` never touches browser-only globals. `src/asset/pack-format.ts` and `src/asset/vertex-streams.ts` are pure modules shared between the runtime and the packer (`src/pack/`) so encoding matches bit for bit. The packer compresses, decompresses and hashes without Node: it takes deflate, inflate and Zstandard from its caller (`BuildOptions.codecs`), and its messages keep their full text in every build, since they describe the caller's input (`tools/error-codes.ts` gives them no codes). `src/fx/` depends on `core`, `gpu`, `render`, and `shaders`, and reads the camera record through `import type` only, and takes the visibility bits' check from `scene-contract/views.ts`, while `render` talks to `fx` only through structural hooks (`SceneEffects` and `LateDraws`, `GlSceneEffects` on WebGL 2) wired in `engine.ts`.

## 4. Math (`src/core/math/`)

Math lives under gl-matrix-style namespaces: `vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, and `scalar`.

Functions write their results into a caller's `out` (`fn(out, a, b?)`, or an array at an offset) without allocating; only constructors such as `create()`, `color.rgbaFromHex`, and `scalar.createRng` allocate. Every perspective projection is the matrix of `mat4.perspectiveReverseZ(out, fovY, aspect, near)`: spot and point shadows call it, and the camera writes the same matrix inline, then shifts it for its safe area. The orthographic camera writes `mat4.orthographicReverseZ`'s matrix the same way, and directional cascades use `orthoReverseZ` (`src/render/shadow-math.ts`). Angles are radians, and callers normalize quaternions unless a function name says otherwise.

## 5. GPU layer (`src/gpu/`)

Detailed byte layouts, feature bits, and measurements live in [GPU and shaders internals](docs/architecture/gpu-and-shaders.md).

`createGpu` requests optional features (`texture-compression-bc/astc/etc2`, `timestamp-query`, `rg11b10ufloat-renderable`, `float32-filterable`) whenever the adapter offers them, reporting results in `engine.caps`, and requests the adapter's real buffer and texture limits while keeping bind-group layouts inside WebGPU defaults. Every `createBuffer`, `createTexture`, and `createQuerySet` call goes through a resource scope (`src/gpu/resources.ts`, `resources-webgpu.ts`, and `resources-gl.ts` for WebGL 2's objects; enforced by `test/render/teardown.test.ts`): the engine owns a root scope, and each scene owns a child scope whose destruction returns byte counters to their pre-scene values to the byte. All uncaptured WebGPU errors and device losses, except the loss the engine's own destroy causes, route to `EngineOptions.onError` (else the console) and increment `stats.gpuErrors`.

### Bind groups

The forward pass's groups and the output pass's group are generated from single-source tables (`src/render/bindings.ts`, `output-bindings.ts`):

- Group 0 (frame, bound once per frame): frame uniforms, light list, shadow atlas plus comparison sampler, environment cube and its sampler, lightmap array, the irradiance grid's probes (binding 7), cluster grid, cluster light indices, the scene's ambient cube (binding 10, §23 A1), and the GGX albedo table of custom environments (binding 11).
- Group 1 (material, shared per texture set, sampler, and features): material parameter storage array, 1 sampler, baseColor/normal/ORM/emissive textures, plus bindings 6–7 for `KHR_materials_specular`, 8–9 for glass transmission and thickness, 10–18 for hook textures and their sampler, 19–21 for clear coat, and from 22 for the maps of the KHR material lobes.
- Group 2 (draw, per draw list): instance records, transforms (with optional trailing stretch region), joint matrices, and draw order, plus bindings 4–5 for morph deltas and per-instance morph blocks.
- Group 3 (`TARGETS_GROUP`): `opaqueColor` texture and sampler for split-pass readers, bound only in Part B. In a scene with volumes, blended `volumeFade` materials and glass also take the volume coverage and interval (bindings 2–3).

### Vertex layouts

Two closed vertex formats hold all mesh geometry in the arena's vertex buffers:

- `static` (24 B/vertex): `position` (`unorm16x4`, quantized to mesh AABB plus bitangent sign), `normalTangent` (`snorm16x4`, octahedral normal and tangent), and `uv` (`unorm16x4`, quantized uv0 plus lightmap UV or linear RGBA `unorm8` vertex colors in `uv.zw`).
- `skinned` (32 B/vertex): `static` plus `joints` (`uint8x4`) and `weights` (`unorm8x4`).

Beside them, a mesh with a second UV set (`FEATURE_SECONDARY_UV`) adds an 8 B/vertex `float32x2` stream, and a hook that reads mesh vertex attributes gets a stream of its own at vertex slot 1 (`src/render/hook-streams.ts`). Indices are `uint16` up to 65,535 vertices and `uint32` above. Morph target deltas live in a storage buffer indexed by `vertex_index` (8, 12, or 20 B per vertex and target as scaled `snorm16` pairs), not in vertex attributes.

### Instance data

Defined once in `src/render/instance-layout.ts`:

- `instances` (112 B per submesh item): position dequantization scale and offset (`posScale.w` points to the morph block), composed uv0 scale and offset, lightmap scale and offset, linear tint, transform slot, joint offset, material slot, flags, light channel mask, and three per-instance user values that hooks read (`setUser`).
- `transforms` (32 B per slot): `(px, py, pz, scale)` and `(qx, qy, qz, qw)`. Slot 0 is the null slot for removed items. Meshes opted into `SceneOptions.stretch` append a 16 B/slot `vec4(rx, ry, rz, 0)` region to the `transforms` buffer and draw through cofactor-normal / CW mirror twin pipelines. A scene without stretch may instead place `SceneOptions.instanceFields` blocks, up to 16 floats a slot for hooks, in that region.
- `drawOrder` (4 B per visible item): uploaded every frame for visible items only.

## 6. Shaders (`shaders/`)

Full feature-word bit map and pipeline table details live in [GPU and shaders internals](docs/architecture/gpu-and-shaders.md).

WGSL modules (`shaders/*.wgsl.ts`) export explicitly typed `: string` constants so `.d.ts` files never inline shader text (checked by `tools/build-package.ts`). Twelve base variants (`{static, skinned} × {opaque, mask, blend} × {culled, double-sided}`) multiply by a 32-bit material and geometry feature word covering texture slots, per-slot UV transforms, unlit, vertex colors, specular, glass (transmission and thickness maps, dispersion, the blended stand-in), clear coat, impostors, volume fade, animated base-colour placement, morphs, fog, additive blending, display-colour output, a second UV set, stretch, and mirrors; bit 23 is the one left free. A second word holds the KHR material lobes and their maps; one of 0 changes no module, pipeline name or program. Engine variants occupy indices `0–61,439` (identity indices `0–2,559` plus an engine-life table of up to `2,560` extended words); indices `61,440–65,535` are reserved for custom pipelines. Shadow depth casters render both faces regardless of cull mode.

## 7. Rendering (`src/render/`)

Full BRDF equations, tuning numbers, and benchmarks live in [Rendering pipeline internals](docs/architecture/rendering-pipeline.md).

Each frame runs the game's update, publishes a prepared scene edit, flushes removals and attachments, and renders: shadow passes, the ambient passes (only on frames that change the scene's ambient light), the main HDR MSAA pass (static chunk bundles, dynamic opaque/mask, line sets, blended and additive far-to-near, particles, split into Part A, `opaqueColor`, and Part B when needed), volumetric media when a scene declares them, post-processing (depth resolve, TAA, DoF, bloom, auto exposure), and a single full-screen output pass; HTML anchors project last. Camera views (`Engine.prepareViews`) draw a list of cameras in order: a view into the canvas runs the whole frame in its rectangle, and a view into a texture stops after the main pass and copies its scene colour there. On WebGPU, the opt-in direct path (`engine.post.directOutput`, off by default) draws a frame that needs no HDR colour straight into the canvas, without post-processing or the output pass. The WebGL 2 renderer splits within one framebuffer: a blit copies Part A's colour, resolved under MSAA, into `opaqueColor`, and Part B draws on over the kept samples. Rough glass in view first fills `opaqueColor`'s mip levels, each from the level above; GL has no single-level views, so the texture's base and largest level name the source while the next level draws.

Shading uses glTF 2.0 metallic-roughness GGX with analytic multiple-scattering compensation (Turquin 2019; no lookup table for direct lights and the studio environment, while custom environments read a baked GGX albedo table), closed-form slope-space specular anti-aliasing, `KHR_materials_specular`, unlit materials, vertex colors, and premultiplied or additive blending (roughness clamped at `0.045`). Single-placement statics up to 16,384 vertices merge per 16 m chunk and material into pre-recorded render bundles; dynamic instances use branchless per-segment sphere culling and instanced draws; blended items radix-sort far-to-near.

Ambient light (§23 A1): each scene's hemisphere (`scene.ambient`, three.js's `HemisphereLight`) and the environment's diffuse light share a per-scene 16² ambient cube, which six tiny passes remake only when the environment, `envIntensity` or the record changes (WebGL 2 fills its cube on the CPU); `frame.time.w = 0` skips both environment lookups on surfaces without a lightmap when nothing is lit, the irradiance grid included. See [Rendering pipeline internals](docs/architecture/rendering-pipeline.md#ambient-light-23-piece-a1).

A 3D camera's `safeArea` moves the projection centre into a rectangle of its output, as a lens shift does, so the view direction and scale stay; `frameBounds` frames a box or sphere inside that rectangle.

### Temporal antialiasing, volumes, and diffuse GI

Temporal antialiasing (`engine.post.taa`, off by default; `engine.caps.taa` says whether the backend draws it) jitters the projection each frame and blends the frame with its history, reprojected by camera and instance motion, before depth of field and bloom. WebGL 2 draws it with float colour targets. Its code loads the first time it is on. A camera view with `temporalScale` keeps a history and resolve of its own (`temporal-view.ts`, `views-webgpu.ts`, `gl/views-gl.ts`). A canvas view resolves at full scale; a view into a texture may rasterize at 50–100% of its rectangle on each axis, below full scale with a jitter cycle that lengthens with the upscale, and resolves into the full rectangle; on WebGL 2 the views share one set of TAA programs per renderer. A screen hook that reads depth (`ScreenHookDesc.depth`; water is one) draws as a pass of its own after the depth resolve and before the temporal resolve, depth of field and bloom (`screen-depth-pass.ts`, `gl/screen-depth-pass.ts`), so the resolve accumulates what it draws. That pass loads only for a scene that declares such a hook. A list of passes (`SceneOptions.screen`) is planned once at `createScene` (`screen-chain-plan.ts`): order, inputs, output targets and which passes share one. `screen-chain.ts` and `gl/screen-chain.ts` run it around the temporal resolve and after the output pass, with targets and history per view; `screen-chain-shared.ts` holds what the two share. It loads only for a scene that declares a list, or water beside another screen hook.

Volumetric media (`SceneOptions.volumes`, not qualified in 0.7.0) are oriented boxes of `r8` density with a scattering medium. A pass marches them at reduced resolution, clipped at opaque depth and lit by the ambient cube and the first directional light (optionally its cascaded shadows and the scene's point and spot lights), and composites them into the scene colour between Part A and Part B, or after the main pass when nothing draws over them. Both backends draw them, and their code loads only in a scene that declares volumes. `createAtmosphere` (experimental) is a CPU producer for one such box: each update fills its R8 density from shared wind, cloud base and top, coverage and up to two fronts, optionally a budget of cells at a time, writes the field with `scene.writeVolume`, and supplies the sun and an optional flash as scene lights.

Diffuse GI. `createDiffuseGi` from `zorzajs/gi` traces diffuse light on the CPU, from triangle meshes, lights, per-mesh emission and an optional constant sky into a regular probe grid, in a browser, a worker or Node. `bounces` adds up to eight generations of light bounced off the previous field, and `createDynamicDiffuseGi` re-solves only the probes whose paths a change can reach. A probe inside closed geometry moves out by at most 0.45 of the spacing on each axis (the grid's `offsets`) or goes inactive. Both producers trace on `src/gi/trace`. A scene created with `irradianceGrid` keeps the grid (group 0 binding 7 on WebGPU, a texture on WebGL 2), stock opaque and masked PBR materials add it to their diffuse light from the eight surrounding probes, or use it in place of the ambient light when the grid includes the sky, and `scene.updateIrradianceGrid` replaces probes between frames.

### Shadows

Up to 32 shadow views allocate at scene build (1 per spot, 6 per point, N cascades for the first directional light), packed Morton-order into `depth32float` 2D-array atlases. Static casters cache in a second atlas and re-render only when a light moves past `moveThreshold` or a cascade re-fits; unchanged views encode zero passes. A cluster mesh built with `shadowError` casts with a coarser cut stored in its index pool. Receivers filter with 4-tap 3×3 tent PCF on both backends. View assignment, poses, cascade fits, the caster cull and which views a frame redraws are device-free (`shadow-views.ts`), shared by both renderers; the WebGL 2 one caches the statics, which are dynamic instances there, only for views with movers over them, and redraws a changed view alone, into a `DEPTH_COMPONENT32F` array with clip y negated so the tiles and sampling matrices are WebGPU's.

### Clustered lighting

A `16 × 9 × 24` logarithmic depth grid builds allocation-free on the CPU with a stable counting sort, so each cluster lists its lights in the flat loop's ascending order (`test/render/cluster-grid.test.ts`). It switches on automatically at 12 or more local lights (`lightCulling: 'auto'`) and falls back to flat for 30 frames on overflow. WebGL 2 keeps the grid behind the light records in the light table (`src/render/gl/clusters.ts`), loaded only for a scene that names or holds 12 lamps.

### Post-processing and internal resolution

Controlled via `engine.post` flags rather than pipeline variants; disabled effects run zero passes, and the output pass skips their stages. The output pass runs scene sampling (plus CAS sharpen when upscaled), DoF composite, bloom mix, vignette, exposure, tone mapping (`neutral`, `aces`, `agx`, or `none`), sRGB conversion, 3D LUT, grain, and triangular dither. `examples/support/ssr/` holds a diagnostic screen-space reflection pass for WebGPU, with a GLSL twin and a CPU twin, that neither renderer calls; only the `examples/post-check/` page and tests in `test/render/` drive it. Waters (`zorzajs/water`) do not use it: their own pass, between the parts of a split main pass, marches its own reflection rays against the scene depth (`shaders/water.wgsl.ts`, `shaders/gl/water.glsl.ts`). Dynamic resolution renders into the top-left sub-rectangle of fixed max-scale targets without reallocation. The WebGL 2 renderer writes the same post uniform (`writePostUniforms`) and runs GLSL twins of these passes (`src/render/gl/dof.ts`, `src/render/gl/bloom.ts`, `shaders/gl/output.glsl.ts`). Its sub-rectangle is bottom-left, because GL rows count upwards, so it samples at the turned-over y. Its bloom levels are separate textures, so no pass samples the texture it draws into. Auto exposure keeps its four floats in two 1×1 RGBA32F targets, read one and written the other. Depth of field reads the scene depth through a texture that a blit copies from the depth renderbuffer, which cannot be sampled. Depth of field, bloom and auto exposure need `EXT_color_buffer_float`. A transparent engine (`EngineOptions.transparent`, decision 8) clears the scene to alpha 0 and compiles one output variant per backend, made by text edits on the opaque one, so the opaque text and pass count stay as they are. The variant divides each scene tap by its alpha before the stages above and multiplies the result by the pixel's coverage for a premultiplied canvas. Its bloom downsamples also carry the coverage in alpha, and its auto exposure meter weights each texel's straight luminance by that coverage.

### Quality tiers

Code always reads `engine.knobs`, never tier names:

| Knob | `low` | `medium` | `high` | `ultra` |
| --- | ---: | ---: | ---: | ---: |
| `msaa` | 1 | 4 | 4 | 4 |
| `shadowMapSize` / casters / cascades | 0 / 0 / 0 | 512 / 2 / 2 | 1024 / 4 / 4 | 2048 / 4 / 4 |
| `bloomMips` / `bloomDivisor` | 4 / 4 | 5 / 2 | 6 / 2 | 6 / 2 |
| `depthOfField` / `dofSamples` | off / 0 | off / 0 | on / 32 | on / 64 |
| `minRenderScale` – `maxRenderScale` | 0.60 – 0.85 | 0.70 – 1.00 | 0.75 – 1.00 | 0.85 – 1.00 |
| `textureMaxSize` / `environmentSize` / `anisotropy` / `maxDpr` | 1024 / 64 / 1 / 1 | 2048 / 128 / 4 / 1.5 | 2048 / 256 / 8 / 2 | 4096 / 256 / 16 / 2 |
| `opaqueColor` (refraction read) | `'exact'` | `'exact'` | `'exact'` | `'exact'` |

### Stats and the test harness

`engine.stats` is a single preallocated record tracking 240-frame rolling means (`cpuMean`, `gpuPassMean`), draw/triangle/memory counters, shadow cache hit rates, clustering, lifecycle, and particle metrics. Browser test pages expose `globalThis.__zorza = { ready, error, frame, stats }` for `tools/shot.ts`.

## 8. Assets

Full `ZRZ1` specification and glTF baking rules live in [Assets and packs internals](docs/architecture/assets-and-packs.md).

Prepared `.glb` files pass through the packer (`src/pack/`, run by the CLI `tools/pack.ts`) into little-endian `.bin` packs (`ZRZ1`) read by `src/asset/pack-reader.ts`. A 32-byte header (magic `ZRZ1`, version 1, TOC offset/length, CRC-32s) sits immediately ahead of a UTF-8 JSON table of contents, followed by 8-byte aligned sections (`raw` or `deflate-raw`) in loading-priority order (recommended max 16 MiB per pack). Putting the TOC at byte 32 lets `ReadableStream` loads work in hosts that ignore HTTP `Range` requests. The packer decodes buffer views compressed with `EXT_meshopt_compression` or `KHR_meshopt_compression`, quantizes vertices, expands `EXT_mesh_gpu_instancing`, turns node animation into a `nodes` skeleton, packs morph deltas, widens skinned/morphed bounds, and leaves images encoded (PNG, JPEG, WebP) for browser decoding, optionally beside BC7/BC5 copies (`--compress bc`, or pre-encoded KTX2). It also bakes impostor atlases (`--impostor`), keeps glTF points and lines as line sets, and attaches named `r8` density volumes to an input (`--volume`, stored as `volume` sections; not qualified in 0.7.0).

## 9. Tools (`tools/`)

The TypeScript CLI scripts run directly on Node 24+ (full reference: [docs/reference/tools.md](docs/reference/tools.md)):

- `build.ts`: type-strips `src/`, `shaders/`, and `examples/` into `dist/`.
- `serve.ts`: serves `dist/` in `opaque`, `origin`, or `plain` mode.
- `shot.ts`: runs a page in Chrome via CDP, saves a PNG, fails on exceptions, console errors and GPU validation errors, reports heap growth, and prints JSON.
- `gpu-pass.ts`: runs `shot.ts` on every page of the [GPU testing table](docs/development/gpu-testing.md), on each backend the page can start.
- `pack.ts`: builds and inspects `.bin` packs.
- `bench.ts`: the cross-engine render, physics, and quality benchmark driver (`npm run bench` runs `bench/run.ts`, which hands it those suites and the 2D ones to their own runners); `bench-physics.ts` times Zorza's own physics step phase by phase; `size.ts` compares download size and heap with three.js, Babylon.js, and PlayCanvas.
- `check-architecture.ts` enforces the module rules. `npm run typecheck` checks both browser and Node projects.
- `build-package.ts` and `check-package.ts`: builds and verifies the publishable npm package.
- `error-codes.ts`: the production error codes and their table in [docs/reference/errors.md](docs/reference/errors.md).
- `audio/*`, `brdf-fit.ts`, `chrome-gamescope.sh`, and `chrome-xvfb.sh`: audio prep tools (ffmpeg), BRDF refitter, and Linux Chrome wrappers (gamescope, Xvfb).

## 10. Public API shape

Games update engine-owned typed arrays and handles each frame. The npm package `zorzajs` exposes the root entry and `/2d`, `/anim`, `/audio`, `/audio/raw`, `/input`, `/input/raw`, `/physics`, `/physics2d`, `/asset`, `/geometry`, `/controls`, `/editing`, `/prefabs`, `/variants`, `/ui`, `/core`, `/cluster-lod`, `/gi`, `/gi/rays`, `/gi/worker`, `/pack`, `/pack/worker`, `/pack/analyze`, `/materials`, `/exchange`, `/snapshot`, `/exr`, `/svg`, `/font`, `/devtools`, `/screen-effects`, `/compute`, `/texels`, `/video`, `/readback`, `/marching-cubes`, `/navigation`, `/lights`, `/background`, `/capture`, `/css3d`, `/gi/gpu`, `/upscale`, `/decals`, `/tone`, `/volume-hooks`, `/occlusion`, `/pass-times`, `/probe-boxes`, `/wireframe`, `/cloth`, `/fetch-pack`, `/fetch-pack/worker`, `/first-person` and `/reflection-probes` as type-stripped JS and `.d.ts` declarations. Only the three worker entries (`/fetch-pack/worker`, `/gi/worker`, `/pack/worker`) register a handler on import. `/core` includes `Stepper`, a fixed-rate loop for a caller-owned simulation (rate, tempo, a per-frame step cap, an optional wall-clock budget, pause and single step) that reports steps run, dropped time and the interpolation fraction, and needs no engine.

`scene.destroy()` releases the scene resource scope (returning byte counters to their pre-scene values), invalidates all scene handles, and cleanly aborts if called inside `update`. `engine.destroy()` stops the loop, destroys all live scenes, releases shared GPU resources, and destroys the `GPUDevice`. Both calls are idempotent. Signatures: [API reference](docs/reference/api-reference.md) and the one-page [API digest](docs/reference/api-digest.md), which opens with the 0.7.2 and 0.7.1 additions. `Stepper` is in the [modules reference](docs/reference/api/modules.md#fixed-rate-stepping).

## 11. Verification rules

`npm test` runs `node --expose-gc --test` so that scene retention checks run alongside the other tests. GPU and browser changes are verified via `tools/shot.ts` (`tools/gpu-pass.ts` runs it over every test page) on real hardware (zero console/GPU validation errors, zero `lateCompiles`, flat JS heap over 300 frames). Architecture and determinism rules are enforced by `node tools/check-architecture.ts`. Rendering and material features are gated by `node tools/bench.ts --suite quality` (all target models must reach `agrees` against both three.js and Babylon.js with zero regressions).

Reference budgets for a small, mostly static scene: 60 fps, ≤ 8 ms GPU / ≤ 2 ms JS on high tier (2560×1664) or ≤ 14 ms GPU / ≤ 3 ms JS on low tier (1080p), ≤ 120 main draws, zero steady-state allocations, and zero post-load shader compiles.

## 12. Physics (`src/physics/`)

Full solver internals, cross-engine benchmarks, and known limits live in [Physics and audio internals](docs/architecture/physics-and-audio.md).

`zorzajs/physics` is a pure TypeScript 3D rigid-body engine with no WASM that runs in browsers and Node. It steps at a fixed `1/60 s` (`2` collision substeps × `2` solver substeps) using dual dynamic AABB trees, persistent 4-point manifolds, a rigid block contact solver with a bottom-up support pass, island sleeping, speculative plus sweep CCD, 7 joint types, water volumes with buoyancy, queries, a character controller, builders, and `debugDraw`.

`tools/check-architecture.ts` enforces strict determinism across all of `src/physics/`. It allows only `+ - * /`, `Math.sqrt`, exact ECMA-262 Math operations and the module's own double-precision trig (`math.ts`). On 12 December 2026 Node and Chrome reproduced identical hashes and snapshots in all 11 benchmark scenes from the same inputs, including after `restore()`. See the [replay check](docs/architecture/physics-and-audio.md). Dense poured piles (`pour`, `bin`) don't come to rest cleanly yet, `shapeCast` and `closestPoint` skip triangle meshes and heightfields, and world capacities are fixed at creation.

### Handles

Body, collider, and joint handles share the §15 generation-checked integer format (`< 2³⁰`, never `0`), reusing free slots LIFO to preserve deterministic iteration order. Dead handles are safe no-ops on reads and writes and throw `EngineError` only when creating dependent resources (`addCollider`, `createJoint`).

## 13. Audio (`src/audio/`)

Full contract: [Physics and audio internals](docs/architecture/physics-and-audio.md#audio-srcaudio-13).

`zorzajs/audio` is a standalone Web Audio API engine with lazy context creation, gesture unlock, decoded buffers and streams, audio sprites, pooled voices handed out as `Sound` objects, 6 buses under a master with ducking, snapshots, filters, and a master limiter, procedural convolution reverb, spatial audio, music stems and crossfades (`createMusic`), and dialogue queues with loudness envelopes (`createDialogue`). It never fetches URLs on its own.

## 14. Running in restrictive embeds

Full rules and measurements live in [Lifecycle and embeds internals](docs/architecture/lifecycle-and-embeds.md#restrictive-embeds-14).

Built for opaque-origin sandboxed iframes (strict CSP, no storage, no `SharedArrayBuffer`, `blob:` workers without WebGPU, no HTTP caching, `Range` ignored outside media): GPU work stays on the main thread, `.bin` packs stream sequentially with `deflate-raw`, the engine fetches only URLs the game passes and loads its own modules by relative import (so a per-launch base path holds; games resolve their asset URLs from `import.meta.url`), there is no `eval` or `new Function`, pointer lock degrades to drag automatically, and `tools/serve.ts --mode opaque` reproduces the sandbox locally.

## 15–24. Extended subsystems and design RFCs

States: built, experimental, not qualified in 0.7.0 (the code ships and passes its checks, but is held outside the release's supported features), or design only.

| Section | Topic | State | Document |
| --- | --- | --- | --- |
| §15 | Instance lifecycle, handles, attachments, `setMaterial` | Built | [Lifecycle and embeds internals](docs/architecture/lifecycle-and-embeds.md) |
| §16 | HTML anchors and engine-drawn text/UI | Anchors built (instances and world points, from 3D and 2D cameras) / text and UI design only | [RFC 16: Text and UI](docs/design/16-text-and-ui.md), [Anchors guide](docs/guides/attachments-and-anchors.md) |
| §17 | Exp² distance fog and sky / height fog | Fog built / `createAtmosphere` (ground fog and one cloud layer as a density field for the volume pass) experimental / sky and height fog design only | [Fog and particles internals](docs/architecture/fog-and-particles.md), [RFC 17: Atmosphere](docs/design/17-atmosphere.md) |
| §18 | GPU billboard particles and extensions | Billboards built on both backends / extensions design only | [Fog and particles internals](docs/architecture/fog-and-particles.md), [RFC 18: Particles](docs/design/18-particles.md) |
| §19 | Vertex deformation (`vertex` hook) | The `vertex` hook built (§20 rung 1) / built-in deformers design only | [RFC 19: Vertex deformation](docs/design/19-vertex-deformation.md) |
| §20 | Custom shaders (5-rung ladder) and refractive glass | Feature word, split pass and glass built; rung 1 hooks (`vertex`, `surface`, `unlit`, `light`, screen hooks) and rung 2 material definitions built / the `background` hook and rungs 3–5 design only | [RFC 20: Custom shaders and glass](docs/design/20-custom-shaders.md) |
| §21 | 7-layer liquids (buoyancy, water, ripples, PBF, SSR) | Buoyancy & water volumes built in `physics` / `zorzajs/water` (flat waters over an opaque bed) experimental / the other visual layers design only | [RFC 21: Liquids](docs/design/21-liquids.md) |
| §22 | Editing a built scene (`SceneOptions.editable`) | Built on both backends (`scene.edit()`) | [RFC 22: Scene editing](docs/design/22-scene-editing.md), [Scene edits API](docs/reference/api/scene.md#scene-edits) |
| §23 | Ambient hemisphere light and reflection environments (IBL) | Built (`scene.ambient`, `createEnvironment`, `parseRgbe`) | [Rendering pipeline internals](docs/architecture/rendering-pipeline.md#ambient-light-23-piece-a1), [RFC 23: Environments](docs/design/23-environments.md) |
| §24 | World streaming (regions and detail levels by view and budget) | Built (`createWorldStreamer`, `createSceneStreamTarget`, `packLevel`) | [RFC 24: World streaming](docs/design/24-world-streaming.md), [World streaming API](docs/reference/api/streaming.md) |
| — | Volumetric media (`SceneOptions.volumes`, §7) | Not qualified in 0.7.0 | [Volumetric media API](docs/reference/api/volumes-and-atmosphere.md#volumetric-media) |
| — | Diffuse GI (`zorzajs/gi`, `SceneOptions.irradianceGrid`, §7) | Public | [Global illumination guide](docs/guides/global-illumination.md), [Diffuse GI API](docs/reference/api/gi.md) |
| — | The packer as a library (`zorzajs/pack`, §8) | Experimental | [Packer API](docs/reference/api/packer.md) |
| — | Ready-made material looks (`zorzajs/materials`, §20 rung 1 hooks) | Experimental | [Material looks API](docs/reference/api/materials.md), [Materials guide](docs/guides/materials.md) |
| — | Owner Decisions 1–27 ledger | Ledger | [Decisions](docs/architecture/decisions.md) |
| — | First-party codecs, solvers, compilers, and tools | Reference | [Clean-room implementations](docs/architecture/clean-room.md) |
