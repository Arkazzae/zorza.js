# Benchmark results 2026-12-03T19-59-06

## Performance gate · dev · PASS

| Scene | Size | Engine | Metric | Pairs | Margin | Median ratio | Verdict |
|---|---|---|---|---:|---:|---:|---|
| bundle | – | three-webgpu | Minified bundle | 1 | 5.00% | 2.749 | win |
| bundle | – | three-webgpu | Bundle gzip | 1 | 5.00% | 2.178 | win |
| bundle | – | three-webgpu | Bundle brotli | 1 | 5.00% | 2.105 | win |
| bundle | – | three-webgl | Minified bundle | 1 | 5.00% | 1.971 | win |
| bundle | – | three-webgl | Bundle gzip | 1 | 5.00% | 1.466 | win |
| bundle | – | three-webgl | Bundle brotli | 1 | 5.00% | 1.430 | win |
| bundle | – | babylon-webgpu | Minified bundle | 1 | 5.00% | 18.635 | win |
| bundle | – | babylon-webgpu | Bundle gzip | 1 | 5.00% | 11.550 | win |
| bundle | – | babylon-webgpu | Bundle brotli | 1 | 5.00% | 10.090 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Minified bundle | 1 | 5.00% | 18.635 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Bundle gzip | 1 | 5.00% | 11.550 | win |
| bundle | – | babylon-webgpu:snapshot=fast | Bundle brotli | 1 | 5.00% | 10.090 | win |
| bundle | – | babylon-webgl | Minified bundle | 1 | 5.00% | 18.635 | win |
| bundle | – | babylon-webgl | Bundle gzip | 1 | 5.00% | 11.550 | win |
| bundle | – | babylon-webgl | Bundle brotli | 1 | 5.00% | 10.090 | win |
| bundle | – | playcanvas-webgpu | Minified bundle | 1 | 5.00% | 6.109 | win |
| bundle | – | playcanvas-webgpu | Bundle gzip | 1 | 5.00% | 4.413 | win |
| bundle | – | playcanvas-webgpu | Bundle brotli | 1 | 5.00% | 4.116 | win |
| bundle | – | playcanvas-webgl | Minified bundle | 1 | 5.00% | 6.109 | win |
| bundle | – | playcanvas-webgl | Bundle gzip | 1 | 5.00% | 4.413 | win |
| bundle | – | playcanvas-webgl | Bundle brotli | 1 | 5.00% | 4.118 | win |

The bundle sizes come from the build with engine tree hash 6158c0351af6f2ae (src/ and shaders/).

Versions: three 0.187.0, @babylonjs/core 9.38.0, @babylonjs/loaders 9.38.0, playcanvas 2.24.3, esbuild 0.28.2.

## Bundle sizes

Render adapter and its imports, bundled as minified ES2022 ESM. Sizes are in bytes.

| Engine | Minified | gzip -9 | Brotli 11 |
|---|---:|---:|---:|
| zorza | 475152 | 172613 | 144125 |
| three-webgpu | 1306251 | 376025 | 303399 |
| three-webgl | 936412 | 252978 | 206054 |
| babylon-webgpu | 8854518 | 1993608 | 1454239 |
| babylon-webgpu:snapshot=fast | 8854518 | 1993608 | 1454239 |
| babylon-webgl | 8854518 | 1993610 | 1454184 |
| playcanvas-webgpu | 2902545 | 761767 | 593188 |
| playcanvas-webgl | 2902545 | 761769 | 593495 |
