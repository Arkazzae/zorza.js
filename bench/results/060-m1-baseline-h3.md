# Milestone 1: the pinned v0.5.2 WebGPU baseline, Linux host

The 0.6.0 plan's milestone 1 pins v0.5.2 as the WebGPU baseline and holds dev to it within 6.17 mean / 18.46 local display RGB, the shadow-mask check (98%) and R1-calibrated timing margins. This is the Linux half; the macOS half (Apple M5) waits for a quiet window.

## What was pinned

- Baseline: v0.5.2, `34d85672a0317a1b55e3860b46e1dba6ef7d32cd`, run as bench row `v052` through `--zorza-tree` with the current harness (`b607fea` lets the Zorza adapter run engines older than 0.6).
- Dev compared: `6022ceab6f67235f55dc836d4bd6822b0b659169`. It includes `4727c6e` (WebGPU thin-caster shadows) and predates `8ed94ed` and `7b9ada6` (Radeon GPU-time fixes) and `b38b780` (GL shadows).
- Host: AMD Ryzen 9 9900X, AMD Radeon R9700 on RADV (GFX1201, Mesa 25.2.8), Linux 6.8.0-142, Ubuntu 24.04.4, Google Chrome 158.0.8127.107 with a private Xvfb per launch (`tools/chrome-xvfb.sh`); the adapter is the real GPU (`fallback: false`).
- Bench scenes at 1920×1080, frames 60 / 180 / 420 and the first completed frame of `load`; the viewer's scenes at 1280×720, frame 120 held, default tier. Adapter defaults: tier high, 4× MSAA, neutral tone mapping, post off except S6.
- Timing at 1080p, `--strict`, 5 repetitions, 9 cold launches, census on. All 166 launches ended clean.

## R1 calibration

Three v0.5.2 rows (the baseline and two A/A controls) set the margins: 5% for GPU busy on every scene, cold load, bundle sizes, skinned200 frame time and memory; engine CPU 11.5% (static10k) and 11.0% (skinned200); frame time 5.1% (static10k) and 7.2% (instances100k). The second A/A row ties in 33 of 34 cells, above the 95% the margin file needs (the miss: static10k engine CPU).

## Images, dev against v0.5.2

| Scene | Frames | RGB mean / local | Shadow-mask agreement | Verdict |
|---|---|---|---|---|
| static10k, instances100k, skinned200, lights500, load (first frame), post (four bloom and depth-of-field variants) | all | 0 / 0 | – | identical |
| `shadows` (S1) | 60 / 180 / 420 | 1.16 / 9.76, 0.92 / 11.97, 0.87 / 7.73 | 99.52 / 99.65 / 99.63% | within |
| `sway:hook=0` | 60 / 180 / 420 | 2.32 / 13.11, 2.05 / 13.70, 3.01 / 17.37 | 98.46 / 99.05 / 97.59% | frame 420 misses the mask check; accepted, below |

Every shadows-off control is identical, so the differences come from shadows alone.

The ten viewer scenes whose shadows changed with `4727c6e` are all within, and their shadows-off controls are identical:

| Scene | RGB mean / local | Mask agreement |
|---|---|---|
| fog | 0.02 / 1.52 | 99.98% |
| morph | 0.06 / 1.71 | 99.91% |
| particles | 0.03 / 2.21 | 99.96% |
| placement | 0.09 / 1.76 | 99.93% |
| shadows | 0.06 / 1.26 | 99.95% |
| specular | 0.09 / 1.41 | 99.92% |
| stretch | 0.09 / 1.22 | 99.90% |
| swap | 0.13 / 2.18 | 99.80% |
| unlit | 0.09 / 1.30 | 99.87% |
| uvanim | 0.24 / 3.21 | 99.81% |

### `sway:hook=0` frame 420: an accepted change

The miss comes from `4727c6e`, which keeps thin casters' shadows on WebGPU: v0.5.2 lost most of the shadow alpha-masked cards cast on their neighbours. Against a CPU ray-cast truth of the 40,000-card field, before → after `4727c6e`, frame 420:

| Measure | Before | After | three.js | Babylon.js |
|---|---:|---:|---:|---:|
| Mask agreement with the ray-cast truth | 83.15% | 85.52% | 86.32% | 85.80% |
| Mask agreement with three.js | 95.74% | 97.46% | – | 92.67% |
| Mask agreement with Babylon.js | 94.63% | 94.03% | 92.67% | – |

At frames 60 and 180 truth agreement rises 89.08 → 90.36% and 92.65 → 93.30%, and agreement with three.js 97.21 → 98.26% and 98.34 → 98.89%. False shadow pixels rise from 0.22–0.26% to 0.34–0.36%, still the fewest of the three engines (three.js 0.42–0.52%, Babylon.js 0.68–1.03%).

Decision (the user, 7 December 2026): the change is accepted as documented. From `4727c6e` on, these shadows are the reference for the 0.5.2 comparison.

## Timing, dev against v0.5.2

Engine CPU, GPU busy, frame time and cold load tie with v0.5.2: engine CPU static10k 0.115 → 0.111 ms, instances100k 1.558 → 1.586 ms, skinned200 0.507 → 0.495 ms; GPU busy static10k 0.321 → 0.322 ms, instances100k 0.661 → 0.663 ms, skinned200 0.514 → 0.529 ms; cold load 502 → 524 ms. Outside their margins:

| Measurement | v0.5.2 → dev | Change |
|---|---|---|
| Bundle, minified | 512.9 → 947.6 kB | +85% |
| Bundle, gzip | 188.7 → 334.1 kB | +77% |
| Bundle, brotli | 156.2 → 263.5 kB | +69% |
| JS heap, static10k | 13.16 → 13.88 MB | +5.5% |
| JS heap, instances100k | 3.39 → 3.94 MB | +16.2% |
| JS heap, skinned200 | 3.81 → 4.37 MB | +14.8% |
| Retained heap, instances100k | 71.7 → 75.6 kB | +6.3% |
| Retained heap, skinned200 | 72.9 → 76.9 kB | +5.7% |
| GC time, instances100k | 4.89 → 6.47 | +37% (margin 35%) |

These are reported to the release coordinator as regressions to triage.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/060-m1-baseline-h3-images.json`, `bench/results/060-m1-baseline-h3-timing.json` and `bench/results/060-m1-baseline-h3-viewer.json`.
