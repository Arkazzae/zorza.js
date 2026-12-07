# GPU testing

You can run browser pages on a real GPU straight from the terminal with `tools/shot.ts`, grab screenshots and JSON stats, and hook your own pages into the same harness.

## Browser setup (`tools/chrome.ts`)

| Env var | Purpose |
| --- | --- |
| `CHROME` | Path to Chrome binary or wrapper script |
| `CHROME_FLAGS` | Space-separated extra Chrome flags |
| `CHROME_HEADLESS` | Set `0` to start a windowed Chrome inside a headless compositor (such as gamescope) |

On macOS, plain headless Chrome (`--headless=new`) picks up the Metal GPU on its own, so you don't need any environment variables.

On Linux, plain headless Chrome falls back to SwiftShader (software rendering). Use the headless [gamescope](https://github.com/ValveSoftware/gamescope) wrapper instead, which needs `gamescope` installed and displays nothing on your desktop:

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html
```

The wrapper also honors `CHROME_BIN=/path/to/chrome` (default `google-chrome-stable`) and `GAMESCOPE_SIZE=WxH` (default `2560x1664`). Always check that `adapter.fallback === false` in the JSON output; `tools/bench.ts` refuses software adapters outright.

## Running `tools/shot.ts`

```sh
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html \
  --url-params "scene=materials&tier=high&shot=1" \
  --out .shots/materials.png
```

`tools/shot.ts` serves `dist/` through `tools/serve.ts --mode opaque` (the opaque-origin sandbox by default), waits for `__zorza.ready`, runs `--frames 300`, writes the screenshot, and prints a JSON report. Any uncaught exception, console error, GPU validation error, `__zorza.error`, or 5-second frame stall exits non-zero.

| JSON field | What it reports |
| --- | --- |
| `ok`, `error` | Pass/fail verdict and first failure reason |
| `adapter` | GPU vendor/description and `fallback` boolean |
| `stats` | Page's `__zorza.stats` (`cpuMean`, `gpuMsMean`, `drawCalls`, `lateCompiles`, `gpuErrors`) |
| `frameIntervalMs` | Display refresh intervals (catches dropped frames, not exclusive frame cost) |
| `heap.growthBytes` | JS heap plus ArrayBuffer growth between forced GCs (should stay near 0) |
| `requests.repeated` | Duplicate fetches caught in sandbox mode |

## Making your own page testable

Expose `globalThis.__zorza` and flip `ready = true` once assets have loaded and a few steady frames have rendered:

```ts
interface Harness { ready: boolean; error: string | null; frame: number; stats: object }
const harness: Harness = { ready: false, error: null, frame: 0, stats: {} };
(globalThis as unknown as { __zorza: Harness }).__zorza = harness;

const engine = await createEngine(canvas, {
  fixedDt: 1 / 60, // deterministic frame stepping for reproducible shots
  onError: (m) => { harness.error = m; console.error(m); },
});
harness.stats = engine.stats;

engine.start(scene, camera, update, () => {
  harness.frame = engine.clock.frame;
  if (engine.stats.lateCompiles > 0 && !harness.error) {
    harness.error = `${engine.stats.lateCompiles} late compiles`;
  }
  if (!harness.ready && engine.clock.frame >= 3) harness.ready = true;
});
```

## Example test pages (`examples/`)

| Page | Example `--url-params` | Covers |
| --- | --- | --- |
| `examples/2d/index.html` | `"fixture=1"` | Atlas orientation, layer order, alpha and line overlays. Use `surface=1` for repeated 448 × 252 RGBA8 uploads and `sprites=1000` or `sprites=10000` for the one-atlas batch. Add `backend=webgpu` or `backend=webgl2` to force a backend; the report's `backend` field names the one that started. |
| `examples/physics2d/index.html` | `"replay=1"` | Combined renderer and rigid-body playground. Reports the digest of 900 fixed ticks, two snapshot continuations, sensor entries and CCD hits. Use `bench=1` for the step timings from the stack, pile, sparse and overlapping-axis sensors, and CCD fixtures. |
| `examples/viewer/index.html` | `"scene=materials&tier=high&shot=1"` | All 29 scenes: `materials`, `stress`, `compat`, `compat-lit`, `compat-shadows`, `normals`, `static10k`, `instances100k`, `pack`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `water`, `particles`, `swap`, `procedural`, `primitives`, `daylight`, `glass`. Supports `shot=1`, `hold=N`, `tier=`, `ab=`, `repeat=N`, `post=0`, `fog=1`, `shadows=0`, etc. Add `backend=webgpu`, `backend=webgl2` or `backend=auto` to choose the backend; the report's `backend` field names the one that started. `scene=compat` is the backend comparison fixture: unlit only, so both renderers draw all of it. To compare the two, shoot it once per backend with `shot=1&hold=30`, so its skinned capsule stops before the capture, and `disable=rg11b10ufloat-renderable`, so both use an `rgba16float` scene target, and at a tier whose render scale is 1 (`high`). The images should then differ only along MSAA edges. `scene=compat-lit` is its lit twin, compared the same way: one light per layer and no shadows, and `only=0,2` keeps only the listed layers, with `env=0` and `ambient=0` turning off the environment and the hemisphere, to narrow a difference down to one term. `uv1=1` adds a panel whose normal, ORM and emissive maps read a secondary UV set turned a quarter and repeated twice. Add `disable=EXT_color_buffer_float` on WebGL 2 for the 8-bit profile, where only blended surfaces should differ. `scene=compat-shadows` is the shadowed twin, compared the same way: a shadowed point light, spot and cascaded sun, one per layer (`only=` as above), over lopsided casters, so a shadow tile drawn flipped, on the wrong cube face or in the wrong place moves a shadow; the images should differ only along MSAA edges. Its skinned casters share three joints: a bending capsule, and a grille sheet with an alpha-tested material, tilted under the spot, whose holes show in the spot's shadow (`only=1`). Leave `only` out to keep every layer: an empty `only=` turns them all off. `jointpad=N` on `scene=compat` and `scene=compat-shadows` allocates N unused joints first, which moves the skinned palette that far into the joint table. Use 341 to put a joint across a WebGL 2 table row (1 024 texels, 3 per joint) and 500 to start a row later. The image must equal the unpadded one exactly, on each backend. `lines=1` on `scene=compat` adds points and lines (`Scene.createLines`): an opaque strip through the panels and under the veil, round and square dots, translucent bands, lines 1 and 0.5 px wide, a segment from behind the camera cut at the near plane, and a square placed by `setWorld`. Under MSAA the edges of lines differ between the backends, as triangle edges do. With `tier=low`, which has no MSAA, the line pixels match within one step. The output pass's effects compare the same way on any of these scenes: `vignette=`, `grain=` (with `hold`, the grain pattern stays the same), `lut=warm` or `lut=strip`, `scale=0.7` with and without `sharpen=0` (upscaled MSAA edges widen the differing band), `bloom=0.3`, `ae=1` (auto exposure; on `scene=post` its metering may shift the whole image by one step), `dof=1&focus=7` (depth of field. Under MSAA, WebGPU's depth resolve keeps each pixel's nearest sample, while WebGL 2's blit lets the driver choose; the circle of confusion of an antialiased edge then differs, so the images also differ along the silhouettes of blurred objects, as wide as their blur), and `ramp=1`, which replaces the scene, so the two images should match within one step everywhere. `transparent=black`, `transparent=white` or `transparent=checker` starts a transparent engine over that page background (the checker has 16-pixel squares of white and mid grey). Shoot one scene four times: opaque, then over each background. Pixels that are black over black and white over white are uncovered. Pixels that are the same over both backgrounds are covered and should equal the opaque shot. Elsewhere, white minus black gives the coverage, which predicts the checker shot within one step. |
| `examples/dof-check-gl/index.html` | *(none)* | WebGL 2 depth of field (`src/render/gl/dof.ts`). It runs the prefilter, tiles and gather on a fixed 128 × 90 frame, at full size and with a 96 × 68 rendered sub-rectangle, and compares each stage with the CPU twin (`src/render/dof-math.ts`) fed the GPU's previous stage. The frame's 45 half-resolution rows leave a partial last row of tiles, which a near bar across the bottom fills, so a stage turned over or tiles counted from the wrong edge fail. A failed check sets `__zorza.error` (`stats.checks`, `stats.full`, `stats.scaled`) |
| `examples/compressed-check/index.html` | `"backend=webgpu"` | Block-compressed pack textures (plan row "GPU-compressed textures in packs"). After the build, write its files with `node bench/gen/compressed-check.ts dist/examples/compressed-check`. It loads the example pack's BC7 sRGB leaf sheet and BC5 normal map as the device samples them (`packLevel` with the device's compression), uploads them through the engine and reads back every level. A variant must match the reference decoder (`tools/pack/bc-decode.ts`): BC7 within 1/255, BC5 within 2/255. With `fallback=1` the device starts without BC, so the reader loads the images; their base level must match the source within 1/255 and the mips the engine generates within 4/255. It also checks the resident bytes against `PackLevel.textureBytes`, that none are left after the release, and that a variant under a 128-texel limit starts at its 128 × 128 level. `backend=webgl2` runs the same on WebGL 2 (BC needs `EXT_texture_compression_bptc` and `EXT_texture_compression_rgtc`). `stats.device` names the device (WebGPU's adapter, or the WebGL 2 renderer string), and a software one fails. Measured on Apple M5, WebGPU on Metal and WebGL 2 on ANGLE's Metal renderer: BC7 equal at every texel, BC5 within 1/255, generated mips within 3/255. The viewer draws the same pack through `createScene` (`scene=pack&file=…`, after `node bench/gen/compressed-pack.ts dist/examples/viewer/packs`) with no late compiles or GPU errors on either backend. A failed check sets `__zorza.error` (`stats.textures`, `stats.truncated`) |
| `examples/stream-check/index.html` | `"backend=webgpu"` | World streaming on an outdoor grid (plan row "World streaming", RFC 24). After the build, write its tiles with `node bench/gen/stream-check.ts dist/examples/stream-check`. A 6 × 6 grid of 20 m tiles, each its own pack with BC variants, streams into an editable scene through `createWorldStreamer` and `createSceneStreamTarget` (`distancePolicy([45])`). The camera flies across the grid, back to the start and 150 m away. Every frame, each region the streamer draws has its level in the scene and no other region does, and while any tile draws the border texture they share is in the scene once. At the start, on the way out and on the way back, every live texture belongs to a placed region and nothing is retained. After the camera leaves, the scene holds what it held when built, except the material buffer, which grew. Measured on Apple M5, WebGPU on Metal, in three runs of 1,050 frames each: no frame was uncovered. At the peak, 32 tiles and 65 materials were resident, so the material set grew once, from 64 to 128 slots, in a frame of 15.4 to 17.0 ms. Peak memory was 1.43 MB and the largest update 22.8 or 45.6 KB, one or two tiles' levels. The frame interval was 16.7 ms at p50 and 17.7 to 18.6 ms at p99. On the way out 16 regions, 17 textures and 33 materials were resident, on the way back 22, 23 and 45, because the policy keeps a held region out to 1.25 × its range. After leaving, the scene held 3,072 bytes more than when built, all of them the grown buffer. No late compiles or GPU errors. With `levels=2` every tile has a coarse level too (its ground with the border alone) and `distancePolicy([25, 60])` swaps between them: coverage must hold through every swap, and the border keeps one index and one texture object, its handle, through every eviction while any tile draws (one frame of lag allowed, when the last tile's release publishes before the streamer hears of it). Measured on Apple M5 with one level: 62 evictions, 60 while the border stayed. With two: 80 swaps and 54 evictions, 52 of them while the border stayed, no frame uncovered, 36 regions and 51 materials at the peak (the room not passed), p99 17.7 ms, and after leaving the scene's bytes exactly its build's. The path then comes back to the start once more and leaves again, and the bytes after the second round must equal those after the first. With `backend=webgl2` it runs on WebGL 2 (ANGLE's Metal renderer on Apple M5): 78 evictions with one level and 96 swaps with two, no frame uncovered, p99 17.8 and 17.7 ms; after leaving, the scene keeps 13.9 or 10.7 KB over its build, the capacity its vertex, index and table buffers grew to, the same after both rounds. A failed check sets `__zorza.error` (`stats.checks`) |
| `examples/edit-check/index.html` | *(none)* | Scene edits against fresh builds (plan row "Editable scenes and geometry updates", RFC 22), at tier medium and low, each frame from a fresh engine. Room: a puzzle room placed by an edit, the next opened by a second edit while the first stays visible, and the first released as a group by a third. A frame drawn after the second commit, before its publish point, must equal a fresh build of the first room, and the last frame a fresh build of the second. Terrain: a mutable terrain placed with `merge: false` and raised by `updateMesh`, against a fresh build of the raised terrain, shadow included. Only the vertices whose bytes changed go up (the raised ones and their neighbours, whose normals changed), and a pick finds the patch at its new height. Growth: seventy materials and a cube of each added by one edit, past the room of 64, so the set grows to 128 slots, against a fresh build. Write: a 32 × 32 patch and one touching the bottom-right corner written to an editable 128 × 128 texture, drawn on a panel near the camera and one far enough off that a mip level draws it, against a fresh build whose image holds the patches; 4096 bytes a patch. Replace: the canvas replaced by an image of another size, against a fresh build with the new image. Reshape: a mesh placed twice as statics and spawned once, replaced by another shape, against a fresh build with the new shape. Nothing may compile inside a frame. Measured on Apple M5, WebGPU on Metal: all 36 checks pass, every image equal to the bit. With `backend=webgl2` every case runs on WebGL 2 (`src/render/gl/edit-gl.ts`), where the material set starts at the build's count, so growth asks only that it passed 64: on Apple M5 (ANGLE's Metal renderer) all 37 checks pass, every image equal to the bit, as on WebGPU. A failed check sets `__zorza.error` |
| `examples/line-hook-check/index.html` | *(none)* | Portable vertex hooks on points and lines (plan row "Vertex streams and 3D primitives"; `src/render/line-hooks.ts`). Line sets that name a hook (`SceneOptions.lineHooks`, `LineSetOptions.hook`) against the same sets without one, placed so the frames must agree to the bit: round points at 1 and 6 px, square points at 3, segments at 1 and 4, a strip at 3 with its joins and translucent segments at 2, at tier medium with render scale 1 and 0.75 and at tier low. An identity hook against no hook, a hook moving every vertex 0.5 up against the sets' world matrix, one moving them by time against matrices moved each frame, one moving them by a parameter times `user.y` changed by `LineSet.hook.setParam` and `setUser` before the last frame, and the offset in a scene with fog. Nothing may compile inside a frame. Measured on Apple M5, WebGPU on Metal: all 16 checks pass, every image equal to the bit. WebGL 2 refuses line hooks so far. A failed check sets `__zorza.error` |
| `examples/environment/index.html` | `"tier=high&rotation=0.75"` | Shared HDR diffuse and specular light; `source=constant`, `source=cube` and `intensity=0` exercise uniform HDR, sRGB cubemap orientation and the off path; `source=furnace` verifies linear reflected energy  Add `backend=webgl2` for the WebGL 2 bake; at `tier=low` (no MSAA) the two backends' spheres match within a few steps. |
| `examples/anim/index.html` | `"demo=blend&shot=1"` | `demo=clips\|blend\|ik\|lookat\|springs\|crowd` on procedural rig or pack (`file=`, `model=`) |
| `examples/audio/index.html` | *(none)* | Offline `OfflineAudioContext` verification suite (`stats.checks`) |
| `examples/input/index.html` | `"script=1"` | Scripted replay verification of devices, actions, look, touch, gestures, picking |
| `examples/lifecycle/index.html` | `"mode=demo"` | `mode=demo` (~25 s to ready), `anchors`, `shadow`, `teardown`, `churn` (pass `--timeout 300`) |

## Pitfalls

> [!WARNING]
> Rebuild `dist/` before running `tools/shot.ts` (or keep `node tools/build.ts --watch` running), because the harness serves `dist/`, not `src/`. Always verify `adapter.fallback` is `false` — software runs pass functionally, but their timings mean nothing.

Two Linux-specific quirks to watch for: under headless Vulkan and gamescope, a 2D canvas created without `{ willReadFrequently: true }` reads back as transparent black (see `examples/viewer/` `scene=procedural`). Also, passing `--use-angle=vulkan` blocks WebGL context creation, so WebGL needs `--use-angle=gl`: `tools/bench.ts` swaps the flag for each WebGL row's launch (`zorza-webgl2` included), while `tools/shot.ts` takes the flags as given.
