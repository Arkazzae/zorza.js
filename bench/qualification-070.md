# 0.7.0 qualification queue

**The 0.7.0 run has stopped.** The owner limited the run to 500 launches during collection. See the [partial results](results/070-qualification.md) for what had already run. The commands below document the full 41-row procedure, which would take 2,268 launches before retries. The runner's `--limit` counts rows, so it cannot enforce a browser launch budget.

Prepare a clean checkout of the candidate and a separate clean checkout of `v0.6.0`. Install the pinned [vendors](README.md). Run the ship set natively on h3, a Linux x64 host with a Ryzen 9 9900X and two Radeon AI PRO R9700 cards. A container can hide other processes from the timing checks. Use windowed Chrome on Xvfb with Mesa Vulkan and select one R9700 by PCI address. For example, on h3:

```sh
export CHROME="$PWD/tools/chrome-xvfb.sh" CHROME_HEADLESS=0
export CHROME_FLAGS='--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist'
export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/radeon_icd.json
export DRI_PRIME='pci-<domain>_<bus>_<slot>_<function>!'
```

Check the address against `readlink -f /sys/class/drm/renderD128/device` or `renderD129`. Keep the same selector, driver, browser and baseline under a single run name. The profile only selects the 41 ship-set rows. The historical Mac M5 reports remain readable on their own. The old 3D and volume commands are outside the ship set and may require KTX-Software v4.4.2.

The vendor preflight compares the tracked package versions with the installed packages, lockfile and generated version manifest. A manually added filter can be present at the expected version while the lockfile still omits it. Check a prepared checkout before reserving a timing window:

```sh
node --input-type=module -e "import { verifyReleaseVendors } from './tools/bench/release-070-vendors.ts'; verifyReleaseVendors('bench/.vendor')"
```

If these records differ, run `sh bench/fetch-vendors.sh` in the candidate checkout with its own vendor directory. The script stages and verifies the npm pins before replacing the managed entries and preserves the KTX encoder. For a shared vendor directory reached via a symlink, perform the sync in the checkout that owns it before measuring. Keep an active run's pinned inputs available for replay. [Tracked versions](vendor-package.json)

```sh
node tools/qualify-070.ts --profile h3 --plan --baseline-root /path/to/0.6.0
node tools/qualify-070.ts --profile h3 --preflight --baseline-root /path/to/0.6.0
node tools/qualify-070.ts --profile h3 --baseline-root /path/to/0.6.0 --limit 1
node tools/qualify-070.ts --profile h3 --ship-set --name h3-070 --baseline-root /path/to/0.6.0 --quiet-wait 1800 --keep-going
```

Select rows with `--rows <id,...>` and `--kinds <3d|stock|feature|volume|gate,...>`. `3d` covers the 63 capture and merge rows and `gate` covers the safe-area and stepper rows. `--ship-set` selects the 41 cheapest decisive rows from `SHIP_SET` in `tools/bench/release-070-plan.ts`: the 2D feature, browser gate and paired stock 2D rows, cheapest first. Filters combine and apply before `--limit`. Rows keep queue order, except in the ship set. A merge row requires its captures in the same selection, and F2 also requires R1. Progress pins the selection. Resume with the same filters or choose a new name. `--plan` adds an estimated Chrome launch count to each row and prints the total on stderr. The estimate counts measured launches and fixed probes but no dirty retries. It comes to about 15,300 launches for the full queue, 11,900 for the 3D rows and 2,300 for the ship set.

The plan command prints the planned row arguments. The real queue adds its checkpoint path and verified input hash to measured 3D captures. Use the same `--quiet-wait` when printing the plan to see the chosen cutoff. The default is 300 seconds per existing quiet wait. Zero permits a single quiet sample. The queue forwards the cutoff to the 3D frame and cold-load rows, stock and feature 2D rows, safe-area, stepper, and measured volume lanes. The three bundle and three merge rows have no quiet wait. Volume image-matching probes retain their existing untimed behavior. The cutoff leaves idle thresholds, telemetry checks and retry limits unchanged. Each row log starts with the exact launch arguments, and the wait can be changed when resuming an incomplete run with the same pinned inputs. The queue first captures R1, one complete scene at a time, then merges the independent A/B and C/D controls. It requires validated margins before advancing to R2 and F2. R1 calibrates the candidate renderer. R2 captures the tagged renderer as `zorza-060` alongside the candidate and the third-party references so both revisions share each five-repetition scene group. F2 measures the candidate against the required third-party references and replays its A/A control over nine repetitions. F2 verdicts do not compare against the tag. Both frame modes and resolutions stay together for each scene. The cold scenes and bundle measurements are separate rows. After the 3D phases it runs the stock 2D CPU comparison, with the candidate and the tag in each rotated group on both backends, the candidate feature fixtures, the safe-area and stepper traces, and the volume comparisons. WebGL 2 shadow rows record the comparison against the same unshadowed volume. The matched Three.js Godrays and clustered-light rows use WebGPU. The packed-volume timing uses the production streaming path.

Progress, input pins and logs live under `bench/.runs/<name>/qualification/`. Successful 3D raw groups and their merged margins stay in their normal render run directories. Resume by repeating the command with the same name and checkouts. Progress pins the content of the measured trees, not HEAD. The engine tree is `src`, `shaders`, `package.json` and `package-lock.json`. The harness tree is `bench` without `bench/results`, `tools`, the browser gate scripts and `test/support`, and the examples the pages load. Markdown is excluded from both. A commit that leaves both trees unchanged, such as a documentation commit, keeps recorded rows and 3D checkpoints. A changed tree stops the queue and is named in the refusal. Each recorded row keeps the HEAD it ran at for reference. A paired stock report must match that HEAD. A partial feature report resumes only at the HEAD that collected it. Otherwise the row starts again. The queue verifies saved report and raw data hashes, preserves a failed attempt under a dated sibling path, and resumes compatible 2D feature reports when the feature runner can use their saved samples. Measured 3D rows retain a contiguous prefix of complete counterbalanced repetitions. A frame repetition includes every engine and control, resolution and frame mode. A cold-load repetition includes both resolutions and all engines. The queue opens a fresh browser calibration on resume, checks it against the original reference in both directions, and keeps the original fixed reference for the combined report. Only checkpoints written by the current protocol can be resumed. A typical R1 frame repetition requires 16 launches. If the original reference or inputs cannot be restored, use a new run name for a fresh series. The exact build, load assets, versions, browser settings, host and measured-tree pins must agree. Partial groups and rejected attempts stay in the dated archive. Other interrupted workloads start a fresh group.

To pause at a 3D repetition boundary, start the queue with `--stop-file /path/to/stop-marker` and create the marker while it runs. The runner finishes the current repetition when measurements can continue. If it is waiting to retry a rejected launch with Chrome closed, it stops at the next idle sample boundary. The raw report retains the rejected launch and the checkpoint retains completed repetitions. Remove the marker and repeat the same command to continue. Outside measured 3D rows the queue checks the marker before starting the next row. A machine-wide lock at `/tmp/zorzajs-bench-timing.lock` excludes other strict timing runs across checkouts. A child started by the queue uses the queue’s lock. Remove a stale machine lock only after its runner and browsers have exited. After an interrupted process and its Chrome children have exited, remove a stale `bench/.runs/qualification.active.lock` before restarting.

Without `--keep-going`, a row that ends incomplete stops the queue. With it, the queue records the row in `progress.json` and moves to the next selected row:

- **Blocked.** The runner used up its dirty-launch retries or its quiet wait. The record keeps the runner's reason, the busiest foreign processes named in that reason, the log and the HEAD. A merge whose captures are missing is also recorded as blocked without a launch.
- **Errored.** Anything else that leaves no complete result: a crash, a failed check such as a screenshot that differs, a report a crash cut short, a runner that could not be launched, or R1 margins that did not validate. The record keeps the exit code (null when the runner never started), the terminal message, the last 20 lines of the log, the log path and the HEAD.

Blocked and errored rows are never evidence. The next run of the same command retries them, and 3D and feature rows keep their completed repetitions. A pause stops the queue at once, before the next row and also after a row that failed while the stop file existed, which is then recorded as neither. An input change, a changed v0.6.0 checkout or changed vendors still stop the queue too.

The queue records collection, eligibility and verdict independently. Its final line counts passed, held and review rows, then blocked and errored rows, and the lines after it name each errored and blocked row. A queue that reaches its end with any errored or blocked row exits with status 2; a stop exits with status 1. For the ship-set rows, the queue applies the same amended evaluator as the report tool below. A collected row can still be held or undecided. The runner’s historical timing decisions remain in its raw report. Inspect the individual feature verdicts, reference quality results, percentile tables and loading measurements before declaring a release gate passed. Previously collected Linux or three-control reports remain supplementary. Package, installed-example, Safari and pilot checks have their own acceptance evidence. [3D commands and margins](render.md#collecting-the-macos-release-data) · [2D feature workloads](render2d/README.md#070-feature-workloads) · [Release plan](../docs/development/plan-0.7.0.md#performance-gates)

## Verdicts

```sh
node test/tools/capture-allocations-070.ts bench/.runs/<name>/allocations.json
node test/tools/verdict-070.ts bench/.runs/<name>/qualification --allocations bench/.runs/<name>/allocations.json --json bench/.runs/<name>/verdict.json --markdown bench/.runs/<name>/verdict.md
```

Keep generated evidence under `bench/.runs/<name>/` or outside the checkout. The paired stock runner requires a clean working tree on every launch.

The verdict tool judges a finished or partial queue against the plan's gates, under the rules as amended on 12 December 2026. It also takes a bare run name, and `--report <file>` adds a standalone report. It only reads reports. Each comparator wins, ties, holds or stays undecided, and the tool prints the pairs won, the median ratio, the median difference in milliseconds and the A/A margin. A loss holds only when it is confirmed and material, meaning more than 5% of the reference's time and more than 0.05 ms. A tie passes, and the output never calls it faster. A margin or full A/A control above 10% leaves the comparison undecided. Target bytes, draw counts, the hook's first frame and late compiles hold a row when broken. The tool combines rows into features and holds any feature built on a held one. It lists the ship set first, then the held volume rows for the record, then the 3D rows, which run after the release.

A row stays undecided in these cases:

- its report lacks strict evidence for the selected release host, browser or GPU,
- it has fewer than nine pairs;
- it lacks a lane or a validated margin;
- `progress.json` does not record it as completed with the same bytes.

Some rows need evidence or a decision beyond the time measurements.

- Shapes, stepping, cameras, anchors and safe-area framing require [allocation evidence](../docs/development/gpu-testing.md#attaching-allocation-evidence-to-qualification). Collect it on the frozen inputs outside the timing window. A positive sample holds the row. Missing or unmatched evidence leaves an otherwise passing row undecided.
- Historical capture reports lack the intervals surrounding each readback. The current runner records three intervals around each of four captures and evaluates their p99 against both references.
- A blend row whose CPU p99 holds while its CPU mean passes. The plan names no metric for that row.
- Blend modes and emission while data textures are held. Emission palettes build on colour maps, but the blend rows time blend modes alone.
- A capture or load time that loses by more than 5% but by no more than 0.05 ms. The plan states that floor per frame.
- A stepper loss beyond 0.05 ms in a fixture frame of 2048 steps that is no more than 0.05 ms a step. The plan names no number of steps per frame.

The CLI in `test/tools` uses the common evaluator in `tools/bench/verdict-070.ts`. The evaluator is excluded from the measurement pins. A change to a measurement or its inputs requires fresh evidence. [Amended rules](../docs/development/plan-0.7.0.md#rules-as-amended-on-12-december-2026)

## Historical M5 runs

For this release use the Linux commands above. The macOS wrapper below documents the earlier measurement setup.

`bench/qualify-unattended.sh` wraps the queue for an unattended window on the M5. It refuses to start unless `pmset -g batt` reports AC power. Next it samples foreign load for 10 s with the harness's own quiet check and prints the busiest processes. It then runs the queue under `caffeinate -dimsu` and passes every argument through. The queue gets a stop file, `bench/.runs/qualify-unattended.stop` unless `QUALIFY_STOP_FILE` names another, and the script prints its path. Create the file to pause at the next 3D repetition or row boundary. Remove it and repeat the command to continue.

Close every GUI app first, including the IDE, chat apps and browsers. A timing launch allows other processes at most 1.0 CPU core on average and the GPU at most 10% busy before the launch. The A/A pairs judge the noise left within those limits. WindowServer and the IDE alone idle at about 0.6 cores on this Mac, which leaves little room for anything else, and open GUI apps kept the idle GPU at 11–19% in the 11 December snapshot. Launches over either limit are retried and then block their row. Check the printed sample before leaving the machine.

For an overnight ship-set run:

```sh
sh bench/qualify-unattended.sh --name m5-070-ship --baseline-root /path/to/0.6.0 --ship-set --keep-going --quiet-wait 1800
```

The ship set is about 2,300 launches. The full queue's 15,300 launches were estimated to need at least 85 quiet hours. At that rate the ship set needs about 13 hours, so it can take a second night. Repeat the same command to continue. It retries any blocked and errored rows, and exits with status 2 while any remain. Leave the checkout alone during the window. The paired stock runner still requires a fully clean checkout and the same HEAD from start to end of each row. A commit or an uncommitted edit during a stock row errors that row, and with `--keep-going` the queue moves on. An uncommitted edit inside the measured trees stops the queue.

## Diffuse GI

Use the [GI suite](gi/README.md) for the installed WebGPU and WebGL 2 room and the separate DDGI comparison. GI is experimental in 0.7.0. These measurements do not count towards the 41 deciding rows.

Use a new queue name for the paired stock rows. Separate candidate and tag reports from an earlier queue cannot supply paired samples. [Standalone stock command and scope](render2d/README.md#stock-parity-with-the-release-tag)

[Stock queue audit and remaining release decisions](qualification-070-audit.md)

## Packaged integration comparison

This optional comparison requires an external application and its fixture. The public qualification run has no dependency on either.
