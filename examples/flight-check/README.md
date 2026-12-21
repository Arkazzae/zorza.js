# Camera histories and quality switching

## Native temporal views in 0.7.2

Run with `?native=1&backend=webgpu&width=1920` or `?native=1&backend=webgl2&width=3840`. Both backends accept either width. The [native comparison](history.ts) tests one renderer, two camera histories, a scene-linear portal and 100%, 75% and 50% source raster scales. The [perspective probe](isolation.ts) compares RGBA pixels with a camera alone and after a moving second view. The [horizon probe](horizon.ts) checks that a still temporal view keeps its history on a ground running to the horizon. See [measurement details and limits](../../docs/development/temporal-0.7.2.md). Peak target accounting at 3840 × 1608 can exceed 1 GB.

## Original 0.7.1 comparisons

These experiments use generated geometry, an image decoded from a local canvas and public Zorza APIs. They do not change the renderer. Run them explicitly on a device with enough memory. The largest case accounts for almost 1 GB of render targets before browser surfaces and driver allocations.

```sh
node tools/build.ts
mkdir -p .shots
for backend in webgpu webgl2; do
  for setting in width=1920 width=3840 quality=1; do
    node tools/shot.ts --page examples/flight-check/index.html --frames 3 \
      --url-params "$setting&backend=$backend" --out ".shots/flight-$setting-$backend.png" \
      > ".shots/flight-$setting-$backend.json"
  done
done
```

The page completes all the comparisons before it reports ready. `--frames 3` just lets the harness collect the result. The two widths use 1920 × 804 and 3840 × 1608 physical pixels regardless of browser window size. The inputs are synthetic. They do not estimate the cost of a full scene.

**Run environment.** Chrome 158.0.8127.36 on Apple Metal 3 at DPR 1, 12 December 2026. The working tree was based on `c3d5b112` for quality and `72c32253` for camera histories, both with pending rendering changes. SHA-256 of `cat examples/flight-check/*.ts` in alphabetical order was `9b4094b9977120ed4b11399f2819be04d04c23676cfaafd620f8164e4a1d0a71`. Both sizes passed 9 checks each on each backend. Quality switching passed 19 on each. There were no reported GPU errors or late compiles. The timings are single-run diagnostics. They do not meet the paired release performance gates.

## Independent camera histories

[History experiment](history.ts) renders the same 24 instants three ways at medium quality, full render scale, four MSAA samples and linear tone mapping.

- **Portal** uses a single scene with `frameViews`. The destination renders into a full-size texture. A second camera sees a full-frame panel that samples it, with a green foreground object over it.
- **Split** renders the same two layers with two engines and composites the opaque destination canvas and transparent foreground canvas in display space. This isolates the cost of separating the two renderers.
- **Temporal** enables the stock single-camera TAA independently on those two engines. Each gets its own jitter, camera and instance motion, depth and history. All three methods copy their output to the same 2D inspection canvas.

Each renderer first draws once to acquire readable depth. A red bar then moves behind the green one. The test scans a horizontal line through both bars, omitting a two-pixel boundary for raster coverage. The maximum red or green trail over exposed blue was **zero** in all runs. After a cut, the destination's centre row matched the fresh shot byte for byte. Its temporal history went from 20 to 0 while the foreground continued to 22. The stationary rail row was less stable under TAA. Mean absolute change was 2.89 / 3.53 red steps at the two widths on WebGPU and 2.31 / 2.60 on WebGL 2, compared with zero for the unjittered controls.

| Backend and width | Portal / split / temporal target MB | Portal / split / temporal wall ms | Portal GPU ms | Split GPU ms, back / front | Temporal GPU ms, back / front |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU 1920 | 117.3 / 142.0 / 216.1 | 2.70 / 4.30 / 5.95 | — | 1.11 / 1.44 | 3.15 / 3.28 |
| WebGPU 3840 | 469.3 / 568.1 / 864.5 | 6.60 / 7.95 / 10.90 | — | 4.19 / 3.47 | 7.64 / 7.47 |
| WebGL 2 1920 | 185.2 / 172.9 / 247.2 | 7.10 / 6.20 / 7.95 | 4.32 | 4.02 / 4.46 | 3.34 / 5.29 |
| WebGL 2 3840 | 741.0 / 691.6 / 988.2 | 8.90 / 12.70 / 15.10 | 6.17 | 8.01 / 8.07 | 6.27 / 11.64 |

MB are decimal `stats.targetBytes`. The JSON also includes buffers and asset textures in `resident`, important because the two backends account for view textures differently. Browser compositing surfaces and the 2D inspection canvas are excluded. Wall times are medians over frames 2–23 including canvas composition and two row readbacks. GPU times are medians of available samples tagged above frame 3. WebGPU uses the engine's frame-tagged timestamps. The page does not read the per-view spans of `list.gpu(i)`, so it reports the WebGPU portal GPU time as unknown. WebGL 2 uses `EXT_disjoint_timer_query_webgl2` around the draw. Independent layer timers can overlap and exclude the 2D composite. Do not add them to estimate frame duration.

**Decision.** Retain the single-scene portal. The independent solves made a camera-specific cut possible without resetting the other view. The extra history storage and unstable thin details weigh against adopting this prototype. Two devices cannot share the same renderer's GPU assets, and display-space layering does not preserve HDR through a three-dimensional portal. The 0.7.2 experiment above carries the history and resolve into the native renderer.

## Quality changes

[Quality experiment](quality.ts) runs Ultra (1920 × 804) → High (1280 × 536) → Performance (960 × 402) → 4K (3840 × 1608) → Ultra. The first cycle advances an external playhead by 1/24 s per switch. The second stays paused. Performance uses the medium tier. Ultra and 4K share the same immutable tier.

- **Clone** prepares a second renderer on a cloned canvas, decodes the texture for every scene load and retires the previous renderer before drawing the replacement.
- **Staged** shares one decoded bitmap, prepares the replacement offscreen, verifies its first frame and then retires the previous renderer. The same-tier return from 4K uses `engine.resize`, preserving the device and scene. For the other changes the previous and candidate render targets are resident together during validation.

The fixture uses a real diffuse grid, a parallax surface hook, a screen overlay, camera pose and focus settings. The application owns the playhead, pause and audio controls. Its gain, playhead and the cluster LOD selection flag appear in the overlay. This tests state retention without opening an audio device or running a terrain selector. The scene and overlay probes must match when repeated. Cancellation after upload must leave the preceding scene usable. Retained bytes after both returns to Ultra must match initial residency exactly.

| Backend | Clone / staged peak tracked MB | Median first verified frame ms, clone / staged | 4K → Ultra during playback, clone / resize ms | Paused, clone / resize ms |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 224.4 / 238.3 | 55.20 / 49.60 | 57.2 / 6.3 | 53.0 / 7.9 |
| WebGL 2 | 347.5 / 369.1 | 32.25 / 29.70 | 33.3 / 8.1 | 33.1 / 7.3 |

The peak sums each live engine's targets, buffers and textures after preparation and after the first verified frame. Transient driver allocations and the decoded bitmap are excluded. Timings include a small synchronous readback. The report separates renderer preparation from scene preparation, including decode. The cached bitmap is decoded before the staged run. Clone retired the previous renderer before its first draw, so its reported first-frame time includes that teardown.

Each backend returned to zero tracked bytes after every one of 18 engine destructions. All 18 WebGPU device losses reported destruction with the canvas unconfigured. All 18 WebGL 2 canvas loss listeners had been removed. The discarded WebGL contexts were explicitly relinquished. The clone run used 10 image decodes including setup and cancellation. The staged run used one.

**Decision.** Use resize for same-tier changes. For a tier switch, keeping the previous renderer until the candidate shades a valid frame makes rollback practical if simultaneous residency fits. Otherwise keep a still image and prepare the new tier with a lower memory budget. Verify playback continuity, the full asset set and application UI separately before integrating.
