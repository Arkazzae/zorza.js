# RFC 20: Custom shaders and refractive glass (`src/render/`, `shaders/`)

**Status:** Partially built.
- **Built:** Piece **S** (quality suite disputed tiles & unsteady refs), Piece **W** (32-bit material feature word, 65,536 pipeline arrays, parameter regions), Piece **G2** (split main pass under `knobs.opaqueColor: 'exact'`, `opaqueColor`, group 3, timer slot 6).
- **Planned:** Engine glass pieces **U, P, G1, G3–G6** and custom shader **Steps 0–7 (Rungs 1–5)**.

## 5-rung shader ladder (Decision 5)

| Rung | API | Capabilities | Guarantees kept / traded |
| ---: | --- | --- | --- |
| **1** | `hook` | Fixed-signature WGSL function (`unlit`, `surface`, `light`, `vertex`, `background`, `screen`) in GLSL-ES-3.0-translatable subset | Keeps all engine guarantees and WebGL 2 compat tier |
| **2** | `material` | Full VS + FS, declared resources, closed blend/depth/cull, optional shadow `coverage` | Gives up compat tier (`compat` required, Decision 12) and quality-suite judgment |
| **3** | `pass` | Custom full-screen, camera, instance, or overlay passes with sized render targets at fixed frame slots | Requires `compat` |
| **4** | `compute` | Compute dispatches at `beforeShadows`, `beforeScene`, `afterScene` over shared named buffers | Requires `compat` |
| **5** | `raw` | Direct `GPUDevice` and `GPUCommandEncoder` access at a frame slot (explicit §10 exception) | Gives up all guarantees; reported in `stats.rawPasses` / `rawUsed` |

## Performance rules and limits

1. Nothing registered → byte-identical shaders, pipeline counts, and images.
2. Pipelines compile at load (`createScene`); registering inside `engine.frame` throws (`lateCompiles == 0`).
3. Built-in engine materials never run through custom shader machinery.
4. Custom materials keep full batching (state keys, `drawOrder[instance_index]`, zero per-object UBOs).
5. Custom passes and compute dispatches get dedicated GPU timer slots and stats.
6. Every rung ships with a `bench/` scene vs three.js and Babylon.js and zero default-scene regressions.

### Hard budgets
- **Storage buffers/stage:** ≤ 8 (engine uses ≤ 5 → rung-2 gets 1 param array + ≤ 2 buffers; morph targets push vertex stage to 7, open compatibility item). Composed rung-1 gets ≤ 2 param arrays, 0 buffers.
- **Textures & samplers:** ≤ 10 sampled textures/def (rung 1 ≤ 8 for WebGL 2 16-unit limit), ≤ 8 samplers, 1 optional globals UBO.
- **Per-instance user data:** 3 spare words of the 112 B instance record become `user: vec3f` via `setUser(h, a, b, c)` (bumping shadow epoch for casters).
- **Procedural geometry (`layout: 'none'`):** Index list + bounds, no vertex buffers; reads buffers by `vertex_index`, never merged.
- **Pipeline cap (Decision 10):** `256` custom forward + `256` custom depth pipelines per engine life (`variants 65,280–65,535`, ≤ 8 boolean override combos/def).
- **State keys (`sort.ts`):** Codes `0–11` engine, `12–14` custom static/skinned/procedural, `15` glass and Part-B custom solids (Decision 25); class `3` = non-casting solids (shadow loops stop before class 3).
- **Translatable subset (`src/render/wgsl-subset.ts`):** Forbids `f16`, pointers, atomics, runtime arrays, recursion, `discard`, `textureGather`, comparison/storage textures, 4×8 pack ops, `arrayLength`, workgroup/subgroup ops; translator normalizes `%`, `roundEven`, `fma`, and flipped Y.
- **Blending & varyings:** `opaque`, `mask`, or `premultiplied`; cull `back | front | none`; `Varyings` ≤ 10 locations. No per-material tone-mapping opt-out (use `overlay`, Decision 11).

## Frame slots and split main pass

Order: `beforeShadows` → shadows → `beforeScene` → **Main Part A** → `opaqueColor` (+ rough glass mip chain + Part-A depth resolve if needed) → **Main Part B** (glass + Part-B custom solids, then blended + particles) → `afterScene` → post chain + output (with fused `distort`/`hdr`/`display` screen hooks) → `overlay`.

- Part-B depth reads a single-sampled resolve/copy of Part A (never a read-only depth attachment, because glass and water write depth in Part B).
- **Measured G2 split cost (RTX 4070 SUPER, uncapped, 6k frames, no glass):** `+0.020–0.022 ms` at 1080p, `+0.039–0.123 ms` at 2560×1664 (slot 6 gap `0.002–0.003 ms`). Not yet measured on Apple M5.

## Engine glass (Decisions 6, 14, 20)

Implements `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_ior`, and `KHR_materials_dispersion`:

- Follows three.js `getIBLVolumeRefraction`: `f0 = ((ior - 1) / (ior + 1))²` via specular block, `lod = log2(renderW) * roughness * clamp(2 * ior - 2, 0, 1)`, Beer–Lambert attenuation, 3-tap dispersion at `ior ∓ (ior - 1) * 0.025 * dispersion`.
- Rough glass builds a 13-tap un-Karis downsample pyramid (`glass-chain.ts`) only on frames where rough glass is visible.
- Bindings `8–9`, parameter regions `4–5`; static glass spawns into dynamic set; casts no shadows; never bundled; node scale baked into per-scale pack thickness.
- Under `knobs.opaqueColor === 'previous'`, draws a blended stand-in.

## Open measurements

1. **Late registration hitch (Decision 13):** Measure pipeline compilation hitch during play on M5 and RTX 4070 SUPER (if `> 1` refresh period, spread 1 module/frame or close registration at frame 1).
2. **Split `'exact'` vs `'previous'` (Decision 14):** Measure `glass count=1` at 2560×1664 across all 4 tiers on M5 and RTX 4070 SUPER (`> 1.0 ms` median diff moves that tier to `'previous'`).
3. **`backLit` shadow lookup cost** on `lights500`.
4. **Glass mip chain cost** at 2560×1664 (`> 0.5 ms` switches to bilinear mip generator).
5. **Benchmark `glass` vs three.js & Babylon.js** (must match or beat faster reference; fallback starts chain at half-size `opaqueColor`).
