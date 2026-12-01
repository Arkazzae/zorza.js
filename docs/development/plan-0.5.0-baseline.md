# Plan 0.5.0: baseline inventory, hypotheses, and new scenes

Supporting data for [Plan 0.5.0](plan-0.5.0.md) (recorded 2026-12-01 against `dev` at `95ff436` / `4a96d11`).

## Pre-B1 render inventory (`release-0.3.0-render`, Chrome 158, RTX 4070 SUPER)

> **Caveat:** Quick 1-rep run where all cells were marked `DIRTY` (28/32 launches tripped the pre-B1 0.019 ms GPU calibration bug). Use only to rank investigation priorities until R1 runs.

| Scene | Metric | Zorza | `three-webgpu` | `babylon-webgpu` | `playcanvas-webgpu` | Notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `static10k` | CPU / frame / GPU busy (ms) | `0.087 / 0.237 / 0.217` | `1.458 / 1.276 / 0.173` | `2.983 / 3.520 / 0.128` | `0.993 / 0.865 / 0.154` | Wins CPU 11–34×; **loses GPU busy** (+6% tris) |
| `static10k:merge=0` | CPU / frame / GPU busy (ms) | `0.087 / 0.242 / 0.217` | `3.577 / 4.357 / 0.174` | `7.941 / 8.722 / 0.686` | `2.006 / 2.055 / 0.155` | Wins CPU 23–91×; **loses GPU busy vs three/PC** (+18% tris) |
| `instances100k` | CPU / frame / GPU busy (ms) | `1.880 / 3.301 / 0.784` | `2.771 / 4.275 / 1.152` | `2.837 / 4.272 / 1.101` | `3.029 / 4.412 / 1.278` | Wins all; Zorza culls to 42k instances (2.18 M vs 5.20 M tris) |
| `skinned200` | CPU / frame / GPU busy (ms) | `0.538 / 1.313 / 0.418` | `2.653 / 3.409 / 0.264` | `3.018 / 3.700 / 0.237` | `2.684 / 3.292 / 0.303` | Wins CPU 5×; **loses GPU busy to all** |
| `lights500` | CPU / frame / GPU busy (ms) | `0.257 / 0.469 / 0.435` | `0.535 / 0.668 / 0.737` | `0.771 / 0.846 / 0.583` | `1.033 / 1.240 / 0.413` | Wins CPU 2–4×; **loses GPU busy vs PlayCanvas** (0.95×) |

Additional pre-B1 observations:
- **Babylon `:snapshot=fast` (`linux-baseline`, Chrome 148, DIRTY):** beat Zorza on uncapped `lights500` (`0.432` vs `0.477 ms`).
- **Look parity (frame 180 @ 1080p vs `6.17 / 18.46`):** Zorza agrees with three and Babylon on all 5 scenes (`0.60–3.90` mean, `6.21–15.10` local). PlayCanvas fails 4/5 scenes (`static10k`, `merge=0`, `instances100k`, `lights500`).
- **Bundle size (`esbuild 0.28.2`, minified / gzip -9 / brotli 11):**
  - Zorza adapter: `288.0 / 101.7 / 86.3 KiB` (`src/index.ts`: `300.0 / 106.3 / 90.2 KiB`)
  - `three-webgpu`: `1,155.6 / 319.6 / 256.6 KiB`
  - `playcanvas-webgpu`: `2,800.9 / 733.5 / 569.1 KiB`
  - `babylon-webgpu`: `8,615.5 / 1,940.6 / 1,410.5 KiB`
- **GPU targets (1080p):** Zorza `74.6 MB`; competitors unmeasured until B4.
- **Chrome 148 → 158 upload regression:** `+0.14–0.20 ms/MB` across all engines (Zorza `instances100k` transform upload `0.24 → 0.71–0.86 ms` for 3.2 MB).

## Physics & quality baselines (`release-0.3.0`)

- **Physics (Node, 3 reps, mean ms/step):** Zorza `pile1000` `2.23` vs Rapier SIMD `0.43` / Havok `0.92` / tuned Jolt `3.11` (Zorza overlap `0.024 mm` vs `7.4–40 mm` defaults); `rest2000` `0.60` vs Havok `0.11`; `cylinders200` `0.77` vs Rapier SIMD `0.73`; `rays1000` `1.24` (rays `0.31`) vs Havok `0.30`; `chain20` `0.18` vs Havok `0.046`.
- **Physics footprint & profile:** Startup `60 ms` (vs Havok `26 ms`), gzip `69 KiB`, heap growth `2,960 B` over 2,000 steps (smallest). V8 profile: `solver.ts#solve` = `39.9%` (`pile1000`) / `35.5%` (`cylinders200`).
- **Quality (`release-0.3.0-quality`, 45 cases):** `38` agree, `6` differ (5 glass: `TransmissionTest`, `CompareTransmission`, `CompareVolume`, `AttenuationTest`, `CompareIor`; plus `MultiUVTest`), `1` not packed (`PotOfCoalsAnimationPointer`).

## Root-cause hypotheses for measured losses

- **`static10k` / `merge=0` GPU (O1, O2, O3, O8):** Fixed HDR target + resolve + output pass cost vs competitors' inline swapchain tone mapping; unsorted opaque chunk draw order causing overdraw; fragment/interpolant overhead; coarser 16 m chunk culling submitting +6–18% extra triangles.
- **`skinned200` GPU (O1, O2, O3, O4):** Fixed HDR/output overhead, front-to-back ordering, skinned vertex shader joint fetch/decode cost, and fragment cost.
- **`lights500` GPU vs PlayCanvas (O5):** Froxel audit on frame-180 ground shows Zorza's `16×9×24` log-Z grid walks **28.9** lights/fragment (visible ground clusters into slices 19–23) vs **16.8** in a PlayCanvas-style `24×4×24` world grid vs **7.3** lights actually in range.
- **`instances100k` CPU (O6, O7):** `transforms` upload (`0.714 ms` under Chrome 158) and `cull` (`1.005 ms`).
- **Physics (O9):** `solver.ts#solve` hot-loop layout, small-world fixed overhead, and raycast traversal vs Havok/Rapier SIMD.

## New scenes (`S1–S15`)

| ID | Scene | Spec | Readiness |
| --- | --- | --- | --- |
| `S1` | `shadows` | Directional sun (4 cascades, 120 m) + 2 spots, 2k casters, 1024² | After B5 |
| `S2` | `animblend` | 300 × 60-joint characters, 3 clips, crossfade + upper-body layer | After B5 |
| `S3` | `materials` | 4k statics, 256 materials w/ 1024² maps + material-swapping dynamics | After B5 |
| `S4` | `blend` | 5k blended panes + 2k alpha-masked foliage | After B5 |
| `S5` | `particles` | 20 × 5k shared closed-form particles + 1 soft alpha emitter (stock info row) | Gated on 0.4.0 |
| `S6` | `post` | `static10k` + bloom + depth of field | After B5 |
| `S7` | `static10k:fog=1` | `static10k` with exp² fog | After B5 |
| `S8` | `churn` | 50k instances, 2k spawn + despawn/frame | After B5 |
| `S9` | Small res | `1280×720` + `low` tier info row | After B5 |
| `S10` | `stream` | 16 packs/GLBs streamed while camera flies | After B5 |
| `S11` | `physics-render` | `pile1000` simulated and rendered live | After B5 |
| `S12` | `anchors` | 500 live HTML labels | After B5 |
| `S13` | `glass` | Refractive glass vs three.js & Babylon.js | Gated on RFC 20 |
| `S14` | `aurora` | Analytic sky (`feat/aurora`) | Gated on RFC 17 |
| `S15` | `ambient` | Hemisphere ambient + IBL | Gated on RFC 23 |
