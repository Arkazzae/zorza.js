# Packaged Pyre qualification

The timed activity fixture compares Pyre's CPU raster presenter and Canvas2D export with its opt-in scalar palette, batched overlay and Zorza capture presenter. Both use the same installed Zorza tarball and forced backend. The fixture runs in a separate page of a scratch Pyre build and uses Pyre's existing world, presenter and capture code. It leaves the activity checkout and its production entry point alone.

## Prepare and verify

Run from the clean Zorza revision under test. Choose fresh scratch paths outside both repositories. Preparation copies pinned Pyre revision `5a78c3a`, applies the three archived patches, builds and installs the candidate tarball, runs Pyre's two TypeScript checks and tests, then builds the developer pages.

```sh
bash bench/pyre/prepare.sh /path/to/StellarrActivities /path/to/new-pyre-work
```

The timing page loads the 448 × 252 Section scene and paints the heat view at DPR 1. Each lane advances the same one-tick-per-frame replay, with 24 warm frames and 120 sampled frames. It mirrors the visible 192 × 108 minimap every six frames. At the final tick, it measures twelve 3× exports in a separate window. Both lanes must match the initial and final simulation hashes, retain the final hash through capture, and match the last minimap pixels and encoded PNG byte for byte.

| Output | Measurement |
| --- | --- |
| Paint | Median CPU time to generate pixels or scalars, upload and submit the real presenter draw |
| Pixels and submit | Mean CPU time inside the actual pixel or scalar producer, and mean remaining wall time in the same draw |
| Minimap | Mean CPU time per refresh, including any lazy CPU mirror and the downscale copy |
| Capture | Median time to produce the 3× Canvas2D output or finish GPU readback and construct the output canvas |
| End PNG | Median time from export start through completed PNG encoding |
| First frame | Renderer initialization and first paint through the next animation-frame callback |
| Frame p99 | 99th-percentile animation-frame interval during steady replay, including simulation and minimap visits |

The first-frame and paint timings use browser-observable service points. Capture includes completion of the asynchronous readback. The strict runner does not infer a GPU timestamp from CPU submission.

Separately exercise the full five opt-ins with the existing checks. Use both forced backends in `pilot070.html` to check the scalar, matter, line-shape and 3× export parity. The camera driver exercises input, minimap placement and DOM anchors with the packaged helpers. The Pyre test suite covers the stepper and worker trace. The shared-room command runs the original and pilot simulations against ticks and hashes in a local Stellarr session.

```sh
for backend in webgpu webgl2; do
  node tools/shot.ts --root /path/to/new-pyre-work/activity/pyre/dist \
    --mode plain --size 448x252 --page pilot070.html --url-params "backend=$backend" --frames 1
done
zorza_root="$PWD"
(cd /path/to/new-pyre-work/activity/pyre && ZORZA_ROOT="$zorza_root" node test/pilot070-camera.mjs)

# With the local Stellarr developer environment available
(cd /path/to/new-pyre-work/activity/pyre &&
  PYRE_BASELINE=/path/to/new-pyre-work/original/pyre/src node test/pilot070-shared.mjs)
```

## Run strict pairs

Run on an AC-powered Apple M5, separately from the stock qualification queue, with a quiet machine and hardware Chrome. The runner uses a copy of the prepared site, so rebuilding the activity for the shared-room fixture does not affect timing. It keeps raw Chrome reports in a new directory and applies the same machine telemetry checks as the browser feature gates. It verifies the prepared source pin and records the tarball and site hashes. Changes to browser version, flags, GPU, ticks, state hashes or capture hashes invalidate the comparison. Unexpected GPU errors and late compiles invalidate a launch.

```sh
for backend in webgpu webgl2; do
  node bench/pyre/formal.ts --work /path/to/new-pyre-work \
    --out "/path/to/new-pyre-result-$backend" --backend "$backend"
done
```

Five CPU/CPU launch pairs calibrate each metric. Nine independent CPU/CPU pairs must validate that margin. Nine counterbalanced CPU/pilot launch pairs determine each metric's verdict through the shared paired gate. This is 46 clean launches per backend. Each backend gets its own report, with candidate improvements, regressions, ties and incomplete measurements reported individually. `--smoke` runs one pair on a hardware backend, checks correctness, and leaves the timing decision empty.

This workload measures Pyre's direct scalar presentation, minimap mirror and PNG export paths. The original activity retains its CPU matter painter, worker-composed RGBA transport and live CSS viewport. The overlay, camera and shared-room checks supply functional evidence alongside the direct presenter timings.
