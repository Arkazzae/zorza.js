# GPU testing

Run browser pages on a real GPU from the command line using `tools/shot.ts`, inspect screenshots and JSON stats, and make your own pages testable.

## Browser setup (`tools/chrome.ts`)

| Env var | Purpose |
| --- | --- |
| `CHROME` | Path to Chrome binary or wrapper script |
| `CHROME_FLAGS` | Space-separated extra Chrome flags |
| `CHROME_HEADLESS` | Set `0` to start a windowed Chrome inside a headless compositor (such as gamescope) |

- **macOS:** Plain headless Chrome (`--headless=new`) uses the Metal GPU automatically — no env vars needed.
- **Linux:** Plain headless Chrome exposes only SwiftShader (software). Use the headless [gamescope](https://github.com/ValveSoftware/gamescope) wrapper (requires `gamescope` installed; shows nothing on the desktop):

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html
```

Optional wrapper variables: `CHROME_BIN=/path/to/chrome` (default `google-chrome-stable`) and `GAMESCOPE_SIZE=WxH` (default `2560x1664`).

Always verify `adapter.fallback === false` in the JSON output (`tools/bench.ts` refuses software adapters).

## Running `tools/shot.ts`

```sh
node tools/build.ts
node tools/shot.ts --page examples/viewer/index.html \
  --url-params "scene=materials&tier=high&shot=1" \
  --out .shots/materials.png
```

`tools/shot.ts` serves `dist/` inside `tools/serve.ts --mode opaque` (opaque-origin sandbox by default), waits for `__zorza.ready`, runs `--frames 300`, saves a screenshot, and outputs JSON. Any exception, console error, GPU validation error, `__zorza.error`, or 5-second frame stall exits non-zero.

Key JSON fields:
- `ok`, `error` — pass/fail verdict and first failure reason
- `adapter` — GPU vendor/description and `fallback` boolean
- `stats` — page's `__zorza.stats` (`cpuMean`, `gpuMsMean`, `drawCalls`, `lateCompiles`, `gpuErrors`)
- `frameIntervalMs` — display refresh intervals (dropped frames, not exclusive frame cost)
- `heap.growthBytes` — JS heap + ArrayBuffer growth between forced GCs (should stay ~0)
- `requests.repeated` — flags duplicate fetches in sandbox mode

## Making your own page testable

Expose `globalThis.__zorza` and set `ready = true` once loading completes and a few steady frames have rendered:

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
| `examples/viewer/index.html` | `"scene=materials&tier=high&shot=1"` | All 23 scenes: `materials`, `stress`, `normals`, `static10k`, `instances100k`, `pack`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `particles`, `swap`, `procedural`, `primitives`. Supports `shot=1`, `hold=N`, `tier=`, `ab=`, `repeat=N`, `post=0`, `fog=1`, `shadows=0`, etc. |
| `examples/anim/index.html` | `"demo=blend&shot=1"` | `demo=clips\|blend\|ik\|lookat\|springs\|crowd` on procedural rig or pack (`file=`, `model=`) |
| `examples/audio/index.html` | *(none)* | Offline `OfflineAudioContext` verification suite (`stats.checks`) |
| `examples/input/index.html` | `"script=1"` | Scripted replay verification of devices, actions, look, touch, gestures, picking |
| `examples/lifecycle/index.html` | `"mode=demo"` | `mode=demo` (~25 s to ready), `anchors`, `shadow`, `teardown`, `churn` (pass `--timeout 300`) |

## Pitfalls

- **Rebuild `dist/`:** `tools/shot.ts` serves `dist/`; run `node tools/build.ts` (or `--watch`) after source edits.
- **Software adapter:** Check `adapter.fallback`; software runs pass but timings are meaningless.
- **Linux accelerated 2D canvas readback:** Under headless Vulkan/gamescope, `getContext('2d')` without `{ willReadFrequently: true }` reads back as transparent black (see `examples/viewer/` `scene=procedural`).
- **Linux ANGLE WebGL:** `--use-angle=vulkan` prevents WebGL context creation; WebGL benchmarks require separate `--use-angle=gl` runs.
