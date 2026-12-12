# Volume benchmarks

Run a workload on the same machine and browser used for release verification.

```sh
node bench/volume/run.ts --case cloud1080 --backend webgpu --out bench/results/volume-cloud1080.json
node bench/volume/run.ts --case cloud1664 --backend webgpu --out bench/results/volume-cloud1664.json
node bench/volume/run.ts --case smoke --backend webgpu --out bench/results/volume-smoke.json
```

Clouds use a 52³ grid over an opaque map at 1920 × 1080 and 2560 × 1664. Corridor smoke cycles four deterministic 32³ grids, uploading exactly 32,768 R8 bytes per native frame. The slice workaround builds an alpha atlas for each smoke phase and changes the slice materials as the field advances. Both paths use the same scene-linear RGBA16F setup on WebGPU. The default packed opaque HDR target can accumulate quantization across repeated blends, which changes the matched-error slice count.

The CPU reference integrates the clamped trilinear density field down orthographic rays. The opaque map provides the backdrop and one building clips the ray halfway through the volume. The reference composites over the captured backdrop in linear light and encodes the result to display RGB. Calibration selects the first slice count whose worst-phase RGB RMSE stays within 0.35 display codes, or 10% of the native error when greater. It applies the tolerance independently to the full frame, pixels with at least 16 red-code gain from the volume and a six-pixel band along the occluder silhouette. The separate timing page launches omit readbacks and calibration. The full frame GPU busy median includes the split main pass. The backdrop lane records the common scene cost.

The additional cases use the same independent browser launches and controls.

| Case | Comparison |
| --- | --- |
| `lights4`, `lights16`, `lights64` | Clustered and flat light lists over the same 32³ corridor smoke on WebGPU |
| `shadows --tier medium`, `high`, `ultra` | Shadowed and unshadowed ground mist with the same buildings |
| `glass`, `glasshouse` | Glass panes and smoke or a glasshouse and mist, each compared with the sum of the separate full frames |

The shadow row uses the same perspective camera and building placements in Zorza and three.js. An ultra-tier Zorza run produces shadowed, unshadowed and empty reference images. Calibration compares whole-frame RGB RMSE, regions where directional shadows remove at least five red codes, and terrain that changes by no more than two codes when mist is enabled. The pinned three.js GodraysNode uses its upstream depth-aware composite. Its scalar density is evaluated on a new animation frame for each sample. Density zero supplies its opaque backdrop for diagnostics. The report retains each density, resolution and step setting tried. If no setting matches, it records the unshadowed cost reference and leaves the comparison open.

Use `--case shadows --backend webgpu --shadow-quality-only` to reproduce the calibration without GPU timing. Set `--tier` to `medium`, `high`, or `ultra`. The reference remains ultra in all three runs. In the Three.js rows, `opaqueRmse` compares the two engines' empty scenes and `outsideFogRmse` measures what Three.js adds over its own empty scene within Zorza's clear-terrain mask. The match still uses the three original RMSE metrics against the complete shadowed reference. [M12 shadow comparison](shadow-comparison.md)

Each strict case takes nine interleaved groups with four native launches. A/B calibrates the margin, and an independent C/D pair validates it and checks replay. All timed launches use hardware timestamps and the shared machine-quiescence check. Earlier diagnostic archives contain the original three native lanes. WebGPU reports the union of pass intervals. WebGL 2 reports elapsed GPU timer queries when supported. Use `--diagnostic --reps 1` for a correctness and instrumentation check. Diagnostic reports carry no release verdict.

Use `--case pack` for the cold asset benchmark. Both lanes fetch the same 128³ grid, create the volume scene and read a display pixel before stopping the timer. The pack uses the CLI’s production R8 section preparation and its reversible adjacent-slice predictor when that encoding saves space. The PNG is an 8-bit grayscale slice sheet and uses the smallest of unfiltered, Up-filtered and adaptive encodings at DEFLATE level 9. The report names the selected filter and each candidate size. Each launch verifies the uploaded source hash and display pixel. The report compares response payload bytes and time from fetch to the first presented volume.

Add `--pack-stream` to exercise the same streaming reader used by the weather example. Cold reports break out response headers, body or stream parsing, density reconstruction, scene creation, frame submission and display readback. The PNG lane also separates bitmap decode, the RGBA sheet read and extraction of the R8 slices.
