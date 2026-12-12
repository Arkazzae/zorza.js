# M12 depth-resolved glass transport experiment

The first-moment prototype stays on the h3 scratch branch `codex/glass-depth-moment`, at a revision that is not in this branch's history. It reduced error for linear depth profiles on both backends and increased it for two nonlinear profiles. The current runtime remains unchanged and axial glass transport remains held. This experiment supplies diagnostic data only. [Original physical hold](report.md#spatial-density-and-rough-mip-reference)

## Prototype and image evidence

The prototype accumulates the density-weighted first moment alongside the current per-ray march for a single scene volume with glass. If normalized ray position is `u`, the reconstructed normalized density is `1 + k(2u − 1)` and the prefix is `u + k × u × (u − 1)`. The first moment determines `k`. Clamping `k` to [−1, 1] keeps the prefix monotone and preserves total optical depth. This represents a linear density profile, subject to the existing step sampling and opacity cutoff. The existing transport still distributes emitted and scattered light according to the reconstructed optical fraction. Axial variation in the light source or scattering cannot be recovered from that one moment.

The prototype stores the slope in an unused coverage-interval channel. WebGL 2 HDR transfers the slope through the existing march metadata and reconstructs the ray's eye-depth scale in the coverage pass. The tested implementation adds no texture or pass. Fade-only consumers still read the original depth bounds and transport. Multiple volumes, even if they do not overlap in the image, retain the existing per-pixel length split. A MAX blend of coverage intervals cannot aggregate the per-field moments.

Both installed packages used the same reference pages and thresholds. The runtime baseline was `5ec67141`. Its package SHA-256 was `abd2748a71369bbc9b896a0543d1a0628646fb53c508e95122bc50dcac353381`. The prototype package SHA-256 was `64fe9532221b45e38eab5e3d6f716bb4ffb10c9f6d01800ae7a70ee27f5a229f`. Both ran on h3 with Chrome 158.0.8127.107 on the Radeon AI Pro R9700. The independent physical limit stayed at 3 display codes RGB RMSE and 5 codes maximum channel error.

| Clear pane centre | WebGPU RMSE before → moment | WebGL 2 HDR RMSE before → moment |
| --- | ---: | ---: |
| Linear axial gradient | 6.93 → **0.84** | 6.48 → **0.38** |
| Reversed linear gradient | 7.99 → **0.80** | 8.39 → **0.42** |
| Thin near spike plus a denser layer behind the pane | 1.45 → **4.96** | 1.68 → **5.43** |
| Same layers in reverse order | 1.65 → **5.70** | 1.25 → **5.35** |
| Two shifted overlapping linear fields | 6.97 → 6.97 | 6.52 → 6.52 |

Both packages passed the original 9 uniform checks on both backends. The prototype passed all 18 spatial checks with `require-physical=1` for the first linear gradient. The reversed linear case also met the physical threshold, with maxima of 2.17 codes on WebGPU and 1.77 on WebGL 2 HDR at the centre. The lateral clear, lateral rough and fog-only images retained exact pixel hashes. The overlap fallback also retained identical hashes, including its pre-existing error.

The layer experiment places a thin spike near the outer boundary and a thicker layer close to the back of the pane. Their centroid can move toward the near end even while more density lies behind the pane. A linear reconstruction moves the optical prefix in the wrong direction. The nonlinear cases reached maximum errors of 11.14–12.80 codes with the moment. The reversed nonlinear case passed the old physical bounds on both backends and failed with the moment. The prototype cannot tell these cases apart at a given moment.

## Warmed GPU cost

Two counterbalanced before/after groups ran each 1920 × 1080 medium-tier
lane on h3. They used the same original stationary smoke grid and pane scene
as the volume timing fixture. The fog control kept the smoke and omitted
the panes. The stock control drew the opaque backdrop without smoke or
glass. Each launch supplied 24 hardware GPU timings and 72 capped frame
intervals. The table gives the median of the two launch medians.

| Backend | Lane | Baseline GPU ms | Prototype GPU ms |
| --- | --- | ---: | ---: |
| WebGPU | Smoke and panes | 0.3840 | 0.3846 |
| WebGPU | Fog only | 0.2450 | 0.2450 |
| WebGPU | Stock backdrop | 0.1187 | 0.1194 |
| WebGL 2 HDR | Smoke and panes | 0.4113 | 0.4165 |
| WebGL 2 HDR | Fog only | 0.2626 | 0.2631 |
| WebGL 2 HDR | Stock backdrop | 0.1291 | 0.1276 |

Target bytes matched baseline within each lane. Fog and stock screenshots
were byte-identical across all repeats on their respective backends.
The changed pane screenshots were stable within each build. These are
diagnostic costs from two groups, without release-machine A/A calibration.
They do not resolve the M5 timing gate.

The scratch directory is
`<benchmark-workspace>` on h3. Its
`run.sh` builds and installs both packages, runs the uniform, spatial and
adversarial pages, and captures the paired volume, fog and backdrop lanes.
The analytic fixture and 22 focused Node tests passed TypeScript and runtime
checks on the experiment snapshot.

## Options for exact optical transport

The existing whole-ray composite loses the prefix at the pane depth. A
glass-depth prepass could provide the first interface depth to the volume
march so each sampled step contributes to the correct segment. The prepass
would add one glass geometry submission and one depth target. A 1920 × 1080
32-bit depth target alone is 7.9 MiB. Coverage and downsampling at the pane
edge would need an explicit rule, and multiple panes per pixel would need
more than one depth. For a known single front interface this approach can
reuse density samples the renderer already computes.

Reintegrating from the glass fragment can evaluate the material's actual ray
and nearer or farther segments. At medium's 40 march steps, processing one
full 1080p layer would test up to roughly 83 million density samples per
frame, before shadow and lighting work. The probe would also need density
and lighting bindings within WebGL 2's fragment sampler limit. Screen-local
panes can substantially reduce that bound. The cost needs matching-image
measurement before adoption.

A sampled prefix buffer can keep more than one depth per ray without a
geometry prepass. For example, eight RGBA16F prefixes at half resolution
would add 31.6 MiB at 1080p, before any auxiliary targets. Finite bins still
approximate sharp interfaces. This choice needs a separate quality and
memory budget. Overlapping-volume coefficients and how rough samples
traverse fog need their own contract regardless of approach.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-glass-volume/`.
