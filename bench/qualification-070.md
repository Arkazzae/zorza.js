# 0.7.0 M5 qualification queue

Prepare a clean checkout of the candidate and a separate clean checkout of `v0.6.0`. Install the pinned [vendors](README.md) and KTX-Software v4.4.2. Set `KTX` to the encoder path when it is outside `PATH`. Run the queue from the candidate checkout on the Apple M5 on AC power. The individual runners apply the quiet-machine limits and retry dirty launches.

```sh
node tools/qualify-070.ts --plan --name m5-070 --baseline-root /path/to/0.6.0
node tools/qualify-070.ts --name m5-070 --baseline-root /path/to/0.6.0 --limit 1
node tools/qualify-070.ts --name m5-070 --baseline-root /path/to/0.6.0
```

The plan command only prints the rows and their exact arguments. The queue first captures R1, one complete scene at a time, then merges the independent A/B and C/D controls. It requires validated margins before advancing to R2 and F2. R1 calibrates the candidate renderer. R2 captures the tagged renderer as `zorza-060` alongside the candidate and the third-party references so both revisions share each five-repetition scene group. F2 measures the candidate against the required third-party references and replays its A/A control over nine repetitions. F2 verdicts do not compare against the tag. Both frame modes and resolutions stay together for each scene. The cold scenes and bundle measurements are separate rows. After the 3D phases it runs the same stock 2D workloads on both revisions and backends, the candidate feature fixtures, the safe-area and stepper traces, and the volume comparisons. WebGL 2 shadow rows record the comparison against the same unshadowed volume. The matched Three.js Godrays and clustered-light rows use WebGPU. The packed-volume timing uses the production streaming path.

Progress, input pins and logs live under `bench/.runs/<name>/qualification/`. Successful 3D raw groups and their merged margins stay in their normal render run directories. Resume by repeating the command with the same name and checkouts. The queue verifies saved report and raw data hashes, preserves a failed attempt under a dated sibling path, and resumes compatible 2D feature reports when the feature runner can use their saved samples. Other interrupted workloads start a fresh group on resume. A checkout-wide lock serializes named queues. Keep other timing jobs out of the checkout while the queue runs. After an interrupted process and its Chrome children have exited, remove a stale `bench/.runs/qualification.active.lock` before restarting.

The queue records collection, eligibility and verdict independently. A completed timing group can still hold a feature, and a collected feature report marked for review needs its per-metric decision applied. Inspect the individual feature verdicts, reference quality results, percentile tables and loading measurements before declaring a release gate passed. Previously collected Linux or three-control reports remain supplementary. Package, installed-example, Safari and pilot checks have their own acceptance evidence. [3D commands and margins](render.md#collecting-the-macos-release-data) · [2D feature workloads](render2d/README.md#070-feature-workloads) · [Release plan](../docs/development/plan-0.7.0.md#performance-gates)

## Diffuse GI

Run the installed WebGPU and WebGL 2 acceptance room and the separate pinned DDGI quality and telemetry check before running the separate counterbalanced M5 collection with independent A/A controls. The 135 stock queue rows do not include GI. Supplemental measurements or correctness checks do not advance GI qualification. [GI commands and measured results](gi/README.md)
