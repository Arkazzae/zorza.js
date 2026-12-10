# 2D renderer comparison

```sh
sh bench/fetch-vendors.sh
npm run bench -- render2d --reps 9 --timestamps --profile-upload --name baseline-2d
```

The command writes `bench/.runs/baseline-2d/render2d/report.json` and prints the JSON to stdout. Use `--out <file.json>` to choose a file directly. Use `--engine-root <checkout>` to build the renderer and shaders from a specific revision while running the current benchmark. Use `--cases atlas1000,atlas10000` and `--backends webgpu` to capture a smaller group. Use `--shots <directory>` to keep each group's pixel reference.

Each repetition starts a fresh Chrome profile for Canvas2D, three identical Zorza runs and PixiJS 8.22.0. The order rotates across repetitions. The patch also runs Zorza with a region upload. Every launch draws 24 warm-up frames and 72 measured frames, then captures fixture frame 3. The runner compares a hash of the decoded RGB pixels across all launches in each group and requires hardware rendering. It uses a plain page for the standard PixiJS shader bindings. `--no-pixi` keeps the suite's original opaque iframe mode. `--no-pixi --mode plain` uses that same group in a plain page.

On Linux with the Gamescope wrapper, use the GL ANGLE backend for this comparison so Chrome captures both Canvas2D and WebGPU fixture colours.

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=gl --ignore-gpu-blocklist"
```

The fixtures use synthetic RGBA8 surfaces at 448 × 252 and 896 × 504, a moving patch in the larger surface, and two animated one-atlas sprite scenes at 896 × 504. Surface updates occur on two out of three frames. The patch draws its dirty rectangle with Canvas2D and with the Zorza region variant. The stock Zorza and PixiJS variants upload the whole patch surface. Atlas cells are sampled at integer enlargement.

The CPU mean covers the update and draw calls on updated frames, plus the small test path on unchanged frames. It excludes pixel generation, which is completed before timing. `firstDrawMs` includes renderer initialization and the first frame wait. `firstFrameMs` measures submission of the first frame with the same boundary as warmed CPU frames. Frame intervals come from requestAnimationFrame under Chrome's display cap. The optional profile uses separate launches and measures the synchronous upload API and subsequent draw independently on changed frames. Canvas2D's `putImageData` includes drawing. Profiles measure CPU call duration rather than device or compositor work. The separate WebGPU timestamp runs measure Zorza's color pass. The renderer suite's archived 0.6.0 WebGL 2, Canvas2D and PixiJS rows have no GPU pass timings.

The first five Zorza A/B pairs set a per-fixture and per-backend margin using the 3D gate's p90 calculation and 5% minimum. The independent A/C comparisons validate it and replay the nine-pair baseline. With a validated margin, a comparison wins with at least eight favorable pairs and a median beyond the margin. Nine-repetition runs require the 3D harness's machine telemetry limits. A launch is retried when it exceeds 0.5 foreign CPU cores or 10% idle GPU use, or reports a power or thermal limit. Use `--allow-busy` for diagnostic nine-repetition runs with no gate verdict. The prepared surfaces and small patch are diagnostic workloads. Pixel generation and the later feature workloads each need their own gate fixtures. See the [0.7.0 performance plan](../../docs/development/plan-0.7.0.md#performance-gates) and [0.5.0 results](../results/050-native-2d.md).

| 0.7.0 comparison | PixiJS path |
| --- | --- |
| Sprites and full-surface RGBA8 updates | The suite uses atlas frames and `BufferImageSource.update()` on both renderers. |
| Dirty rectangles | `BufferImageSource.update(start, count)` supports contiguous texel ranges. Benchmark variants using this API would need to account for padding or multiple uploads for a two-dimensional tile. The current PixiJS patch row uploads the full buffer. |
| Shape batches | `Graphics` can construct the segments, circles and paths. A rebuild fixture still needs parity and allocation measurement. |
| Bloom | The renderer supports filters. A bloom implementation still needs to be selected and pinned, then matched for display-luma gain, GPU time and target memory. |
| Minimap, split-screen and capture | `RenderTexture` and renderer extraction APIs provide the rendering and pixel-read paths. The multi-view and capture timings still need to be measured. |
| Sprite hook | A custom `Shader` on a `Mesh` can express the contour effect. Both backend programs and matched input/sampling fixtures still need to be implemented. |
| Fixed-rate stepping, camera fitting and DOM labels | The gate compares against the pilot's implementations. |
