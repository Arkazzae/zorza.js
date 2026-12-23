# Architecture decision ledger

Recorded design decisions referenced across `docs/architecture/` and `docs/design/`.

| # | Topic | Decision | Status |
| ---: | --- | --- | --- |
| 1 | Ship a bundled font? | No font in repo; default CSS stacks (system UI & monospace). | Recommended |
| 2 | Glyph rasterization (§16) | Browser 2D canvas into shelf-packed atlas (custom rasterizer later). | Decided |
| 3 | World-anchored labels (§16) | Drawn in UI pass (sharp, over scene); 3D lit text later. | Decided |
| 4 | Screen-reader support for engine UI | None (known gap; use HTML over anchors when accessibility is needed). | Decided |
| 5 | Custom shaders (§20) | 5-rung ladder (`hook → material → pass → compute → raw`); hooks are templates over custom materials. | Decided |
| 6 | Glass (§20) | Real refraction reading `opaqueColor`, not an alpha-blend stand-in. | Decided |
| 7 | Networking / multiplayer | Out of engine scope. | Decided |
| 8 | Transparent canvas (§1) | `EngineOptions.transparent` on both backends (0.6.0 plan row 23): the scene clears to alpha 0, the output pass makes each tap straight and premultiplies its result by the coverage. Zero cost when opaque: the same passes and output text. TAA keeps the coverage. SSR must keep it when it lands. | Decided |
| 9 | Engine positioning | Games first, web projects secondary; no visual editor. | Decided |
| 10 | Custom pipeline cap (§20) | 4,092 custom variant numbers (341 blocks of 12) per engine life; changed 2026-12-08 because a two-level game with three hooks ran out of the old 21 blocks (256 numbers). | Delegated |
| 11 | Per-material tone-mapping opt-out | No; display-referred drawing uses `overlay` slot; `toneMapper: 'none'` is global. | Delegated |
| 12 | Mandatory `compat` on rungs 2–5 | Yes; registration fails on every tier if missing. | Delegated |
| 13 | Custom shader registration window | Before first frame by rule; open after first frame as scene-load work unless late compile hitch measurement fails. | Delegated (measurement open) |
| 14 | Refraction background source | Per-tier `knobs.opaqueColor`: `'exact'` (split main pass) default all tiers; move a tier to `'previous'` if split adds `> 1.0 ms` on desktop or laptop hardware. | Delegated (measurement open) |
| 15 | Third per-vertex stream | Not planned (`uv.zw` holds 32 bits; a material that samples both UV sets adds an 8-byte buffer). Revisit only for colours on a lightmapped mesh ([record](../development/experiments/four-uv-sets.md)). | Delegated |
| 16 | Custom material verification | Quality suite does not judge game shaders; engine wrapper tested by identity shader + reference meshes + before/after. | Delegated |
| 17 | Specular anti-aliasing (§7) | Direct lights convolve GGX with closed-form paraboloid kernel; roughness un-widened; env keeps widening; no knob. | Built |
| 18 | Disputed tiles in quality suite | 32×32 tiles where refs differ `> local limit` group by 8-connectivity and judge against the nearer capable ref (`†`). | Built |
| 19 | Unsteady reference pictures | SHA-256 diff across runs; unsteady ref runs 3× and all choices resolve conservatively against Zorza. | Built |
| 20 | Engine glass (§20) | Opaque/mask glass = class 3, code 15, drawn first in Part B (writes depth); rough glass builds mip chain only when visible; casts no shadows. | Built (pieces G1–G5) |
| 21 | Material feature word (§6) | 32-bit word + engine-life table (0–2,559 identity, 2,560–5,119 table, 61,440–65,535 custom); 16-bit item variant preserved. | Built (piece W) |
| 22 | Second UV set (`TEXCOORD_1`, §8) | Pack into `uv.zw` (`TocMesh.uv1`) on meshes without vertex colors or lightmaps; dequantize via `instance.lightmap` words. | Built (piece U) |
| 23 | Material animation (`KHR_animation_pointer`, §8) | Pack texture-transform tracks into `sampled-f32` clips; drive via `sampleMaterialTracks` → `scene.materials[material].setTextureTransform`. | Built 2026-12-01, with deviations ([assets-and-packs](assets-and-packs.md#material-animation-khr_animation_pointer-decision-23)) |
| 24 | Particle liquid simulation (§21 Layer 4) | Deterministic CPU PBF (Macklin & Müller 2013) in `src/physics/`, 2×2 substeps/iters, two-way rigid coupling. Target `1.5 µs/particle`. | Planned |
| 25 | Custom solids in Part B (§20/§21) | Opaque/mask custom definitions reading `opaqueColor` share class 3 + code 15 with glass (first user: §21 Layer 1 water). | Planned |
| 26 | Runtime scene editing (§22) | Opt-in `SceneOptions.editable`; staged/validated edits with serial async `commit({ budgetMs })` sliced between frames. | Built (`scene.edit()`) |
| 27 | Density grids in packs | glTF 2.0 remains the scene and geometry input. A game can associate an explicitly named density sidecar with one input, following the [texture-variant CLI precedent](../reference/tools.md#packts). The sidecar supplies only R8 texels and dimensions, from raw bytes or a grayscale PNG sheet in top-to-bottom, left-to-right slice order. Entries are optional and use raw or `deflate-raw` storage. | Delegated, release qualification open |
