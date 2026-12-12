# 0.7.0 performance qualification on h3

**Partial results, 12 December 2026.** The owner set a limit of 500 browser launches while collection was in progress. By the time the queue stopped, it had already recorded 819 measurements in 18 complete rows. The next row had finished one of nine groups. We stopped the run, cancelled the remaining work and excluded the incomplete row.

The [full procedure](../qualification-070.md) schedules 41 rows and 2,268 launches before retries. The review below takes whole rows in their original order. The first 11 contain 495 measurements. Including row 12 would bring the total to 540. The 495 figure describes the selected evidence. Actual launches exceeded the new limit, and the reports do not count every attempt. Earlier diagnostics are separate.

## First 11 rows

Only the WebGPU camera comparison passed. In the other ten rows, repeated runs of the same implementation differed by more than the 10% limit for control noise. Those comparisons remain undecided. The table shows the first control that exceeded the limit in each row. Neither the pass threshold nor the number of pairs changed.

| Row | Workload | Measurements | Result | Report SHA-256 prefix |
| ---: | --- | ---: | --- | --- |
| 1 | WebGPU alpha, 1,000 sprites | 45 | Undecided, CPU 37.1% | `091ebaa946f6` |
| 2 | WebGPU alpha, 10,000 sprites | 45 | Undecided, CPU 27.4% | `1de8b3746224` |
| 3 | WebGPU mixed blending, 1,000 sprites | 45 | Undecided, CPU 27.5% | `a572ebe4a285` |
| 4 | WebGPU mixed blending, 10,000 sprites | 45 | Undecided, CPU 18.3% | `91f6f034d59b` |
| 5 | WebGPU bloom, 448 | 45 | Undecided, GPU 17.9% | `347d0bab077e` |
| 6 | WebGPU bloom, 896 | 45 | Undecided, GPU 13.0% | `da7b03ebf438` |
| 7 | WebGPU cameras | 45 | Pass, 9 of 9 pairs against Canvas 2D | `6da8b5f8eccf` |
| 8 | WebGPU safe area | 45 | Undecided, CPU 32.8% | `cd70f4816f54` |
| 9 | WebGL 2 alpha, 1,000 sprites | 45 | Undecided, CPU 33.0% | `7155b1eb8f5c` |
| 10 | WebGL 2 alpha, 10,000 sprites | 45 | Undecided, CPU 25.9% | `0908bff7d19e` |
| 11 | WebGL 2 mixed blending, 1,000 sprites | 45 | Undecided, CPU 30.6% | `a68032e07d43` |

## Supplement

These seven rows account for the other 324 recorded measurements. They appear here for transparency and carry no weight in the limited review.

| Row | Workload | Measurements | Result | Report SHA-256 prefix |
| ---: | --- | ---: | --- | --- |
| 12 | WebGL 2 mixed blending, 10,000 sprites | 45 | Undecided, CPU 19.1% | `505d38242ffe` |
| 13 | WebGL 2 bloom, 448 | 45 | Pass, 9 of 9 pairs against PixiJS | `c9a343b615f4` |
| 14 | WebGL 2 bloom, 896 | 45 | Pass, 9 of 9 pairs against PixiJS | `b8a32e55b189` |
| 15 | WebGL 2 cameras | 45 | Pass, 9 of 9 pairs against Canvas 2D | `8c4635a96f36` |
| 16 | WebGL 2 safe area | 45 | Undecided, CPU 41.9% | `56acd9dbf5a2` |
| 17 | Fixed-rate stepping | 45 | Pass, tie with the hand-written loop | `a630dcc5cb75` |
| 18 | WebGPU chunked surfaces | 54 | Undecided, CPU 58.4% | `c868d6499235` |

Across all 18 complete rows, five passed and 13 were undecided. The other 23 rows have no complete report, including WebGPU render targets, which was interrupted. The stock 2D comparisons against 0.6.0 were never reached. Neither the partial results nor the [image checks](070-quality-preflight.md) establish performance parity for stock scenes.

## How we checked the results

The [Linux setup](../qualification-070.md) used a Ryzen 9 9900X, Radeon AI PRO R9700, RADV Mesa 25.2.8, Chrome 158.0.8127.107 under Xvfb with Vulkan and ANGLE, and Node 26.13.0. Native execution allowed the runner to check host load. The candidate was `5bcba056` and the baseline was `v0.6.0` at `ec9611e1`. Baseline and control measurements count towards the totals.

All 18 report hashes matched the queue log. We replayed the [verdict tool](../../tools/bench/verdict-070.ts) against the original reports and the [allocation evidence](../../docs/development/gpu-testing.md#attaching-allocation-evidence-to-qualification). The replay produced the same Markdown as the host. The queue alone leaves cameras and stepping undecided until the evaluator checks their allocation evidence. The 45 Node probes sampled zero bytes and the smallest positive control measured 3,072 bytes. The separate [3D browser profile](070-gl-frame.md) still showed allocations.
