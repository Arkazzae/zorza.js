# Devtools

`zorzajs/devtools` records the frames a game draws, so you can find a slow one. It keeps a bounded trace, summarizes it, writes it as JSON and shows it in an overlay. It also says [who holds the GPU memory](#gpu-memory). The engine never imports it.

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

How to read a trace is in the [performance guide](../../guides/performance.md#record-a-trace).

## What a row holds

The trace has one row for each submitted frame and view, keyed by run, frame and view. A single camera is view 0. Times are in milliseconds, and `null` means not measured.

| Field | Meaning |
| --- | --- |
| `run`, `frame`, `view` | Trace run, engine clock frame and view index |
| `now` | Time of the animation callback |
| `intervalMs` | Time since the previous submitted frame. `null` on the first frame of a run and on further views |
| `callerMs` | Time of the draw call. `null` under `engine.start` and on further views |
| `cpuMs` | The CPU phases of [`stats.cpuMs`](../stats.md). Phases nest, so do not add them |
| `gpuMs` | GPU span of this frame and view, filled when the result arrives |
| `gpuBeginMs`, `gpuEndMs` | Start and end of the span on the GPU clock, when the source reports them |
| `gpuPassMs` | Time of each GPU pass. Passes can overlap, so do not add them |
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
| WebGPU view lists | Missing |
| WebGPU with `timestamps: false` or without the feature | Missing |
| WebGL 2 | Missing |

A last frame's result can still be on its way when you export. `trace.counters` counts results that filled no row.

| Counter | Meaning |
| --- | --- |
| `expired` | The row had left the ring |
| `duplicate` | The row already had a result, or a (frame, view) row was recorded twice |
| `dropped` | An overwritten readback, a run, frame or view with no row, or a span of 0 |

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

The returned `Overlay` has `element`, `selected`, `refresh()`, `pause(index)`, `resume()` and `destroy()`. `destroy()` removes the panel and lets the trace record. A second call does nothing.

> [!NOTE]
> The overlay reads the whole trace on each redraw. Time your game with the overlay closed.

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
| `resources` | Each object once: creation order, owner, group, kind, label, format, width, height, depth or layers, mips, samples, bytes, `ownerFrame`. |

An owner is `engine`, `scene N`, `views N` (shared by a view list) or `views N, view i`. The groups are `textures`, `buffers`, `shadow atlases`, `histories` and `render targets`. An owner leaves the list when it is released.

`diffMemory(before, after)` takes two snapshots and lists what was added and removed, with the bytes of each, by owner. With `before` taken before a load and `after` taken after its release, `added` is what was retained.

"Tracked" is the size computed from each description of what the engine created. It is not device-wide video memory: driver padding, the canvas's own buffers, pipelines, programs and other applications are not included.

`inspector.stop()` turns it off and forgets what it saw. A second `inspectMemory()` while it is on returns the same inspector.

Draws are not observed, so no resource has a last use of its own. `ownerFrame` is the last frame a view of a view list drew, and `null` for every other owner.
