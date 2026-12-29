# Rendering pipeline internals (§7)

Internals for `src/render/`: shading equations, culling, shadow caching, light clustering, post-processing, and GPU timestamp slots.

```mermaid
flowchart LR
  Uploads["Dirty GPU Uploads"] --> Cull["Frustum Cull & Light Clusters"]
  Cull --> Shadows["Cascaded & Local Shadow Atlas"]
  Shadows --> Opaque["Forward Opaque & Alpha-Tested"]
  Opaque --> Split["Part B: Refractive Glass & Blended"]
  Split --> FX["Particles & Volumetric Media"]
  FX --> DepthHook["Depth Screen Hook / Water"]
  DepthHook --> Post["TAA, DoF, Bloom & Output Pass"]
  Post --> Canvas["Swap-Chain Canvas"]
```

## PBR shading (`shaders/pbr.wgsl.ts`, `src/render/material-layout.ts`)

Direct shading implements glTF 2.0 Appendix B metallic-roughness PBR (GGX normal distribution with `α = roughness²`, height-correlated Smith visibility, Schlick Fresnel with `f0 = mix(0.04, base, metallic)`, and dielectric-weighted Lambert diffuse). Deliberate clamps keep `roughness ≥ 0.045` (`α ≥ 0.002`), `N·V ≥ 1e-4`, and the visibility denominator `≥ 1e-5`.

To keep rough metals from darkening, direct specular multiplies by `1 + f0 * (1 / E_ss - 1)` (Turquin 2019), where `E_ss` uses a 25-coefficient degree-4 polynomial fit (`K = 1.0102`, `x = q / (2 + q)`, `q = α tan θ_v`, refit via `tools/brdf-fit.ts`). White-metal furnace energy stays between `97.6%` and `99.98%` (never over 100%) with no LUT texture binding.

`KHR_materials_specular` computes `s = specFactor * texA`, `d0 = min(0.04 * specColor * texRGB, 1) * s`, `f0 = mix(d0, base, metallic)`, `f90 = mix(s, 1, metallic)`, and weights diffuse by `1 - max_channel(F_dielectric)` (parameters live in region 3).

Direct specular anti-aliasing (Decision 17) convolves GGX in slope space with a tail-less paraboloid kernel `k = 0.668 * min(max(|∂n/∂x|², |∂n/∂y|²), 0.18)` via `2α²(z - ln(1+z)) / (π k² cos⁴θ_h)`, falling back to plain GGX past 20 kernel radii (≤ 0.33% error). Roughness itself isn't widened; environment mip selection keeps normal-derivative widening.

Additive materials (`alphaMode: 'additive'`) draw in the blend pass under `(one, one-minus-src-alpha)` with `fs_additive` outputting `(color * alpha, 0)` so destination alpha stays intact. Under fog they emit `(color * alpha * (1 - f), 0)`, fading out instead of turning fog-colored.

## Ambient light (§23 piece A1)

Built 2026-12-01 in `src/render/ambient.ts` (the record) and `ambient-pass.ts` (the cube), `shaders/ambient.wgsl.ts`, and `irradianceData` in `src/render/environment.ts` (design: [RFC 23](../design/23-environments.md)).

Every scene has a live hemisphere record, `scene.ambient` (`sky`, `ground`, `intensity`, `direction`, first values from `SceneOptions.ambient`), matching three.js's `HemisphereLight`: `E(n) = intensity × mix(ground, sky, ½(n·d) + ½)`, in a directional light's units with linear colours, diffuse only, without shadows, and not on lightmapped instances.

The hemisphere reaches shading through a per-scene 16² `rgba16float` ambient cube (group 0 binding 10, in the scene's scope with its 48 B uniform, 12,288 B in all) whose texels hold `envIntensity` × the environment's irradiance (E/π) plus the hemisphere's E/π. The studio's 16² irradiance cube (engine scope) is integrated on the CPU at engine creation from a 32² cube of its radiance with exact texel solid angles; that is 40–70 ms of main-thread work on a first, cold call (under load; 20 ms warm), issued while the pipelines compile and cached for later engines on the page.

The forward text's diffuse indirect term reads the cube by the shading normal at level 0, in place of the environment cube's 1×1 last level × `envIntensity`; specular still reads the environment cube. When nothing is lit, `frame.time.w = 0` skips both lookups. There is no feature bit or variant: three lines of every forward text changed (`test/render/ambient-lines.ts`). Lit particles read the cube too.

Six render passes (one per face, the face as the instance index, each texel's unnormalised direction interpolated across a full-screen triangle, a nearest sampler on the irradiance) remake the cube after the shadow passes, on the scene's first lit frame and on frames where `envIntensity`, a field of the record, or the environment's version changed (eleven numbers and a counter compared per frame), and never while the cube would be black. A bad live write never throws there: the cube keeps its last valid light, and the problem goes once per bad record to `EngineOptions.onError` through `Gpu.onError`, the engine's error channel (else the console); a valid write recovers. The passes use GPU timer slot 7.

`test/render/ambient.test.ts` checks the face table, the pass's WGSL against three.js's formula, the hemisphere at 16² (within 1.14 %), the irradiance cube (exact for uniform and linear radiance; 0.10 % mean and 0.80 % worst against the studio's exact convolution, where the old 1×1 level was 9.3 % and 32 % off), passes counted frame by frame, validation and reports, zero allocation, and teardown. At 1080p on a desktop GPU, with `envIntensity` 0 all 23 viewer scenes were pixel-identical (same draws and triangles, one more pipeline, +24,576 texture and +112 buffer bytes) and quality-suite pictures byte-identical. With the environment on, pictures changed only on environment-lit surfaces (mean ≤ 0.47 and max ≤ 20 of 255, signed mean −0.26 to +0.34, axis-facing surfaces 0–1). Steady-frame GPU span stayed within launch spread at 1080p and 4K; a frame that remakes the cube costs 0.02–0.07 ms (`gpuPassMean.ambient`).

## Static chunks and dynamic culling

`static-world.ts` partitions static placements onto a `chunkSize` (default `16 m`) 3D grid. Single-placement meshes up to `16,384` vertices (`MERGE_MAX_VERTICES`) merge per chunk and material into pre-recorded render bundles (opaque+mask and blend), while multi-placement or oversized statics stay instanced. Visible chunks execute via preallocated binary-decomposed bundle arrays.

The CPU cull is a flat loop, and in a large scene a bounding volume hierarchy (`cull-tree.ts`, loaded then) that gives the same list in the same order: a tree over chunk boxes on WebGPU (from `CULL_HIERARCHY.chunks` chunks), refitted by scene edits, and spatial groups of the stationary instances on WebGL 2 (from `CULL_HIERARCHY.instances` static instances), for the camera and every shadow view. Views with a visibility mask or a cutoff take the flat loop over instances. The thresholds (`static-merge.ts`) come from `bench/culling`.

The optional `zorzajs/occlusion` entry (WebGPU, `occlusion.ts`) sets `RenderScene.occlusion`, which the renderer calls in place of `executeForwardPass`. The CPU cull still picks the chunks. Static draws of a known shape become one indirect draw per pipeline, material and geometry, whose instances compute passes pick, per view:

1. The early pass draws the solid instances this view saw last frame.
2. A compute pass reduces that depth, all samples, to a pyramid of farthest values.
3. A second compute pass tests every other candidate's box, and the late pass draws the survivors.
4. The ordinary main pass loads both targets and draws the rest.

The result depends on this frame's depth alone. History only chooses what is drawn early. Blended chunk bundles, shadows and dynamic culling are unchanged.

Dynamic culling (`dynamic-draws.ts`) runs a branchless sign-bit frustum sphere cull per state-key segment, using radius `(|center| + r + displacement) * scale`. The mesh contributes its original radius and centre from `boundsMin/Max` or the dequantised AABB. Each dynamic slot caches the unscaled sum in one float (4 bytes). Spawn, material changes and geometry replacement refresh it from the effective submesh materials. The camera and shadow passes read the same value. Static chunk and cascade fitting expand each local box before applying its instance transform. Switching from branching to branchless cut desktop `instances100k` cull time from `2.01–2.19 ms` to `0.89–1.26 ms` (Node: `6.8–8.0 ns` vs. `11.6–16.7 ns` per item). Solids sort casters (key classes 0 and 1), then class 3 (non-casting), then code 15 (engine glass) last; draws `[glassStart, opaqueEnd)` are the glass, which a split main pass draws first in Part B (§20, piece G1). The blended list maintains `(slot, submesh)` order through an incremental merge up to `128` moves (`BLEND_MOVES`), falling back to a full rebuild above that, followed by a stable far-to-near radix sort.

On WebGL 2, a static whose mesh's centre `c` lies more than its radius from the origin is placed at `p + R (s c)`, with `offset − c` in its records and the radius alone in its ball (`gl/static-centre.ts`). Vertex hooks, bump heights, impostors, skinned meshes and cluster meshes stay. A blended static moves too, so its far-to-near sort takes the middle of its mesh. Instances keep the pose the game writes: put the mesh's origin inside it.

## Shadows (`#shadows`)

Scene build allocates up to `32` shadow views (`light.info.z = firstView + 1`): 1 per spot, 6 per point (> 90° cube faces), and `N` cascades for the first directional light. Views pack Morton-order (`allocateAtlas`) into two `depth32float` 2D-array atlases (`live` and `static cache`) sized to `knobs.shadowMapSize`, costing `2 × side² × 4 B` per page (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`).

Each static chunk keeps one depth bundle reused across views via `copyBufferToBuffer`. Static depth re-renders only when a light moves past `moveThreshold` or a cascade re-fits. For dynamic solids each view culls the segments `[0, DynamicSet.casterSegs)`. The class-3 segments (engine glass) follow them and are never reached. When only dynamic casters change in a view, the cached page copies via `copyTextureToTexture` (replacing a full-screen blit that cost `2.6 ms` vs. `0.4 ms` on Apple tile GPUs) and active dynamic casters draw on top. Unchanged views encode zero passes.

A view culls its dynamic casters again only when something may have changed them. A shown caster counts when it moved, its shadow changed, or joints were written past the start of its rig. The view is left alone when no such ball, where it was or where it is, reaches its planes. Above `128` moved casters, after an epoch change (spawns, removals, hides) or after a bulk range, every view culls again.

With [`shadowOpacity`](../reference/api/shaders-and-hooks.md#partial-shadows), a scene also checks its blend list for casters. Static placements with such a material draw from the dynamic set. The depth shader selects a fixed fraction of each 2×2 square. The ordinary tent filter gives the four texel positions equal weight in the shadow interior. A thin receiver interpolates only the even rows and columns, where the depth map holds ordinary casters alone.

A lamp a camera does not see keeps what its views hold until a changed caster reaches them. WebGPU copies whole pages, so a refreshed page draws such casters again only for the other cameras of a view list.

WebGL 2 has its statics in the dynamic set and caches them per view in `gl/shadow-cache.ts`: a second `DEPTH_COMPONENT32F` array, made when a view first passes the cost rule (still triangles + 2,000 × still draws above 0.55 × the tile's texels, off again below 0.7 of that). A view that uses it draws still casters into its cache tile, copies the tile with `blitFramebuffer` and draws the movers over it. A view whose static depth went stale draws everything straight into the atlas, so a cascade that scrolls every frame costs what it did. Statics with a casting vertex hook are movers. Up to 64 removal spheres track despawned casters per frame (more than 64 refreshes all views).

Directional cascades use a practical split (`split` default `0.75`), bounding-sphere fitting snapped to a `1/8` cascade-width grid (texel-aligned), depth extended `+20 m` beyond static scene bounds, cross-fade `blend` (`0.15`), and fade-out at `distance` (`60 m`). Receivers apply texel-scaled `normalBias` and `depthBias` with 4-tap bilinear 3×3 tent PCF (Castaño 2013) clamped to each tile. The `depthBias` offset towards the light grows with the receiver's depth slope (×1 to ×4) and casters take no slope bias, on both backends, so a caster nearly edge-on to the light (a foliage card) still shadows what stands next to it.

## Clustered lighting (`#clustered-lighting`)

A fixed `16 × 9 × 24` screen-space × logarithmic-depth froxel grid spans `0.5 m` to the farthest light (last slice open-ended). The index list allocates at scene build to `max(64 * maxLights, 16 * 3456)` (at least `55,296` entries / `216 KiB`).

Assignment runs allocation-free on the CPU with stable counting sort, so each cluster lists its lights in the flat loop's ascending order (`test/render/cluster-grid.test.ts`; spot lights use Wronski's minimal cone sphere). Clustering switches on at `≥ 12` local lights (`CLUSTER_THRESHOLD = 12`). On overflow, `stats.clusterOverflow` increments, the frame shades flat, and clustering pauses for 30 frames. On 500 moving lights at 1080p, clustering measured `3.7 ms` vs. `33.4 ms` flat (CPU build `0.21–0.26 ms`).

## Post-processing and dynamic resolution

Every effect toggles through `PostStruct` uniform bits (never pipeline variants), so turning everything off runs zero extra passes and the output pass skips their stages.

1. Depth resolve (`post-depth-pass.ts`): under MSAA, resolves `sceneDepthView` keeping the nearest sample (runs only on frames needing depth for DoF or soft particles).
2. Depth of field (`high` and `ultra` only): half-resolution prefilter (nearest 2×2 depth to signed CoC), 16×16 foreground-reach tiles, and golden-angle gather capped at `knobs.dofSamples` (`32` or `64`).
3. Bloom: 13-tap Jimenez 2014 downsample (Karis-weighted on level 0) and 3×3 tent upsample `(1 - radius) * own + radius * wider`, starting at `canvas / bloomDivisor`.
4. Auto exposure: 16×16 center-weighted log₂ luminance on the smallest bloom mip, adapted on the GPU inside a 16-byte storage buffer (no CPU readback).
5. Output pass: scene sample (plus reversible-tonemap CAS sharpen when upscaled), DoF composite, bloom mix, vignette, exposure (`manual × auto`), tone map (`neutral`, `aces`, `agx`, `none`), sRGB, half-texel 3D LUT, grain, and triangular 8-bit dither. A scene's screen hook (`SceneOptions.screen`, [RFC 20](../design/20-custom-shaders.md)) draws the pass with a pipeline of its own: `distort` moves the scene, DoF and bloom taps, `grade` follows the bloom mix and `display` the LUT.

Camera views (`Engine.prepareViews`, `Engine.frameViews`) draw one simulation snapshot through an ordered list of cameras. Their code loads on the first `prepareViews` call or with a scene that has a view target. On WebGPU (`src/render/views-webgpu.ts`) each view runs the passes above with its own targets, forward pass, post chain and output pass, sized for its rectangle, in a submission of its own, so the frame uniform, light clusters, shadow cascades and draw order are its camera's. On WebGL 2 (`src/render/gl/views-gl.ts`) the views draw in order through the GL renderer's frame, each with its own targets, framebuffers and post state swapped in, so its culling, shadow cascades and draw order are its camera's; they draw at the fixed render scale. A canvas view's output pass draws into its rectangle (the frame's first canvas view clears the canvas, later ones load it). A view into a view target (`TextureDesc.target`) copies its resolved scene-linear colour into its rectangle of the target, which later views' materials sample. A camera's mask keeps the statics and instances whose visibility bits it admits; shadows and light channels ignore it.
6. Dynamic resolution: targets allocate once at `canvas * maxRenderScale`, rendering reduced scales into the top-left sub-rectangle (`setSceneViewport`) with zero reallocation. With `timestamp-query`, the controller models `cost ∝ scale²`, targets `0.9 × targetGpuMs`, holds `[0.8, 1.0]`, and steps by `0.025` (down after 3 over-budget frames, up after 30 under-budget). Without timestamps, it steps down `0.1` on sustained missed refreshes (`> 1.5 × max(target, 1/60)`) and probes up `0.05` after 120 clean frames.

## GPU timestamp slots

| Slot | Pass |
| ---: | --- |
| `0` | Main pass (Part A begin to Part B end when split) |
| `1` | Output pass |
| `2` | Shadows |
| `3` | Bloom and auto exposure |
| `4` | Depth of field |
| `5` | Depth resolve |
| `6` | Split gap between Main Part A and Part B (`opaqueColor` / glass chain) |
| `7` | Ambient passes (first face begin → last face end; only on frames that remake the scene's ambient cube) |

Unused slots must never set their bit in `timer.frameMask`. Because passes overlap on tile GPUs, compare builds using the frame span `stats.gpuMsMean`.

## Output pass order

An effect left off runs no pass, and the image stays bit-identical to the plain output pass. The diagram shows where the optional passes and the screen hooks sit around step 5 above.

```text
  Forward Pass (HDR)
        │
        ▼  [optional: depth screen hook]
        ▼  [optional: TAA resolve]
        ▼  [optional: Depth of Field & Bloom]
        ▼  Output Pass:
           CAS Upscale ─► Vignette ─► Exposure ─► Tone Map ─► sRGB ─► 3D LUT ─► Grain/Dither
        │
        ▼  [optional: display screen hook]
     Canvas
```

## Temporal antialiasing

With `engine.post.taa` on, the projection jitters by a sub-pixel offset each frame. A resolve pass blends the current frame with reprojected history before depth of field and bloom. Reprojection uses camera motion and each moving instance's previous transform, per-axis scale and skinning pose. Morph targets use the current frame's weights and take the current sample where the weights changed. So does an instance in its first frame, which has no previous transform, also when it reuses the slot of a removed one.

- Turning TAA on after a scene loads compiles the moving-instance motion programs between frames.
- Custom vertex hooks fall back to the current sample. On WebGPU, a moving static vertex hook can still trail.
- Moving alpha-masked cut-outs reproject with camera motion only, so they can trail.
- Uncovering thin high-contrast geometry can leave a trace for a few frames.

## Drawing straight into the canvas

With `engine.post.directOutput` on (WebGPU only), a frame that needs nothing from the HDR scene color draws its solids straight into the canvas. They apply exposure, the tone mapper, sRGB and the dither in their own fragments, multisampled and resolved into the swap-chain texture. The frame has no HDR target and no output pass. A scene with a background keeps the HDR path.

Away from edges the picture matches an HDR path with an `rgba16float` target to 1 step. Against the compact `rg11b10ufloat` target, used where the GPU can render to it, the two differ by up to 3 steps. That target rounds the radiance to 6- and 5-bit mantissas before tone mapping, so there the direct path is the more accurate one. Antialiased edges differ more: the direct path tone-maps each sample before the resolve averages them, as engines that tone-map in the material do. The check is `examples/direct-check` ([GPU testing](../development/gpu-testing.md)).

The HDR path's pipelines compile when the scene loads. The direct path's, and its own bundles of the static chunks, are built with the scene when `directOutput` is on then. Otherwise the first frame that finds it on starts them in the background, and frames stay on the HDR path until they are ready. Each path makes its color targets on its first frame (and on resize) and keeps them. The two share one depth target once the HDR path's exists at the canvas's size. With 4× MSAA at 1920×1080, color and depth take 4 bytes a sample each (the compact HDR target), 33 MB per target, and the resolved HDR target 8 MB. That adds up to 66 MB for a game that only draws straight in, 75 MB for one that only uses the HDR path, and 108 MB once it has used both. A game that turns `directOutput` on after its scene loaded has used both.
