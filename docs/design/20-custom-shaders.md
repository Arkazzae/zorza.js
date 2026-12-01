# RFC 20: Custom shaders and refractive glass (`src/render/`, `shaders/`)

Five pieces are already built: Piece **S** (quality-suite disputed tiles and unsteady reference handling), Piece **W** (the 32-bit material feature word, 65,536-slot pipeline arrays, and parameter regions), Piece **G2** (the split main pass under `knobs.opaqueColor: 'exact'`, `opaqueColor` binding, group 3, and timer slot 6), Piece **G1** (sort class 3 with code 15, `glassStart`, and statics that read group 3 spawned into the dynamic set; see below), and Piece **P** (material animation, with feature bit 24 and parameter region 6; see [assets and packs](../architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23); `PotOfCoalsAnimationPointer` is still not packed because it requires transmission). Engine glass pieces **U, G3–G6** and custom shader **Steps 0–7 (Rungs 1–5)** remain planned; Step 0's class 3, code 15, and caster bound came with G1.

## 5-rung shader ladder (Decision 5)

| Rung | API | Capabilities | Guarantees kept / traded |
| ---: | --- | --- | --- |
| **1** | `hook` | Fixed-signature WGSL function (`unlit`, `surface`, `light`, `vertex`, `background`, `screen`) in GLSL-ES-3.0-translatable subset | Keeps all engine guarantees and WebGL 2 compat tier |
| **2** | `material` | Full VS + FS, declared resources, closed blend/depth/cull, optional shadow `coverage` | Gives up compat tier (`compat` required, Decision 12) and quality-suite judgment |
| **3** | `pass` | Custom full-screen, camera, instance, or overlay passes with sized render targets at fixed frame slots | Requires `compat` |
| **4** | `compute` | Compute dispatches at `beforeShadows`, `beforeScene`, `afterScene` over shared named buffers | Requires `compat` |
| **5** | `raw` | Direct `GPUDevice` and `GPUCommandEncoder` access at a frame slot (explicit §10 exception) | Gives up all guarantees; reported in `stats.rawPasses` / `rawUsed` |

## Performance rules and limits

When nothing is registered, shaders, pipeline counts, and rendered images stay byte-identical. Pipelines compile at load time (`createScene`), and trying to register inside `engine.frame` throws so `lateCompiles` stays `0`. Built-in engine materials never go through custom shader machinery.

Custom materials keep full batching through state keys, `drawOrder[instance_index]`, and zero per-object UBOs. Custom passes and compute dispatches get dedicated GPU timer slots and stats. Every rung ships with a `bench/` scene compared against three.js and Babylon.js and zero regressions on default scenes.

### Hard budgets

Storage buffers per shader stage are capped at 8. Because the engine already uses up to 5 (and morph targets push the vertex stage to 7, an open compatibility item), a rung-2 material gets 1 parameter array plus at most 2 extra buffers. Composed rung-1 hooks get at most 2 parameter arrays and 0 extra buffers. Each definition may declare up to 10 sampled textures (rung 1 is capped at 8 to stay within WebGL 2's 16-unit limit), up to 8 samplers, and 1 optional globals UBO.

The three spare words of each 112-byte instance record become `user: vec3f`, updated via `setUser(h, a, b, c)` (bumping the shadow epoch for casters). Procedural geometry (`layout: 'none'`) supplies an index list and bounds with no vertex buffers, reads buffers by `vertex_index`, and is never merged.

Per Decision 10, the engine caps custom pipelines at `256` forward and `256` depth pipelines per engine life (`variants 65,280–65,535`, with at most 8 boolean override combinations per definition). In `sort.ts`, state codes `0–11` belong to built-in materials, `12–14` to custom static, skinned, and procedural draws, and `15` to glass and Part-B custom solids (Decision 25). Class `3` holds non-casting solids so shadow loops stop before it. Built with G1, `itemKey` gives opaque and mask glass class 3, code 15 (blended glass stays class 2), so solids sort casters, then class 3, then code 15 last, and the largest key `2³² − 1` is a glass key.

The translatable WGSL subset (`src/render/wgsl-subset.ts`) forbids `f16`, pointers, atomics, runtime arrays, recursion, `discard`, `textureGather`, comparison/storage textures, 4×8 pack ops, `arrayLength`, and workgroup/subgroup ops; the translator normalizes `%`, `roundEven`, `fma`, and flipped Y. Blend modes are closed to `opaque`, `mask`, or `premultiplied`, cull modes to `back | front | none`, and `Varyings` to at most 10 locations. There is no per-material tone-mapping opt-out; use the `overlay` slot instead (Decision 11).

## Frame slots and split main pass

Frame execution runs in a fixed sequence: `beforeShadows`, then shadows, `beforeScene`, **Main Part A**, the `opaqueColor` copy (plus the rough-glass mip chain and Part-A depth resolve when needed), **Main Part B** (glass and Part-B custom solids, followed by blended draws and particles), `afterScene`, the post chain and output pass (with fused `distort`/`hdr`/`display` screen hooks), and finally `overlay`.

Part-B depth reads a single-sampled resolve or copy of Part A rather than a read-only depth attachment, because glass and water write depth during Part B.

Part A ends at `DynamicSet.glassStart` (G1; G2 ended it at `opaqueEnd`). Part B binds group 3, then draws `[glassStart, opaqueEnd)` (the code-15 solids) before the static blend bundles, the blended items, and the late draws. A frame that doesn't split draws them among the solids where the sort puts them, which is the same order. `SplitRequest.skipBlended` (viewer `blend=0`) draws what Part A draws, leaving the code-15 solids out, so `split=show` still equals it.

Measured G2 split overhead on a desktop GPU (uncapped, 6k frames, no glass) is `+0.020–0.022 ms` at 1080p and `+0.039–0.123 ms` at 2560×1664, with a slot 6 gap of `0.002–0.003 ms`. Laptop GPU numbers haven't been measured yet.

## Engine glass (Decisions 6, 14, 20)

Engine glass implements `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_ior`, and `KHR_materials_dispersion`. It matches three.js `getIBLVolumeRefraction`: `f0 = ((ior - 1) / (ior + 1))²` through the specular block, `lod = log2(renderW) * roughness * clamp(2 * ior - 2, 0, 1)`, Beer–Lambert attenuation, and 3-tap dispersion at `ior ∓ (ior - 1) * 0.025 * dispersion`.

Rough glass builds a 13-tap un-Karis downsample pyramid (`glass-chain.ts`) only on frames where rough glass is visible. Glass uses bindings `8–9` and parameter regions `4–5`, spawns static instances into the dynamic set, casts no shadows, is never bundled, and bakes node scale into per-scale pack thickness. Under `knobs.opaqueColor === 'previous'`, it falls back to a blended stand-in.

### Piece G1: routing (built 2026-12-01)

No material sets `FEATURE_GLASS` (bit 12) before G3; G1 is where such items go, exercised by tests with a feature word that has the bit (it draws as the plain word does).

- **Keys and bounds (`sort.ts`, `dynamic-draws.ts`):** Every place that writes a key asks `itemKey(alpha, base, bindGroup, geometry, glass)` (`writeItem` for spawns, rewrites and re-keyed reuse; `setDynamicMaterial`; `setMirrored` keeps class and code). The set keeps two bounds with its segments: `casterSegs` (first class-3 segment, where `cullCasters` stops) and `glassSeg` (first code-15 segment; codes 12–14 will lie between the two and draw in Part A). Only `listItem` (a key without a segment) and `rebuildOrder` make segments and only a rebuild drops one, so those two places keep both; removals leave holes and move neither. `prepareDynamic` notes `glassStart` at `glassSeg` (one comparison per segment; `opaqueEnd` when there is no glass).
- **Shadows:** class 3 is past the caster loops. `setDynamicMaterial` tells shadow transitions by old and new key class (0 and 1 cast): into glass from opaque/mask the caster is recorded like a hidden one, out of glass into opaque/mask it is marked changed, among glass and blend nothing (the old test, key class against the new alpha mode, missed opaque → opaque glass).
- **Statics (`static-world.ts`, `renderer.ts`):** A static with a glass material on any submesh (`staticReadsTargets`, blended glass included) gets no chunk, is neither merged nor instanced (the others are planned exactly as without it), and is spawned into the dynamic set after the shadow views are bound (`spawnStatics`): a handle no game holds, the static's materials, tint, light mask, shadow flag, morph weights, place and scale, its lightmap written into the records (`setDynamicLightmap`). A per-axis or negative scale goes through `setDynamicScale`, so the build lists that mesh for the stretch region. They add to the set's initial capacity, count against `maxInstances` (kept as the game set it: raising it could take a generation bit from every handle) and in `instancesAlive`, not in `staticMeshesMerged`. The build's own lines run on content only once G3 sets the bit.
- **Left to G3:** a glass material's bind-group key must hold its alpha mode and cull (`createMaterialSet`), since code 15 replaces the base variant in the key; otherwise two glass materials of one texture set would share a segment and draw with one variant (the tests give them groups of their own and assert every item of a draw has the draw's variant). The split request from the cull must be set after `prepareDynamic`; `prepareSplit` runs before it today.
- **Proof:** Node tests `test/render/glass-class.test.ts` and glass added to `set-material`, `shadow-casters` and `split` tests (`glass-check.ts` judges each draw by its items' materials, not keys); each of 15 injected faults (keys, both bounds on insert and rebuild, relisting, shadow marks, `glassStart`, caster loop bound, Part A/B order, static planning and spawning) fails at least one test. Desktop GPU: the 19 viewer scenes, plain and with `split=1` (and `low`, `split=depth` cases), pixel-identical to the build before with the same pipeline and draw counts, no GPU error or late compile. `examples/lifecycle` `mode=churn`, four launches each alternating: churn / bound 0.988–1.007 before, 0.963–1.002 after (medians 1.001, 0.998).

## Open measurements

1. Measure late pipeline compilation hitch during play on desktop and laptop GPUs (Decision 13). If it exceeds one refresh period, either spread compilation to one module per frame or close registration at frame 1.
2. Measure `glass count=1` at 2560×1664 across all four tiers on desktop and laptop GPUs comparing `'exact'` vs `'previous'` (Decision 14). Any tier with a median difference above `1.0 ms` moves to `'previous'`.
3. Measure `backLit` shadow lookup cost on `lights500`.
4. Measure glass mip chain cost at 2560×1664; above `0.5 ms`, switch to a bilinear mip generator.
5. Benchmark `glass` against three.js and Babylon.js. Zorza must match or beat the faster reference; if needed, start the chain at half-size `opaqueColor`.
