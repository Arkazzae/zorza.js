# 0.5.0 S5 closed-form particles on Metal

Apple M5, macOS 27.0, headless Chrome 158.0.8127.36, 1920 × 1080. The comparison used an S5 source revision that is no longer in this branch's history. It captured frames 60, 180 and 420 with and without the depth fade, then reconstructed frame 60 in each mode. [Scene and reproduction command](../render.md#shared-closed-form-particles)

Every capture checks 20 draws with 5,000 particles each and one separate soft-control particle. The particle age comes from the same frame index in each adapter. Zorza samples opaque depth, while the reference shaders evaluate the exact depth of the fixture's front-facing wall and retain hardware depth testing. The probe measures the reduction in display luminance in the center of the control sprite.

The initial run exposed a frozen clock in Babylon.js WebGPU fast snapshots. The corrected path updates a shared uniform buffer each frame, including when a recorded draw skips material binding. The two WebGPU reference images were pixel-identical before and after the correction on all six frame and control combinations.

## Results

All 18 candidate-frame comparisons passed, including the depth-off control and the luminance probe. The references agreed within the release limits of 6.17 mean and 18.46 local. Each of the eight configurations reproduced frame 60 pixel for pixel in both control modes, for 16 exact replays.

| Configuration | Passed frames | Largest mean / local distance to a reference | Control luminance drop |
| --- | ---: | ---: | ---: |
| Zorza | 3/3 | 5.49 / 8.50 | 21.35–60.44 |
| Three.js WebGPU | Reference | 5.17 / 8.28 between references | 21.25–60.46 |
| Three.js WebGL | 3/3 | 5.17 / 8.28 | 21.25–60.46 |
| Babylon.js WebGPU | Reference | 5.17 / 8.28 between references | 21.39–60.33 |
| Babylon.js WebGPU fast snapshot | 3/3 | 5.17 / 8.28 | 21.39–60.33 |
| Babylon.js WebGL | 3/3 | 5.17 / 8.28 | 21.39–60.33 |
| PlayCanvas WebGPU | 3/3 | 4.69 / 7.90 | 21.17–60.18 |
| PlayCanvas WebGL | 3/3 | 4.69 / 7.90 | 21.17–60.18 |

The capture logs and state checks are in `release-050-s5-fixed-*-look-parity.json` next to this report. Source PNGs live under `bench/.shots/release-050-s5-fixed-look-parity/` in the measurement worktree. Node tests checked the seeded spawn records against the actual native particle rings and exercised earlier-frame reconstruction without respawning.
