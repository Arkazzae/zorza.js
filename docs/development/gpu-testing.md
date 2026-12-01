# GPU testing

Running pages in a real browser on a real GPU, from the command line: `tools/shot.ts` for one page and `tools/bench.ts` for the suites. This page covers choosing the browser (including the Linux set-up), reading a run, making your own page testable, and the example pages that serve as the engine's browser tests. For someone verifying a rendering change or measuring a game.

GPU code cannot be verified under Node. A change to browser code is checked by running the affected pages with `tools/shot.ts`: no console or GPU validation errors, a screenshot to look at, and the numbers in its output ([ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules)).

## Choosing the browser

`tools/chrome.ts` decides which Chrome the tools start and how. Three environment variables:

| Variable | Meaning |
| --- | --- |
| `CHROME` | The browser binary, or a wrapper script. Default: Chrome's usual place on the platform (`/Applications/Google Chrome.app/...` on macOS; `/usr/bin/google-chrome-stable`, `google-chrome`, `chromium` or `chromium-browser` on Linux; the Program Files path on Windows). |
| `CHROME_FLAGS` | Extra flags, separated by spaces. |
| `CHROME_HEADLESS` | `0` starts Chrome with a window instead of `--headless=new`, for a wrapper that brings its own display. |

**macOS** needs none of them: plain `--headless=new` renders on the real GPU (the Metal adapter).

**Linux** needs all three. Measured with Chrome 148 on an NVIDIA RTX 4070 SUPER (driver 615):

- Headless Chrome has no WebGPU adapter without flags.
- With `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan` it has only SwiftShader, a software adapter whose timings say nothing about the machine.
- Adding `--use-vulkan=native --disable-vulkan-surface` gives the real adapter, but the canvas is never composited: screenshots show a transparent rectangle.
- Chrome with a window inside a headless [gamescope](https://github.com/ValveSoftware/gamescope) session gets the real adapter and the real picture, and puts nothing on the desktop. `tools/chrome-gamescope.sh` starts it:

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html
```

Variables of the wrapper: `CHROME_BIN=/path/to/chrome` picks the browser it starts (default `google-chrome-stable`), and `GAMESCOPE_SIZE=WxH` changes the session size (default `2560x1664` at 60 Hz, so both benchmark resolutions fit). `gamescope` must be installed. `CHROME_BIN` can name any Chrome build, for example a downloaded Chrome for Testing. The tools drive the browser through the DevTools protocol, so only Chromium-based browsers can work, and only Chrome has been tested.

**Check the adapter.** The result's `adapter` names the GPU the page got; `adapter.fallback` is `true` for a software adapter, and then the timings are of the CPU rasteriser. `tools/shot.ts` reports it and goes on; `tools/bench.ts` refuses to run on one. Note that with these flags (`--use-angle=vulkan`) the WebGL backends of the benchmark cannot create a context; see [benchmarks and quality](benchmarks-and-quality.md#running-the-suites).

## Running a page

```sh
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html --url-params "scene=materials&tier=high&shot=1" --out .shots/materials.png
```

`tools/shot.ts` serves `dist/` in the strict sandbox of `tools/serve.ts` (`--mode opaque`, the default: an iframe with an opaque origin and a restrictive CSP, so the page runs as it would in a restrictive host; [embeds](../guides/restrictive-embeds.md)), starts Chrome, waits for `__zorza.ready`, runs 300 frames (`--frames`), saves a screenshot of the largest canvas and prints one JSON object. Its flags are in [tools](../reference/tools.md#shotts). The exit status is non-zero on any page error: an uncaught exception, a console error, a GPU validation error, a page that reports `__zorza.error`, a page that stops advancing frames, or a timeout. Chrome's flags include `--autoplay-policy=document-user-activation-required` (the normal desktop policy, so headless cannot differ), `--hide-scrollbars`, `--mute-audio`, and the device pixel ratio is set twice (`--force-device-scale-factor` and a metrics override). Set `SHOT_DEBUG=1` for the tool's own diagnostics on standard error.

Reading the output:

| Field | Read it as |
| --- | --- |
| `ok`, `error` | The verdict, and the first reason. |
| `adapter` | The GPU. `fallback: true` means software. |
| `stats` | The page's `__zorza.stats`: the engine's [stats](../reference/stats.md). The per-frame cost lives here (`cpuMean`, `gpuMsMean`, draws). |
| `frameIntervalMs` | Intervals between animation frames: shows dropped frames at the display's refresh rate, not per-frame cost. |
| `heap.growthBytes` | JS heap plus ArrayBuffer backing stores, after a forced collection before and after the run. Should not grow. |
| `gpuErrors`, `console`, `exceptions` | Any entry is a failure. |
| `requests` | Files requested more than once (`repeated`), and requests answered whole despite a `Range` header. |

For timing, remember that headless Chrome runs at a 60 Hz vsync, a busy machine adds noise, and `performance.now()` is coarse unless the page is cross-origin isolated. Compare means over many frames, with builds interleaved ([performance](../guides/performance.md#stats-to-watch)). For publishable numbers use `tools/bench.ts`.

## Making your own page testable

`tools/shot.ts` needs one global:

```ts
interface Harness { ready: boolean; error: string | null; frame: number; stats: object }
const harness: Harness = { ready: false, error: null, frame: 0, stats: {} };
(globalThis as unknown as { __zorza: Harness }).__zorza = harness;

const engine = await createEngine(canvas, { onError: (m) => { harness.error = m; console.error(m); } });
harness.stats = engine.stats;
// ...create the scene...
engine.start(scene, camera, update, () => {
  harness.frame = engine.clock.frame;
  if (engine.stats.lateCompiles > 0 && !harness.error) harness.error = `${engine.stats.lateCompiles} late compiles`;
  if (!harness.ready && engine.clock.frame >= 3) harness.ready = true;     // after a few frames, in steady state
});
```

`stats` is serialised (typed arrays become arrays), so keep it to numbers and plain records. Set `ready` only once the page has loaded everything and drawn some frames: the tool starts counting then. For reproducible pictures pass `fixedDt` to `createEngine` (every step advances by exactly that many seconds) and drive animation from the frame index, as the viewer does with `shot=1`.

## The example pages

The pages under `examples/` are the engine's browser tests as well as its worked examples. Each page's header lists its URL parameters.

| Page | Run with | What it checks |
| --- | --- | --- |
| `examples/viewer/index.html` | `--url-params "scene=materials&tier=high&shot=1"` | Twenty scenes (`materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `primitives`, `pack`). Fails on a GPU error or a late pipeline compile. `shot=1` is deterministic (fixed dt, a camera path and animation driven by frame index); `hold=N` freezes the simulation at frame N; `tier`, `post=0`, `tonemap`, `bloom`, `dof=1` and the other post switches change the picture; `ab=field` and `repeat=N` measure one post setting's cost. |
| `examples/anim/index.html` | `--url-params "demo=blend&shot=1"` | `demo=clips\|blend\|ik\|lookat\|springs\|crowd` on a procedural rig or a pack (`file=`, `model=`). Reports animation timings in `stats.anim`. |
| `examples/audio/index.html` | no parameters | Offline audio checks (through an `OfflineAudioContext`), reported in `stats.checks` with `passed`, `failed` and `skipped`. A live part needs a click and reports "skipped" otherwise. |
| `examples/input/index.html` | `--url-params "script=1"` | A scripted replay of recorded input with checks. |
| `examples/lifecycle/index.html` | `--url-params "mode=demo"` (about 25 s to ready), `mode=anchors`, `mode=shadow`, `mode=teardown`; `mode=churn` needs `--timeout 300` | Handles, attachments, anchors, shadow refresh and teardown, each with its checks. A failed check sets `__zorza.error`. |

The `mode=churn` check of the lifecycle page measures the cost of spawning and despawning against a bound derived from a rewrite in place; [ARCHITECTURE.md §15](../../ARCHITECTURE.md#measured-1) records that this bound sits at its edge on fast machines, and that whether it should keep its headroom is an open decision.

## Pitfalls

- A run on a software adapter passes and means nothing. Read `adapter.fallback`.
- A busy GPU or CPU changes results from launch to launch. `tools/bench.ts` records the load around every launch and marks launches dirty; `tools/shot.ts` does not.
- With the Linux set-up, only the WebGPU engines of the benchmark run; WebGL needs a different flag set and its own figures.
- With the Linux set-up, an accelerated 2D canvas (`getContext('2d')` without `willReadFrequently: true`) reads back as transparent black, through `getImageData`, `drawImage` and `createImageBitmap` alike, even after `putImageData`, in `tools/shot.ts`'s sandbox and with `--mode plain` (Chrome 158, 2026-12-01). A page that draws textures on a canvas creates it with `{ willReadFrequently: true }`, as the viewer's `scene=procedural` does.
- `dist/` is a copy: rebuild (`node tools/build.ts`) after every change, or run `node tools/build.ts --watch` in another terminal.
