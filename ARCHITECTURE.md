# Zorza.js architecture contract

Top-level architectural contract, hard invariants, and module ownership map. Detailed subsystem specs live under [`docs/architecture/`](docs/architecture/gpu-and-shaders.md); upcoming module RFCs live under [`docs/design/`](docs/design/README.md).

If code needs to deviate from this contract, update this document in the same change.

---

## 1. Ground rules

- **Game-agnostic:** No game-specific logic, art-pipeline assumptions, or proprietary scene schemas. Input is standard glTF 2.0. Every feature must serve at least two unrelated game genres unchanged.
- **Measurably faster:** Judged in [`bench/`](bench/README.md) against three.js, Babylon.js, and PlayCanvas (rendering) and Rapier, Havok, Jolt, and cannon-es (physics) on identical scenes.
- **Zero dependencies:** No runtime or dev npm packages and no WebAssembly. Node 24+ runs `.ts` directly; the browser receives type-stripped ES modules. Competing engines exist only in git-ignored `bench/.vendor/`.
- **Erasable TypeScript only:** No `enum`, `namespace`, constructor parameter properties, or decorators. All relative imports end in `.ts`. Files use `lower-kebab-case.ts`.
- **Compute-free base paths:** WebGPU is the primary backend. Every feature's base path must work without compute shaders so a future WebGL 2 compatibility tier can run the same game code and packs; compute is strictly an optional faster/richer variant. Shader struct and binding declarations are generated from single-source TypeScript tables.
- **Zero frame-loop allocations:** No object, array, closure, or string allocations per frame in steady state. Math functions write into `out` buffers; runtime state lives in pre-sized typed arrays. Allocations belong at load time and resize.
- **No post-load shader compilation:** Every pipeline compiles asynchronously during `createEngine` or `createScene`, before the first gameplay frame. `stats.lateCompiles` must stay `0`.
- **Validate at load, never in the frame loop:** Invalid meshes, materials, packs, or options fail synchronously or during `createScene` with `EngineError` / `PackError`.
- **Style:** English code and comments (comments explain constraints and invariants, not what the next line does). Tests live in `test/<area>/<name>.test.ts` and run with `node --test`.

Enforced automatically by `node tools/check-architecture.ts`.

---

## 2. Conventions

| Property | Contract |
| --- | --- |
| Units | Meters, seconds, radians, kilograms |
| Coordinate frame | Right-handed: **+X right, +Y up, -Z forward** (matches glTF) |
| Matrices | Column-major `Float32Array(16)`, column vectors (`mat4.mul(out, a, b)` = `a * b`) |
| Instance transforms | `2 × vec4` (32 B): `(px, py, pz, uniformScale)` + unit quat `[x, y, z, w]`. Per-axis scale keeps `max |s|` in word 3 and 3 ratios in the stretch region (§5) |
| Joint matrices | Row-major 3×4 (`3 × vec4`, 48 B); uniform scale assumed for joint normals |
| Clip space & depth | WebGPU NDC `z ∈ [0, 1]`, **reverse-Z** with infinite far plane (near → 1, far → 0). `depth32float`, cleared to `0`, compare `greater-equal` |
| Winding | Counter-clockwise (CCW) front faces; mirrored instances (odd negative scale axes) use CW twin pipelines |
| UVs & normal maps | Top-left UV origin (glTF, no flip). Normal maps +Y (green up); shaders reconstruct Z. MikkTSpace-compatible tangents: `bitangent = sign * cross(normal, tangent)` |
| Color | Linear scene-referred HDR shading; `baseColor`, `emissive`, and `specular` textures are sRGB; `normal` and `orm` are linear |

---

## 3. Module map and ownership

```
src/
  core/     math, pools, handles, clock, asserts (zero internal deps)
  gpu/      WebGPU device, caps, memory scopes, pipeline/BGL cache, mipmap upload
  render/   forward PBR, shadows, clustering, post-processing, dynamic draws, fog, stats
  scene/    camera, orbit, instance lifecycle flush, attachments
  anim/     skeletons, clips, layered state graphs, IK, look-at, springs, clip compression
  asset/    ZRZ1 pack format & reader, vertex streams, mesh builder, primitives, curves, models
  physics/  deterministic 3D rigid bodies, joints, queries, character controller
  audio/    Web Audio buses, voices, spatializer, music, dialogue, reverb
  input/    frame-snapshotted devices, action maps, look, touch, gestures, picking, replay
  fx/       GPU billboard particles
  ui/       3D-to-CSS HTML anchors
  engine.ts renderer orchestration & public engine entry
  index.ts  npm package entry (`zorzajs`)
shaders/    WGSL modules (explicitly typed as `string`)
tools/      zero-dep Node CLI tools (`build`, `serve`, `shot`, `pack`, `bench`, `check-architecture`, ...)
```

**Dependency rules (enforced by `tools/check-architecture.ts`):**

- Core spine: `core` ← `gpu` ← `render` ← `engine`.
- Standalone subsystems (`asset`, `anim`, `physics`, `audio`, `input`) depend only on `core` (+ `gpu` where uploads exist). `physics`, `audio`, `input`, `asset`, `geometry`, and `core` run without the renderer.
- `src/` never imports `node:` builtins; `tools/` never imports browser-only modules.
- Shared pure contracts: `src/asset/pack-format.ts` and `src/asset/vertex-streams.ts` are shared by runtime and Node packer so encoding matches bit-for-bit.
- `src/asset/` imports `src/render/content-types.ts` via `import type` only.
- `src/fx/` depends on `core`, `gpu`, `render`, `shaders`; `render` calls into `fx` only via structural hooks (`SceneEffects`, `LateDraws`) wired in `engine.ts`.
- `src/ui/anchors.ts` depends on `core` only and reads scene data via structural types.

---

## 4. Math (`src/core/math/`)

Namespaced gl-matrix style: `vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`.

- Every operation uses `fn(out, a, b?) -> out` and allocates nothing. Only explicit load-time `create()` helpers allocate.
- `mat4.perspectiveReverseZ(out, fovY, aspect, near)` is the sole perspective projection in the renderer (camera, spot/point shadows). Shadow cascades use `orthoReverseZ` (`src/render/shadow-math.ts`).
- Angles are radians; callers pass normalized quaternions unless the function name specifies normalization.

---

## 5. GPU layer (`src/gpu/`)

Detailed byte layouts, feature bits, and measurements: [GPU and shaders internals](docs/architecture/gpu-and-shaders.md).

- **Capabilities (`engine.caps`):** Requests optional features (`texture-compression-bc/astc/etc2`, `timestamp-query`, `rg11b10ufloat-renderable`, `float32-filterable`) when offered; never requires them. Requests adapter limits for buffers/textures while keeping bind-group layouts within WebGPU default limits.
- **Memory scopes (`src/gpu/resources.ts`):** Every `createBuffer`, `createTexture`, and `createQuerySet` goes through a resource scope (enforced by unit test). Engine scope holds shared targets/caches; each scene owns a child scope whose destruction returns byte counters to their pre-scene values to the byte.
- **Error routing:** All uncaptured WebGPU errors and device losses route to `EngineOptions.onError` and increment `stats.gpuErrors`.

### Bind groups

Generated from single-source tables (`src/render/bindings.ts`, `output-bindings.ts`):

- **Group 0 (frame, bound once/frame):** frame uniforms, light list, shadow atlas + comparison sampler, env cube, lightmap array, cluster grid & light indices.
- **Group 1 (material, shared per texture set + sampler + features):** material parameter storage array, 1 sampler, baseColor/normal/ORM/emissive textures (+ bindings 6–7 for `KHR_materials_specular`).
- **Group 2 (draw, per draw list):** instance records, transforms (with optional trailing stretch region), joint matrices, draw order (+ bindings 4–5 for morph deltas and per-instance morph blocks).
- **Group 3 (`TARGETS_GROUP`):** `opaqueColor` texture + sampler for split-pass readers, bound only in part B.

### Vertex layouts

Closed set of two compact layouts:

- **`static` (24 B/vertex):** `position` (`unorm16x4`, quantized to mesh AABB + bitangent sign), `normalTangent` (`snorm16x4`, octahedral normal + tangent), `uv` (`unorm16x4`, quantized uv0 + lightmap UV or linear RGBA `unorm8` vertex colors in `uv.zw`).
- **`skinned` (32 B/vertex):** `static` + `joints` (`uint8x4`) + `weights` (`unorm8x4`).
- Indices: `uint16` up to 65,535 vertices, else `uint32`.
- Morph target deltas live in a storage buffer indexed by `vertex_index` (8/12/20 B per vertex/target as scaled `snorm16` pairs), not in vertex attributes.

### Instance data

Single source in `src/render/instance-layout.ts`:

- **`instances` (112 B/submesh item):** dequant scale/offset (`posScale.w` = morph block pointer), composed uv0 scale/offset (mesh range ∘ material fold ∘ per-instance UV transform), lightmap scale/offset, linear tint, transform slot, joint offset, material slot, flags, light channel mask.
- **`transforms` (32 B/slot):** `(px, py, pz, scale)` + `(qx, qy, qz, qw)`. Slot 0 is the null slot for removed items.
- **Per-axis scale & mirrors:** Opt-in per mesh (`SceneOptions.stretch`). Appends a 16 B/slot `vec4(rx, ry, rz, 0)` stretch region to the `transforms` buffer; uses cofactor normal scaling and CW mirror twin pipelines.
- **`drawOrder` (4 B/visible item):** uploaded every frame for visible items only.

---

## 6. Shaders (`shaders/`)

Full feature-word map and pipeline table details: [GPU and shaders internals](docs/architecture/gpu-and-shaders.md).

- Shaders live in `shaders/*.wgsl.ts` with explicit `: string` exports so `.d.ts` files never inline WGSL text (verified by `tools/build-package.ts`).
- Closed 12-variant base matrix `{static, skinned} × {opaque, mask, blend} × {culled, double-sided}` multiplied by a 32-bit material/geometry feature word (texture slots, per-slot UV transforms, unlit, vertex colors, specular, morphs, fog, additive, stretch, mirror).
- Engine variants occupy indices `0–65,279` (identity indices `0–2,559` plus an engine-life table of up to `2,880` extended words); slots `65,280–65,535` are reserved for custom pipelines.
- Shadow depth casters draw both faces regardless of material cull mode.

---

## 7. Rendering (`src/render/`)

Full BRDF equations, tuning data, and benchmark measurements: [Rendering pipeline internals](docs/architecture/rendering-pipeline.md).

**Frame pass order:** CPU animation → shadow passes → main HDR MSAA pass (static chunk bundles, dynamic opaque/mask, blended + additive far-to-near, particles; split into Part A → `opaqueColor` → Part B when required) → post-processing (depth resolve, DoF, bloom, auto exposure) → single full-screen output pass.

- **PBR:** glTF 2.0 metallic-roughness GGX with analytic multiple-scattering compensation (Turquin 2019, no LUT), closed-form slope-space specular anti-aliasing, `KHR_materials_specular`, unlit, vertex colors, and premultiplied/additive blending. Roughness clamped ≥ `0.045`.
- **Statics vs dynamics:** Single-placement statics ≤ 16,384 vertices merge per 16 m chunk and material into pre-recorded render bundles; dynamic instances use branchless per-segment sphere culling and instanced draws; blended items radix-sort far-to-near.

### Shadows

Up to 32 shadow views allocated at scene build (1/spot, 6/point, N cascades for first directional light), packed Morton-order into `depth32float` 2D-array atlases. Static casters cache into a second atlas and re-render only when a light moves past `moveThreshold` or a cascade re-fits; unchanged views encode zero passes. Filtered via 9-tap 5×5 tent PCF.

### Clustered lighting

`16 × 9 × 24` logarithmic depth grid built allocation-free on the CPU with stable counting sort (bit-identical to the flat light loop). Automatically activates at `≥ 12` local lights (`lightCulling: 'auto'`); falls back to flat for 30 frames on overflow.

### Post-processing and internal resolution

Controlled via `engine.post` flags (never pipeline variants); disabled effects run zero passes and leave output bit-identical. Output pass order: scene sample (+ CAS sharpen if upscaled) → DoF composite → bloom mix → vignette → exposure (manual × auto) → tone map (`neutral` / `aces` / `agx` / `none`) → sRGB → 3D LUT → grain → triangular dither. Dynamic resolution renders into the top-left sub-rectangle of fixed max-scale targets without reallocation.

### Quality tiers

Code reads `engine.knobs`, never tier names:

| Knob | `low` | `medium` | `high` | `ultra` |
| --- | ---: | ---: | ---: | ---: |
| `msaa` | 1 | 4 | 4 | 4 |
| `shadowMapSize` / casters / cascades | 0 / 0 / 0 | 512 / 2 / 2 | 1024 / 4 / 4 | 2048 / 4 / 4 |
| `bloomMips` / `bloomDivisor` | 4 / 4 | 5 / 2 | 6 / 2 | 6 / 2 |
| `depthOfField` / `dofSamples` | off / 0 | off / 0 | on / 32 | on / 64 |
| `minRenderScale` – `maxRenderScale` | 0.60 – 0.85 | 0.70 – 1.00 | 0.75 – 1.00 | 0.85 – 1.00 |
| `textureMaxSize` / `anisotropy` / `maxDpr` | 1024 / 1 / 1 | 2048 / 4 / 1.5 | 2048 / 8 / 2 | 4096 / 16 / 2 |

### Stats and the test harness

`engine.stats` is a single preallocated record with 240-frame rolling means (`cpuMean`, `gpuPassMean`), draw/triangle/memory counters, shadow cache hit rate, clustering, lifecycle, and particle metrics. Example/test pages expose `globalThis.__zorza = { ready, error, frame, stats }` for `tools/shot.ts`.

---

## 8. Assets

Full `ZRZ1` specification and glTF handling rules: [Assets and packs internals](docs/architecture/assets-and-packs.md).

- **Flow:** prepared GLB → `tools/pack.ts` → `.bin` pack (`ZRZ1`, little-endian) → `src/asset/pack-reader.ts` → GPU.
- **Pack layout:** 32-byte header (magic `ZRZ1`, version 1, TOC offset/length, CRC-32s) → UTF-8 JSON TOC at the front → 8-byte aligned sections (`raw` or `deflate-raw`) in loading-priority order. Recommended max pack size: 16 MiB.
- **No HTTP Range requests:** Because the TOC sits at byte 32, sequential `ReadableStream` loading works in hosts that ignore `Range` headers.
- **Baking:** Packer quantizes vertices, expands `EXT_mesh_gpu_instancing`, turns node animation into a `nodes` skeleton, packs morph target deltas, widens skinned/morphed culling bounds, and handles `KHR_texture_transform`, `KHR_materials_specular`, `KHR_materials_unlit`, and `COLOR_0`. Images stay encoded (PNG/JPEG/WebP) for browser decoding.

---

## 9. Tools (`tools/`)

All scripts run directly on Node 24+ with zero dependencies (reference: [docs/reference/tools.md](docs/reference/tools.md)):

- `build.ts`: type-strips `src/`, `shaders/`, `examples/` into `dist/`.
- `serve.ts`: serves `dist/` in `opaque`, `origin`, or `plain` mode.
- `shot.ts`: runs a page in Chrome via CDP, saves a PNG, checks errors/heap growth, prints JSON.
- `pack.ts`: builds and inspects `.bin` packs.
- `bench.ts`, `bench-physics.ts`: cross-engine render/physics/quality benchmark drivers.
- `check-architecture.ts`, `typecheck.ts`: static architecture guard and optional `tsc --noEmit`.
- `build-package.ts`, `check-package.ts`: builds and verifies the publishable npm package.
- `audio/*`, `brdf-fit.ts`, `chrome-gamescope.sh`: audio prep tools (ffmpeg), BRDF refitter, Linux gamescope wrapper.

---

## 10. Public API shape

Games never touch `GPUDevice` directly. All per-frame updates write through engine-owned typed arrays and handles.

- **Package `zorzajs` (`sideEffects: false`):** 8 entries (`zorzajs`, `/anim`, `/audio`, `/input`, `/physics`, `/asset`, `/geometry`, `/core`). Published to npm as type-stripped JS + `.d.ts` declarations (`tools/build-package.ts`).
- **Teardown contract:** `scene.destroy()` releases the scene resource scope (returning byte counters to pre-scene values), invalidates all scene handles, and cleanly aborts if called inside `update`. `engine.destroy()` stops the loop, destroys all live scenes, releases shared resources, and destroys the `GPUDevice`. Both are idempotent.

Full signatures: [API digest](docs/reference/api-digest.md) and [API reference](docs/reference/api-reference.md).

---

## 11. Verification rules

- Pure logic is verified by `node --test` (`npm test`).
- GPU/browser code is verified via `tools/shot.ts` on a hardware GPU (0 console/GPU validation errors, 0 `lateCompiles`, flat JS heap over 300 frames).
- Architecture and determinism invariants are verified via `node tools/check-architecture.ts`.
- Rendering and material features are gated by `node tools/bench.ts --suite quality` (all target Khronos glTF models must reach `agrees` against both three.js and Babylon.js with zero regressions).
- Reference budgets: 60 fps, ≤ 8 ms GPU / ≤ 2 ms JS (high tier, M5 2560×1664) or ≤ 14 ms GPU / ≤ 3 ms JS (low tier, 1080p), ≤ 120 main draws, 0 steady-state allocations, 0 late compiles.

---

## 12. Physics (`src/physics/`)

Full solver internals, benchmarks, and limits: [Physics and audio internals](docs/architecture/physics-and-audio.md).

Pure TypeScript 3D rigid-body engine (`zorzajs/physics`), zero WASM, runs identically in browser and Node:

- Fixed `1/60 s` step (`2` collision substeps × `2` solver substeps), dual dynamic AABB trees, persistent 4-point manifolds, rigid block contact solver with support pass, island sleeping, speculative + sweep CCD, 7 joint types, queries, character controller, builders, and `debugDraw`.
- **Determinism:** Checked by `tools/check-architecture.ts` across all of `src/physics/`. Uses only `+ - * /`, `Math.sqrt`, exact ECMA-262 Math ops, and its own double-precision trig (`math.ts`). Bit-identical between Node and Chrome across all 11 benchmark scenes (`hash()`, `snapshot()`, `restore()`; last compared before piece P3 changed the step, see the internals).
- **Known limits:** Dense poured piles (`pour`, `bin`) do not yet come to rest cleanly; `shapeCast` and `closestPoint` skip triangle meshes and heightfields; capacities are fixed at world creation.

### Handles

Body, collider, and joint handles share the §15 generation-checked integer format (`< 2³⁰`, never `0`). Free slots reuse LIFO to preserve deterministic iteration order. Dead handles are safe no-ops on reads/writes and throw `EngineError` only when creating dependent resources (`addCollider`, `createJoint`).

---

## 13. Audio (`src/audio/`)

Full contract: [Physics and audio internals](docs/architecture/physics-and-audio.md#audio-srcaudio-13).

Standalone Web Audio API engine (`zorzajs/audio`): lazy context + gesture unlock, decoded buffers & media streams, audio sprites, pooled handle-addressed voices, 6 buses with ducking/snapshots/filters/limiter, procedural convolution reverb, spatializer, music crossfades/stems, and dialogue queues with loudness envelopes. Never fetches unsolicited URLs.

---

## 14. Running in restrictive embeds

Full rules and measurements: [Lifecycle and embeds internals](docs/architecture/lifecycle-and-embeds.md#restrictive-embeds-14).

Designed for opaque-origin sandboxed iframes (strict CSP, no storage, no `SharedArrayBuffer`, `blob:` workers without WebGPU, no HTTP cache, `Range` ignored outside media): GPU work stays on main thread, packs stream sequentially with `deflate-raw`, URLs build from `import.meta.url`, no `eval`/`new Function`, pointer lock degrades gracefully to drag, and `tools/serve.ts --mode opaque` tests the environment locally.

---

## 15–23. Extended subsystems & design RFCs

Built extended subsystems and upcoming design RFCs have been split into dedicated documents:

| Section | Topic | Status | Document |
| --- | --- | --- | --- |
| §15 | Instance lifecycle, handles, attachments, `setMaterial` | Built | [Lifecycle and embeds internals](docs/architecture/lifecycle-and-embeds.md) |
| §16 | HTML anchors (built) & engine-drawn text/UI (RFC) | Anchors built / UI RFC | [RFC 16: Text and UI](docs/design/16-text-and-ui.md) |
| §17 | Exp² distance fog (built) & sky / height fog (RFC) | Fog built / Sky RFC | [Fog & particles internals](docs/architecture/fog-and-particles.md), [RFC 17: Atmosphere](docs/design/17-atmosphere.md) |
| §18 | GPU billboard particles (built) & volume/mesh/compute (RFC) | Billboards built / Ext RFC | [Fog & particles internals](docs/architecture/fog-and-particles.md), [RFC 18: Particles](docs/design/18-particles.md) |
| §19 | Vertex deformation (`vertex` hook) | RFC | [RFC 19: Vertex deformation](docs/design/19-vertex-deformation.md) |
| §20 | Custom shaders (5-rung ladder) & refractive glass | Feature word + split pass built / Rest RFC | [RFC 20: Custom shaders and glass](docs/design/20-custom-shaders.md) |
| §21 | 7-layer liquids (buoyancy, water, ripples, PBF, SSR) | RFC | [RFC 21: Liquids](docs/design/21-liquids.md) |
| §22 | Editing a built scene (`SceneOptions.editable`) | RFC | [RFC 22: Scene editing](docs/design/22-scene-editing.md) |
| §23 | Ambient hemisphere light & reflection environments (IBL) | RFC | [RFC 23: Environments](docs/design/23-environments.md) |
| — | Owner Decisions 1–26 ledger | Ledger | [Decisions](docs/architecture/decisions.md) |
