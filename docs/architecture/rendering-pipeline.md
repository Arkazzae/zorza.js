# Rendering pipeline internals (§7)

Internals for `src/render/`: shading equations, culling, shadow caching, light clustering, post-processing, and GPU timestamp slots.

## PBR shading (`shaders/pbr.wgsl.ts`, `src/render/brdf.ts`)

Direct shading implements glTF 2.0 Appendix B metallic-roughness PBR (GGX normal distribution with `α = roughness²`, height-correlated Smith visibility, Schlick Fresnel with `f0 = mix(0.04, base, metallic)`, and dielectric-weighted Lambert diffuse). Deliberate clamps keep `roughness ≥ 0.045` (`α ≥ 0.002`), `N·V ≥ 1e-4`, and the visibility denominator `≥ 1e-5`.

To keep rough metals from darkening, direct specular multiplies by `1 + f0 * (1 / E_ss - 1)` (Turquin 2019), where `E_ss` uses a 25-coefficient degree-4 polynomial fit (`K = 1.0102`, `x = q / (2 + q)`, `q = α tan θ_v`, refit via `tools/brdf-fit.ts`). White-metal furnace energy stays between `97.6%` and `99.98%` (never over 100%) with no LUT texture binding.

`KHR_materials_specular` computes `s = specFactor * texA`, `d0 = min(0.04 * specColor * texRGB, 1) * s`, `f0 = mix(d0, base, metallic)`, `f90 = mix(s, 1, metallic)`, and weights diffuse by `1 - max_channel(F_dielectric)` (parameters live in region 3).

Direct specular anti-aliasing (Decision 17) convolves GGX in slope space with a tail-less paraboloid kernel `k = 0.668 * min(max(|∂n/∂x|², |∂n/∂y|²), 0.18)` via `2α²(z - ln(1+z)) / (π k² cos⁴θ_h)`, falling back to plain GGX past 20 kernel radii (≤ 0.33% error). Roughness itself isn't widened; environment mip selection keeps normal-derivative widening.

Additive materials (`alphaMode: 'additive'`) draw in the blend pass under `(one, one-minus-src-alpha)` with `fs_additive` outputting `(color * alpha, 0)` so destination alpha stays intact. Under fog they emit `(color * alpha * (1 - f), 0)`, fading out instead of turning fog-colored.

## Static chunks and dynamic culling

`static-world.ts` partitions static placements onto a `chunkSize` (default `16 m`) 3D grid. Single-placement meshes up to `16,384` vertices (`MERGE_MAX_VERTICES`) merge per chunk and material into pre-recorded render bundles (opaque+mask and blend), while multi-placement or oversized statics stay instanced. Visible chunks execute via preallocated binary-decomposed bundle arrays.

Dynamic culling (`dynamic-draws.ts`) runs a branchless sign-bit frustum sphere cull per state-key segment, using radius `(|center| + r) * scale` from `boundsMin/Max` or the dequant AABB. Switching from branching to branchless cut RTX 4070 SUPER `instances100k` cull time from `2.01–2.19 ms` to `0.89–1.26 ms` (Node: `6.8–8.0 ns` vs. `11.6–16.7 ns` per item). Solids sort casters (key classes 0 and 1), then class 3 (non-casting), then code 15 (engine glass) last; draws `[glassStart, opaqueEnd)` are the glass, which a split main pass draws first in Part B (§20, piece G1). The blended list maintains `(slot, submesh)` order through an incremental merge up to `128` moves (`BLEND_MOVES`), falling back to a full rebuild above that, followed by a stable far-to-near radix sort.

## Shadows (`#shadows`)

Scene build allocates up to `32` shadow views (`light.info.z = firstView + 1`): 1 per spot, 6 per point (> 90° cube faces), and `N` cascades for the first directional light. Views pack Morton-order (`allocateAtlas`) into two `depth32float` 2D-array atlases (`live` and `static cache`) sized to `knobs.shadowMapSize`, costing `2 × side² × 4 B` per page (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`).

Each static chunk keeps one depth bundle reused across views via `copyBufferToBuffer`. Static depth re-renders only when a light moves past `moveThreshold` or a cascade re-fits. For dynamic casters each view culls the segments `[0, DynamicSet.casterSegs)` only; the class-3 segments (engine glass) follow them and are never reached. When only dynamic casters change in a view, the cached page copies via `copyTextureToTexture` (replacing a full-screen blit that cost `2.6 ms` vs. `0.4 ms` on Apple tile GPUs) and active dynamic casters draw on top. Unchanged views encode zero passes. Up to 64 removal spheres track despawned casters per frame (more than 64 refreshes all views).

Directional cascades use a practical split (`split` default `0.75`), bounding-sphere fitting snapped to a `1/8` cascade-width grid (texel-aligned), depth extended `+20 m` beyond static scene bounds, cross-fade `blend` (`0.15`), and fade-out at `distance` (`60 m`). Receivers apply texel-scaled `normalBias` and `depthBias` with 9-tap bilinear 5×5 tent PCF (Castaño 2013) clamped to each tile.

## Clustered lighting (`#clustered-lighting`)

A fixed `16 × 9 × 24` screen-space × logarithmic-depth froxel grid spans `0.5 m` to the farthest light (last slice open-ended). The index list allocates at scene build to `max(64 * maxLights, 16 * 3456)` (at least `55,296` entries / `216 KiB`).

Assignment runs allocation-free on the CPU with stable counting sort so fragment light order matches the flat loop bit for bit (spot lights use Wronski's minimal cone sphere). Clustering switches on at `≥ 12` local lights (`CLUSTER_THRESHOLD = 12`). On overflow, `stats.clusterOverflow` increments, the frame shades flat, and clustering pauses for 30 frames. On 500 moving lights at 1080p, clustering measured `3.7 ms` vs. `33.4 ms` flat (CPU build `0.21–0.26 ms`).

## Post-processing and dynamic resolution

Every effect toggles through `PostStruct` uniform bits (never pipeline variants), so turning everything off runs zero extra passes and matches the plain output pass bit for bit.

1. Depth resolve (`post-depth-pass.ts`): under MSAA, resolves `sceneDepthView` keeping the nearest sample (runs only on frames needing depth for DoF or soft particles).
2. Depth of field (`high` and `ultra` only): half-resolution prefilter (nearest 2×2 depth to signed CoC), 16×16 foreground-reach tiles, and golden-angle gather capped at `knobs.dofSamples` (`32` or `64`).
3. Bloom: 13-tap Jimenez 2014 downsample (Karis-weighted on level 0) and 3×3 tent upsample `(1 - radius) * own + radius * wider`, starting at `canvas / bloomDivisor`.
4. Auto exposure: 16×16 center-weighted log₂ luminance on the smallest bloom mip, adapted on the GPU inside a 16-byte storage buffer (no CPU readback).
5. Output pass: scene sample (plus reversible-tonemap CAS sharpen when upscaled), DoF composite, bloom mix, vignette, exposure (`manual × auto`), tone map (`neutral`, `aces`, `agx`, `none`), sRGB, half-texel 3D LUT, grain, and triangular 8-bit dither.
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

Unused slots must never set their bit in `timer.frameMask`. Because passes overlap on tile GPUs, compare builds using the frame span `stats.gpuMsMean`.
