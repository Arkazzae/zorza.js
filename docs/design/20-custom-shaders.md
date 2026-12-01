# RFC 20: Custom shaders and refractive glass (`src/render/`, `shaders/`)

**Status:** Partially built.
- **Built:** Piece **S** (quality suite disputed tiles & unsteady refs), Piece **W** (32-bit material feature word, 65,536 pipeline arrays, parameter regions), Piece **G2** (split main pass under `knobs.opaqueColor: 'exact'`, `opaqueColor`, group 3, timer slot 6), Piece **G1** (sort class 3 with code 15, `glassStart`, statics that read group 3 spawned into the dynamic set; below).
- **Planned:** Engine glass pieces **U, P, G3–G6** and custom shader **Steps 0–7 (Rungs 1–5)**; Step 0's class 3, code 15 and caster bound came with G1.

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
- **State keys (`sort.ts`):** Codes `0–11` engine, `12–14` custom static/skinned/procedural, `15` glass and Part-B custom solids (Decision 25); class `3` = non-casting solids (shadow loops stop before class 3). Built with G1: `itemKey` gives opaque and mask glass class 3, code 15 (blended glass stays class 2), so solids sort casters → class 3 → code 15 last, and the largest key `2³² − 1` is a glass key.
- **Translatable subset (`src/render/wgsl-subset.ts`):** Forbids `f16`, pointers, atomics, runtime arrays, recursion, `discard`, `textureGather`, comparison/storage textures, 4×8 pack ops, `arrayLength`, workgroup/subgroup ops; translator normalizes `%`, `roundEven`, `fma`, and flipped Y.
- **Blending & varyings:** `opaque`, `mask`, or `premultiplied`; cull `back | front | none`; `Varyings` ≤ 10 locations. No per-material tone-mapping opt-out (use `overlay`, Decision 11).

## Frame slots and split main pass

Order: `beforeShadows` → shadows → `beforeScene` → **Main Part A** → `opaqueColor` (+ rough glass mip chain + Part-A depth resolve if needed) → **Main Part B** (glass + Part-B custom solids, then blended + particles) → `afterScene` → post chain + output (with fused `distort`/`hdr`/`display` screen hooks) → `overlay`.

- Part-B depth reads a single-sampled resolve/copy of Part A (never a read-only depth attachment, because glass and water write depth in Part B).
- Part A ends at `DynamicSet.glassStart` (G1; G2 ended it at `opaqueEnd`); Part B binds group 3, then draws `[glassStart, opaqueEnd)` (the code-15 solids) before the static blend bundles, the blended items and the late draws. A frame that does not split draws them among the solids where the sort puts them, which is the same order. `SplitRequest.skipBlended` (viewer `blend=0`) draws what Part A draws, code-15 solids left out, so `split=show` still equals it.
- **Measured G2 split cost (RTX 4070 SUPER, uncapped, 6k frames, no glass):** `+0.020–0.022 ms` at 1080p, `+0.039–0.123 ms` at 2560×1664 (slot 6 gap `0.002–0.003 ms`). Not yet measured on Apple M5.

## Engine glass (Decisions 6, 14, 20)

Implements `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_ior`, and `KHR_materials_dispersion`:

- Follows three.js `getIBLVolumeRefraction`: `f0 = ((ior - 1) / (ior + 1))²` via specular block, `lod = log2(renderW) * roughness * clamp(2 * ior - 2, 0, 1)`, Beer–Lambert attenuation, 3-tap dispersion at `ior ∓ (ior - 1) * 0.025 * dispersion`.
- Rough glass builds a 13-tap un-Karis downsample pyramid (`glass-chain.ts`) only on frames where rough glass is visible.
- Bindings `8–9`, parameter regions `4–5`; static glass spawns into dynamic set; casts no shadows; never bundled; node scale baked into per-scale pack thickness.
- Under `knobs.opaqueColor === 'previous'`, draws a blended stand-in.

### Piece G1: routing (built 2026-12-01)

No material sets `FEATURE_GLASS` (bit 12) before G3; G1 is where such items go, exercised by tests with a feature word that has the bit (it draws as the plain word does).

- **Keys and bounds (`sort.ts`, `dynamic-draws.ts`):** Every place that writes a key asks `itemKey(alpha, base, bindGroup, geometry, glass)` (`writeItem` for spawns, rewrites and re-keyed reuse; `setDynamicMaterial`; `setMirrored` keeps class and code). The set keeps two bounds with its segments: `casterSegs` (first class-3 segment, where `cullCasters` stops) and `glassSeg` (first code-15 segment; codes 12–14 will lie between the two and draw in Part A). Only `listItem` (a key without a segment) and `rebuildOrder` make segments and only a rebuild drops one, so those two places keep both; removals leave holes and move neither. `prepareDynamic` notes `glassStart` at `glassSeg` (one comparison per segment; `opaqueEnd` when there is no glass).
- **Shadows:** class 3 is past the caster loops. `setDynamicMaterial` tells shadow transitions by old and new key class (0 and 1 cast): into glass from opaque/mask the caster is recorded like a hidden one, out of glass into opaque/mask it is marked changed, among glass and blend nothing (the old test, key class against the new alpha mode, missed opaque → opaque glass).
- **Statics (`static-world.ts`, `renderer.ts`):** A static with a glass material on any submesh (`staticReadsTargets`, blended glass included) gets no chunk, is neither merged nor instanced (the others are planned exactly as without it), and is spawned into the dynamic set after the shadow views are bound (`spawnStatics`): a handle no game holds, the static's materials, tint, light mask, shadow flag, morph weights, place and scale, its lightmap written into the records (`setDynamicLightmap`). A per-axis or negative scale goes through `setDynamicScale`, so the build lists that mesh for the stretch region. They add to the set's initial capacity, count against `maxInstances` (kept as the game set it: raising it could take a generation bit from every handle) and in `instancesAlive`, not in `staticMeshesMerged`. The build's own lines run on content only once G3 sets the bit.
- **Left to G3:** a glass material's bind-group key must hold its alpha mode and cull (`createMaterialSet`), since code 15 replaces the base variant in the key; otherwise two glass materials of one texture set would share a segment and draw with one variant (the tests give them groups of their own and assert every item of a draw has the draw's variant). The split request from the cull must be set after `prepareDynamic`; `prepareSplit` runs before it today.
- **Proof:** Node tests `test/render/glass-class.test.ts` and glass added to `set-material`, `shadow-casters` and `split` tests (`glass-check.ts` judges each draw by its items' materials, not keys); each of 15 injected faults (keys, both bounds on insert and rebuild, relisting, shadow marks, `glassStart`, caster loop bound, Part A/B order, static planning and spawning) fails at least one test. RTX 4070 SUPER: the 19 viewer scenes, plain and with `split=1` (and `low`, `split=depth` cases), pixel-identical to the build before with the same pipeline and draw counts, no GPU error or late compile. `examples/lifecycle` `mode=churn`, four launches each alternating: churn / bound 0.988–1.007 before, 0.963–1.002 after (medians 1.001, 0.998).

## Open measurements

1. **Late registration hitch (Decision 13):** Measure pipeline compilation hitch during play on M5 and RTX 4070 SUPER (if `> 1` refresh period, spread 1 module/frame or close registration at frame 1).
2. **Split `'exact'` vs `'previous'` (Decision 14):** Measure `glass count=1` at 2560×1664 across all 4 tiers on M5 and RTX 4070 SUPER (`> 1.0 ms` median diff moves that tier to `'previous'`).
3. **`backLit` shadow lookup cost** on `lights500`.
4. **Glass mip chain cost** at 2560×1664 (`> 0.5 ms` switches to bilinear mip generator).
5. **Benchmark `glass` vs three.js & Babylon.js** (must match or beat faster reference; fallback starts chain at half-size `opaqueColor`).
