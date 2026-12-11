# 0.7.0 stock renderer parity against v0.6.0

The comparison pins the baseline to `v0.6.0` (`ec9611e1ec3318190520be7695f78928c723dbff`). The 0.7.0 plan asks for the stock WebGPU comparison with that tag and for matched settings between candidate backends. R2 schedules 17 frame workloads at two sizes and two cold workloads at those sizes. That gives 38 tag/candidate image cells at the final sizes, plus the separate bundle case. The stock 2D queue has five workloads on each backend and revision, giving ten image pairs. [Release requirements](../../docs/development/plan-0.7.0.md#release-checks) · [Qualification matrix](../qualification-070.md)

## Existing evidence

| Evidence | Actual coverage |
| --- | --- |
| M1 Mac baseline | All five stock 2D cases ran on both backends on the tag and matched Canvas2D and PixiJS. The separate seven-draw 2D example also matched across the tagged backends. The strict 3D preflights stopped before timing. [Baseline](070-baseline.md) |
| 0.6.0 historical baseline | The archived h3 matrix covers 0.5.2 → 0.6.0, including three-frame images, shadow masks and viewer controls. The 0.6.0 M5 parity matrix compares WebGL 2 and WebGPU at that release. [h3 report](060-m1-baseline-h3.md) · [M5 report](060-gl-parity-m5.md) |
| Stock materials | Six Khronos fixtures per backend matched the tag's RGB hashes on the M5 at `bbcd9c9` and `93ee731`. These fixtures cover alpha, transmission, attenuation and material volume without a scene density volume. [Coverage](070-m11-volumes.md) |
| Stock parts of opt-in feature fixtures | h3 observed exact images for eight ordinary sprites and one 3D pillar on both backends at `6f6cdac`. These runs measured sampled JS allocation. The M3 disabled path separately matched the tag's stock image. [Allocation controls](070-browser-allocations.md#stock-controls-and-timer-disabled-follow-up) · [Shape controls](070-m3-shapes.md) |
| Stock controls in the installed room | Six room states per backend at `5351772` matched the tag in image hashes, draw calls, pipeline counts and warmed byte snapshots. The fixture establishes these counts for its room workload. [Installed room report](../gi/README.md) |

## Reproduce the functional comparison

Use a separate candidate checkout, a clean tag checkout and the standard browser setup for the host. On h3 run browser invocations under `flock --close ~/zorza-bench/bench.lock`. The two trees share the candidate harness and scene inputs. The steps below capture representative 3D paths at 960 × 540 and all stock 2D cases on both backends.

```sh
baseline=/absolute/path/to/clean-v0.6.0
node tools/bench.ts --suite render --zorza-tree "zorza-060=$baseline" \
  --scenes static10k,instances100k,lights500,materials,blend,ambient \
  --engines zorza,zorza-060 --capped-only --quick --reps 1 --no-heap \
  --census --res 960x540 --out m1-r2

# Select Chrome flags appropriate for each backend before its two launches.
# Linux with ANGLE uses Vulkan for WebGPU and GL for WebGL 2.
for backend in webgpu webgl2; do
  node bench/render2d/run.ts --engine-root "$baseline" --no-pixi --reps 1 \
    --backends "$backend" --out "/tmp/m1-r2-tag-$backend.json"
  node bench/render2d/run.ts --engine-root "$PWD" --no-pixi --reps 1 \
    --backends "$backend" --out "/tmp/m1-r2-candidate-$backend.json"
done

node tools/bench/stock-parity-070.ts \
  --render bench/.runs/m1-r2/render/raw/runs.json \
  --tag-2d /tmp/m1-r2-tag-webgpu.json --tag-2d /tmp/m1-r2-tag-webgl2.json \
  --candidate-2d /tmp/m1-r2-candidate-webgpu.json --candidate-2d /tmp/m1-r2-candidate-webgl2.json \
  > /tmp/m1-r2-stock-parity.json
```

The [comparison reader](../../tools/bench/stock-parity-070.ts) accepts repeated `--render` inputs from the R2 queue and resolves each saved PNG relative to the checkout or `--root`. It pairs launches within a source at the same backend, frame, dimensions, repetition and mode. It hashes decoded RGB and reports nonzero differences with the existing 6.17 covered RGB mean and 18.46 local limits. Late compiles and GPU errors are recorded with the workload. Missing images, pipeline counts and census values remain visible. R2 only saves a subset of repetition screenshots, so use the missing image list for matrix coverage and the individual rows for launch coverage. For 2D, it verifies repeated stock Zorza hashes and compares draw counts, upload bytes and target bytes. The 2D runner exposes late compiles but has no total pipeline count or pass census.

For timing, use the [M5 qualification queue](../qualification-070.md) and its calibrated controls. The 960 × 540 launch diagnostic uses one repetition and does not add coverage at the two final sizes.
