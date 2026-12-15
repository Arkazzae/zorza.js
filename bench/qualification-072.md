# Zorza.js 0.7.2 qualification

The release qualification records functional GPU coverage, rendered model references and the Node test suite. Cross-engine performance has its own paired report.

## Functional and reference evidence

Use one checkout at the release commit and a dedicated output directory. The wrapper prepares the vendor packages and reference assets for the quality and Node steps.

```sh
node tools/qualify-072.ts --dry-run
sh bench/qualify-072.sh --out .shots/qualify-072
sh bench/qualify-072.sh --out .shots/qualify-072 --resume
```

Use `--steps build,gpu,quality,node` to select the work. The Node step needs the Fox pack from the quality build. The GPU step runs the manifest at 300 frames by default. Reference runs cover 51 models on each backend and compare the Zorza screenshot digests with 0.7.1. The Markdown and JSON summaries record which groups produced complete results, fixture failures, skips, memory observations and the host load.

Each group runs under the shared heavy lock. The estimated hold is 300 seconds by default and the runner yields for at least 20 seconds between holds. A signal ends the active process group before releasing its lock. Keep `steps.json` alongside the reports. A checkpoint pins the commit, Chrome version, frame count and group plan. An interrupted group runs again if its artifact is incomplete. A new run gets its own quality report names, so older unfinished logs remain available for diagnosis without entering the new summary.

The runner collects the series before judging the selected steps. Read `result` in `summary.json` or the first lines of `summary.md`. A completed failure remains a failure on `--resume`. Use a separate output directory for an independent repeat. Unselected stages can retain earlier evidence and do not affect the current exit status.

| Exit | Result | Meaning |
| --- | --- | --- |
| 0 | `complete` | All selected steps completed. Review Node skips, fixture notes and image differences separately. |
| 1 | `failed` | A command or check failed or a test was cancelled. This takes precedence over missing evidence. |
| 2 | `incomplete` | A required group, exit status, hardware run or artifact is missing or inconsistent. Hardware preflight skips appear under `gpu.skipped`. |

Keep the reference suite's `bench/.runs/q072-*/quality` directories with their reports and screenshots. The runner checks each model's 1280 × 960 PNG against the corresponding engine's RGB hash, including both reference engines. It also checks that the groups report a consistent engine hash. Reusing the browser build under `--skip-build` records the current source hash with a warning. A difference from the 0.7.1 Apple PNG digest calls for inspection on matched hardware. Exit 0 alone does not establish image parity or release readiness.

## Paired cross-engine timing

The Linux bench runner in `tools/bench/cross-engine.sh` uses its host lock and records the commit before each batch. Use the [dedicated clone and runner setup](render.md#cross-engine-comparison-on-a-shared-linux-host) on a configured bench host. A typical WebGPU run pins the release commit and uses nine repetitions.

```sh
"$runner" run --name release-072 --commit "$sha" --backends webgpu
"$runner" analyse --name release-072 --json "$XC_CLONE/paired.json" --markdown "$XC_CLONE/paired.md"
```

The planner keeps clean launches and retries only missing cells. The report pairs one clean launch per repetition, scene, backend, engine and timing mode. Independent A/A rows validate a noise margin before the report gives a timing verdict. Capped and uncapped Chrome flags are checked within their own mode. WebGL rows require a recorded hardware renderer. On h3 use `XC_GL_PROFILE=h3` for WebGL 2. Every resume runs fresh probes. Timed launches record their own renderer. Batches from another commit, old batches with no pin, and truncated raw results cannot complete a cell.

The standard workloads use the common render settings described in [Render benchmarks](render.md). For optional scenes and Babylon.js FAST, add frame evidence before giving a paired verdict. A known mismatch keeps the timings visible and makes the verdict undecided in any scene. Put this evidence beside `params.json` in `quality.json`, with the same full commit and one row per comparison.

```json
{
  "commit": "RELEASE_SHA",
  "rows": [
    {
      "scene": "static10k",
      "backend": "webgpu",
      "engine": "babylon-webgpu:snapshot=fast",
      "matches": false,
      "evidence": "Frame 420 omits geometry visible in the reference"
    }
  ]
}
```

The local device tests use an adb shim and a loopback DevTools server. A device run can start with the compressed-texture manifest after connecting a phone. See [the tool reference](../docs/reference/tools.md#android-and-devtools-targets).
