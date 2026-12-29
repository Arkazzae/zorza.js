# RFC 21: Liquids (`src/physics/`, `src/render/`, `shaders/`)

Partly built. Buoyancy and water volumes are in [`zorzajs/physics`](../../src/physics/water.ts), and the experimental [`createWaters`](../../src/water/index.ts) draws flat waters over opaque beds. The other layers are planned. The design has 11 shippable pieces (`B1–V2`) backed by measured Node CPU prototypes. Pieces `B1`, `B2`, `P1`, `P2`, and `V1` don't depend on RFC 20, and the whole design uses zero material feature-word bits.

## 7 independent layers

| Layer | Module | Purpose |
| ---: | --- | --- |
| **3** | `src/physics/water.ts`, `submerged.ts` | Deterministic buoyancy & hydrodynamic drag volumes |
| **1** | `src/render/water.ts`, `shaders/water.wgsl.ts` | Wave water surface, refraction, shore foam, optional planar reflection |
| **2** | `src/render/ripple-pass.ts`, `shaders/ripple.wgsl.ts` | Compute-free interactive 2D wave-equation heightfield |
| **4** | `src/physics/liquid.ts`, `liquid-collide.ts` | Deterministic CPU Position-Based Fluids (PBF) with two-way rigid coupling |
| **5** | `src/render/liquid-compute.ts` | Optional GPU cosmetic PBF (up to 262k particles, 1-way rigid collision) |
| **6** | `src/render/liquid-pass.ts`, `shaders/liquid.wgsl.ts` | Screen-space liquid renderer shared by Layers 4 and 5 |
| **7** | Morphs / VAT pack section | Baked fluid meshes (fixed topology via morphs today; changing topology via VAT later) |

### Layer 3: Buoyancy and drag (`src/physics/`)

Water volumes support `plane`, `box`, `waves` (up to 8 Gerstner waves), and `heightfield` shapes in a `maxWaters = 16` handle space, with `EVENT_WATER_ENTER`/`EXIT` events and full snapshot/hash determinism.

Submerged volume, centroid, and waterplane area are solved in closed form: sphere caps, polyhedron face-clipping for boxes and hulls, analytic plus 8-node Gauss–Legendre quadrature for cylinders and capsules, a 5-point quadratic Simpson plane fit, and up to 4 `buoyancySlices`. Forces apply per solver substep inside `integrateVelocities` using **implicit heave stiffness** (`1 + h_s² ρ_w g A_wp / m`) and **implicit linear and angular drag**, because explicit per-step buoyancy diverges badly at shallow drafts. Target cost is 200 awake bodies within `0.5 ms/step` (`1 ms` on waves), beating or matching Jolt buoyancy.

The rigid-body implementation in C5 adds implicit pitch and roll stiffness at the waterplane. A finite box uses an analytic cut when one face clips the shape and integrates vertical chords when several intersect a curved or rotated collider. Five runs of 200 awake mixed bodies gave median step times of 0.284 ms on a plane and 0.795 ms on waves (macOS, Node 26.13.0). A boundary-heavy scene with all 200 bodies crossing the side and surface of a finite box gave 1.854 ms per step. The allocation gate covers planes, boxes and waves. [Buoyancy API](../guides/physics.md#float-a-body-on-water)

### Layer 1: Water surface (`src/render/`)

Flat water reuses the §20 glass recipe. Wave water ships as a §20 `water` definition paired with the §19 `waves` deformer: up to 8 Gerstner waves, 256 B globals driven by the physics clock, a shore-depth `r16float` texture, Part-A depth reads for variable thickness and shore foam, a snapped-ring `buildWaterGrid` (~33k triangles / 17k vertices), and an optional planar mirror pass. It draws as a Part-B solid (class 3, code 15, Decision 25) and will be benchmarked against three.js `Water2Mesh` and Babylon `WaterMaterial`.

### Layer 2: Interactive heightfield (`src/render/`)

The Müller–Fischer wave equation runs purely in render passes with no compute shaders: ping-pong `rg32float` targets sampled with `textureLoad` (no float filtering needed) plus additive `r16float` splats, capped at 4 fixed steps per frame. Tier resolutions are `128²`, `256²`, and `512²` (`0.28–4.5 MiB`), targeting at most `0.1 ms` on desktop and `0.3 ms` on a laptop GPU at `512²` with 64 splats.

### Layer 4: Particle liquid (Decision 24, `src/physics/`)

Deterministic CPU Position-Based Fluids (Macklin & Müller 2013) runs in `Float64` with fixed `2` substeps and `2` Jacobi iterations per step, a counting-sort spatial grid, XSPH viscosity, and whole-liquid sleeping below `25 mm/s`. Two-way rigid coupling uses per-collider SDFs and generalized inverse-mass position corrections, conserving momentum to `4.6e-14`.

The current Node prototype runs at roughly `2.7 µs/particle/step` (`2.61 ms` for 1,024 particles, `11.2 ms` for 4,096, at `~0.75 KiB/particle`). Skinned once-per-step neighbor lists and half-pair evaluation target `1.5 µs/particle`, which gives a budget of up to `1,024` particles on the main thread or `4,096` in a worker. Spray emits as §18 particles.

### Layer 5 and Layer 6: Compute liquid and screen-space renderer

Layer 5 adds optional GPU cosmetic PBF (`262,144` particles × 32 B = `8 MiB`, target at most `2 ms` GPU on desktop, with CPU liquid or omission as its `compat` fallback).

Layer 6 (timer slot 7 `liquid`) runs after Part A over a `float32x4` (position + foam) vertex buffer in four stages:

1. Sphere depth splats into `r32float` with a discarded `depth16unorm` target.
2. Half-resolution additive `r16float` thickness and foam.
3. Separable narrow-range depth filter (at most 12 px at 1080p) plus 9-tap Gaussian thickness and foam smoothing.
4. Full-screen Part-B composite writing color, `frag_depth`, and MSAA `sample_mask`.

Layer 6 memory budget is `11.5 B/px` (`24 MB` at 1080p), targeting at most `1.0 ms` on desktop and `2.5 ms` on a laptop GPU for 16k particles covering 25% of the screen, matching or beating Babylon's `FluidRenderer`. The WebGL 2 fallback draws blended lit sphere impostors.

### Layer 7: Baked simulations

Fixed-topology fluid animations already work today via §5 morph targets (`120` frames × `4k` vertices = `5.5 MiB` raw). Changing-topology vertex animation textures (`rgba16float` positions plus octahedral normals in a `vat` pack section) are planned later.

## Open questions (with recommended defaults)

1. Add a CPU-simulated `heightfield` mode (up to `128²`) for two-way body ripple feedback? *(Rec: yes)*
2. Add a conditional third split (Part B1/B2) when screen boxes of liquid and glass overlap? *(Rec: yes, measure first)*
3. Accept that blended items behind liquid or water get hidden by Part-B depth writes? *(Rec: accept, matches Decision 20)*
4. Default water linear drag to `1/s`? *(Rec: yes)*
5. Handle underwater views via an `hdr` screen hook plus double-sided inverse-IOR water? *(Rec: later)*
6. Keep published CPU liquid budgets (`1,024` / `4,096`) contingent on hitting `1.5 µs/particle`.
