# RFC 21: Liquids (`src/physics/`, `src/render/`, `shaders/`)

**Status:** Planned. Extensive Node CPU prototypes measured; 11 shippable pieces (`B1–V2`), of which `B1`, `B2`, `P1`, `P2`, and `V1` have no dependencies on RFC 20. Uses zero material feature-word bits.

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
- Volumes (`plane`, `box`, `waves` ≤ 8 Gerstner, `heightfield`), handle space `maxWaters = 16`, `EVENT_WATER_ENTER`/`EXIT`, full snapshot/hash determinism.
- Exact closed-form submerged volume, centroid, and waterplane area (sphere cap, polyhedron face-clipping for box/hull, analytic + 8-node Gauss–Legendre for cylinder/capsule), 5-point quadratic Simpson plane fit, up to 4 `buoyancySlices`.
- Applied per solver substep inside `integrateVelocities` with **implicit heave stiffness** (`1 + h_s² ρ_w g A_wp / m`) and **implicit linear/angular drag** (explicit-per-step diverges wildly at shallow drafts).
- Target: 200 awake bodies ≤ `0.5 ms/step` (≤ `1 ms` on waves), ≤ Jolt buoyancy.

### Layer 1: Water surface (`src/render/`)
- Flat water uses the §20 glass recipe; wave water ships as a §20 `water` definition + §19 `waves` deformer (≤ 8 Gerstner waves, 256 B globals, physics clock, shore-depth `r16float` texture, Part-A depth for variable thickness and shore foam, snapped-ring `buildWaterGrid` ~33k tris / 17k verts, optional planar mirror pass).
- Draws as a Part-B solid (class 3, code 15, Decision 25). Benchmarked against three.js `Water2Mesh` and Babylon `WaterMaterial`.

### Layer 2: Interactive heightfield (`src/render/`)
- Müller–Fischer wave equation in render passes (no compute): ping-pong `rg32float` (`textureLoad`, no float filtering) + additive `r16float` splats, ≤ 4 fixed steps/frame.
- Tier resolutions: `128²` / `256²` / `512²` (`0.28–4.5 MiB`). GPU target: ≤ `0.1 ms` desktop, ≤ `0.3 ms` M5 at `512²` + 64 splats.

### Layer 4: Particle liquid (Decision 24, `src/physics/`)
- Deterministic CPU PBF (Macklin & Müller 2013) in `Float64`, fixed `2` substeps × `2` Jacobi iterations/step, counting-sort spatial grid, XSPH viscosity, whole-liquid sleeping (`< 25 mm/s`).
- Two-way rigid coupling via per-collider SDFs and generalized inverse mass position corrections (momentum conserved to `4.6e-14`).
- Prototype: `~2.7 µs/particle/step` (`2.61 ms` for 1,024; `11.2 ms` for 4,096; `~0.75 KiB/particle`). Target `1.5 µs/particle` via skinned 1×/step neighbor lists and half-pair evaluation → budget ≤ `1,024` main thread / ≤ `4,096` worker. Spray emits as §18 particles.

### Layer 5 & Layer 6: Compute liquid & screen-space renderer
- **Layer 5:** Optional GPU cosmetic PBF (`262,144` particles × 32 B = `8 MiB`, target ≤ `2 ms` GPU desktop, `compat` = CPU liquid or omit).
- **Layer 6 (timer slot 7 `liquid`):** Runs after Part A on a `float32x4` (pos + foam) VB in four steps: (1) sphere depth splats → `r32float` + discarded `depth16unorm`; (2) half-res additive `r16float` thickness & foam; (3) separable narrow-range depth filter (≤ 12 px @ 1080p) + 9-tap Gaussian thickness/foam; (4) Part-B full-screen composite writing color, `frag_depth`, and MSAA `sample_mask`.
- **Layer 6 budgets:** `11.5 B/px` (`24 MB` @ 1080p); target ≤ `1.0 ms` desktop / ≤ `2.5 ms` M5 (16k particles, 25% screen), ≤ Babylon `FluidRenderer`. WebGL 2 fallback: blended lit sphere impostors.

### Layer 7: Baked simulations
- Fixed-topology animations already work via §5 morph targets (`120` frames × `4k` verts = `5.5 MiB` raw). Changing-topology VAT (`rgba16float` pos + oct normals, `vat` pack section) planned later.

## Open questions (with recommended defaults)

1. CPU-simulated `heightfield` mode (≤ `128²`) for two-way body ripple feedback? *(Rec: yes)*
2. Conditional 3rd split (Part B1/B2) when screen boxes of liquid and glass overlap? *(Rec: yes, measure first)*
3. Blended items behind liquid/water hidden by Part-B depth write? *(Rec: accept, matches Decision 20)*
4. Default water linear drag `1/s`? *(Rec: yes)*
5. Underwater view via `hdr` screen hook + double-sided inverse-IOR water? *(Rec: later)*
6. Published CPU liquid bounds (`1,024` / `4,096`) contingent on hitting `1.5 µs/particle`.
