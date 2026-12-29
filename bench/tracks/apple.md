# Running the WebGPU checks on an Apple Mac

Use a clean Git checkout of the supplied revision on macOS, with a current Node.js 24 LTS or later and Google Chrome. The collector builds the pages locally. It needs no npm install, browser extension, existing Chrome profile or GPU utility. Keep the computer on mains power, disable Low Power Mode and close other GPU workloads.

Run these commands from the repository root in Terminal. Chrome normally lives in `/Applications/Google Chrome.app`. If yours is elsewhere, set `CHROME` to the full executable path inside the app after the `unset` command. For example, use `export CHROME="$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` for a per-user installation.

```sh
unset CHROME CHROME_BIN CHROME_FLAGS CHROME_HEADLESS
node --version
git status --short
node bench/tracks/collect.ts --apple --out .shots/m5
```

The status command should print nothing. Use a fresh output directory. Both browser tools start headless Chrome with temporary profiles. The collector checks the macOS host, the Apple adapter reported by Chrome, and the absence of a fallback adapter. It records the CPU model, browser version, revision and any power warnings. Check the CPU model in `run.json` before labelling results as M5.

The default run has 39 batches. Allow roughly half an hour or more, depending on the machine.

- `--suite depth` checks all 120 frames of each of five seeded tracks at 960 × 540 and both 1× and 4× MSAA.
- `--suite timed` measures five alternating rounds per track at 1920 × 1080 with 1× MSAA. The native repeat estimates noise. The scaled cases use 1280 × 720 input.
- `--suite lights` measures lighting cost and recovery after a cut on gallery and rotunda. These pages use 1920 × 1080 output.

Omit `--suite` for the full run. Give separate suites separate output directories. If interrupted, resume with the same checkout, Chrome and machine. The collector validates each saved batch and restarts the first missing one. A rejected batch or a change of machine, revision or browser needs investigation before reusing the results.

```sh
node bench/tracks/collect.ts --apple --out .shots/m5 --resume
```

Check the saved results offline and archive the complete folder for review. The audit reconstructs the summary from the raw files. It exits unsuccessfully if any expected batch is missing or invalid.

```sh
node bench/tracks/collect.ts --apple --out .shots/m5 --check &&
  ditto -c -k --keepParent .shots/m5 .shots/m5-results.zip
```

Return `.shots/m5-results.zip` with a note about any other activity during the run. It contains `run.json`, `summary.json` and tagged reports in `raw/`. A complete collection can contain an inconclusive comparison. If Chrome exposes no GPU timestamps, GPU timings are null and CPU and frame intervals remain separate. The audit checks the recorded hardware identity. Only a run on the target Mac supplies Apple measurements.
