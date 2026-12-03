# Benchmark results 2026-12-03T19-15-03

## Performance gate · dev · PASS

| Scene | Size | Engine | Metric | Pairs | Margin | Median ratio | Verdict |
|---|---|---|---|---:|---:|---:|---|
| bundle | – | three-webgpu | Minified bundle | 1 | 5.00% | 2.788 | win |
| bundle | – | three-webgpu | Bundle gzip | 1 | 5.00% | 2.203 | win |
| bundle | – | three-webgpu | Bundle brotli | 1 | 5.00% | 2.130 | win |
| bundle | – | three-webgl | Minified bundle | 1 | 5.00% | 2.016 | win |
| bundle | – | three-webgl | Bundle gzip | 1 | 5.00% | 1.500 | win |
| bundle | – | three-webgl | Bundle brotli | 1 | 5.00% | 1.463 | win |
| bundle | – | babylon-webgpu | Minified bundle | 1 | 5.00% | 19.072 | win |
| bundle | – | babylon-webgpu | Bundle gzip | 1 | 5.00% | 11.815 | win |
| bundle | – | babylon-webgpu | Bundle brotli | 1 | 5.00% | 10.323 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Minified bundle | 1 | 5.00% | 19.072 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Bundle gzip | 1 | 5.00% | 11.815 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Bundle brotli | 1 | 5.00% | 10.323 | win |
| bundle | – | babylon-webgl | Minified bundle | 1 | 5.00% | 19.072 | win |
| bundle | – | babylon-webgl | Bundle gzip | 1 | 5.00% | 11.815 | win |
| bundle | – | babylon-webgl | Bundle brotli | 1 | 5.00% | 10.323 | win |
| bundle | – | playcanvas-webgpu | Minified bundle | 1 | 5.00% | 6.232 | win |
| bundle | – | playcanvas-webgpu | Bundle gzip | 1 | 5.00% | 4.496 | win |
| bundle | – | playcanvas-webgpu | Bundle brotli | 1 | 5.00% | 4.197 | win |
| bundle | – | playcanvas-webgl | Minified bundle | 1 | 5.00% | 6.232 | win |
| bundle | – | playcanvas-webgl | Bundle gzip | 1 | 5.00% | 4.496 | win |
| bundle | – | playcanvas-webgl | Bundle brotli | 1 | 5.00% | 4.196 | win |

The bundle sizes come from the build with engine tree hash 97add9d25971828d (src/ and shaders/).

Versions: three 0.187.0, @babylonjs/core 9.38.0, @babylonjs/loaders 9.38.0, playcanvas 2.24.3, esbuild 0.28.2.

## Bundle sizes

Render adapter and its imports, bundled as minified ES2022 ESM. Sizes are in bytes.

| Engine | Minified | gzip -9 | Brotli 11 |
|---|---:|---:|---:|
| zorza | 463476 | 168235 | 140361 |
| three-webgpu | 1292177 | 370655 | 298972 |
| three-webgl | 934514 | 252276 | 205415 |
| babylon-webgpu | 8839310 | 1987742 | 1448908 |
| babylon-webgpu:snapshot=fast | 8839310 | 1987742 | 1448908 |
| babylon-webgl | 8839310 | 1987744 | 1448891 |
| playcanvas-webgpu | 2888364 | 756384 | 589058 |
| playcanvas-webgl | 2888364 | 756386 | 589022 |
