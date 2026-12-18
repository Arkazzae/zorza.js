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

The page starts with the resident root. A reader serves one in-memory page per animation frame. The first request fails on the second page. The retry holds that page for two extra frames. One static and one movable instance must draw the expected triangle count together. The test switches the expected count on the exact frame that publishes the edit. The timed run never reads the framebuffer.

Read `stats.checks` for the longest interval between animation callbacks (`peakInterval`) and maximum renderer submission time (`peakCpu`), both in milliseconds. The interval includes browser scheduling, page delivery, checking and scene edits. It cannot isolate GPU upload duration. The default page size is 128 KiB. The budget covers the resident root and full level. The edit reports geometry bytes, excluding the hierarchy and earlier failed reads.

The `fallback` counter samples the stream before rendering. It includes a baseline frame before the first request. The counter stops increasing when the full data reaches the CPU. The `rootDraws` counter also includes frames that still display the root while the scene prepares the edit.

Append `&images=1` for a separate image check. This mode lights the relief with normals from its height function and requires the coarse and detailed references to differ. It compares all RGBA bytes against a fresh scene for each level on every frame from the baseline through two frames after the edit resolves. It omits timing results.
