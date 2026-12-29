# Developer tools: release checks

The four [release checks of the performance plan](plan-0.9.0-performance.md#release-checks) for `zorzajs/devtools`, with what proves each. Rows M2-4 and M2-5 of the [ledger](status-0.9.0.md).

## Disabled

| Claim | Proof |
| --- | --- |
| No engine module imports devtools | [Isolation test](../../test/devtools/isolation.test.ts) |
| No start holds the memory inspector or the view watch | [Release checks test](../../test/devtools/release-checks.test.ts) |
| After every tool is detached, frames ask the GPU for what they asked before, and no resource or wrapper stays | The same test, on both backends with fake devices |

No page that does not import the entry holds its code. The [package ceilings](../../tools/start-ceiling.json) are checked by `node tools/check-package.ts`.

## Recording

| Claim | Proof |
| --- | --- |
| The trace is a bounded ring and a full one counts what it loses | [Trace tests](../../test/devtools/trace.test.ts) |
| Recording a frame allocates nothing | [Allocation test](../../test/devtools/alloc.test.ts) |
| A trace, a capture and a diagnostic view never wait for the GPU | [Release checks test](../../test/devtools/release-checks.test.ts) on the fake WebGL 2 context. WebGPU has no call that waits |
| Detaching twice leaves nothing behind | The release checks test and the [frame debugger tests](../../test/devtools/frame-debugger.test.ts) |

The overhead comes from the [devtools page](../../examples/profiler-check/devtools.ts), on a computer that runs nothing else:

```sh
node tools/build.ts
node tools/shot.ts --page examples/profiler-check/devtools.html --url-params "backend=webgpu" --timeout 300
node tools/shot.ts --page examples/profiler-check/devtools.html --url-params "backend=webgl2" --timeout 300
```

`stats.overhead` compares each of these with no tool, in blocks of frames in the order ABBA. The target is a median of at most 2 % for collection alone, read against the off-against-off series.

| Field | What is compared |
| --- | --- |
| `offAndOff` | Nothing: the noise |
| `offAndCollecting` | A trace collecting |
| `offAndVisibleOverlay` | A trace and the open overlay, with the time of its redraws. The browser's compositing of the panel is not counted |
| `offAndIdleFrameDebugger` | A frame debugger attached and not recording |
| `capturedFrame` | The one frame a capture records, in milliseconds |

## Trust

| Claim | Proof |
| --- | --- |
| Exported percentiles hold up against a count over the rows | [Release checks test](../../test/devtools/release-checks.test.ts) |
| A missing timer or unmatched inputs make a comparison incomplete | [Verdict tests](../../test/tools/ab-verdict.test.ts) |
| A GPU result for another frame fills no row | [Trace tests](../../test/devtools/trace.test.ts) |
| A replay of other inputs is refused | [Replay tests](../../test/devtools/replay.test.ts) |
| The overlay and recorders stay out of timed runs | The advisor refuses the overlay, `engineRun` refuses recorders, and no benchmark module imports them |

## Delivery

| Item | Where |
| --- | --- |
| Example | [Devtools reference](../reference/api/devtools.md), the [devtools page](../../examples/profiler-check/devtools.ts) and [devtools-check](../../examples/devtools-check/main.ts) |
| Trace format | [Trace file](../reference/api/devtools.md#trace-file) |
| Budget schema | [Budget file](../reference/tools.md#budget-file) and [its JSON schema](../reference/performance-budget.schema.json) |
| Backends | [Backends](../reference/api/devtools.md#backends) |
| Measured overhead | Open: it is taken with the commands under Recording |
