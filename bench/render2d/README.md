# 2D renderer comparison

```sh
sh bench/fetch-vendors.sh
npm run bench -- render2d --reps 9 --timestamps --profile-upload --name baseline-2d
```

The command writes `bench/.runs/baseline-2d/render2d/report.json` and prints the JSON to stdout. Use `--out <file.json>` to choose a file directly. Use `--engine-root <checkout>` to build the renderer and shaders from a specific revision while running the current benchmark. Use `--cases atlas1000,atlas10000` and `--backends webgpu` to capture a smaller group. Use `--shots <directory>` to keep each group's pixel reference.

Each repetition starts a fresh Chrome profile for Canvas2D, four identical Zorza runs and PixiJS 8.22.0. The order rotates across repetitions. The patch also runs Zorza with a region upload. Every launch draws 24 warm-up frames and 72 measured frames, then captures fixture frame 3. The runner compares a hash of the decoded RGB pixels across all launches in each group and requires hardware rendering. It uses a plain page for the standard PixiJS shader bindings. `--no-pixi` keeps the suite's original opaque iframe mode. `--no-pixi --mode plain` uses that same group in a plain page.

On Linux with the Gamescope wrapper, use the GL ANGLE backend for this comparison so Chrome captures both Canvas2D and WebGPU fixture colours.

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=gl --ignore-gpu-blocklist"
```

The fixtures use synthetic RGBA8 surfaces at 448 × 252 and 896 × 504, a moving patch in the larger surface, and two animated one-atlas sprite scenes at 896 × 504. Surface updates occur on two out of three frames. The patch draws its dirty rectangle with Canvas2D and with the Zorza region variant. The stock Zorza and PixiJS variants upload the whole patch surface. Atlas cells are sampled at integer enlargement.

The CPU mean covers the update and draw calls on updated frames, plus the small test path on unchanged frames. It excludes pixel generation, which is completed before timing. `firstDrawMs` includes renderer initialization and the first frame wait. `firstFrameMs` measures submission of the first frame with the same boundary as warmed CPU frames. Frame intervals come from requestAnimationFrame under Chrome's display cap. The optional profile uses separate launches and measures the synchronous upload API and subsequent draw independently on changed frames. Canvas2D's `putImageData` includes drawing. Profiles measure CPU call duration rather than device or compositor work. The separate WebGPU timestamp runs measure Zorza's color pass. The renderer suite's archived 0.6.0 WebGL 2, Canvas2D and PixiJS rows have no GPU pass timings.

The first five Zorza A/B pairs set a per-fixture and per-backend margin using the 3D gate's p90 calculation and 5% minimum. Independent C/D pairs validate it and replay the nine-pair baseline. With a validated margin, a comparison wins with at least eight favorable pairs and a median beyond the margin. Nine-repetition runs require the 3D harness's machine telemetry limits, and the Mac must supply an idle GPU sample. Reports label the control protocol and whether they ran on the release Mac. Older reports without protocol metadata retain their original A/B and A/C results. A launch is retried when it exceeds 1.0 foreign CPU core or 10% idle GPU use, or reports a power or thermal limit. Use `--allow-busy` for diagnostic nine-repetition runs with no gate verdict. The prepared surfaces and small patch are diagnostic workloads. Pixel generation and the later feature workloads each need their own gate fixtures. See the [0.7.0 performance plan](../../docs/development/plan-0.7.0.md#performance-gates) and [0.5.0 results](../results/050-native-2d.md).

### Stock parity with the release tag

From a clean candidate checkout with pinned vendors, run the stock group with the clean `v0.6.0` checkout. Run this command in a quiet M5 window on AC power and choose a new output name. Add `--cases surface448 --backends webgpu` to collect one queue cell. Keep previous standalone results under their own names.

```sh
node bench/render2d/run.ts --baseline-root /path/to/clean-v0.6.0 \
  --reps 9 --timestamps --profile-upload --name stock-paired-070
```

Adding `--baseline-root` adds one tag launch to each existing group. The launch order rotates and reverses between paired groups to balance left and right ordering. Both builds run the same harness and display the same pixels on the same backend. The report pins the two source revisions, the hashes of both built renderer trees and the hash of the shared built harness. It records launch order and checks image, draw, update, upload and target counters on the tag and all four candidate controls. The qualification queue rechecks those samples, browser and machine telemetry against its checkout, tag and browser pins before recording the result. The first five independent candidate A/B pairs estimate CPU noise. Candidate C/D must validate it over the first five and over all nine pairs. The recorded tag and candidate A then form one comparison per group. A qualified regression requires a candidate slowdown beyond the validated margin and at least eight slower pairs. A missing margin or mismatch holds the cell for investigation. Fewer reps, busy runs and h3 results are diagnostic.

| Comparison | Release use |
| --- | --- |
| Candidate vs. tag, same full upload, full moving-patch surface upload or atlas | The existing renderer CPU mean is the no-regression metric. Identical images and work counters establish that the samples performed the same work. |
| Prepared RGBA surfaces and moving patch vs. Canvas2D or PixiJS | Report CPU and transfers. These prepared inputs do not measure pixel generation or the 0.7.0 colour-mapping feature. |
| Region upload, one-off GPU pass and upload/draw profiles, capped p99 and first frame | Report these as separate costs. They do not determine the stock renderer CPU gate. |

Standalone `--engine-root` reports keep their existing interpretation. Use new paired rows from a single clean snapshot for qualification. [Existing renderer requirement](../../docs/development/plan-0.7.0.md#release-checks) · [Original fixtures and CPU metric](../results/050-native-2d.md#renderer-against-canvas2d)

| 0.7.0 comparison | PixiJS path |
| --- | --- |
| Sprites and full-surface RGBA8 updates | The suite uses atlas frames and `BufferImageSource.update()` on both renderers. |
| Dirty rectangles | `BufferImageSource.update(start, count)` supports contiguous texel ranges. Benchmark variants using this API would need to account for padding or multiple uploads for a two-dimensional tile. The current PixiJS patch row uploads the full buffer. |
| Shape batches | `Graphics` can construct the segments, circles and paths. A rebuild fixture still needs parity and allocation measurement. |
| Bloom | The renderer supports filters. A bloom implementation still needs to be selected and pinned, then matched for display-luma gain, GPU time and target memory. |
| Minimap, split-screen and capture | `RenderTexture` and renderer extraction APIs provide the rendering and pixel-read paths. The multi-view and capture timings still need to be measured. |
| Sprite hook | A custom `Shader` on a `Mesh` can express the contour effect. Both backend programs and matched input/sampling fixtures still need to be implemented. |
| Fixed-rate stepping, camera fitting and DOM labels | The gate compares against the pilot's implementations. |

## 0.7.0 feature workloads

```sh
node bench/render2d/features.ts --case chunks --backend webgpu
node bench/render2d/features.ts --case shapes-debug --backend webgl2
node bench/render2d/features.ts --case shapes-flow --backend webgpu
node bench/render2d/features.ts --case blend-alpha10000 --backend webgpu
node bench/render2d/features.ts --case blend-mixed10000 --backend webgpu
node bench/render2d/features.ts --case bloom448 --backend webgpu
node bench/render2d/features.ts --case bloom896 --backend webgl2
```

The feature runner measures 72 capped frames per fresh launch after 24 warm-up frames. It runs nine paired repetitions by default, waits for quiet machine telemetry, validates fixture-scoped A/A margins and reports first-draw and p99 CPU and frame timings. Pin the engine with `--ref <commit>`. Use `--reps 1 --diagnostic` for parity and instrumentation checks. The output includes partial samples if a strict launch stops.

- `chunks` changes the top half of an 896 × 504 RG8 surface. It compares coalesced tile uploads with a full upload in the same format and dirty-rectangle Canvas2D recolouring. All three lanes check every output pixel against a CPU reference. Native lanes validate exact uploaded bytes on each draw after texture initialization. A separate 72-frame profiling window measures cell writes, dirty marking, flush and upload submission, and rendering. The Canvas2D window measures recolouring and `putImageData`. `chunks-patch` moves a 40 × 32 patch across the same board and reports native tile bytes, full-upload bytes and CPU costs without a gate verdict.
- `shapes-debug` draws 2,000 packed debug segments through a shape batch, the 0.6.0 retained line pool, PixiJS Graphics and a Canvas2D path. The workload checks every output pixel. `shapes-flow` draws an arrow at each air cell in a 448 × 252 view. It checks the entire interior and both guaranteed empty margins on every row because arrow edges rasterize differently. The flow lane uses `pushArrows` over a reusable coordinate buffer. The Node allocation probe samples the warmed rebuild, including objects collected mid-run, and checks its sensitivity with a deliberate allocation control.
- The alpha sprite cases at 1,000 and 10,000 sprites animate regions of a shared four-tile atlas. They compare with the 0.6.0 atlas path and report both image and draw-count parity. The mixed sprite cases compare alpha, add and multiply layers with three alpha layers at the same item count and verify representative atlas colours against the corresponding linear blend equation. These four cases report no regression per CPU metric when the native median stays within the validated margin. CPU p99 is measured around draw work separately from display frame intervals.
- The bloom cases use the same emission ramp and board at 448 × 252 and 896 × 504. PixiJS 8.22.0 uses `AdvancedBloomFilter` from pixi-filters 6.1.5. Its scale is calibrated to match the native increase in mean display luma in the unlit band around the board, within 0.5 channel units or 5% of the gain. The runner reports GPU busy time on WebGPU and elapsed GPU time on WebGL 2, with separate 24-sample windows for bloom enabled and disabled. Reports preserve the raw samples, WebGPU pass labels and the observed difference between median GPU costs. The comparison uses the full enabled draw so it includes the bloom path's scene rendering overhead. It checks the extra native target bytes against the PixiJS filter's recorded pooled color allocations. The first PixiJS frame is calibrated before timing, so interpret its first-use figure in that context.

The feature runner (`bench/render2d/features.ts`) labels its independent-control reports `aaProtocol: "independent-cd"`. It uses A/B for calibration and C/D for validation and nine-group replay. A strict Mac launch requires idle GPU telemetry in addition to the CPU, thermal and power checks. Resume accepts only saved launches that satisfy the same protocol and checks. Earlier Linux reports with three controls used A/B and A/C, and retain their original supplementary results.

## Physics pose sync

```sh
node bench/render2d/pose-sync.ts --reps 9 --frames 300
node bench/render2d/pose-sync.ts --check
```

The script steps 5,000 `zorzajs/physics2d` bodies and syncs them to 5,000 sprites with the per-sprite loop the 2D guide used to recommend (`world.writePose`, then `scene.setSpritePose` with Y and the angle negated by hand) and with the two bulk calls (`world.writePoses`, then `scene.setSpritePosesYUp`). It runs in Node, since neither path touches the GPU. The variants alternate their order between repetitions, each repetition checks that both wrote identical quad bits, and the report gives the median milliseconds per synced frame and their ratio. `--check` runs three frames of each and checks parity only. Use `--bodies` to change the count.

## Archive and review feature decisions

The standalone evaluator reads existing feature JSON files. It does not launch Chrome or modify the qualification queue. Use the queue output directory or list explicit artifacts. Passing the full candidate commit ID checks that all supplied timing rows measure the intended candidate.

```sh
node bench/render2d/decide-features.ts \
  --queue bench/.runs/m5-070/qualification \
  --revision "$(git rev-parse HEAD)" --out /tmp/070-2d-decisions.json
node bench/render2d/decide-features.ts test/bench/fixtures/render2d-data448-h3.json
```

The report enumerates all 28 cases and backends. It records the input SHA-256, selected comparator, timing samples, recomputed A/A results, and the per-requirement decision. `timingStatus` summarizes the specified timing comparisons. The row `status` also includes the applicable timing constraints and evidence still needed for a release decision. A captured timing win never resolves a separate allocation or acceptance check.

The evaluator uses the nine-pair sign gate and validated independent A/A margin for wins. For no regression it checks the paired median against the existing reciprocal margin. Linux and diagnostic evidence stays supplementary. Older captures without independent C/D produce incomplete decisions even if their historical summary reports a win. Overall capture-run p99 remains available for review because it does not isolate the frames surrounding capture. Packaged integration, zero allocations and feature-off parity retain their separate evidence. A valid JSON report can include held or failed rows. The command's exit status describes evaluation and input validity.
