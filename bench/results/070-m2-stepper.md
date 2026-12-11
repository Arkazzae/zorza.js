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

Run `node test/tools/gate-stepper.ts --out <report.json>`. The current runner launches nine groups of five Chrome profiles on Apple M5, waits for machine-quiet telemetry and retries a dirty launch. A/B calibrates the margin, and an independent C/D pair validates it and supplies the nine-pair replay. Each animation frame replays 2,048 elapsed intervals including a 500 ms over-cap stall, then paints the simulated board to a reusable Canvas2D image. The final simulation digest and a canvas readback digest must match every profile. Readback follows the last timed interval. The historical data below used a simulation-only page and predates these checks. [AC-only launch data](070-m2-stepper-gate.json)

### Node diagnostics

The measurements below are a Node microbenchmark from implementation commit `4e04862`.

Run `node test/tools/bench-stepper.ts`. The current unbudgeted comparison replays a 500 ms stall every eight frames, with matching 40 Hz, 16-step catch-up settings and a 256-cell update per tick. The hand-written scheduler uses the accumulator loop from the Pyre pilot worker at `5a78c3a`. Both variants receive identical elapsed times and do the same simulation work. The probe isolates scheduling and the shared simulation callback, omitting the worker host's elapsed-time clamp, wall-clock instrumentation, messaging and rendering.

| Node measurement | Hand-written | Stepper |
| --- | ---: | ---: |
| Median CPU time, ns/frame | 380.37 | 322.21 |
| Paired run range, ns/frame | 376.19–388.31 | 317.32–426.33 |

Seven alternating pairs of 800,000 frames supplied the timing samples. The stepper won six pairs. The V8 heap probe measured 0.0033 B/frame with the cap alone and 0.0054 B/frame with the cap and budget, both below the 0.01 B/frame noise floor over two consecutive 200,000-frame windows without full GC.
