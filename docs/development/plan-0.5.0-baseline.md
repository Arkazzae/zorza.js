# Plan 0.5.0: baseline inventory, hypotheses, and new scenes

Supporting data for [Plan 0.5.0](plan-0.5.0.md), recorded 2026-12-01 against `dev` at `95ff436` / `4a96d11`.

## Pre-B1 render inventory (`release-0.3.0-render`, Chrome 158, RTX 4070 SUPER)

> **Caveat:** Quick 1-rep run where all cells were marked `DIRTY` because 28 of 32 launches tripped the pre-B1 0.019 ms GPU calibration bug. Use this only to rank investigation priorities until R1 runs.

| Scene | Metric | Zorza | `three-webgpu` | `babylon-webgpu` | `playcanvas-webgpu` | Notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `static10k` | CPU / frame / GPU busy (ms) | `0.087 / 0.237 / 0.217` | `1.458 / 1.276 / 0.173` | `2.983 / 3.520 / 0.128` | `0.993 / 0.865 / 0.154` | Wins CPU 11–34×; **loses GPU busy** (+6% tris) |
| `static10k:merge=0` | CPU / frame / GPU busy (ms) | `0.087 / 0.242 / 0.217` | `3.577 / 4.357 / 0.174` | `7.941 / 8.722 / 0.686` | `2.006 / 2.055 / 0.155` | Wins CPU 23–91×; **loses GPU busy vs three/PC** (+18% tris) |
| `instances100k` | CPU / frame / GPU busy (ms) | `1.880 / 3.301 / 0.784` | `2.771 / 4.275 / 1.152` | `2.837 / 4.272 / 1.101` | `3.029 / 4.412 / 1.278` | Wins all; Zorza culls to 42k instances (2.18 M vs 5.20 M tris) |
| `skinned200` | CPU / frame / GPU busy (ms) | `0.538 / 1.313 / 0.418` | `2.653 / 3.409 / 0.264` | `3.018 / 3.700 / 0.237` | `2.684 / 3.292 / 0.303` | Wins CPU 5×; **loses GPU busy to all** |
| `lights500` | CPU / frame / GPU busy (ms) | `0.257 / 0.469 / 0.435` | `0.535 / 0.668 / 0.737` | `0.771 / 0.846 / 0.583` | `1.033 / 1.240 / 0.413` | Wins CPU 2–4×; **loses GPU busy vs PlayCanvas** (0.95×) |

A few more observations from the pre-B1 runs:

- On `linux-baseline` (Chrome 148, DIRTY), Babylon `:snapshot=fast` beat Zorza on uncapped `lights500` (`0.432` vs `0.477 ms`).
- On frame-180 1080p look parity (tolerance `6.17 / 18.46`), Zorza agrees with three.js and Babylon on all 5 scenes (`0.60–3.90` mean, `6.21–15.10` local), while PlayCanvas fails 4 of 5 (`static10k`, `merge=0`, `instances100k`, `lights500`).
- Zorza uses `74.6 MB` of GPU render targets at 1080p; competitors aren't measured until B4.
- Upgrading from Chrome 148 to Chrome 158 added `+0.14–0.20 ms/MB` to buffer uploads across every engine; Zorza's 3.2 MB `instances100k` transform upload rose from `0.24 ms` to `0.71–0.86 ms`.

Bundle sizes (`esbuild 0.28.2`, minified ESM / `gzip -9` / `brotli 11`):

| Target | Minified | `gzip -9` | `brotli 11` |
| --- | ---: | ---: | ---: |
| Zorza bench adapter | `288.0 KiB` | `101.7 KiB` | `86.3 KiB` |
| Zorza `src/index.ts` | `300.0 KiB` | `106.3 KiB` | `90.2 KiB` |
| `three-webgpu` | `1,155.6 KiB` | `319.6 KiB` | `256.6 KiB` |
| `playcanvas-webgpu` | `2,800.9 KiB` | `733.5 KiB` | `569.1 KiB` |
| `babylon-webgpu` | `8,615.5 KiB` | `1,940.6 KiB` | `1,410.5 KiB` |

## Physics and quality baselines (`release-0.3.0`)

In the Node physics baseline (3 reps, mean ms/step), Zorza ran `pile1000` in `2.23 ms` against Rapier SIMD (`0.43 ms`), Havok (`0.92 ms`), and tuned Jolt (`3.11 ms`), holding overlap to `0.024 mm` vs `7.4–40 mm` on competitor defaults. On the other scenes: `rest2000` `0.60` vs Havok `0.11`, `cylinders200` `0.77` vs Rapier SIMD `0.73`, `rays1000` `1.24` (`0.31` in rays) vs Havok `0.30`, and `chain20` `0.18` vs Havok `0.046`.

Zorza's physics module starts up in `60 ms` (vs Havok's `26 ms`), ships at `69 KiB` gzipped, and had the lowest heap growth at `2,960 B` over 2,000 steps. V8 profiling puts `solver.ts#solve` at `39.9%` of `pile1000` and `35.5%` of `cylinders200`.

In `release-0.3.0-quality` (45 cases), `38` agree, `6` differ (the five glass cases `TransmissionTest`, `CompareTransmission`, `CompareVolume`, `AttenuationTest`, `CompareIor`, plus `MultiUVTest`), and `1` isn't packed yet (`PotOfCoalsAnimationPointer`).

## Root-cause hypotheses for measured losses

- On `static10k` and `merge=0` GPU (`O1`, `O2`, `O3`, `O8`), the gap points to four things: fixed HDR target, resolve, and output-pass cost compared to competitors' inline swapchain tone mapping; unsorted opaque chunk draw order causing overdraw; fragment and interpolant overhead; and coarser 16 m chunk culling submitting +6–18% extra triangles.
- On `skinned200` GPU (`O1`, `O2`, `O3`, `O4`), the suspects are the same fixed HDR/output overhead, front-to-back ordering, skinned vertex shader joint fetch/decode cost, and fragment cost.
- On `lights500` GPU vs PlayCanvas (`O5`), a froxel audit on the frame-180 ground shows Zorza's `16×9×24` log-Z grid walks **28.9** lights per fragment (because visible ground clusters into slices 19–23), compared to **16.8** in a PlayCanvas-style `24×4×24` world grid and only **7.3** lights actually in range.
- On `instances100k` CPU (`O6`, `O7`), almost all time sits in `transforms` upload (`0.714 ms` under Chrome 158) and `cull` (`1.005 ms`).
- On physics (`O9`), the gap against Havok and Rapier SIMD sits in `solver.ts#solve` hot-loop layout, small-world fixed overhead, and raycast traversal.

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
