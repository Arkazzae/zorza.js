# 0.7.0 milestone 10 safe-area framing

Verified on Apple M5 (Mac17,3), Node 26.13.0 and Chrome 158.0.8127.36.

| Fixture | Result |
| --- | --- |
| Shifted render versus the corresponding crop of a larger centred render | Identical RGB in every pixel for perspective and orthographic cameras, in WebGPU and WebGL 2. Zero GPU errors and late compiles in all four cases. |
| Animated orbit target and anchor | Within 0.25 CSS px in both projections through panel animation, resize and DPR 1.25/1.5. Picking reconstructed the projected world point. |
| Box and sphere fit | Both fit with padding. The closest box corner was within 1 output px of the padded edge. |
| Projection consumers | The shifted camera frustum and sun-cascade bounds contained the expected corners. Cluster assignment stayed conservative against the shifted projection. TAA jitter and reprojection followed the animated centre. |
| Camera without a safe area | The existing centred projection remains bit-identical. |

The Node allocation probe for the camera update and orbit passed its 4 B/frame noise floor under both V8 configurations, with and without a safe area. The release timing gate is pending nine paired clean browser launches, a validated A/A margin, capped p99 frame intervals and first-frame timing.

Run the timing gate with `node test/tools/gate-safe-area.ts --out <report.json>`. It animates the safe area of a 960 × 640 map orbit in both projections, compares with centred frames, and verifies equal draw counts, render route and framebuffer bytes. Each profile hashes per-frame draw and triangle counts, split and route flags, shadow draws and passes, and target bytes. After timing it reads back both projections. The controls must reproduce each other's centred image digest. The candidate must reproduce its shifted digest independently and differ from the centred digest. A/B calibrates the margin and independent C/D controls validate it and supply the nine-pair replay. The first candidate frame already has a nonzero projection shift. The release runner requires the M5 Mac with AC power and CPU, idle GPU and thermal checks.

The strict Mac attempt stopped before accepting its first control launch. The three attempts saw 4.00, 4.03 and 2.25 foreign CPU cores. Two also saw 11% and 22% idle GPU load. These attempts supplied no accepted pairs.

Run the fixture with `node tools/build.ts`, then `node tools/shot.ts --page examples/safe-area-check/index.html --mode plain --size 640x480 --frames 2` on WebGPU. Add `--url-params backend=webgl2` for WebGL 2. Run the numeric checks with `node --test test/scene/{camera,safe-area}.test.ts test/render/cluster-grid.test.ts`.
