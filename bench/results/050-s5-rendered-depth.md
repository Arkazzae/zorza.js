# 0.5.0 S5 rendered-depth parity on Metal

The source was a revision that is no longer in this branch's history. Apple M5, macOS 27.0, Chrome 158.0.8127.36, 1920 × 1080. The comparison ran with the real opaque depth path in all eight configurations. Every capture verified the expected 100,000 plume particles, one control particle and the same frame clock. [Scene and reproduction command](../render.md#shared-closed-form-particles)

All 36 candidate-frame comparisons passed, including the depth-off controls and depth probes. Each configuration reproduced frame 60 exactly in both soft modes and both layouts, for 32 byte-identical PNG replays. In the shifted layout the nearer panel reduced display luma by 28.55–66.17 levels across frames 60, 180 and 420. The corresponding change in the other half was exactly zero in all 24 engine-frame probes.

| Configuration | Passed frames | Largest mean / local distance to a reference | Luma drop at the panel |
| --- | ---: | ---: | ---: |
| Zorza | 6/6 | 5.56 / 8.50 | 28.80–66.06 |
| Three.js WebGPU | Reference | 5.25 / 8.28 between references | 28.83–66.17 |
| Three.js WebGL | 6/6 | 5.25 / 8.28 | 28.83–66.17 |
| Babylon.js WebGPU | Reference | 5.25 / 8.28 between references | 28.55–64.80 |
| Babylon.js WebGPU fast snapshot | 6/6 | 5.25 / 8.28 | 28.55–64.80 |
| Babylon.js WebGL | 6/6 | 5.25 / 8.28 | 28.55–64.80 |
| PlayCanvas WebGPU | 6/6 | 4.79 / 7.90 | 28.67–65.63 |
| PlayCanvas WebGL | 6/6 | 4.79 / 7.90 | 28.67–65.63 |

The JSON files named `release-050-s5-depth-*-look-parity.json` contain the capture logs and state checks. The matching PNGs are under `bench/.shots/release-050-s5-depth-look-parity/` in the measurement worktree. The [first 18 image comparisons](050-s5-particle-parity.md) document the earlier analytical reference path.
