# Stock WebGPU after direct shader initialization moved

This diagnostic compares `f34a724a0de0aa9bd6ab9ef662669f5736cef841` with `v0.6.0` at `ec9611e1ec3318190520be7695f78928c723dbff`. It covers four 960 × 540 cells at frame 180. The launches used Chrome 158.0.8127.107 on h3 with a Ryzen 9 9900X, Radeon AI Pro R9700 (RADV GFX1201) and Linux 6.8.0-142-generic. The earlier six h3 cells used `69152428` with direct output disabled and fall before this change. [Earlier h3 evidence](070-stock-parity.md#h3-diagnostic)

Commit `c7d7074ff2d003a034b953f3c76751c5e0b4147d` moved the direct WGSL composition to a module imported during eligible scene creation. The scene first checks renderer settings, then checks every material variant before preparing direct pipelines alongside the ordinary ones. The commit also keys GI module variants by applied shader text. This diagnostic uses stock scenes with GI disabled. Four cells stress different routes.

| Cell | Settings under test |
| --- | --- |
| `instances100k:direct=1` | Instanced solids with direct canvas output requested |
| `blend:direct=1` | Alpha-masked solids and blended cards with direct output requested. Blended variants require the ordinary HDR path. |
| `materials` | Ordinary forward rendering with varied materials and texture maps |
| `ambient` | Ordinary forward rendering with HDR environment illumination |

Both revisions use the candidate benchmark harness and the same scene inputs. The temporary startup probe counts WebGPU pipeline and shader-module creation calls immediately after engine initialization, after scene build and after frame 0. The census page repeats that instrumentation through frame 180. Calls include device setup outside the engine pipeline cache, so the engine pipeline totals are reported separately. The standard runner records engine stats after frame 0, gathers warmed engine stats after its capped windows, and reads the resource census at frame 180 in a separate page. The census estimates GPU resource storage from descriptors. [Census source](../harness/census.ts)

## Results

All eight launches passed. Each candidate image matched all 518,400 decoded RGB pixels of its tag pair. Both revisions recorded zero GPU errors and late compiles in every cell. Engine memory counters and the separate frame-180 census matched within every pair. The candidate-minus-tag delta was 0 bytes for both buffers and textures.

| Cell | Observed route | Render passes at 180 | Draw calls encoded at 180 | Warmed engine draws | Frame-180 buffer + texture bytes |
| --- | --- | ---: | ---: | ---: | ---: |
| `instances100k:direct=1` | Direct canvas | 1 | 5 | 5 | 31,995,547 |
| `blend:direct=1` | HDR and output pass | 2 | 33 | 32 | 19,970,627 |
| `materials` | HDR and output pass | 2 | 4,147 | 3,871 | 1,451,211,263 |
| `ambient` | HDR and output pass | 2 | 479 | 301 | 57,102,539 |

The encoded draw column sums direct API draws and draws in executed bundles, including the output pass. The warmed engine column comes from the main launch at frame 630 and uses the engine's draw counter. Those counters describe different observations. The frame-180 census recorded zero compute passes in every cell.

| Cell | WebGPU pipeline / shader-module creation calls after engine init | After scene build | After frame 0 | At frame 180 | Engine-tracked pipelines after frame 0 / warmed |
| --- | ---: | ---: | ---: | ---: | ---: |
| `instances100k:direct=1` | 32 / 11 | 36 / 13 | 36 / 13 | 36 / 13 | 35 / 35 |
| `blend:direct=1` | 32 / 11 | 34 / 12 | 34 / 12 | 34 / 12 | 33 / 33 |
| `materials` | 32 / 11 | 34 / 13 | 34 / 13 | 34 / 13 | 33 / 33 |
| `ambient` | 32 / 11 | 40 / 14 | 40 / 14 | 40 / 14 | 35 / 35 |

The creation counts matched at each boundary and stopped increasing when scene build finished. The ambient fixture starts its HDR environment bake during scene build. The mixed alpha fixture kept the HDR and output passes even though the direct setting was enabled. These four WebGPU cells are a functional diagnostic at 960 × 540. The final-size R2 image and census matrix, and the M5 timing comparison, remain separate release checks.

## Reproduction

In a checkout of the candidate revision, apply the linked probe from this report. Use a separate `v0.6.0` checkout at the path held in `baseline`. On h3 the browser uses the Vulkan hardware adapter through the Xvfb wrapper. Set `TMPDIR` and the XDG cache and configuration paths to private directories on `/srv/storage`.

```bash
export CHROME=tools/chrome-xvfb.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
for scene in instances100k:direct=1 blend:direct=1 materials ambient; do
  out="post-direct-${scene%%:*}"
  flock --close ~/zorza-bench/bench.lock node tools/bench.ts \
    --suite render --zorza-tree "zorza-060=$baseline" --scenes "$scene" --engines zorza,zorza-060 \
    --capped-only --quick --reps 1 --no-heap --census --res 960x540 --out "$out"
  node bench/quality/stock-parity-070.ts --render "bench/.runs/$out/render/raw/runs.json"
done
```

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-stock-parity-post-direct/`.
