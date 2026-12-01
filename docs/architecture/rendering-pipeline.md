# Rendering pipeline internals (§7)

Deep-dive specification of `src/render/`: shading math, culling, shadows, clustering, post-processing, and GPU timing.

## PBR shading model (`shaders/pbr.wgsl.ts`, `src/render/brdf.ts`)

Metallic-roughness PBR following glTF 2.0 Appendix B:

- GGX normal distribution (`α = roughness²`), height-correlated Smith visibility, Schlick Fresnel (`f0 = mix(0.04, base, metallic)`), Lambert diffuse weighted by dielectric Fresnel.
- **Deliberate clamps:** `roughness ≥ 0.045` (`α ≥ 0.002`), `N·V ≥ 1e-4`, visibility denominator `≥ 1e-5`.
- **Multiple-scattering compensation (Turquin 2019):** Direct specular multiplies by `1 + f0 * (1 / E_ss - 1)` where `E_ss` uses a 25-coefficient degree-4 polynomial fit (`K = 1.0102`, `x = q / (2 + q)`, `q = α tan θ_v`, refit via `tools/brdf-fit.ts`). White metal furnace stays `97.6–99.98%` (never exceeds 100%) with no LUT texture binding.
- **`KHR_materials_specular`:** `s = specFactor * texA`, `d0 = min(0.04 * specColor * texRGB, 1) * s`, `f0 = mix(d0, base, metallic)`, `f90 = mix(s, 1, metallic)`, diffuse weighted by `1 - max_channel(F_dielectric)`. Stored in parameter region 3.
- **Closed-form specular anti-aliasing (Decision 17):** Direct lights convolve GGX in slope space with a tail-less paraboloid kernel `k = 0.668 * min(max(|∂n/∂x|², |∂n/∂y|²), 0.18)` (`2α²(z - ln(1+z)) / (π k² cos⁴θ_h)`), falling back to plain GGX beyond 20 kernel radii (≤ 0.33% error). Roughness itself is not widened; environment mip selection retains normal-derivative widening.
- **Additive blending (`alphaMode: 'additive'`):** Drawn in the blend pass under `(one, one-minus-src-alpha)` with `fs_additive` emitting `(color * alpha, 0)`, leaving destination alpha intact. Under fog, emits `(color * alpha * (1 - f), 0)` so additive light fades out instead of becoming fog-colored.

## Static chunks and dynamic culling

- **Static geometry (`static-world.ts`):** Partitioned into `chunkSize` (default `16 m`) 3D grid cells. Single-placement statics with `≤ 16,384` vertices (`MERGE_MAX_VERTICES`) merge per chunk and material into pre-recorded render bundles (opaque+mask, blend). Multi-placement or oversized statics stay instanced. Per frame, visible chunks execute via preallocated binary-decomposed bundle arrays.
- **Dynamic culling (`dynamic-draws.ts`):** Branchless sign-bit frustum sphere cull per state-key segment. Cull radius is `(|center| + r) * scale` from `boundsMin/Max` (or dequant AABB).
  - Solids sort casters (key classes 0, 1) → class 3 (non-casting) → code 15 (engine glass) last; draws `[glassStart, opaqueEnd)` are the glass, which a split main pass draws first in Part B (§20, piece G1).
  - Measured vs branching cull: RTX 4070 SUPER `instances100k` dropped from `2.01–2.19 ms` to `0.89–1.26 ms`; Node `6.8–8.0 ns` vs `11.6–16.7 ns` per item.
- **Blended sorting:** Maintained in `(slot, submesh)` order via incremental merge up to `128` moves (`BLEND_MOVES`), else full rebuild, followed by stable far-to-near radix sort.

## Shadows (`#shadows`)

- **Allocation:** Up to `32` shadow views assigned at scene build (`light.info.z = firstView + 1`): 1 per spot, 6 per point (> 90° cube faces), `N` cascades for the first directional light.
- **Atlases:** Two `depth32float` 2D-array atlases (`live` + `static cache`), page side `knobs.shadowMapSize`, power-of-two tiles packed Morton-order (`allocateAtlas`). Memory: `2 × side² × 4 B` per page (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`).
- **Static cache:** Each chunk has one depth bundle reused across views via `copyBufferToBuffer`. Static depth re-renders only when a light moves past `moveThreshold` or a cascade re-fits.
- **Dynamic casters:** Each view culls the segments `[0, DynamicSet.casterSegs)` only; class-3 segments (engine glass) follow them and are never reached.
- **Dynamic update:** When only dynamic casters change in a view, the cached page copies via `copyTextureToTexture` (replacing a full-screen blit that cost `2.6 ms` vs `0.4 ms` on Apple tile GPUs) and active dynamic casters draw on top. Unchanged views encode zero passes. Up to 64 removal spheres track despawned casters per frame (`> 64` refreshes all views).
- **Cascades & filtering:** Practical split (`split` default `0.75`), bounding-sphere fit snapped to `1/8` cascade width grid (texel-aligned), depth extended to static scene bounds `+20 m`, cross-fade `blend` (`0.15`), fade-out at `distance` (`60 m`). Receivers apply texel-scaled `normalBias` + `depthBias` and 9-tap bilinear 5×5 tent PCF (Castaño 2013) clamped to the tile.

## Clustered lighting (`#clustered-lighting`)

- Fixed `16 × 9 × 24` screen-space × logarithmic-depth froxel grid (`0.5 m` to farthest light, last slice open-ended).
- Index list sized at scene build: `max(64 * maxLights, 16 * 3456)` (min `55,296` entries / `216 KiB`).
- Built on CPU every frame with zero allocation and stable counting sort so light shading order is bit-identical to the flat loop. Spot lights bound via minimal cone sphere (Wronski).
- Activates at `≥ 12` local lights (`CLUSTER_THRESHOLD = 12`). On index overflow, sets `stats.clusterOverflow`, shades flat, and pauses clustering for 30 frames.
- Measured (500 moving lights, 1080p): `3.7 ms` clustered vs `33.4 ms` flat (CPU build `0.21–0.26 ms`).

## Post-processing and dynamic resolution

All effects toggle via `PostStruct` uniform bits (zero pipeline variants); disabling all effects runs zero extra passes and matches the plain output pass bit-for-bit.

1. **Depth resolve (`post-depth-pass.ts`):** Under MSAA, resolves `sceneDepthView` keeping the **nearest** sample (only on frames that need depth: DoF or soft particles).
2. **Depth of field (`high`/`ultra` only):** Half-resolution prefilter (nearest 2×2 depth → signed CoC), 16×16 foreground-reach tiles, golden-angle gather up to `knobs.dofSamples` (`32`/`64`).
3. **Bloom:** 13-tap Jimenez 2014 downsample (Karis-weighted on level 0), 3×3 tent upsample `(1 - radius) * own + radius * wider`, starting at `canvas / bloomDivisor`.
4. **Auto exposure:** 16×16 center-weighted log₂ luminance over the smallest bloom mip, adapted on GPU in a 16-byte storage buffer (zero CPU readback).
5. **Output pass:** Scene sample (+ reversible-tonemap CAS sharpen when upscaled) → DoF composite → bloom mix → vignette → exposure (`manual × auto`) → tone map (`neutral`, `aces`, `agx`, `none`) → sRGB → 3D LUT (half-texel) → grain → triangular 8-bit dither.
6. **Dynamic resolution:** Targets allocate once at `canvas * maxRenderScale`; reduced scales render into the top-left sub-rectangle (`setSceneViewport`) with zero reallocation. With `timestamp-query`, models `cost ∝ scale²`, targets `0.9 × targetGpuMs`, holds `[0.8, 1.0]`, steps `0.025` (down after 3 over-budget frames, up after 30 under-budget). Without timestamps, steps down `0.1` on sustained missed refreshes (`> 1.5 × max(target, 1/60)`) and probes up `0.05` after 120 clean frames.

## GPU timestamp slots

| Slot | Pass |
| ---: | --- |
| `0` | Main pass (Part A begin → Part B end when split) |
| `1` | Output pass |
| `2` | Shadows |
| `3` | Bloom + auto exposure |
| `4` | Depth of field |
| `5` | Depth resolve |
| `6` | Split gap between Main Part A and Part B (`opaqueColor` / glass chain) |

Unused slots must never set their bit in `timer.frameMask`. On tile GPUs, per-pass times overlap; compare builds using the frame span `stats.gpuMsMean`.
