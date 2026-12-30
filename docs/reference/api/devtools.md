# Devtools

`zorzajs/devtools` records the frames a game draws, so you can find a slow one. It keeps a bounded trace, summarizes it, writes it as JSON and shows it in an overlay. From 0.9.0 it also [records one frame draw by draw](#frame-debugger), [says who holds the GPU memory](#gpu-memory) and [draws diagnostic views](#diagnostic-views) of a frame. The engine never imports it.

```ts
import { attach, createTrace, exportTrace, openOverlay } from 'zorzajs/devtools';

const trace = createTrace();
const attachment = attach(engine, trace); // before engine.start
await openOverlay(trace);
engine.start(scene, camera, update);
// later
const json = exportTrace(trace, { build: '1.4.2', sceneHash: 'level-3' });
attachment.detach();
```

How to read a trace is in the [performance guide](../../guides/performance.md#record-a-trace). The [performance advisor](#performance-advisor) tests what makes a slow frame slow.

## What a row holds

The trace has one row for each submitted frame and view, keyed by run, frame and view. A single camera is view 0. Times are in milliseconds, and `null` means not measured.

| Field | Meaning |
| --- | --- |
| `run`, `frame`, `view` | Trace run, engine clock frame and view index |
| `now` | Time of the animation callback |
| `intervalMs` | Time since the previous submitted frame. `null` on the first frame of a run and on further views |
| `callerMs` | Time of the draw call. `null` under `engine.start` and on further views |
| `cpuMs` | The CPU phases of [`stats.cpuMs`](../stats.md). Phases nest, so do not add them |
| `gpuMs` | GPU span of this frame and view. A rounded span of 0 survives export and import. A missing result is `null` |
| `gpuBeginMs`, `gpuEndMs` | Start and end of the span on the GPU clock, when the source reports them |
| `gpuPassMs` | Positive time of each GPU pass, or `null` for a missing or zero counter. Passes can overlap, so do not add them |
| `arrivedOn` | Frame during which the GPU result arrived |
| `marks` | `cut`, `resolution`, `queuePressure`, `compilation`, `upload`, `historyReset` |
| `spans` | Total time of each application span in the frame |
| `skippedBefore` | Callbacks that drew nothing since the previous frame |
| `warmup` | Whether statistics leave the row out |
| `drawCalls`, `triangles` | Counts from `engine.stats` |

## GPU results

A GPU result arrives some frames after its draw. The trace attaches it to the row of its own frame and view, never to the row where it arrived.

| Backend | GPU time |
| --- | --- |
| WebGPU, single camera, with `timestamp-query` | Attributed to view 0 |
| WebGPU view lists, with `timestamp-query` | From 0.9.0, each view's row gets the span of its own passes |
| WebGPU with `timestamps: false` or without the feature | Missing |
| WebGL 2, single camera, where the browser has `EXT_disjoint_timer_query_webgl2` | Attributed to view 0 |
| WebGL 2 with `timestamps: false` or without the extension | Missing |
| WebGL 2 view lists, where the browser has `EXT_disjoint_timer_query_webgl2` | From 0.9.0, each view's row gets its own span |

A view that loses its history (a cut, a resize, another camera) marks the row `historyReset`.

A last frame's result can still be on its way when you export. `trace.counters` counts results that filled no row.

| Counter | Meaning |
| --- | --- |
| `expired` | The row had left the ring |
| `duplicate` | The row already had a result, or a (frame, view) row was recorded twice |
| `dropped` | An overwritten readback, a run, frame or view with no row, or a span that is no time. A span of 0 is stored: browsers round timestamps |

## Backends

The tools attach to the 3D engine. None of them is in a game that does not import `zorzajs/devtools`.

| Tool | WebGPU | WebGL 2 |
| --- | --- | --- |
| Trace, overlay and statistics | Yes | Yes. GPU time needs `EXT_disjoint_timer_query_webgl2` |
| Frame debugger | Yes | Yes. A copied attachment has no mip level or layer |
| GPU memory inspector | Yes | Yes |
| Shader inspector | Yes | Yes |
| Frame capture and replay | Yes | Yes. A capture replays on the backend it was made on |
| Diagnostic views | Yes | Yes. `lightCount` is the number of local lights |
| Frozen culling | Yes | Yes |
| BVH traversal view | Yes | No: the GI ray queries need compute shaders |
| Performance advisor | Yes | Yes. Its GPU findings need GPU time |

## `createTrace(options)`

```ts
createTrace(options?: TraceOptions): Trace
```

Returns an empty trace. All its storage is allocated here, except the handle of each new span name.

<!-- members: zorzajs/devtools TraceOptions -->
| `TraceOptions` field | Default | Meaning |
| --- | --- | --- |
| `capacity` | `240` | Rows kept, one per frame and view. A two-view list fills 240 rows in 120 frames |
| `warmup` | `0` | Submitted frames at the start of each run that statistics leave out |
| `maxSpans` | `16` | Distinct span names |
| `clock` | `performance.now` | Clock of spans, in milliseconds |

It throws an `EngineError` for a number that is not a whole number in range.

## `Trace`

| Member | What it does |
| --- | --- |
| `record(now, stats, view, callerMs, intervalMs)` | Adds a row from a stats record, in a loop of your own that does not use `attach` |
| `input`, `commit(stats, view)` | `record` with its numbers in a `Float64Array`, so that V8 boxes none |
| `sample(sample)` | Attaches a `TraceSample` and returns `'stored'`, `'expired'`, `'duplicate'` or `'dropped'` |
| `skip(now, reason)` | Records a callback that drew nothing. `reason` is `'queue'` (default) or `'app'` |
| `mark(name)` | Marks the next row. An unknown name throws |
| `span(name)` | Starts an application span and returns it. `end()` stops it |
| `restart()` | Starts a new run. Rows of earlier runs stay |
| `clear()` | Empties rows, skipped callbacks and counters, and starts a new run |
| `at(index)`, `frames()`, `skipped()` | Return rows and skipped callbacks as objects, oldest first. These allocate |
| `paused` | While true, no row is added. Late GPU results still reach their rows |
| `run`, `length`, `capacity`, `warmup`, `counters` | Read-only state of the ring |
| `meta` | Writable facts for the export |
| `instrumentation` | Names of what has collected into the trace |

`TraceSample` has `run`, `frame`, `view`, `spanMs` and `arrivalFrame`, and optional `beginMs` and `endMs`.

A span name adds up within a frame, and a nested start of the same name counts once. Spans go on the next recorded row.

```ts
const physics = trace.span('physics');
world.step(dt);
physics.end();
```

## `attach(engine, trace)`

```ts
attach(engine: Engine, trace: Trace): Attachment
```

Records each frame of `frame`, `frameViews` and a later `start`, and marks `cut`. `detach()` puts the engine's methods back, and a second call does nothing.

Attach before `engine.start`: a running loop keeps the functions it started with. `ViewList.cut` has no hook, so call `trace.mark('cut')` with it. A second `attach` on one engine throws, as does a destroyed engine.

## `watchQueue(queue, trace)`

```ts
watchQueue(queue: FrameQueue, trace: Trace): Attachment
```

Records each `trySubmit` that a full [frame queue](engine.md#gpu-completion-and-pacing) turns away as a skipped callback. The next row gets the `queuePressure` mark.

## Statistics

| Export | What it returns |
| --- | --- |
| `statistics(rows, budgetMs)` | A `Summary` for the interval, caller time, each CPU phase, GPU span, each pass and each span |
| `summarize(values, budgetMs)` | One `Summary`. `null` and `undefined` values are left out |
| `frameCost(row)` | The largest of interval, caller time, CPU total and GPU span that the row has |
| `findSpike(rows, limitMs, from)` | Index of the first row that costs more than `limitMs`, or -1 |
| `nearbyOrdinary(rows, index, budgetMs)` | Index of the nearest unmarked row of the same view within budget, or -1 |

A `Summary` holds `count`, `p50`, `p95`, `p99`, `worst` and `missed`. Percentiles use the nearest rank: the sample at rank `ceil(p / 100 × count)`. With no sample, every value but `count` is `null`.

> [!NOTE]
> `engine.stats` takes the rank `floor(n × p)`, so its percentiles can differ from these by one sample.

## Trace file

`exportTrace(trace, meta)` returns JSON text. It holds no asset and no image. `readTrace(json)` takes the text or the parsed value, checks it and returns a `TraceFile`.

| Field | Content |
| --- | --- |
| `format`, `version` | `"zorzajs.trace"` and `1` |
| `units` | `{ "duration": "ms", "timestamp": "ms" }`. `now` is on the page's `performance.now()` |
| `meta.adapter` | `{ vendor, architecture, fallback }` or `null` |
| `meta.browser`, `meta.backend` | User agent and `"webgpu"` or `"webgl2"`, filled by `attach` |
| `meta.build`, `meta.sceneHash`, `meta.cameraTrack` | Strings you pass, or `null` |
| `meta.viewport`, `meta.scale`, `meta.quality` | Canvas size in pixels, render scale and tier of the latest row |
| `instrumentation` | Names among `engine`, `queue`, `spans`, `overlay`, `gpu-timestamps` |
| `warmupFrames`, `capacity`, `run` | Settings and current run of the trace |
| `samples` | Counts of `frames`, `interval`, `caller`, `cpu`, `gpu` and `skipped` |
| `counters` | `expired`, `duplicate`, `dropped` |
| `frames` | Rows, as in [What a row holds](#what-a-row-holds) |
| `skipped` | `{ run, now, reason }` for each skipped callback |

`readTrace` throws an `EngineError` that names the field in these cases:

- the text is not JSON, or `format` or `version` differ;
- a field is missing or has the wrong type;
- a GPU time is 0 or negative;
- two rows share a run, frame and view;
- `samples` disagrees with the rows.

`TRACE_FORMAT` and `TRACE_VERSION` are the two header values. `CPU_PHASES`, `GPU_PASSES` and `TRACE_MARKS` list the names of rows.

## `openOverlay(trace, options)`

```ts
openOverlay(trace: Trace, options?: OverlayOptions): Promise<Overlay>
```

Loads the overlay module and shows tracks for interval, caller time, CPU, GPU and spans, with marks above them. A row over `spikeMs` pauses the trace and is compared with a nearby ordinary row. A grey tick means not measured.

<!-- members: zorzajs/devtools OverlayOptions -->
| `OverlayOptions` field | Default | Meaning |
| --- | --- | --- |
| `parent` | `document.body` | Element that gets the panel |
| `budgetMs` | `17` | Frame budget for the missed count and the track scale. It leaves room for the jitter of 60 Hz callbacks |
| `spikeMs` | `1.5 × budgetMs` | Cost that pauses the trace. `Infinity` never pauses |
| `refreshMs` | `250` | Redraw period in milliseconds |
| `frames` | none | A [frame debugger](#frame-debugger) of the same engine. Adds **Record frame** and buttons that step through passes and draws |
| `diagnostics` | none | The [diagnostic views](#diagnostic-views) of the same engine. Adds a button for each view and its picture |

The returned `Overlay` has `element`, `selected`, `refresh()`, `pause(index)`, `resume()` and `destroy()`. `destroy()` removes the panel and lets the trace record. A second call does nothing.

> [!NOTE]
> The overlay reads the whole trace on each redraw. Time your game with the overlay closed.

## Frame debugger

From 0.9.0. Records one frame on request: its passes, their draws, and why each draw could not batch with the one before.

```ts
import { createFrameDebugger } from 'zorzajs/devtools';

const engine = await createEngine(canvas);
const frames = createFrameDebugger(engine); // before createScene
const scene = await engine.createScene(content);

const { recording } = await frames.next(); // the next frame the game draws
for (const pass of recording.passes) {
  for (const draw of pass.draws) console.log(pass.label, draw.object?.mesh, draw.batchBreak);
}
frames.detach();
```

### `createFrameDebugger(engine, options)`

```ts
createFrameDebugger(engine: Engine, options?: FrameDebuggerOptions): FrameDebugger
```

Create it right after `createEngine`, and before `engine.start`. WebGPU cannot be asked what a bind group or a view holds, so what was made earlier is reported as unavailable. It throws an `EngineError` for a destroyed engine or a second debugger on one engine.

<!-- members: zorzajs/devtools FrameDebuggerOptions -->
| `FrameDebuggerOptions` field | Default | Meaning |
| --- | --- | --- |
| `attachments` | `false` | WebGPU: makes render targets and the canvas copyable, so their pixels can be captured |

| Member | What it does |
| --- | --- |
| `capture(draw, options)` | Records the one frame `draw` draws through `engine.frame` or `engine.frameViews`, and returns it |
| `next(options)` | Returns a promise of the next frame the game draws, under `engine.start` too |
| `detach()` | Puts every replaced method back. A second call does nothing |

The debugger works by replacing methods of this engine, its GPU device or its GL context. The renderer has no hook for it, so an engine without a debugger runs no extra code. While one is attached, object creation is noted. Commands are read only during the recorded frame.

<!-- members: zorzajs/devtools FrameCaptureOptions -->
| `FrameCaptureOptions` field | Default | Meaning |
| --- | --- | --- |
| `view` | `'all'` | Keep the passes of one view of a view list |
| `attachments` | none | Copy attachments too: `{ passes, maxBytes }` |

### The record

`recording` is plain JSON with `format` `"zorza-frame"` and `version` `1` (`FRAME_FORMAT`, `FRAME_VERSION`).

| Part | What it holds |
| --- | --- |
| `views` | Per view: its `ViewList.record` and the newest GPU span, which belongs to an earlier frame |
| `passes` | Label, type, view, colour and depth attachments with format, size and samples, compute and copy operations, and draws. `main` marks the scene passes |
| `passes[].draws` | Call, index, vertex and instance counts, the scene object, pipeline label and feature names, vertex and index buffers, bindings and textures, `batchBreak` |
| `totals` | `passes`, `draws`, `sceneDraws`, `engineDrawCalls`, `instances`, `uploadBytes`, `complete` |

On WebGPU an attachment's size is that of the mip level drawn into, with `mipLevel` and `layer` when not 0.

`sceneDraws` counts the draws of the main passes and equals `stats.drawCalls`, which is `engineDrawCalls`. Shadow, depth and post passes are listed and not counted.

The main passes hold the surface, particle and line draws. On WebGL 2 a blit of the scene target ends a pass. Particles drawn after it are in a pass of their own, which is a main pass too.

`uploadBytes` counts what the whole frame handed to the GPU, whatever `view` asked for. It is the queue's writes on WebGPU and the buffer and texture uploads on WebGL 2. `stats.uploadBytes` covers only part of that. An image source counts four bytes a texel. A buffer mapped at its creation is not counted, and neither is anything uploaded between frames.

The object of a draw names its mesh, submesh, materials and instance slots. Instances have no names. When several materials share the textures of a draw, all are listed. `featureNames(word, word2)` turns the feature words of a material variant into names, which the [shader inspector](#shader-inspector) uses too. A bit without a name shows its number.

`batchBreak` is the first key that differs from the draw before. `batchBreak(a, b)` computes it from two `DrawKey` values.

| `batchBreak` | The two draws differ in |
| --- | --- |
| `view`, `pass` | View or pass |
| `bundle` | The render bundle: the draws are in two bundles, or one of them is in none. WebGPU only |
| `pipeline` | Pipeline or program |
| `textureSet` | Material, with other textures |
| `material` | Material, with the same textures |
| `geometryPage` | Vertex or index buffer |
| `geometry` | Index range or base vertex |
| `blendOrder` | Nothing but order: blending keeps the instances apart |
| `instanceRange` | Nothing but the instances are not one run of the draw order |

### What is unavailable

What cannot be read is listed in `unavailable` on the record, pass, draw or entry, and is not guessed. `totals.complete` is false when a pass could not list all its draws.

| Case | What is missing |
| --- | --- |
| WebGPU: bind group, view or sampler made before the debugger | Its contents |
| WebGPU: render bundle recorded before the debugger | Draws are read from the scene's draw list (`source` `'scene-list'`). Its shadow depth pipelines are unnamed |
| WebGPU: indirect draw | Counts, which are on the GPU |
| WebGL 2: texture made before the debugger | Its format |
| Frame drawn past the engine's frame methods | The scene's names |

A request that cannot be met rejects its promise and leaves the game's frame alone. `next` rejects a bad request at once. It also rejects when the recorded frame draws nothing, because the scene or engine was destroyed during it, and when you detach while the frame runs. The message says which. Under `engine.start`, a frame whose update changes the level or stops the loop is still recorded if it is drawn.

### Capturing attachments

Pixels are copied only when a capture asks for them, and arrive after the GPU has finished.

```ts
const frames = createFrameDebugger(engine, { attachments: true });
// later
const { recording, attachments } = await frames.next({ attachments: { passes: ['forward'], maxBytes: 32 << 20 } });
for (const image of await attachments) show(image.width, image.height, image.format, image.data);
```

<!-- members: zorzajs/devtools CaptureRequest -->
| `CaptureRequest` field | Default | Meaning |
| --- | --- | --- |
| `passes` | `'all'` | Passes by index or label in the record |
| `maxBytes` | `64 MiB` | Cap on the staging memory of the copies |

Each image is of the mip level and array layer its pass drew into, such as one level of the bloom chain or one shadow layer. `mipLevel` and `layer` name them when not 0. The capture's own copies are not passes of the record.

Over the cap, `attachments` rejects with the number of bytes the copies would take, and nothing is allocated. Rows run top down, tightly packed. The staging buffers are engine memory: the [memory inspector](#gpu-memory) lists them as `frame capture` until the pixels are read, and destroying the engine releases them and rejects `attachments`.

| Attachment | WebGPU | WebGL 2 |
| --- | --- | --- |
| Colour, one sample | Its own format | `rgba8unorm`, or `rgba32float` for float targets |
| Colour, multisampled | The texture it resolves into | Not readable. Capture the blit that resolves it |
| Depth | `depth32float`, when the pass stores it | Not readable |
| Needs `attachments: true` | Yes | No |

## GPU memory

The byte counters of [`engine.stats`](../stats.md) say how much GPU memory is tracked. The memory inspector says who holds it. Turn it on before `createEngine`: a scope that already exists is not observed. The engine never loads it, and until it is on the engine keeps only its counters.

```ts
import { createEngine } from 'zorzajs';
import { diffMemory, inspectMemory } from 'zorzajs/devtools';

const inspector = inspectMemory();
const engine = await createEngine(canvas);
const before = inspector.snapshot();
// load a level, draw, release it
const { added, retainedBytes } = diffMemory(before, inspector.snapshot());
```

`snapshot()` returns plain data:

| Field | Meaning |
| --- | --- |
| `trackedBytes`, `peakBytes` | What is held now and the most held since the inspector was turned on. A replacement releases before it creates, so a resize does not count both sizes. |
| `counters` | `bufferBytes`, `textureBytes`, `targetBytes`: the same partition as `engine.stats`, which refreshes them once a frame on WebGL 2. |
| `owners` | Who holds it, with current and peak bytes, in total and by group. See the list below. |
| `resources` | Each object once: creation order, owner, group, kind, label, format, width, height, depth or layers, mips, samples, bytes, `ownerFrame`, `lastUsedFrame`. |

An owner is `engine`, `scene N`, `views N` (shared by a view list) or `views N, view i`. The groups are `textures`, `buffers`, `shadow atlases`, `histories` and `render targets`. An owner leaves the list when it is released.

`diffMemory(before, after)` takes two snapshots and lists what was added and removed, with the bytes of each, by owner. With `before` taken before a load and `after` taken after its release, `added` is what was retained.

"Tracked" is the size computed from each description of what the engine created. It is not device-wide video memory: driver padding, the canvas's own buffers, pipelines, programs and other applications are not included.

`inspector.stop()` turns it off and forgets what it saw: `trackedBytes` is then 0, and `peakBytes` stays. A second `inspectMemory()` while it is on returns the same inspector.

`ownerFrame` is the last frame a view of a view list drew, and `null` for every other owner. Draws are observed only while the [frame debugger](#frame-debugger) records: `lastUsedFrame` is the last recorded frame that used the resource, and `null` without one.

## Shader inspector

`inspectShaders()` records every shader module, pipeline and program the engine asks for, and says which of your materials each forward variant comes from. Start it before `createEngine`.

```ts
import { inspectShaders } from 'zorzajs/devtools';

const shaders = inspectShaders();
const engine = await createEngine(canvas);
shaders.attach(engine);
const scene = await shaders.load('level-1', content, () => engine.createScene(content));
engine.start(scene, camera);
// later
const report = shaders.report();
console.log(report.coverage, report.unexpected);
shaders.stop();
```

### `inspectShaders(options)`

```ts
inspectShaders(options?: { clock?: () => number }): ShaderInspector
```

Starts the one inspector of the page. A second call while one runs throws. `clock` is in milliseconds and defaults to `performance.now`.

| `ShaderInspector` member | What it does |
| --- | --- |
| `attach(engine)` | Counts the engine's frames. Without it, WebGL 2 cannot tell late from load and the coverage is `incomplete` |
| `declare(name, { materials, fog })` | Adds materials that variants may come from. `fog` is `'hdr'`, `'srgb'` or `null`; leave it out when you do not know |
| `load(name, declaration, run)` | `declare`, then runs `run` and marks what it compiles with `name` |
| `report({ expected })` | Returns a `ShaderReport`. `expected` is the `keys` of an earlier run |
| `stop()` | Removes the watches and wrappers. The report stays readable |

### `ShaderReport`

| Field | Content |
| --- | --- |
| `events` | Each module, pipeline and program: `key`, `traits`, `requestedMs`, `builtMs`, `buildMs`, `failed`, `late`, `afterFirstFrame`, `loads`, `firstUse`, `usedAtLoad` |
| `variants` | Pipelines and programs with `materials` (`declaration/material`), or `nearest` and how the variant differs from it |
| `keys` | Sorted keys, for `expected` |
| `late` | Variants made late |
| `unexpected` | Variants with a `reason`: `'late'`, `'not-expected'` or `'not-declared'` |
| `unprepared` | Declared materials that no variant answers |
| `unused` | Variants that no draw used, in a frame or during a load |
| `loadBuilds` | `{ count, ms }`: the pipelines and programs requested before the first frame, and the time at least one of them was building. Builds overlap, so `ms` is less than the sum of their `buildMs` |
| `engineLateCompiles` | `stats.lateCompiles` of the attached engine |
| `coverage` | `{ status, reasons }`: `'pass'`, `'fail'` or `'incomplete'` |

`traits.features` names what the key was made from, such as `normal map`, `fog` or `per-axis scale`, in the words of [`featureNames`](#the-record). `buildMs` runs from the request to completion. Builds overlap, so do not add them.

A use is a draw. Setting a pipeline or program without drawing is none, and neither is recording a render bundle that no pass executes.

| Field | Meaning |
| --- | --- |
| `firstUse` | The first frame of the attached engine that drew with it: `{ frame, bundle }`. `bundle: true` means the draw came from a bundle that the frame executed |
| `usedAtLoad` | A draw used it outside those frames, as a mipmap or environment bake pipeline does during a load. Without `attach`, every draw lands here |

The coverage checks the startup rule: everything compiles during a load, before the first frame. It fails on a late compile, a failed build, or a build of a `load` still running at the first frame. It is `incomplete` when the engine reports more pipelines than the inspector saw, when no frame was seen, or when nothing compiled.

| Backend | `late` means |
| --- | --- |
| WebGPU | Made after the first frame outside a scene build, as `stats.lateCompiles` counts it |
| WebGL 2 | Linked inside a frame of the attached engine |

WebGL 2 sets some material differences, such as sidedness, as GL state. They make no new program, so only WebGPU reports them.

On WebGL 2 `stats.pipelines` counts every program the renderer linked, the output, bloom, depth of field, line and environment bake programs included. Before 0.9.0 it left those out, and was below the inspector's count.

It does not see compute pipelines, nor the 2D renderer's own pipelines that do not pass through the engine's cache. `stats.lateCompiles` does not count those either.

## Frame capture and replay

A capture holds a bounded run of frames of a deterministic scene, the input recording that drove them and pictures of chosen frames. A replay draws the run again from a known reset and compares the pictures. A trace alone cannot do this.

```ts
import { createCapture, readCanvas } from 'zorzajs/devtools';
import { createRecorder, recordingBytes } from 'zorzajs/input';

const meta = { scene: 'hall', sceneHash: 'v7', backend: engine.backend, width: canvas.width, height: canvas.height };
const capture = createCapture({ meta, warmupFrames: 30 });
const recorder = createRecorder();
input.record(recorder);
// in the loop, after engine.frame
capture.frame(now, camera.viewProj, revision, input.stateHash(), cut);
if (frame === 90) capture.checkpoint(readCanvas(canvas));
// at the end
input.stopRecording();
capture.input(recordingBytes(recorder), recorder.full);
const json = capture.finish();
```

```ts
import { replayCapture } from 'zorzajs/devtools';

const result = await replayCapture(json, {
  meta,
  reset: recorded => { resetLevel(); input.replay(recorded!); engine.cut(); },
  frame: recorded => { drawRecorded(recorded); return { revision, state: input.stateHash() }; },
  image: () => readCanvas(canvas),
});
```

`result.status` is `'match'`, `'different'` or `'refused'`. Only `'match'` is a pass.

### `createCapture(options)`

```ts
createCapture(options: ReplayCaptureOptions): Capture
```

<!-- members: zorzajs/devtools ReplayCaptureOptions -->
| `ReplayCaptureOptions` field | Default | Meaning |
| --- | --- | --- |
| `meta` | required | `scene`, `sceneHash`, `backend`, `width`, `height`, and optional `build`, `adapter`, `browser` |
| `warmupFrames` | `30` | Frames that only build temporal history. A checkpoint among them throws |
| `maxFrames` | `600` | Frames kept. More mark the capture truncated |
| `maxCameraValues` | `16` | Numbers of one camera |
| `maxCheckpoints` | `8` | Pictures kept |

| `Capture` member | What it does |
| --- | --- |
| `frame(now, camera, revision, state, cut)` | Adds a frame. Allocates nothing |
| `checkpoint(image, { keepPixels })` | Hashes a picture of the last frame. `keepPixels` also stores it for an image difference |
| `input(bytes, full)` | Stores the input recording. `full` is the recorder's flag for input that did not fit |
| `unreproducible(kind, name)` | Records `'video'`, `'callback'`, `'clock'`, `'random'`, `'network'`, `'device'` or `'other'` |
| `guard(name, callback)` | Returns `callback`, which marks the capture unreproducible when it runs |
| `finish()` | Returns the JSON file |
| `length` | Frames held |

### `replayCapture(capture, host, compare)`

```ts
replayCapture(capture: unknown, host: ReplayHost, compare?): Promise<ReplayResult>
```

It calls `host.reset` once, then `host.frame` for each recorded frame up to the last checkpoint. It reads `host.image` at each checkpoint. Without `compare`, pictures must be equal byte for byte. `compare(recorded, replayed, checkpoint)` returns whether they match, and gets `null` for a checkpoint without pixels.

A replay is `'refused'`, with an empty `checkpoints`, when:

- the file is bad or was changed after it was written;
- the capture marks anything unreproducible, is truncated or has no checkpoint;
- `scene`, `sceneHash`, `backend`, `width` or `height` differ;
- a frame is drawn at another scene revision or state hash, which shows other input;
- the host throws, or its picture has another size.

A different `build`, `adapter` or `browser` is listed in `notes`. Pictures of another adapter can differ, so keep hardware captures on the hardware that made them.

> [!NOTE]
> The capture sees only what you hand it. Videos, `Math.random`, `Date.now`, network replies and callbacks of your own are not recorded, so mark them.

`readReplay(json)` checks a capture file and returns a `ReplayFile`. It throws an `EngineError` that names the field. `readCanvas(canvas)` returns a canvas as RGBA bytes. Call it in the task that drew the frame. `REPLAY_FORMAT` is `"zorzajs.replay"` and `REPLAY_VERSION` is `1`.

## Diagnostic views

From 0.9.0. A view records one frame and gives one number for each pixel of the main scene pass.

```ts
import { createDiagnostics } from 'zorzajs/devtools';

const engine = await createEngine(canvas);
const diagnostics = createDiagnostics(engine); // before createScene
const scene = await engine.createScene(content);

const view = await diagnostics.open('overdraw');
const [image] = await view.next(); // the next frame the game draws
image.values[y * image.width + x]; // fragments at (x, y), from the top left
view.close();
diagnostics.detach();
```

### `createDiagnostics(engine)`

```ts
createDiagnostics(engine: Engine): Diagnostics
```

Create it right after `createEngine`. A shader, pipeline or program made earlier cannot be replaced, and its draws are listed in `unavailable`. `open(kind, options)` compiles what the view needs, so no shader compiles between the draws of a recorded frame. For a material that appears later, WebGPU compiles when the engine makes it, and WebGL 2 as the next recording starts. A view that is closed, or open and not recording, adds no draw and no pass.

`close()` rejects what the view was asked and has not answered. As with the frame debugger, a frame that draws nothing rejects the request and leaves the game's frame alone.

`open` returns a view with `kind`, `capture(draw)`, `next()` and `close()`, which work like those of the [frame debugger](#frame-debugger). Each returns one `DiagnosticImage` for each view drawn: `width`, `height`, `values`, `unit`, `counts` and `unavailable`. What a recording allocates is engine memory, listed by the [memory inspector](#gpu-memory) until the pixels are read.

<!-- members: zorzajs/devtools DiagnosticOptions -->
| `DiagnosticOptions` field | Default | Meaning |
| --- | --- | --- |
| `hidden` | `true` | `overdraw`: count the fragments the depth test would reject too |
| `tile` | `16` | `triangleDensity`: side of the averaging tile in pixels |

### What each view counts

| Kind | Value of a pixel | Hidden surfaces |
| --- | --- | --- |
| `overdraw` | Fragments each draw rasterizes, one sample a pixel. Alpha-masked fragments count as if kept | Included. With `hidden: false`, only fragments that pass the depth test in draw order |
| `triangleDensity` | Triangles per pixel over a tile. The vertices are drawn as points, and triangles = points / 3. `image.triangles` is the total | Included. Vertices outside the view are not |
| `lightCount` | Point and spot lights the forward shader walks: those of the cluster, or every local light without a cluster grid | Not included |
| `shaderComplexity` | Material textures the pipeline variant declares. This is a static estimate, not a measured cost. `image.pipelines` lists the variants | Not included |
| `mipLevel` | Base colour mip level inferred from the UV derivatives. Sampler bias and anisotropic filtering are not modelled | Not included |
| `motion` | Length of the velocity vector in pixels | Not included |

The views count the main scene pass. Shadow, depth and post passes are not counted. A pixel where the view has nothing to say is `NaN`.

Confirm a cost that a view suggests with a timed run ([performance guide](../../guides/performance.md#find-the-cause)).

### Motion and history

`motion` needs `post.taa`, as it reads the velocity target of the temporal resolve. `image.vectors` holds x and y for each pixel: current minus previous position, y down. Background pixels hold 0.

`image.rejected` is 1 where the resolve has no history to use: the history was reset, the object has no previous position, or that position is outside the frame. `image.history` says whether the whole history was reset and why, so the first frame after `engine.cut` shows `'cut'`, and a later reset for another reason shows that reason.

Depth disocclusion of camera views is decided in the resolve shader and is not listed (`depthRejected` is `null`). `reactive` is `null` until the engine has a reactive mask.

### Frozen culling

`freezeCulling(scene, camera, options?)` copies what a camera decided, so that another camera can look around while the decisions stay. Call it after a frame drew the camera.

Without `options.mask` the camera's own `mask` decides, as in a plain `engine.frame`. For a camera view, pass the view's `mask` as `options.mask`.

```ts
import { freezeCulling } from 'zorzajs/devtools';

const scene = await engine.createScene(content, { lines: true });
const frozen = freezeCulling(scene, camera);
for (const { type, id, mesh, rejection } of frozen.rejected) console.log(type, id, mesh, rejection.reason);
const remove = frozen.draw({ length: 40 }); // then draw with an inspection camera
```

`items` holds every instance, with its cull sphere, and every static chunk, with its box. A `Rejection` holds the `bound` that was tested, the `reason` and, for occlusion culling, `tested` with the mip level and depth compared.

| `reason` | Why the bound was rejected |
| --- | --- |
| `hidden` | The game made it invisible |
| `masked` | Its visibility bits are not in the `mask` you gave |
| `behind` | It is wholly behind the camera |
| `left`, `right`, `bottom`, `top`, `near`, `far` | It is wholly outside that frustum plane |
| `distance`, `size` | The scene's [cutoff](scene-options.md#cutoffs) |
| `occluded` | A static instance hidden behind others, from the `occluded` option: `await culling.readHidden()` of [`zorzajs/occlusion`](occlusion.md) |

`draw({ length, kept })` draws the frozen frustum and a box around each rejected bound, coloured by reason (`REJECTION_COLOURS`), and returns the call that removes them. The scene needs `lines: true`. `kept: true` draws the kept bounds in green. The tests use the camera's own planes. Under `post.taa` the engine widens them by half a pixel.

Clusters of clustered draws are not listed, and neither is a level of detail the game chose itself.

### BVH traversal

`bvhHeat(hits, width, counter)` lays out the counters of a batch of GI rays, `width` rays to a row. Trace the rays with `stats: true` in `zorzajs/gi/rays`. `counter` is `'visits'` (default), `'triangles'` or `'depth'`. The result has `width`, `height`, `values`, `max`, `mean` and `unit`.

```ts
const image = bvhHeat(hits, columns);
```

## Performance advisor

From 0.9.0. Names what the frames over budget have more of, then times your switches one at a time against the original. It applies nothing. The [guide](../../guides/find-what-makes-a-frame-slow.md) shows the common case.

### `analyzeScene(host, options)`

```ts
analyzeScene(host: AdvisorHost, options: AdvisorOptions): Promise<Advice>
```

Loads the advisor on first use. It throws an `EngineError` for bad options or switches. It also throws one for a run whose trace the overlay was reading. It rejects with the signal's reason on a cancel. It rejects with an `Error` when a switch cannot be restored.

<!-- members: zorzajs/devtools AdvisorHost -->
| `AdvisorHost` field | Default | Meaning |
| --- | --- | --- |
| `run` | none | Draws the track from its reset and returns its rows. Without it no trial runs |
| `trace` | none | A recorded run whose slow frames are analysed. Without it the first run of `run` is |
| `switches` | none | What you can change and take back |
| `image` | none | Draws one fixed pose and reads it, for the quality difference |
| `memory` | none | `{ snapshot, cycle }`: a [memory inspector](#gpu-memory) snapshot, and one load and release |
| `content` | none | What `createScene` was given. The report then notes programs that exist only because a few meshes differ in having [vertex colours](scene-options.md#programs-per-material) |

<!-- members: zorzajs/devtools AdvisorOptions -->
| `AdvisorOptions` field | Default | Meaning |
| --- | --- | --- |
| `budgetMs` | required | Frame budget in milliseconds, above 0 |
| `metric` | `'work'` | `'work'`: the longer of CPU time and GPU span. `'interval'`: time between callbacks |
| `percentile` | `95` | Percentile of a run's frames that is compared: 50, 95 or 99 |
| `pairs` | `5` | Pairs of the A/A estimate and of each round, from 5 |
| `minSavingMs` | `0.1` | Smallest saving in milliseconds that can be confirmed |
| `minSavingRatio` | `0.02` | Smallest saving, as a share of the original, that can be confirmed |
| `memoryCycles` | `2` | Cycles compared after a first one, from 2 |
| `signal` | none | Cancels between runs. Settings are restored first |
| `log` | none | Receives one line per step |

A frame drawn with several views costs their whole GPU span, from the first begin to the last end. Where the timer gives lengths only, as on WebGL 2, the views' times are added. A frame whose views are not all timed is left out unless what was measured is already over budget.

Use `metric: 'interval'` only when the display does not pace the frames. Paced frames all take one refresh period.

### A switch

<!-- members: zorzajs/devtools AdvisorSwitch -->
| `AdvisorSwitch` field | Default | Meaning |
| --- | --- | --- |
| `id` | required | Unique name |
| `kind` | required | `'shadows'`, `'resolution'`, `'material'`, `'gi'`, `'post'`, `'batching'`, `'culling'`, `'animation'` or `'other'` |
| `change` | required | What it changes, in words |
| `target` | none | GPU pass, material or object it acts on. Without it the pass follows the kind |
| `view` | none | View index, for one view of a list |
| `lowersQuality` | `true` | Whether the variant looks worse on purpose |
| `unavailable` | none | Returns why the switch cannot be used now, or `null` |
| `apply` | required | Makes the change and returns what takes it back. If it throws, it has changed nothing |
| `baseline` | none | Puts the original into the condition the variant is compared under, and returns what takes it back. Held while the original's picture for this switch is drawn |

Trials run in the order of the kinds above. A kind with no switch is listed in `skipped`. So is a shadow switch when the trace shows no shadow work. Without GPU times, `resolution`, `material` and `post` trials are skipped under the `'work'` metric.

### How a saving is confirmed

1. The advisor times pairs of the original against itself. The largest difference is the noise.
2. Each switch runs in alternating pairs against the original, with the rule of `zorzajs bench`.
3. The median pair must beat the noise, `minSavingMs` and `minSavingRatio`, and all but one pair in five must agree.
4. A second round of pairs must say the same.

A finding is `confirmed`, `unchanged`, `inconclusive`, `slower`, `incomplete` or `failed`. It is `unchanged` only when the noise is under a quarter of the frame and the median saving is within it. `saving` holds the median paired saving and an order-statistic interval with its coverage. Savings of two trials are never added.

A test ([`test/devtools/advisor.test.ts`](../../../test/devtools/advisor.test.ts)) simulates 900 trials of switches that change nothing, over 300 seeds. Each run has 4 % load noise and drifts by 0.1 %. Frames jitter by 10 %, and 4 % of them stall. A trial uses 5 pairs of 32 frames. The rule confirmed a saving in 1 trial, and the test fails above 4. This is a simulation: real machines can drift in other ways.

### `engineRun(engine, options)`

```ts
engineRun(engine: Engine, options: EngineRunOptions): (signal?: AbortSignal) => Promise<AdvisorRun>
```

Returns the `run` of a host. Each call resets, attaches a trace, draws the track and detaches. With views, the trace keeps one row per view; a `frame` that draws more than 32 views is refused.

With `engine.post.dynamicResolution` on, a run turns it off while it draws and holds `engine.post.renderScale` at the scale the game was drawing, then puts both back. The function reads that scale on its first call, so make a new one for a new analysis. The run says so in its `notes`, which the report repeats. Another [`attach`](#attachengine-trace) on the same engine must be detached first.

From 0.9.0 a run is also refused while a [frame debugger](#frame-debugger) or [diagnostic views](#diagnostic-views) are attached, because their wrappers would be timed with the game.

<!-- members: zorzajs/devtools EngineRunOptions -->
| `EngineRunOptions` field | Default | Meaning |
| --- | --- | --- |
| `reset` | required | Puts the application back where the track starts |
| `frame` | required | Draws frame `index` through `engine.frame` or `engine.frameViews` |
| `frames` | `90` | Recorded frames, from 30 |
| `warmup` | `30` | Frames drawn first and not counted |
| `next` | `requestAnimationFrame` | Waits for the next frame |

### `engineSwitches(engine, options)`

```ts
engineSwitches(engine: Engine, options?: EngineSwitchOptions): Promise<AdvisorSwitch[]>
```

| Switch | What it does |
| --- | --- |
| `shadows-off` | Sets `castShadows: false` on each shadowed light. It removes shadow refresh and sampling together |
| `resolution` | Lowers `engine.post.renderScale`, not below the tier's bound. Under dynamic resolution it lowers the scale the game was drawing, and its `change` says to set `dynamicResolution = false` |
| `bloom-off`, `depth-of-field-off`, `auto-exposure-off`, `taa-off` | Turns that effect off. Skipped when it is off already |
| `material`, `gi`, `batching`, `culling`, `animation` | Unavailable, with the reason. Offer your own |

With dynamic resolution on, every switch above also turns it off at the scale the game was drawing, and so does its `baseline`. The times and both pictures are then of one fixed resolution. A game that keeps dynamic resolution on will not see these times as they are: the controller spends a saving on resolution.

<!-- members: zorzajs/devtools EngineSwitchOptions -->
| `EngineSwitchOptions` field | Default | Meaning |
| --- | --- | --- |
| `scene` | none | The drawn scene. Without it `shadows-off` is unavailable |
| `scaleFactor` | `0.7` | What the render scale is multiplied by, between 0 and 1 |

### Advice file

`Advice` is plain JSON with `format` `"zorzajs.advice"` and `version` `1` (`ADVICE_FORMAT`, `ADVICE_VERSION`). `await adviceText(advice)` writes it as text. `await readAdvice(json)` takes the text or the parsed value and throws an `EngineError` for another format or version, or a missing or malformed part. `zorzajs dashboard` does not read it.

| Field | Content |
| --- | --- |
| `status` | `'within-budget'`, `'analyzed'` or `'candidates-only'` |
| `gpu` | `'unavailable'` when no GPU time was measured. No cost is then attributed to a pass. WebGL 2 times whole frames, so it names no pass either |
| `original`, `noise` | Percentiles and frames over budget of the original, and the A/A noise |
| `affected` | Frames over budget with run, frame, view and cost, up to 20 |
| `candidates` | Source, name, medians on slow and ordinary frames, and frame numbers |
| `findings`, `skipped` | Every trial, with the slow frames it is about, and every switch that did not run |
| `retained` | `label`, `bytes`, `owners` and copies added per cycle; `null` without `host.memory` |
| `notes` | What the report cannot say |

A `retained` entry is `confirmed` when every cycle added a copy that stayed. It is `once` when only some did, which a cache filling also does.

