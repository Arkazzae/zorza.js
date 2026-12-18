# Cluster LOD and interior lighting

Run `node tools/build.ts`, then `node tools/gpu-pass.ts --only cluster-gi-check,water-check,gi-worker-check,confluence-check --frames 300`. Use Chrome with a real adapter. The page records each comparison in `__zorza.stats.checks`.

## What the camera sees

The first pair of reliefs uses one static placement and one movable instance. The control builds the original mesh independently. Zero error must keep every channel and triangle. The streamed version opens the root, replaces it with the complete hierarchy and zooms in. It compares ordinary, stretched and mirrored placements against fresh scenes. With depth culling enabled, closing the door must reduce the triangle count and leave the visible image intact. Opening it restores the relief immediately.

The baked wall receives light from a green spot reflected off a second wall. Only the producer sees the spot. Moving a black blocker into place, pointing the spot away and turning it off each remove that light. The next check pans the camera in a fixed directional shadow volume and moves the shutter independently.

The remaining controls cover tile shading, colour bleeding, submerged caustics, a local reflection and a marker visible only in the planar reflection. The separate water test crosses the waterline in both quality tiers.

## Measure the room

Run the following command separately for `webgpu` and `webgl2` at `1920x1080` and `2560x1664`.

```sh
node tools/shot.ts --root dist --page examples/cluster-gi-check/index.html --size 1920x1080 --frames 2 --timeout 100 --url-params 'backend=webgpu&profile=1'
```

`stats.results.combined` is the reference. Each control except `water` names the feature turned off. The water case uses the dry `contacts` control as its reference. Both views have contact shading disabled. Each case uses a fresh engine with the same camera and fixed time step. Collect 24 frames after eight warm-up frames and wait another eight frames for query results. WebGPU uses timestamp queries. WebGL 2 uses elapsed queries with disjoint detection. Missing timings stay null.

The comparison reports the number of pixels with any RGB channel differing by more than one byte, the largest channel change and the RMS difference in bytes. These differences measure the effect on this view. Independent geometric, radiometric and visibility checks run without `profile`.

## Measure a streaming retry

Run the following command separately on each backend and at both room resolutions. Use the same build as the room profile.

```sh
node tools/shot.ts --root dist --page examples/cluster-gi-check/index.html --size 1920x1080 --frames 2 --timeout 40 --url-params 'backend=webgpu&stream=1'
```

The page starts with the resident root. A reader serves one in-memory page per animation frame. The first request fails on the second page. The retry holds that page for two extra frames. One static and one moving placement must draw a complete cut on every frame. The test checks triangle counts without reading the framebuffer during timing. The normal image checks compare publication with fresh placements.

Read `stats.checks` for the maximum time in milliseconds between consecutive animation callbacks (`peakInterval`), the maximum CPU time reported by the renderer (`peakCpu`), peak stream bytes including pending pages, frames waiting for the requested detail and bytes uploaded by the edit. The interval includes browser scheduling, page delivery, checking and scene edits. It cannot isolate GPU upload duration. The transfer uses the default 128 KiB page size and a budget of exactly the root plus the full level.
