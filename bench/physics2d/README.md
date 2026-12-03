# 2D rigid-body comparison

The runner compares Zorza and Rapier 2D 0.21.0 in Node and Chrome. It uses the same fixed tick, gravity, shapes, masses, initial poses, materials, and scene lengths. The vendor package is used by this benchmark alone.

```sh
sh bench/fetch-vendors.sh
npm run bench -- physics2d --reps 7 --rapier-iterations 4 \
  --rapier-stack-frequency 60 --rapier-ccd-length-unit 0.1 --name matched
```

The command writes `bench/.runs/matched/physics2d/report.json` and prints the JSON to stdout. Use `--out <file.json>` to choose a file directly.

Default Rapier settings can be inspected with `node bench/physics2d/run.ts --reps 1`. Its default 4 iterations miss the overlap limit in the 12-crate stack and thin-wall CCD. The comparison above increases the contact frequency on the 12-crate scene and uses a 0.1 m length scale for CCD. It retains the default frequency and scale for the other scenes. Pass `--no-browser` for Node alone, or `--rapier-dir` to use an isolated copy of the pinned package.

The quality pass runs before timing. A failed gate excludes that configuration from timing and exits with a nonzero status. The report includes the per-run samples, quality limits, solver settings, runtime, hardware and revision. See the [0.5.0 results](../results/050-native-2d.md).

Run the dense-pile performance gate on the release Mac:

```sh
node bench/physics2d/run.ts --pile-gate --out /tmp/physics2d-pile.json
```

The gate uses the existing 64-crate fixture and its 5 mm settled-overlap limit. It also checks that overlap limit through the end of the timed workload with sleep disabled in both engines. Each runtime calibrates the margin from five Zorza A/A pairs and validates it on five fresh pairs. A win requires a paired median ratio of at least one plus the calibrated margin and at least eight of nine pairs favouring Zorza, in Node and Chrome. The report records both verdicts. For iteration checks on the same fixture, pass `--scene pile` and `--zorza-iterations N`.
