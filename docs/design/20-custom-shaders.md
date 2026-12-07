# RFC 20: Custom shaders and refractive glass (`src/render/`, `shaders/`)

Pieces **S** (reference image comparison), **W** (material feature word), **G2** (split main pass), **G1** (glass routing), **P** (material animation), **G3** (refraction and volume), **G4** (rough refraction), and **G5** (dispersion) are built. Piece **U** supports mixed material UV sets. **G6** adds the S13 glass benchmark. The measurements and tier decision are tracked below. Rung 1's first slice is built: portable `vertex` and `surface` hooks on WebGPU (`src/render/hooks.ts`, the WGSL subset in `src/render/wgsl-subset.ts`, the GLSL translation in `src/render/gl/wgsl-glsl.ts`), numbered in the custom range below. Per-instance `user` values and per-material parameters followed: up to 12 floats per material in region 8 of the material parameter array, read in the vertex stage through a group 1 layout that only hooked materials with parameters take, so no buffer is added. Mesh vertex attributes came next: a hook that declares them gets a vertex stream per layout, parallel to the arena's vertex buffer and bound at slot 1 with its pipelines, forward and depth, so a hooked pipeline stays a function of (hook, word); surface hooks receive them as varyings from location 9. Instance fields followed (SceneOptions.instanceFields, up to 16 floats with defaults): a block per slot in a region behind the transform slots of the dynamic and static transform buffers, found through arrayLength with the stride in a frame word no other text reads, so no buffer or binding is added; a hook's fields must be a prefix of the scene's layout, which keeps its offsets the engine's for its life. Textures came last: up to 8 `texture_2d<f32>` a hook names and each material gives, within the fragment stage's 16 sampled textures with the engine's 9 (11 with specular), checked per material at createScene, bound in group 1 at 10–17 with the material's sampler at 18, visible to both stages; their count joins the hook's group 1 layout bits, so a casting surface hook's depth pipelines take that layout too. Screen hooks followed (`src/render/screen-hooks.ts`, SceneOptions.screen): a scene's hook declares any of `distort`, `grade` and `display`, composed at anchors into the output pass's text, so it runs in the output pass's one draw with a pipeline of its own per hook, made while the scene loads, and a scene without one keeps the engine's output pipeline and text. Its parameters, 16 floats at most, set by SceneOptions.screenParams and Scene.setScreenParam, are a uniform block in group 1 of that pipeline, so group 0 stays the engine's and a resize rebuilds nothing of the hook's; `sceneColorAt(uv)` reads the scene. WebGL 2 draws it too (`src/render/gl/screen-hooks.ts`): the hook translated to GLSL and composed at anchors `shaders/gl/output.glsl.ts` exports, one output program per hook, its parameters a uniform block at binding 3; a distort hook that leaves a pixel's uv as it is keeps the full-size texel fetch. A scene takes one screen hook, `sceneDepth` and pass targets wait for rung 3, a scene with display-space fog takes no `grade`, and the benchmarks' internal output override skips the hook. The `unlit` signature is a surface hook on an unlit material (KHR_materials_unlit): the engine skips the light loops and draws the `base` it returns. `background` waits for [RFC 17](17-atmosphere.md)'s sky pass, which it replaces. A hook's `light` function (`fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f`) takes the place of the BRDF term at the end of both light loops, the clustered or flat one for point and spot lights and the directional one, in the specular text too; the walk, the range, spot and channel tests and the shadow lookups stay the engine's. LightHookIn holds the direction to the light, the view and normal directions, N·L and N·V, the light's colour at the surface without its shadow, the shadow factor and the engine's own BRDF term, so `l.brdf * (l.color * l.shadow)` draws as no hook does, to the bit. Lights behind the surface (N·L ≤ 0) still skip it: wrap lighting (`backLit`) is not built. It sees the surface after a surface hook, reaches the hook's parameters, attributes, user values and instance fields through the surface hook's varyings, and is refused on unlit materials, which have no light loops; the forward and depth texts of a hook without one, and of no hook, are unchanged. The WebGL 2 glue comes next, then rungs 2–5. Step 0's class 3, code 15, and caster bound came with G1.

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

Rung-1 vertex hooks also move points and lines (`src/render/line-hooks.ts`): a scene names the hooks its line sets may use (SceneOptions.lineHooks), their line pipelines compile with the others while it loads, and a set naming one (LineSetOptions.hook) moves each point, segment end and strip vertex through `fn vertex` in its model space, before its world matrix and the screen-facing expansion, so sizes stay in output pixels. VertexHookIn has a zero normal, tangent and uv there, the frame's time and the set's `user` values and parameters, in a 16-float hook block bound at group 1 binding 1 by the hooked pipelines only; the line module and its layout stay as they were. Hooks with a surface function, attributes, instance fields or textures are refused for line sets, a hooked set is not pickable, and WebGL 2 refuses line hooks until its glue lands.

The translatable WGSL subset (`src/render/wgsl-subset.ts`) forbids `f16`, pointers, atomics, runtime arrays, recursion, `discard`, `textureGather`, comparison/storage textures, 4×8 pack ops, `arrayLength`, and workgroup/subgroup ops; the translator normalizes `%`, `roundEven`, `fma`, and flipped Y. Blend modes are closed to `opaque`, `mask`, or `premultiplied`, cull modes to `back | front | none`, and a rung-2 material's `Varyings` to at most 10 locations. Rung-1 hooks declare no varyings: the engine adds theirs after its own, the user values at location 8, then a surface hook's vertex attributes and instance field blocks at 9–14 (6 at most together, within WebGL 2's 15). There is no per-material tone-mapping opt-out; use the `overlay` slot instead (Decision 11).

## Frame slots and split main pass

Frame execution runs in a fixed sequence: `beforeShadows`, then shadows, `beforeScene`, **Main Part A**, the `opaqueColor` copy (plus the rough-glass mip chain and Part-A depth resolve when needed), **Main Part B** (glass and Part-B custom solids, followed by blended draws and particles), `afterScene`, the post chain and output pass (with fused `distort`/`grade`/`display` screen hooks), and finally `overlay`.

Part-B depth reads a single-sampled resolve or copy of Part A rather than a read-only depth attachment, because glass and water write depth during Part B.

Part A ends at `DynamicSet.glassStart` (G1; G2 ended it at `opaqueEnd`). Part B binds group 3, then draws `[glassStart, opaqueEnd)` (the code-15 solids) before the static blend bundles, the blended items, and the late draws. Visible solid or blended glass requests the split after culling. The `'previous'` quality knob draws a blended stand-in in one main pass. `SplitRequest.skipBlended` (viewer `blend=0`) draws what Part A draws, leaving the code-15 solids out, so `split=show` still equals it.

Measured G2 split overhead on a desktop GPU (uncapped, 6k frames, no glass) is `+0.020–0.022 ms` at 1080p and `+0.039–0.123 ms` at 2560×1664, with a slot 6 gap of `0.002–0.003 ms`. Laptop GPU numbers haven't been measured yet.

## Engine glass (Decisions 6, 14, 20)

G3 implements screen-space `KHR_materials_transmission`, `KHR_materials_volume`, and `KHR_materials_ior`. Dielectric F0 comes from the specular block, `((ior - 1) / (ior + 1))²`. A projected refracted ray samples `opaqueColor`. G3 used level 0 for every surface. Thickness is in mesh units and follows the mesh and instance scale. Beer–Lambert attenuation uses the ray length in world units. [Khronos volume specification](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_volume) The capture contains Part A, so transmission through overlapping glass surfaces shares the frozen opaque background.

Glass uses bindings 8–9 and material parameter regions 4–5. Alpha coverage and culling remain independent of transmission. Glass casts no shadow, and static instances with glass go through the dynamic draw list. The packer retains both linear data maps (transmission in R and thickness in G), preserves their independent UV placements, and gives differently scaled volume nodes separate material blocks. Clips animate both map transforms, including every scaled variant of the target material.

G4 fills the smaller levels of `opaqueColor` with a 13-tap filter after Part A and before Part B. The frame builds them when a visible glass draw has a positive roughness factor and an IOR greater than one. The shader samples `log2(renderW) * roughness * clamp(2 * ior - 2, 0, 1)` with trilinear filtering. ORM supplies the per-pixel roughness when present. At reduced render scales the first downsample extends the capture edge across the untouched part of the allocation.

G5 implements `KHR_materials_dispersion`. Exact transmissive volumes can sample the opaque capture once per colour channel. Red and blue shift around the nominal IOR in opposite directions, and green uses the nominal IOR. The renderer evaluates the roughness LOD and Beer–Lambert attenuation for each ray. Supply `glass.dispersion` in code or repack a glTF asset to preserve its extension values. A value of zero, zero thickness, or an IOR of one uses the ordinary glass path. [Khronos dispersion specification](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_dispersion/README.md)

### Piece G3 verification

Open the viewer with `?scene=glass` for thin frosted, volumetric, masked, and blended examples. `track=still` freezes both maps. `split=show` shows the opaque capture and `blend=0` draws the same geometry in one pass. The capture and one-pass screenshots matched. The moving and frozen maps changed 41,025 RGB channel values at 960×540. High, low with a reduced viewport, HDR fog, display-space fog, and the blended stand-in ran with zero GPU errors and late compilations.

The 25 existing viewer scenes matched the pre-G3 build pixel for pixel at 960×540 in Chrome 158 on Apple M5, with the same pipeline counts and zero late compilations and GPU errors.

The Khronos quality cases used 1280×960, 4× MSAA, three.js WebGPU r187 and Babylon.js WebGPU 9.38. The calibrated limits were 3.86 mean and 13.29 worst tile in display RGB. All five cases produced repeatable frames.

| Case | Result |
| --- | --- |
| `TransmissionTest` | Within tolerance against Babylon.js. Against three.js, one undisputed 32×32 tile at (512, 512) scored 14.61. Mean over the area judged by three.js was 2.04. |
| `CompareTransmission` | References disagree, mean 5.54 between them. |
| `CompareVolume` | References disagree, mean 4.25 between them. |
| `AttenuationTest` | Within tolerance against both. Means 0.56 and 0.95, worst tiles 2.66 and 3.83. |
| `CompareIor` | References disagree, mean 3.89 between them. |

`PotOfCoalsAnimationPointer` also packed and rendered repeatably with an animated thickness map. Its clearcoat extension emitted packer warnings. The two references disagreed by a mean of 6.07.

### Piece G4 verification

Chrome 158 on Apple M5 rendered all 25 viewer scenes without glass pixel for pixel at 960×540 with the same pipeline counts. Polished glass and the diagnostic level-0 capture also matched. In the frosted pane, mean horizontal adjacent-channel change fell from 5.79 to 0.85 in 8-bit RGB. The MSAA, single-sample 510×287 render inside a 963×541 viewport, and display-fog variants reported zero GPU errors and late compilations.

The frame tests cover MSAA resolve and single-sample copy, reuse across changes of render scale, resize, and omission of the mip passes when the rough pane is hidden, culled, or skipped. The visual runs were on battery power. A qualified B8 timing comparison remains open.

At 1280×960 the 12 reference captures for the six Khronos glass cases matched the G3 reference captures. `TransmissionTest` went from `differs` to `agrees` with its existing warning. Its worst undisputed tile against three.js dropped from 14.61 to 12.57, below the 13.29 limit. `AttenuationTest` still agrees. `CompareTransmission`, `CompareVolume`, `CompareIor`, and `PotOfCoalsAnimationPointer` retain the reference-disagreement verdict.

### Piece G5 verification

Open the viewer with `?scene=glass&dispersion=8&track=still` and compare against `dispersion=0`. In Chrome 158 at 960×540 with post effects disabled, dispersion changed 9,693 red and 9,136 blue channel values. The green channel matched pixel for pixel. The single-sample, 53% render-scale, display-fog, and exaggerated-dispersion checks reported zero GPU errors and late compilations.

The packer emitted no warnings for the Khronos `DispersionTest`. At 1280×960, the mean and worst tile against three.js were 3.59 and 12.23 in 8-bit RGB, within the 3.86 and 13.29 limits for this run. The two references differed by 7.25 mean and 45.31 worst tile, so the case retains the reference-disagreement verdict. Zorza's `TransmissionTest` and `AttenuationTest` captures matched G4 pixel for pixel.

Rejudging the saved G4 and G5 images with the [documented full-suite tolerance](../../bench/quality/README.md#tolerance-disputed-tiles-and-verdicts) of 6.17 mean and 18.46 local puts `CompareTransmission`, `CompareVolume`, and `CompareIor` within tolerance. `DispersionTest` remains a reference disagreement. In `PotOfCoalsAnimationPointer`, the worst undisputed tile against three.js scores 26.48 at (448, 512), on the copper-pot highlight next to the logo. The asset uses clear coat on that material. The animated normal and thickness textures belong to the separate heat dome above it. [glTF extension support](../reference/gltf-support.md#extensions)

Zorza and three.js r187 follow the Khronos example's IOR half-spread factor of 0.025. Babylon.js 9.38.0 WebGPU uses 0.04, giving a 60% wider IOR spread for the same material. This helps explain the color separation in the Babylon.js reference. [Khronos example](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_dispersion/README.md#implementation), [three.js r187](https://github.com/mrdoob/three.js/blob/r187/src/nodes/functions/PhysicalLightingModel.js), [Babylon.js 9.38.0](https://github.com/BabylonJS/Babylon.js/blob/9.38.0/packages/dev/core/src/ShadersWGSL/ShadersInclude/pbrBlockSubSurface.fx)

### Piece U: independent material UVs

The packer preserves the independent coordinates only for meshes with a material that uses both sets. This keeps the original vertex layout for colors and lightmaps. Existing packs load in the same format. Repack assets to pick up the additional coordinates.

The packer emitted no warnings for `MultiUVTest`. At 1280×960 in Chrome 158, mean RGB error against three.js dropped from 16.37 to 2.37, and against Babylon.js from 16.12 to 2.31. Both comparisons fit the 3.86 mean and 13.29 worst-tile thresholds. The two references differ by a mean of 4.48, so the suite's overall verdict remains reference disagreement.

### Piece G1: routing (built 2026-12-01)

G1 gave materials with `FEATURE_GLASS` (bit 12) their position in the draw lists. Its original tests set the bit on plain materials.

- **Keys and bounds (`sort.ts`, `dynamic-draws.ts`):** Every place that writes a key asks `itemKey(alpha, base, bindGroup, geometry, glass)` (`writeItem` for spawns, rewrites and re-keyed reuse; `setDynamicMaterial`; `setMirrored` keeps class and code). The set keeps two bounds with its segments: `casterSegs` (first class-3 segment, where `cullCasters` stops) and `glassSeg` (first code-15 segment; codes 12–14 will lie between the two and draw in Part A). Only `listItem` (a key without a segment) and `rebuildOrder` make segments and only a rebuild drops one, so those two places keep both; removals leave holes and move neither. `prepareDynamic` notes `glassStart` at `glassSeg` (one comparison per segment; `opaqueEnd` when there is no glass).
- **Shadows:** class 3 is past the caster loops. `setDynamicMaterial` tells shadow transitions by old and new key class (0 and 1 cast): into glass from opaque/mask the caster is recorded like a hidden one, out of glass into opaque/mask it is marked changed, among glass and blend nothing (the old test, key class against the new alpha mode, missed opaque → opaque glass).
- **Statics (`static-world.ts`, `renderer.ts`):** A static with a glass material on any submesh (`staticReadsTargets`, blended glass included) gets no chunk, is neither merged nor instanced (the others are planned exactly as without it), and is spawned into the dynamic set after the shadow views are bound (`spawnStatics`): a handle no game holds, the static's materials, tint, light mask, shadow flag, morph weights, place and scale, its lightmap written into the records (`setDynamicLightmap`). A per-axis or negative scale goes through `setDynamicScale`, so the build lists that mesh for the stretch region. They add to the set's initial capacity, count against `maxInstances` (kept as the game set it: raising it could take a generation bit from every handle) and in `instancesAlive`, not in `staticMeshesMerged`.
- **Proof:** Node tests `test/render/glass-class.test.ts` and glass added to `set-material`, `shadow-casters` and `split` tests (`glass-check.ts` judges each draw by its items' materials, not keys); each of 15 injected faults (keys, both bounds on insert and rebuild, relisting, shadow marks, `glassStart`, caster loop bound, Part A/B order, static planning and spawning) fails at least one test. Desktop GPU: the 19 viewer scenes, plain and with `split=1` (and `low`, `split=depth` cases), pixel-identical to the build before with the same pipeline and draw counts, no GPU error or late compile. `examples/lifecycle` `mode=churn`, four launches each alternating: churn / bound 0.988–1.007 before, 0.963–1.002 after (medians 1.001, 0.998).

## G6 benchmark and tier decision

[The S13 runner](../../bench/render.md#glass-benchmark-s13) uses the same scene for Zorza, three.js and Babylon.js. The 0.5.0 release uses interleaved comparisons on the Apple M5.

The reference adapters use their loaders' default transmission paths. In Babylon.js 9.38.0, `TransmissionHelper` renders into a fixed 1024×1024 half-float target with 4× MSAA, mipmaps, and a mip LOD offset of −4. In three.js r187 WebGPU, the opaque viewport texture follows the drawing-buffer size and generates mipmaps. Zorza's capture follows its scene target. The backends therefore shade the same input scene with different capture workloads, especially at 2560×1664.

- On a single attenuating sphere at 2560×1664, compare median GPU frame span with `opaqueColor=exact` and `opaqueColor=previous` on each tier. Switch a tier from `exact` to `previous` if the split adds more than 1.0 ms.
- On the full 64-object scene, compare the high tier at 1920×1080 and 2560×1664. The median GPU frame span must be at or below the faster reference. Compare the opaque control with the pre-glass build to check it stays within run noise. If the full scene misses the bound, record the pass timings and try starting the capture chain at half size.

The G4 mip-chain measurement shares this scene. Compare GPU time at 2560×1664 with the opaque control on every tier. The G4 follow-up threshold is 0.5 ms.

In Chrome 158 on Apple M5, the opaque control agreed in all three 1080p look-parity frames. The full glass scene matched three.js (mean RGB error 0.99–1.00, worst tile 5.34–5.63). Reference disagreement was concentrated on the rough spheres. Babylon.js and three.js differed by up to 24.99 in a tile, above the 18.46 local limit. The single-sample probe with one sphere recorded an opaque capture in `exact` and zero capture bytes in `previous`. Both runs reported zero GPU errors and late compilations.

In frame 420, the 32×32 tile at (1312, 384) projects inside rough sphere 16. The generated GLB and the decoded pack give that sphere roughness 0.8, transmission 1, thickness 1 and IOR 1.5. The pack uses the material's default IOR. On that tile the mean absolute RGB error is 24.99 between the references, 3.79 between Zorza and three.js, and 28.77 between Zorza and Babylon.js. In the opaque capture the same tile scores 0.34, 0.64 and 0.78 respectively.

Three.js and Zorza choose transmission LOD using viewport width and IOR-scaled roughness. At 1920 pixels and IOR 1.5 the sphere's nominal LOD is 8.73. Three.js uses bicubic sampling and Zorza uses linear texture and mip filtering. Babylon.js samples its 1024² capture with an LOD derived from the microfacet slope and a −4 offset. Squared roughness alone gives a nominal LOD of 5.36 before any geometric roughness adjustment. The different capture and sampling paths are consistent with the RGB difference on the sphere. The material and opaque checks reproduce the agreement with three.js, while the combined result remains reference disagreement.

All three opaque frames matched pre-glass Zorza (`9cc316c`) pixel for pixel. The high-tier timing smoke at 2560×1664 collected 150 GPU frames in each mode. Both launches were dirty due to concurrent CPU work. Nine subsequent strict checks rejected the machine before Chrome launched, with 0.62–1.89 foreign CPU cores and 11–13% idle GPU use. A later check recorded 75% GPU use before launch. The clean tier and reference comparisons remain open.

## Open measurements

1. Measure late pipeline compilation hitch during play on desktop and laptop GPUs (Decision 13). If it exceeds one refresh period, either spread compilation to one module per frame or close registration at frame 1.
2. Measure `backLit` shadow lookup cost on `lights500`.
