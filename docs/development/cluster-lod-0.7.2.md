# Cluster LOD selection and detail paging in 0.7.2

The [ridge benchmark](../../bench/cluster-lod/README.md) has an opt-in `mode=paged` path. It reads a 13,060-byte metadata directory and independently addressed index pages. It keeps the original packed geometry resident, including the source indices. The extra pages can reduce submitted triangles. They do not reduce the initial cost of the base mesh.

### Reproduce

Run from the repository root with hardware Chrome.

```sh
node tools/build.ts --out .shots/cluster-lod-072-dist
node bench/cluster-lod/prepare.ts .shots/cluster-lod-072-dist
node_modules/.bin/tsc -p bench/cluster-lod
node --test test/cluster-lod/*.test.ts test/bench/cluster-lod-ridge.test.ts
node tools/shot.ts --root .shots/cluster-lod-072-dist --page bench/cluster-lod/index.html \
  --size 1280x720 --frames 3 --timeout 120 \
  --url-params 'backend=webgpu&mode=paged&verify=1&serial=1' \
  --out .shots/cluster-lod-072.png > .shots/cluster-lod-072.json
```

- WebGPU dispatches one invocation per placement and hierarchy node. It tests the projected error of the node and its ancestors. Each invocation writes one flag. The CPU reads the flags in traversal order and submits one index span per placement. The mapping waits for the GPU each frame. WebGL 2 uses the CPU selector, as does WebGPU with `select=cpu`.
- `verify=1` compares the ordered IDs and triangle counts against the CPU at every step. Three extra views cover an orthographic tie, an eye inside the root and a sphere crossing the near plane. The probes are reported separately. Float32 decisions may still differ at other thresholds.
- The default mode streams in the background. The frame uses the original draw while an entire cut is unavailable. Each placement keeps a separate GPU copy of its last complete cut so CPU eviction never invalidates a draw. `serial=1` waits for each batch to finish, making held frames and byte accounting reproducible. Waiting affects timing.
- The defaults in bytes are `cache=98304` for decoded CPU pages, `fetch=32768` for new requests per batch and `upload=131072` for replacement index data per frame. An in-flight batch protects the pages it needs. Each request checks length, SHA-256 and vertex bounds. A failed page stays quarantined until reload. Leaving the page aborts pending requests. Use `corruptPage=1`, `cache=8` or `upload=8` to exercise fallback.
- `stats.cache` counts payload bytes separately from render resources. HTTP headers, browser cache, temporary decoding and JS objects are outside that budget. Fixed extra index slots cost 110,592 bytes per ridge placement plus one CPU staging array of the same size. `selectorMs`, `streamingMs`, `readbackBytes` and `uploadBytes` are totals including 24 warm-up steps and excluding projection probes. `cpuFrameMs` is elapsed time, including waits and optional verification. Like `encodeMs` and `draws` it is averaged over measured frames. `renderGpuMs` covers sampled renderer work only and needs nonzero `gpuSamples`.

### One diagnostic replay

Chrome on Apple Metal, 1280 × 720, default nine-pixel error, 120 measured frames per flight. The four serial WebGPU runs matched all 1,152 CPU selections and all 24 projection comparisons. The middle two columns count placements rendered from replacement geometry and placements using the original while awaiting detail or over budget. The remaining placements selected the complete source directly.

| Serial flight | Replacement | Fallback | Fetched bytes | Peak CPU cache | Largest upload |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ridge | 23 | 49 | 451,644 | 98,232 | 97,488 |
| Ridge, `second=1` | 24 | 48 | 477,216 | 98,232 | 97,488 |
| `scene=three` | 35 | 198 | 691,812 | 98,304 | 116,244 |
| Three, `second=1` | 30 | 202 | 644,208 | 98,268 | 123,624 |

A background ridge run reached seven replacement draws and 65 fallbacks. Arrival order and latency matter. With `frame=29&serial=1`, each backend produced a PNG byte-identical to its own `mode=shared` control, with 12,438 terrain triangles and 74,628 detail bytes. The three failure controls on WebGPU matched `mode=original` at 18,432 triangles.

This experiment relies on private arena access, one static 16-bit mesh and a trusted preparation manifest. It has no production pack extension or renderer switch. Submission still requires a readback. The fallback frequency and extra storage preclude recommending it as a default. A broader silhouette comparison and repeated paired timings remain open.
