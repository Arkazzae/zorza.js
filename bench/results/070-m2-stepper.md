# 0.7.0 milestone 2 fixed-rate stepping

Measured on Apple M5 (Mac17,3), Node 26.13.0 and Chrome 158.0.8127.36. The shared trace passed in Node, Chrome, a Node worker and a Chrome module worker. The 900-tick physics2d replay kept digest `2616328434` after snapshot restores, with 182 events and 143 CCD hits.

- The cellular trace covers ¼×, ½×, 1×, 2× and 4× around a 250 ms stall. Each frame checks the callback count, dropped simulation time and interpolation range.
- The budget trace charges 7 ms for a step against a 5 ms budget. It runs one step on the stalled frame, drops all but one due step and runs the retained step on the recovery frame.
- The physics2d platformer repeats the stall at 30, 60 and 120 render frames/s. The stepper and `World2D.step(dt)` produce identical step counts, dropped time and player poses at every frame. Full physics-state hashes match when the frame lands on a tick boundary.

Run the shared fixtures with `node --test test/core/stepper.test.ts` and `node test/tools/check-stepper-browser.ts`.

## CPU and allocation

### Paired Chrome gate

The AC-powered release-machine run tied on nine pairs from independent browser profiles. The median paired CPU ratio was 1.0108 (reference ÷ stepper). The five-pair A/A validation and the nine-pair replay both tied. The 44.41% margin is broad and limits what the run can resolve. The run did not record other-process CPU, idle GPU or thermal telemetry, so machine-quiet release qualification remains pending.

| Chrome timing, median across launches | Hand-written | Stepper |
| --- | ---: | ---: |
| Mean CPU per frame | 2.466 ms | 2.591 ms |
| First frame CPU | 1.8 ms | 2.1 ms |
| Warmed CPU p99 | 3.8 ms | 3.8 ms |
| Capped frame interval p99 | 16.8 ms | 16.8 ms |

Run `node test/tools/gate-stepper.ts --out <report.json>`. The current runner launches nine groups of five Chrome profiles on Apple M5, waits for machine-quiet telemetry and retries a dirty launch. A/B calibrates the margin, and an independent C/D pair validates it and supplies the nine-pair replay. Each animation frame replays 2,048 elapsed intervals including a 500 ms over-cap stall, then paints the simulated board to a reusable Canvas2D image. The final simulation digest and a canvas readback digest must match every profile. Readback follows the last timed interval. The historical data below used a simulation-only page and predates these checks.

### Node diagnostics

The measurements below are a Node microbenchmark from implementation commit `4e04862`.

Run `node test/tools/bench-stepper.ts`. The current unbudgeted comparison replays a 500 ms stall every eight frames, with matching 40 Hz, 16-step catch-up settings and a 256-cell update per tick. The reference is a hand-written fixed-step accumulator. Both variants receive identical elapsed times and do the same simulation work. The probe isolates scheduling and the shared simulation callback, omitting the worker host's elapsed-time clamp, wall-clock instrumentation, messaging and rendering.

| Node measurement | Hand-written | Stepper |
| --- | ---: | ---: |
| Median CPU time, ns/frame | 380.37 | 322.21 |
| Paired run range, ns/frame | 376.19–388.31 | 317.32–426.33 |

Seven alternating pairs of 800,000 frames supplied the timing samples. The stepper won six pairs. The V8 heap probe measured 0.0033 B/frame with the cap alone and 0.0054 B/frame with the cap and budget, both below the 0.01 B/frame noise floor over two consecutive 200,000-frame windows without full GC.

## Artillery reference under a stall

The artillery browser exercise fires the same shot used by the earlier 27-advance reference. After firing, a 250 ms frame reaches the three-step cap and discards 150 ms. A second 250 ms interval while paused leaves the physics world at the same tick. One manual step advances it once. The normal fixed-rate advances then finish the shot. The exercise measures ticks from the physics world itself.

On h3, the fixture at `826964ed` and the earlier schedule at `ed0811ad` each ran on hardware WebGPU and WebGL 2 with Chrome 158.0.8127.107, a Ryzen 9 9900X and Radeon AI PRO R9700 (RDNA 4, RADV/Vulkan). The control logged the physics hash before capture and the PNG digest after capture. Both schedules finished with one crater and 15 physics ticks. The physics hash was `2185287004` in all runs. The round PNG matched the control byte for byte on each backend. All launches reported zero GPU errors.

Typecheck, build and 32 focused Node 26.13.0 tests passed at `826964ed`. The tests cover the stepper and its worker trace, 2D and 3D cameras, anchors, the animated safe-area projection, and clustered bounds. The installed weather map separately exercised glasshouse picking after its panel animated. [2D camera report](070-2d-cameras.md) · [3D safe-area report](070-m10-safe-area.md) · [Installed weather-map exercise](070-m11-volumes.md)

Reproduce the candidate with the h3 Chrome environment and temporary storage configured for the storage volume.

```sh
flock --close "$HOME/zorza-bench/bench.lock" node tools/build.ts
for backend in webgpu webgl2; do
  flock --close "$HOME/zorza-bench/bench.lock" node tools/shot.ts \
    --page examples/2d-worlds/index.html --mode plain --size 640x360 --frames 2 \
    --url-params "world=artillery&exercise=1&backend=$backend"
done
```

The warmed h3 profile also covers the public stepper with caller-owned snapshots and reads of all three per-frame results. [Allocation profiles and source attribution](070-m2-m8-allocations.md)

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-m2-artillery-h3.json` and `bench/results/070-m2-stepper-gate.json`.
