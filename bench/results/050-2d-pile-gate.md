# 0.5.0 dense 2D pile on macOS

December 3, 2026 on the Apple M5 release Mac, macOS 27.0, Node 26.13.0 and headless Chrome 158.0.8127.36. The fixture drops 64 half-metre crates under 9.81 m/s² of gravity at 60 Hz. It uses Rapier 2D 0.21.0 with four solver iterations. [Fixture and commands](../physics2d/README.md)

Both engines must keep all crates in the fixture, report zero dropped data, and stay within 5 mm of settled overlap. The runner checks the sleep-enabled simulation and independently applies the same quality limit with sleep disabled through tick 564, matching the timing configuration. It warms 180 ticks and times 384 ticks per independent world. Tables report the median of nine per-run means. The ratio is paired Rapier/Zorza by repetition. The performance cell requires eight or more wins and a median ratio of at least one plus the runtime's calibrated, validated A/A margin.

The 2D profile attributed 84% of physics samples to the contact solve. It hit the 32-sweep cap in all 9,984 sampled active ticks. Together we removed redundant convergence checks, cached local polygon geometry, specialized quadrilateral projection, and skipped island construction for worlds with sleep disabled. [Baseline and profile](050-native-2d.md)

## Wall-clock result

The dense pile passes the quality checks. It fails the performance gate at both 32 and 11 Zorza sweeps. Rapier won all nine pairs in every validated cell. Both settings were timed from a clean revision that is no longer in this branch's history.

| Zorza sweeps | Runtime | Zorza ms/step | Rapier ms/step | Paired Rapier/Zorza | Zorza wins | A/A margin | A/A validation |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | Node | 0.12570 | 0.03947 | 0.313 | 0/9 | 7.1% | 5/5 |
| 32 | Chrome | 0.11823 | 0.03620 | 0.305 | 0/9 | 12.0% | 5/5 |
| 11 | Node | 0.11727 | 0.07194 | 0.614 | 0/9 | 7.1% | 5/5 |
| 11 | Chrome | 0.09401 | 0.05755 | 0.612 | 0/9 | 12.6% | 5/5 |

For 11 sweeps the first comparison validated Node and had 4/5 Chrome validation ties. The one rerun validated Chrome and had 3/5 Node ties. The table uses Node from the first comparison and Chrome from the rerun. The captures include every pair and both controls.

Peak settled overlap without sleep was 1.659 mm at 32 sweeps, 4.964 mm at 11 sweeps, and 4.830 mm for Rapier. With sleep enabled, the corresponding peaks were 1.565 mm, 4.770 mm and 4.726 mm. Node and Chrome agreed on those values. Every crate stayed in the scene.

```sh
node bench/physics2d/run.ts --pile-gate --out /tmp/physics2d-pile-default.json
node bench/physics2d/run.ts --pile-gate --zorza-iterations 11 --out /tmp/physics2d-pile-11.json
```

## Iteration and implementation trials

The Node quality screen tried every fixed cap from 1 to 14 and also 16, 20, 24 and 32. Eleven was the first cap to satisfy both quality runs. Twelve reached 5.50 mm with sleep disabled. Fourteen reached 4.12 mm. The lower cap is a benchmark option through `--zorza-iterations`, and `World2D` keeps its default cap of 32.

A separate trial prepared the two-point normal matrix once per contact in a revision that is no longer in this branch's history. It preserved the same 600-tick traces. In a separate nine-pair diagnostic using Node's thread CPU time, the combined change without the matrix was 1.026× the speed of `6172151` at 32 sweeps, and the matrix trial was 1.029×. The matrix adds three `Float64` values per contact slot. It remains on its experimental branch. The diagnostic was run with other processes on the host and provides no release timing evidence.

The first 14-sweep and matrix 11-sweep wall-clock series coincided with unrelated tests on the host and had Node A/A margins of 173% and 211%. Their wall-clock times are excluded from the qualification table.

## Verification

The full suite on the same timed revision passed 1,161 tests with one skip. The suite includes 17 focused physics2d tests, one of which checks steady-state allocation. Architecture reported zero violations. On the matrix trial, TypeScript 6.0.3 with the contribution workflow's `@types/node@26.6.11` passed both projects. The replay on that trial matched the native 2D qualification. Node and Chrome produced digest `3350023366` over 900 replay ticks, including both snapshot continuations, 183 events and 201 CCD hits.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/raw/050-pile/`.
