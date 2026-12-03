# 0.5.0 physics 3D release follow-up

The [O9.2 development comparison](050-o92-physics.md) recorded lower mean step time for Zorza in the six scenes with configurations meeting the common accuracy limits in Node and Chrome. Its three repetitions establish development evidence for those six scenes. The original `bin` lacked a comparable row, so this follow-up measures the centred, non-overlapping fixture from `9cbf2a0` on top of shared `dev` at `17e0d6e`.

The physics gate compares mean step time after the two stacks and CCD qualify. The `rays1000` query-only measurement is a separate diagnostic. It favoured Jolt. The median step-plus-query time was 0.817/1.846 ms for Zorza/Jolt in Node and 0.795/1.911 ms in Chrome. Defaults that miss the accuracy checks remain in the comparison alongside qualified settings.

## Awake bodies at the simulation horizon

The Node trace looked at the final 120 steps, before velocity resets at each collision substep. It recorded velocity and pose thresholds separately from the contact-based sleep delay. It left the simulation unchanged.

- In corrected `bin`, seed 1 at defaults reached rest at step 79 and slept at step 110. In seed 2, the 20 awake bodies still had a maximum linear speed of 0.113 m/s at the end, above the 0.05 m/s sleep threshold. Above-threshold velocity accounted for 1,093 body/substep samples and pose drift for 404. The overlap sleep-delay path affected 10 samples. The unchanged final pose hash was `1bbbe29a`.
- With `contactSlop: 0.0001` on `bin` seed 2, Zorza retained all 1,000 boxes and slept from step 207. Final overlap was 0.354 mm. Qualified Jolt slept from step 253 with 1.224 mm maximum overlap and all 1,000 boxes retained.
- Default `pour` retained all 200 cylinders and still had 189 awake at the horizon. The trace recorded 1,355 pose-drift samples, 125 above-threshold speed samples, and 312 overlap sleep-delay events in the last 120 steps. With the already-qualified 1 mm contact slop, Zorza slept from step 750 with 1.064 mm maximum overlap. Jolt slept from step 979 with 3.512 mm maximum overlap. The traces preserved the prior pose hashes, `14fd1d08` and `16b7716b`.

The scan now ranks candidates by active work amortized over the full scene. The previous `cylinders200` selection illustrates why this matters. It reduced work per active step but had 595 active steps, compared with 116 at Zorza's default. Its mean was 1.449 ms next to 0.551 ms for default Zorza in the same Node run.

## Corrected bin timing on the release Mac

The scan admitted 15 of 21 Zorza candidates to the common scene limits and selected `contactSlop: 0.001`. Both this setting and default Zorza qualified in Node and headless Chrome. Qualified Jolt used four collision steps, 20 velocity steps, and 1 mm penetration slop. Each timing uses the median of nine repetitions of the whole-scene mean. The paired ratio is the median of the per-repetition Jolt/Zorza step ratios.

| Runtime | Configuration | Mean step (ms) | First step (ms) | Active steps | Paired Jolt/Zorza ratio | Pairs favouring Zorza |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Node 26.13.0 | Zorza default | 0.492 | 8.385 | 87 | 2.09 | 9/9 |
| Node 26.13.0 | Zorza, 1 mm contact slop | 0.439 | 8.780 | 68 | 2.16 | 9/9 |
| Node 26.13.0 | Jolt qualified | 0.964 | 10.875 | 227 | — | — |
| Node 26.13.0 | Jolt default, outside limits | 4.962 | 5.365 | 1,177 | — | — |
| Chrome 158.0.8127.36 | Zorza default | 0.430 | 7.890 | 87 | 2.25 | 9/9 |
| Chrome 158.0.8127.36 | Zorza, 1 mm contact slop | 0.420 | 8.645 | 68 | 2.32 | 9/9 |
| Chrome 158.0.8127.36 | Jolt qualified | 0.975 | 10.695 | 227 | — | — |
| Chrome 158.0.8127.36 | Jolt default, outside limits | 5.017 | 5.485 | 1,177 | — | — |

Both qualified engines retained all 1,000 boxes. Peak final overlap was 0.023 mm at Zorza defaults, 0.232 mm with Zorza's selected setting, and 0.996 mm for qualified Jolt. Default Zorza slept at step 110, selected Zorza at 91, qualified Jolt at 250. All matched runs used the canonical seed, on an Apple M5 on AC power. The slowest paired advantage across either qualified Zorza configuration was 1.84×. Both configurations exceed the minimum 5% margin and the 8/9 sign threshold. This targeted run has no physics A/A calibration. [Candidate scan](raw/050-bin-release-physics/match-scan.json) · [Node measurements](raw/050-bin-release-physics/match-time-node.json) · [Chrome measurements](raw/050-bin-release-physics/match-time-Chrome.json)

```sh
node tools/bench.ts --suite physics --physics-phases match-scan --physics-scenes bin --physics-jobs 2 --skip-build --out 050-bin-release
node tools/bench.ts --suite physics --physics-phases match-time --physics-scenes bin --reps 9 --out 050-bin-release
```

## Nine paired repetitions on the six other scenes

The Apple M5 ran on AC power with Node 26.13.0 and headless Chrome 158.0.8127.36. The measured source was `ad06bcb`. Jolt 1.1.2 used four collision steps, 20 velocity steps, two position steps and 1 mm penetration slop. Both engines passed the two stack controls and CCD under the settings shown, then passed the scene-specific accuracy checks. Timing rechecked the final pose hash against the separate analysis. The data also include each engine's defaults and their qualification results.

The times are medians of nine whole-scene mean steps. Ratios are the medians of the nine paired Jolt/Zorza step ratios. Wins count pairs in which Zorza took less time.

| Scene | Zorza setting selected by the scan | Node Zorza / Jolt (ms) | Node ratio · wins | Chrome Zorza / Jolt (ms) | Chrome ratio · wins |
| --- | --- | ---: | ---: | ---: | ---: |
| `pile1000` | `substeps: 1` | 2.038 / 2.981 | 1.62× · 7/9 | 1.638 / 2.654 | 1.66× · 9/9 |
| `rest2000` | `substeps: 2, collisionSubsteps: 1` | 0.478 / 2.582 | 4.87× · 9/9 | 0.362 / 2.445 | 6.18× · 9/9 |
| `cylinders200` | Default | 0.862 / 6.970 | 7.79× · 9/9 | 0.796 / 7.269 | 9.23× · 9/9 |
| `rays1000` | `substeps: 1` | 1.120 / 2.594 | 2.54× · 9/9 | 1.134 / 3.508 | 3.15× · 9/9 |
| `chain20` | `substeps: 8` | 0.311 / 0.471 | 1.69× · 9/9 | 0.231 / 0.419 | 1.82× · 9/9 |
| `pour` | `contactSlop: 0.003` | 1.433 / 24.859 | 17.00× · 9/9 | 1.220 / 23.743 | 19.45× · 9/9 |

Eleven of the twelve rows met the numerical thresholds of at least eight wins and a 5% paired median advantage. On `pile1000` in Node the selected setting won 7/9. Default Zorza also qualified on that scene and won 8/9 at 1.32× in Node and 9/9 at 1.37× in Chrome.

In `rays1000` both engines made all 30,000 required hits in every repetition, with zero mismatches on the 25 analytic probes. Jolt's worst probe error was 0.02244 mm and Zorza's was below 0.000001 mm. Query-only time in ms was 0.333 / 0.152 in Node and 0.322 / 0.201 in Chrome, in Zorza/Jolt order. Step plus query in the same order was 1.453 / 2.746 in Node and 1.463 / 3.705 in Chrome.

In `pour` both engines retained all 200 cylinders in both runtimes. Zorza's selected setting left one cylinder awake at the horizon, compared with 189 at default Zorza settings. Qualified Jolt slept from step 979. The selected Zorza and Jolt final maximum overlaps were 3.117 mm and 3.512 mm.

The times are diagnostic. The preflight observed 0.53–1.06 foreign CPU cores, and an external Chromium process reached 7.30 cores in the Node samples and 8.44 in the Chrome samples. The standalone matched-accuracy runner records background load and has no separate A/A calibration. The raw timing exports retain CPU percentages and generalize unrelated process names. [Host preflight](raw/050-six-release-evidence/host-before-timing.json) · [Accuracy scan](raw/050-six-release-evidence/match-scan.json) · [Node measurements and controls](raw/050-six-release-evidence/match-time-node.json) · [Chrome measurements and controls](raw/050-six-release-evidence/match-time-Chrome.json)

```sh
scenes_3d=pile1000,rest2000,cylinders200,rays1000,chain20,pour
node tools/bench.ts --suite physics --physics-phases match-scan --physics-engines engine,jolt --physics-scenes "$scenes_3d" --physics-jobs 2 --out 050-six-release
node tools/bench.ts --suite physics --physics-phases match-time --physics-engines engine,jolt --physics-scenes "$scenes_3d" --reps 9 --skip-build --out 050-six-release
```
