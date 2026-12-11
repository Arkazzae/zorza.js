# Corridor smoke GPU timing on h3

One diagnostic group per light count used the same medium-tier 1920 × 1080 fixture and corrected light placement as the [parity probe](README.md). The runner used clean revision `1a9d7635439b69676a755ba146d3dd7d9ecc887b`, with the engine, shaders and workload inputs identical to `559cfe3e`. Chrome 158.0.8127.107 used AMD RDNA 4 hardware through Vulkan. Each launch reports the median of 24 full-frame GPU busy samples. The four native controls each use clustered lighting. Their spread and sample variance describe the variation between these four launch medians.

Each case acquired and released the shared GPU lock independently. Run the existing harness on h3 with its hardware Chrome configuration and scratch environment on `/srv/storage`.

```sh
for count in 4 16 64; do
  flock --close "$HOME/zorza-bench/bench.lock" node bench/volume/run.ts \
    --case "lights$count" --backend webgpu --tier medium --diagnostic --reps 1 \
    --out "$TMPDIR/lights$count.json"
done
```

| Lights | Clustered A / B / C / D, ms | Clustered median, ms | Flat, ms | Control spread, ms | Control sample variance, ms² | Clustered vs flat |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 4 | 0.28598 / 0.28508 / 0.28166 / 0.28464 | 0.28486 | 0.28816 | 0.00432 | 3.5032 × 10⁻⁶ | −1.15% |
| 16 | 0.30126 / 0.30424 / 0.30384 / 0.30540 | 0.30404 | 0.33238 | 0.00414 | 3.0513 × 10⁻⁶ | −8.53% |
| 64 | 0.35986 / 0.35472 / 0.35368 / 0.35464 | 0.35468 | 0.50336 | 0.00618 | 7.8225 × 10⁻⁶ | −29.54% |

At four lights the 0.00330 ms difference favoring clustered fits inside the 0.00432 ms control spread. The diagnostic shows no measurable GPU overhead there. At 16 and 64 lights the gaps of 0.02834 ms and 0.14868 ms exceed their control spreads. The final captured volume march corroborates the difference. Its durations were 0.15328 ms and 0.20520 ms for the median clustered controls, and 0.18304 ms and 0.35220 ms for flat at 16 and 64. These are single-frame pass durations accompanying the full-frame medians.

These three groups give no timing-based reason to change the light paths ahead of the M5 run. Each row has one flat launch, so flat-side variance is unknown. The diagnostic carries no release verdict. [Raw 4-light group](../../results/070-volume-diagnostics/lights4-h3-webgpu.json) · [Raw 16-light group](../../results/070-volume-diagnostics/lights16-h3-webgpu.json) · [Raw 64-light group](../../results/070-volume-diagnostics/lights64-h3-webgpu.json)
