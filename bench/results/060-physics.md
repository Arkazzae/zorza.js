# 0.6.0 physics release check

This check answers one question for the 0.6.0 tag: did 3D or 2D physics get slower since v0.5.2? It also records the competitor rows that were measured on the way. The full competitor matrix (every scene against every engine, Chrome rows, a fresh accuracy scan of every scene) and any speed work move to 0.7.0.

Machine: h3, AMD Ryzen 9 9900X (24 threads), Ubuntu 24.04, Node 26.13.0, headless Chrome 158.0.8127.107. Every timed batch held the host's bench lock, so no other benchmark ran beside it. Each run is a fresh `node --expose-gc` process.

## 3D: dev against v0.5.2

Since v0.5.2, `src/physics/` changed only in its queries (183374a: ray hits no longer allocate) and gained the camera obstruction query (607934d). The step path is the same source. The check runs dev (2de6bbd) against the same tree with v0.5.2's `src/physics/`, one process per run, alternating which tree goes first, 9 pairs per scene, at each engine's default settings, through `bench/physics/node-run.ts`. An A/A run of dev against itself, with the same pairing, gives the noise. Times are the median of the per-run whole-scene mean step. The ratio is the median of the paired ratios, v0.5.2 over dev.

| Scene | dev (ms) | v0.5.2 (ms) | v0.5.2 / dev | dev faster in | A/A ratio |
| --- | ---: | ---: | ---: | ---: | ---: |
| `pile1000` | 2.068 | 2.067 | 1.008 | 6/9 | 1.001 |
| `rest2000` | 0.558 | 0.559 | 1.002 | 5/9 | 1.008 |
| `cylinders200` | 0.682 | 0.677 | 0.988 | 3/9 | 0.994 |
| `rays1000` | 1.108 | 1.102 | 0.998 | 3/9 | 0.997 |
| `rays1000`, `substeps: 1` | 0.943 | 0.938 | 1.000 | 5/9 | 1.003 |
| `chain20` | 0.148 | 0.149 | 1.018 | 7/9 | 1.038 |
| `pour` | 7.665 | 7.677 | 1.005 | 5/9 | 0.997 |
| `bin` | 0.597 | 0.594 | 0.997 | 3/9 | 1.004 |

Every v0.5.2/dev ratio falls inside the A/A range of 0.994–1.038: no 3D regression. Dev and v0.5.2 end every scene on the same pose hash, so the simulation is unchanged bit for bit.

Ray queries got faster. On `rays1000` the 100 queries of a step take 0.375 ms on dev against 0.396 ms on v0.5.2 at defaults, a paired 1.06× (A/A 1.000). With `substeps: 1` it is 0.325 against 0.347 ms (1.07×, A/A 1.013). Repeating one step's 100 rays in a warm loop gives 0.123–0.128 ms on dev and 0.198 ms on v0.5.2.

## 2D: dev against v0.5.2 and Rapier 2D

`src/physics2d/` is the v0.5.2 source at 2de6bbd. e39ae0b then changed `contacts.ts` to stop boxing solver doubles in scenes with box stacks. The comparison runs `bench/physics2d/run.ts` in Node with the matched Rapier 2D settings of its README: 4 iterations, a contact frequency of 60 on the stack and a 0.1 length unit for CCD. Both engines pass every quality gate. Three launches per tree alternate between 2de6bbd (v0.5.2's 2D code) and 409f1c5 (with e39ae0b). Each launch runs 5 repetitions and drops the first as warm-up, so each cell holds 12 samples. Times are medians in µs per step.

| Scene | Zorza 2de6bbd | Zorza 409f1c5 | 409f1c5 against 2de6bbd | Rapier 2D 0.21.0 | Rapier / Zorza 409f1c5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `stack` | 11.29 | 10.63 | 1.06× faster | 17.89 | 1.68 |
| `pile` | 41.44 | 42.90 | 1.03× slower | 45.45 | 1.06 |
| `sparse` | 11.80 | 11.82 | same | 31.87 | 2.70 |
| `shared-x` | 8.52 | 8.53 | same | 31.05 | 3.64 |
| `ccd` | 8.43 | 7.84 | 1.08× faster | 53.53 | 6.83 |

The `pile` slowdown is consistent. The three launches per tree give 41.36–41.57 µs before e39ae0b and 42.70–43.08 µs after, while launches of one tree differ by about 0.5%. Zorza stays faster than Rapier 2D on every scene, but `pile`, the closest, has a 1.06× margin. Chrome rows and the calibrated pile gate (`--pile-gate`) were not run for this check.

## 3D competitor rows measured on the way

`match-scan` and `match-time` follow the [README's method](../physics/README.md#o92-same-accuracy-limits-and-timings): Jolt qualified with `{"collision":4,"velocity":20,"slop":0.001}` is the accuracy reference, and Zorza runs the lowest-work setting that matches its accuracy. There are 5 repetitions per runtime. The ratio is the median of the paired ratios, Jolt over Zorza.

| Scene | Zorza setting (scan) | Node Zorza / Jolt (ms) | Node ratio · wins | Chrome Zorza / Jolt (ms) | Chrome ratio · wins |
| --- | --- | ---: | ---: | ---: | ---: |
| `chain20` | `substeps: 8` | 0.246 / 0.353 | 1.44× · 5/5 | 0.245 / 0.361 | 1.47× · 5/5 |
| `rays1000` | `substeps: 1` | 0.940 / 2.250 | 2.40× · 5/5 | 0.942 / 2.267 | 2.41× · 5/5 |

Both scans selected the setting the 0.5.0 scan selected. A third scan, `rest2000`, again selected `{"substeps": 2, "collisionSubsteps": 1}`. It searched only four candidates around 0.5.0's selection, and its timing was not taken. The other four scenes (`pile1000`, `cylinders200`, `pour` and `bin`) were neither scanned nor timed. Their 0.5.0 standings in [050-physics-release.md](050-physics-release.md) carry over, since the 3D step is unchanged.

One query loss remains, as in 0.5.0. Inside the `rays1000` timing, the 100 queries of a step take 0.327 ms for Zorza and 0.164 ms for Jolt in Node, and 0.299 against 0.163 ms in Chrome. Jolt's queries are about 2× faster, although Zorza's whole step with queries is still 2.4× faster. A CPU profile of the queries alone puts 85% of their time in the walk of the AABB trees (`rayTree`, `src/physics/queries.ts`). That walk tests a node only when it is popped and always pushes the children in the same order, so the nearest hit tightens the search late. This is a 0.7.0 item.

At default settings Jolt is faster than Zorza on both measured scenes: `chain20` 0.091 against 0.150 ms, and `rays1000` 0.594 against 1.103 ms. Both defaults fall outside the common accuracy limits, as they did in 0.5.0.
