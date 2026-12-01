# Render benchmark suite

Measures Zorza.js against three.js, Babylon.js, and PlayCanvas on identical scenes driven by one shared harness (`bench/harness/`).

## Engines

Default 9 rows:

- `null` (empty-loop floor)
- `zorza`
- `three-webgpu`, `three-webgl`
- `babylon-webgpu`, `babylon-webgpu:snapshot=fast`, `babylon-webgl`
- `playcanvas-webgpu`, `playcanvas-webgl`

Notes:
- Variant rows (`:` suffix) are skipped in `load`.
- `three-webgl` fails `lights500` (exceeds `MAX_FRAGMENT_UNIFORM_VECTORS`) and throws on `particles100k` (`Sprite.count` requires WebGPU).
- `playcanvas` throws on `particles100k` (not wired).

## Scenes

All geometry, transforms, colors, and lights come from `bench/shared/scenes.ts` with fixed seeds. Motion is a pure function of the frame index (60 simulated frames/second), except `particles100k`.

| Scene | Content | Per-frame work |
| --- | --- | --- |
| `static10k` | 10,000 distinct meshes (~2.6 M triangles) on a 400 m field, 7 materials (3 textured), 4 point lights | Camera flies fixed path 5–9 m above ground |
| `static10k:merge=0` | Same as `static10k` with spatial static merging disabled in every engine (1st resolution only) | Same camera path (draw-call stress test) |
| `instances100k` | 100,000 instances of 4 small meshes, 6 tints, ground plane, 4 point lights | Every instance position and rotation updated |
| `skinned200` | 200 characters sharing one 5,056-triangle mesh (40-joint spine, 4 weights/vertex), ground, 4 lights | Every joint local rotation updated |
| `lights500` | 100 m ground, 400 boxes/spheres, 500 point lights (5–8 m range) | Every light orbits its own circle |
| `load` | 8 sculptures (~62k verts / 122k tris each), 4 PBR materials × 3 PNGs at 2048²: one 53 MiB GLB (competitors) vs four 9–9.5 MiB `.bin` packs = 37.6 MiB (Zorza) | Cold navigation start to first finished GPU frame |
| `particles100k` *(opt-in)* | 4 fountains × 25,000 live additive particles (100,000 total, 1.6–2.4 s life, gravity, cone spread 0.35 rad, size 0.14→0.05 m, orange→violet) | Each engine advances its own particle clock by 1/60 s/frame (steady state after 2.4 s); slow camera swing |

## What is measured

Each `requestAnimationFrame` runs three timed phases:

1. **`update`** — `scene.update(frame, arrays)` (identical neutral JS in every engine)
2. **`sync`** — `adapter.sync(frame, camera)` (engine-imposed conversion: TRS→mat4, bone updates, lights, camera)
3. **`render`** — `adapter.render()` (engine update and GPU submission)

**Engine CPU per frame = `sync + render`.**

### Launch modes and windows

Each engine × scene × repetition runs two Chrome launches (`FULL` / `--quick` window sizes):

- **Capped** (60 Hz vsync, 1st resolution only unless `--all-modes-every-res`):
  1. `calibrate()` → advance to frame 180 and screenshot
  2. CPU window (`480` / `300` frames): CPU split, frame-interval p50/p95/p99/max, dropped frames (> 25 ms)
  3. GPU window (`240` / `150` frames)
  4. Heap window (`900` frames, unless `--no-heap`)
  5. End-of-run frame-180 check → `calibrate()`
- **Uncapped** (`--disable-gpu-vsync --disable-frame-rate-limit`, every resolution):
  1. `calibrate()` → advance to frame 180 and screenshot
  2. Throughput window (`480` / `300` frames): FPS and `msPerFrame` from rAF timestamps
  3. GPU window (`240` / `150` frames at full GPU clocks)
  4. End-of-run frame-180 check → `calibrate()`

### GPU, heap, and load metrics

- **GPU timer (`harness/gpu-timer.ts`):** Injects `timestamp-query` into every WebGPU device (with `--enable-webgpu-developer-features`) and stamps every render/compute pass during the GPU window. Reports median **span** (`last pass end - first pass begin`) plus `passSum`, `samples`, and `passesPerFrame`. Zorza's internal timestamps are turned off. WebGL has no timestamps (`n/a`).
- **Heap window:** Forced GC (`used₀`) → 900 traced frames via CDP (`v8`, `devtools.timeline`) → `used₁` → forced GC (`used₂`).
  - `allocatedBytesPerFrame = ((used₁ - used₀) + reclaimedByTracedGCs) / 900`
  - `retainedGrowthBytes = (used₂ + backing₂) - (used₀ + backing₀)`
- **Load:** Timed from navigation start to GPU completion (`queue.onSubmittedWorkDone()` / WebGL `readPixels`), with 20 ms heap polling for peak JS heap.
- **Near floor:** Uncapped `msPerFrame < 2 × null` is flagged as near-floor.

## Render proof and health checks

Every launch must prove it actually rendered:

1. **Frame 180 start check:** At least `2%` lit pixels (luma > 12/255, `null` exempt). Later launches of the same `engine|scene|res` must match the first valid launch's 64×36 luminance thumbnail (`correlation ≥ 0.98`, `MAD ≤ 3/255`).
2. **Health checks (`harness/health.ts`):** After each window, verifies zero WebGPU device losses, zero WebGL context losses, and zero console/page errors.
3. **Frame 180 end check:** Re-renders frame 180 twice across an animation frame (`__bench.renderAt(180)`) and compares against the start thumbnail (`corr ≥ 0.98`, `MAD ≤ 3/255`).

Failed launches retry up to `--retries` (default 2) after cleaning stray processes; identical non-crash errors stop retrying immediately.

## Equalised settings and documented differences

**Shared across all engines:**
- `1920×1080` and `2560×1664` @ DPR 1, 4× MSAA
- Khronos PBR Neutral tone mapping, sRGB output
- Trilinear filtering, anisotropy 8
- Shadows, bloom, environment, and ambient off (`envIntensity: 0`)
- glTF point-light falloff `I / d² · (1 - (d/r)⁴)²` and Lambert diffuse

**Documented non-equalised differences:**
- **HDR pass:** Zorza (`rg11b10ufloat`) and `three-webgpu` (half-float) render HDR MSAA + resolve + output pass; `three-webgl`, Babylon, and PlayCanvas tone-map inline into the canvas.
- **PlayCanvas lights:** Uses `16 / (d² + 1)` falloff without `1/π` Lambert factor; adapter divides intensities by `16π`, compensates `< 1` intensity gamma, and passes sRGB light colors.
- **Clear color & dither:** Zorza clears to its default `(0.012, 0.010, 0.009)` with ±1 LSB dither; competitors clear to black without dither.
- **Particles (`particles100k`):** Each engine uses its idiomatic path — Zorza closed-form shader (120k ring slots, ~27 KB/frame upload), three.js CPU-simulated instanced `Sprite` (~3.2 MB/frame upload), Babylon `GPUParticleSystem` compute (120k slots, per-particle 8-bit tone-mapped add).

## Adapter practice (competent usage, no strawmen)

| Engine | Configuration |
| --- | --- |
| **Zorza** (`adapters/zorza.ts`) | Public API only, `tier: 'high'`, `lightCulling: 'auto'`; statics merged per 16 m chunk × material into bundles; `instances100k` writes `scene.transforms` + `markMoved`; `skinned200` writes flat FK into `scene.joints` (timed in `sync`); `particles100k` uses `SceneOptions.particles` |
| **three.js** (`adapters/three-common.ts`) | Merged static chunks (`matrixAutoUpdate = false`), frustum culling on; `InstancedMesh` with `DynamicDrawUsage` + tight inline matrix compose (`frustumCulled = false`); `SkinnedMesh` + `Skeleton`; WebGPU `ClusteredLighting` (32 px tiles × 24 slices); WebGPU instanced `SpriteNodeMaterial` for particles |
| **Babylon.js** (`adapters/babylon-common.ts`) | Right-handed CCW, `skipPointerMovePicking`, `blockMaterialDirtyMechanism`, frozen materials; frozen merged statics; thin instances (`thinInstanceBufferUpdated('matrix')`); `ClusteredLightContainer`; `:snapshot=fast` uses `SnapshotRenderingHelper` FAST mode; `GPUParticleSystem` for particles |
| **PlayCanvas** (`adapters/playcanvas-common.ts`) | Engine-only `AppBase` driven by harness; merged 16 m static chunks; hardware instancing grouped by mesh × color (24 draws); `SkinInstance` over shared `Mesh`/`Skin`; clustered lighting (`lighting.maxLights = 501`, 24×4×24 cells) |

## Clean and dirty launches

A launch is marked **dirty** if any probe trips:

- Foreign CPU > `0.5` cores during launch
- Idle GPU > `10%` before launch (macOS `IOAccelerator`; unavailable on Linux)
- OS thermal/power throttle (macOS `pmset`: `CPU_Speed_Limit < 100`, thermal warning, battery, or low-power mode)
- CPU calibration workload (`harness/calibrate.ts`) > `10%` slower than run best
- GPU compute calibration workload > `15%` slower than run best
- Uncapped neutral `update` > `30%` slower than best for that cell (when best ≥ 0.2 ms)

Reports aggregate **clean launches only** and tag a cell `DIRTY` if none are clean. Dirty cells re-queue once (`--requeue 1`). Use `--strict` for publishable runs.
