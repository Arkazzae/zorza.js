# Terrain delivery experiment

All four paths deliver the same [generated ridge](../../examples/terrain-check/ridge.ts) to one editable scene through `createWorldStreamer` and `createSceneStreamTarget`. The camera, diffuse probes, material, water and 1280 × 720 output stay fixed. A steep ridge with two UV charts meets a mossy bank and shallow water. There are 9,506 vertices and 18,432 terrain triangles.

| Source | Geometry | Colour | First payload | Second tier |
| --- | --- | --- | ---: | ---: |
| `raw` | Separate float32 position, normal, UV and tangent arrays plus uint32 triangle indices | Separate PNG | 1,213,200 B | 34,236 B |
| `height` | Signed 16-bit heights converted to the same mesh on the client | Separate PNG | 554,522 B | 34,236 B |
| `pack` | Stock `openPack` and `packLevel` after the complete file arrives | PNG in the pack | 747,584 B | 246,116 B |
| `stream` | Stock `openPackStream` and `packLevel` with section inflation during transfer | PNG in the same pack | 747,584 B | 246,116 B |

Numbers above count response bodies for geometry and texture only. All paths also read a manifest and one 5,872-byte diffuse probe grid. Raw geometry is 677,496 B, the 97 × 97 elevation grid is 18,818 B, and the 512 × 512 PNG is 535,704 B. Each pack carries geometry, including the 128 × 128 tier. Separate assets reuse the decoded geometry. A return to full detail reads zero more bytes in all four paths.

## Run locally

Use Node with the repository's development dependencies and Chrome with hardware acceleration. Run from the repository root. Preparation only writes generated assets and browser modules to the isolated output.

```sh
node tools/build.ts --out .shots/terrain-dist
node bench/terrain/prepare.ts .shots/terrain-dist
node_modules/.bin/tsc -p bench/terrain
node --test test/bench/terrain*.ts test/bench/cluster-lod-ridge.test.ts test/render/edit-statics.test.ts
for backend in webgpu webgl2; do
  for run in raw height pack stream stream-retry; do
    sourceName=$run
    extra=''
    if [ "$run" = stream-retry ]; then
      sourceName=stream
      extra='&exercise=1&hierarchy=1'
    fi
    out=".shots/terrain-$backend-$run"
    node tools/shot.ts --root .shots/terrain-dist --page bench/terrain/index.html \
      --url-params "backend=$backend&source=$sourceName$extra" --size 1280x720 \
      --frames 2 --timeout 60 --out "$out.png" > "$out.json" || exit 1
  done
done
node bench/terrain/report.ts .shots
```

The page records the full load and both swaps before the two final harness callbacks. The comparison checks the full, preview and restored image hashes across all delivery paths on each backend. It rejects missing swaps, unexpected errors, late compilation, a network reload on the return visit or an unsuccessful retry.

## Recorded run

One diagnostic pass on each backend in Chrome 158.0.8127.36, Apple Metal 3, loopback HTTP, with the streamed mesh row fix in `a2cd47dd`. Other work was running on the host. Startup and scheduling delays varied substantially. These observations cannot establish a performance ranking.

All times are milliseconds. Transfer lists geometry first and PNG second for separate inputs, or the whole file for a pack. The two separate requests run concurrently. Preparation is mesh construction for separate inputs, or pack opening, extraction and image verification for packed ones. For `stream` it overlaps transfer. PNG decoding includes a canvas copy. Ready measures the complete level load from the streamer's request through validation and decoding.

| Backend | Source | Transfer | Preparation | PNG decode | Ready | First GPU |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | Raw | 13.4 / 12.3 | 19.3 | 11.5 | 45.4 | 3.015 |
| WebGPU | Height | 28.9 / 56.8 | 22.8 | 20.2 | 78.2 | 0.721 |
| WebGPU | Pack | 18.3 | 8.1 | 10.7 | 38.5 | 3.015 |
| WebGPU | Stream | 10.6 | 14.1 | 11.1 | 25.7 | 2.949 |
| WebGL 2 | Raw | 26.5 / 24.8 | 27.6 | 22.2 | 78.1 | — |
| WebGL 2 | Height | 7.2 / 29.2 | 22.0 | 14.8 | 45.6 | — |
| WebGL 2 | Pack | 6.8 | 9.4 | 10.2 | 27.7 | — |
| WebGL 2 | Stream | 20.0 | 24.3 | 15.5 | 40.6 | — |

The first useful frame is the first draw with all terrain triangles. Its image must match the published full-detail checkpoint. First GPU uses only the delayed timestamp whose originating frame matches that draw. WebGL 2 offered no GPU timestamp here. Submission and synchronous canvas readback are measured from page setup after module evaluation. Readback includes the copy cost. Neither records physical display latency.

| Backend | Source | Streamer start to terrain | Page start to submission | Page start to readback | CPU around first frame |
| --- | --- | ---: | ---: | ---: | ---: |
| WebGPU | Raw | 78.9 | 464.9 | 477.0 | 1.0 |
| WebGPU | Height | 119.4 | 642.6 | 652.2 | 1.1 |
| WebGPU | Pack | 869.7 | 1,080.9 | 1,090.5 | 1.0 |
| WebGPU | Stream | 66.3 | 295.3 | 307.3 | 1.2 |
| WebGL 2 | Raw | 1,044.2 | 1,411.8 | 1,644.7 | 1.9 |
| WebGL 2 | Height | 95.6 | 277.8 | 292.2 | 1.5 |
| WebGL 2 | Pack | 730.1 | 976.5 | 1,158.2 | 1.3 |
| WebGL 2 | Stream | 720.5 | 996.0 | 1,183.0 | 1.5 |

## Residency and recovery

The stream target budgeted 338,736 B of geometry and 1,398,100 B of RGBA texture with mipmaps at full detail. The smaller tier used the same geometry plus 87,380 B of texture. All three publications together handed over 3,899,788 B. CPU cache hits still need a new GPU publication. The budget counts logical payloads and excludes driver traffic, staging buffers and material tables.

| Maximum sampled engine bytes | Buffers | Textures | Targets | Total |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 1,016,984 | 1,619,298 | 33,177,601 | 35,813,883 |
| WebGL 2 | 976,368 | 1,606,996 | 51,609,600 | 54,192,964 |

These peaks are sampled after frames. They exclude browser caches, JavaScript and temporary allocations between frames. The decoded level cache retains both images, 1,114,112 B before mipmaps. Separate assets retain one mesh. Two packed levels retain two mesh payloads. The diagnostic streaming path also holds a temporary copy of the wire bytes for SHA-256 verification.

All ten runs restored the same full-detail pixels after the 512 → 128 → 512 swap. Both recovery runs cancelled a fetch, rejected a deliberately corrupted PNG section, retried once, and validated the 63-node optional hierarchy after timing. Normal runs draw without downloading the hierarchy. The old WebGPU path lost all terrain triangles when the third publication reused a released arena row. The [static edit regression](../../test/render/edit-statics.test.ts) checks reused and appended rows in one publication. The [streaming test](../../test/bench/terrain-stream.test.ts) checks coverage on every transition frame.

## Provenance and limits

The generated `bench/terrain/manifest.json` in the output directory records the MIT generator revision and source digest, SHA-256 of each input, packed geometry identity and GI producer fingerprint. One metre per unit, +Y up, camera toward −Z, heights −0.335 to 7.995 m. Colour is sRGB RGBA8. UVs repeat with +U along +X and +V along +Z, row zero at V=0. The optional hierarchy uses the [cluster LOD pilot](../cluster-lod/README.md) index domain. The GI file uses the [existing standalone bake](../gi/bake.ts), 48 probes and 32 rays per probe.

This benchmark accepts one opaque static primitive with primary UVs, explicit tangents and 16-bit GPU indices. It fails on unsupported raw layouts, changed domains, truncation or bad indices. The tests exercise stale same-count geometry and GI, a missing optional hierarchy and backend filtering with a synthetic WebGPU-only bark entry. The terrain itself needs no bark texture. No additional asset format or loading policy is enabled in the engine.
