# Benchmark results 2026-12-03T19-15-03

## Performance gate · calibrate · PASS

The second A/A row tied in 3 of 3 cells (100.0%).

| Scene | Size | Engine | Metric | Pairs | Margin | Median ratio | Verdict |
|---|---|---|---|---:|---:|---:|---|
| bundle | – | zorza-aa2 | Minified bundle | 1 | 5.00% | 1.000 | tie |
| bundle | – | zorza-aa2 | Bundle gzip | 1 | 5.00% | 1.000 | tie |
| bundle | – | zorza-aa2 | Bundle brotli | 1 | 5.00% | 1.000 | tie |

The bundle sizes come from the build with engine tree hash 97add9d25971828d (src/ and shaders/).

Versions: three 0.187.0, @babylonjs/core 9.38.0, @babylonjs/loaders 9.38.0, playcanvas 2.24.3, esbuild 0.28.2.

## Bundle sizes

Render adapter and its imports, bundled as minified ES2022 ESM. Sizes are in bytes.

| Engine | Minified | gzip -9 | Brotli 11 |
|---|---:|---:|---:|
| zorza | 463476 | 168235 | 140361 |
| zorza-aa1 | 463476 | 168235 | 140361 |
| zorza-aa2 | 463476 | 168235 | 140361 |
