# 0.5.0 O9.2 physics against Jolt

The recorded `bin` timings used the original offset-layer fixture and centre-based retention rule. The [correctness follow-up](#bin-fixture-and-retention-correction) exercises the corrected scene.

The comparison used Zorza engine revision `5ba091f` and Jolt 1.1.2's single-threaded WASM build on an Apple M5, macOS 27.0, on AC power. Node was 26.13.0 and headless Chrome was 158.0.8127.36. The regular timing series used three sequential repetitions per row with alternating order. These are development measurements on the canonical scene seed. The release runs R1/R2 and the Linux hardware-counter probe remain separate.

The [procedure](../physics/README.md#o92-same-accuracy-limits-and-timings) derives per-scene error limits from the same Jolt setup on both runtimes. Both engines have to keep the two stacks standing and pass CCD. The comparison also checks final overlap depth and pair counts, retained bodies, peak chain gap and the ray oracle where applicable. This is a shared error budget. The measured errors below show how far apart the trajectories still are. Jolt's thin cylinders have a 0.5 mm convex radius in this adapter. The ruler measures overlap against the nominal geometry.

| Scene | Zorza settings selected by the scan | Result at the common limits |
| --- | --- | --- |
| pile1000 | `{"substeps":2,"collisionSubsteps":1}` | Pass |
| rest2000 | `{"substeps":2,"collisionSubsteps":1}` | Pass |
| cylinders200 | `{"supportPass":0}` | Pass. Zorza's default also passes, settles, and has the lower measured time. |
| rays1000 | `{"substeps":1}` | Pass. The analytic error stays below 0.1 mm, with 30,000 hits for both engines. |
| chain20 | `{"substeps":8}` | Pass. The worst separation across all anchors is 5.538 mm for Zorza and 10.008 mm for qualified Jolt. |
| pour | `{"contactSlop":0.003}` | Pass at the simulated horizon. One body in Zorza remains active at the end. |
| bin | No passing candidate among 20 requests | Neither the default nor any sweep candidate fits Jolt's retention limit. Zorza sent 9–20 bodies over the wall, against one for qualified Jolt. The time rows are diagnostic. |

Jolt qualified with `{"collision":4,"velocity":20,"slop":0.001}` and the default two position steps. The default Jolt settings failed the cylinder stack and stay visible as a baseline. Step times exclude ray queries, body spawn, and scene construction. Every timed repetition agreed with the respective untimed analysis's final pose hash.

Five Zorza scene/configuration pairs had different pose hashes between Node and Chrome. All qualification verdicts agreed. The two cylinder rows measured 0.060/0.066 mm and 0.536/0.142 mm of maximum overlap in Node/Chrome, respectively. Default `bin` sent 14 bodies over the wall in Node and 13 in Chrome. The recorded one-minute load average started at 12.42 after the parallel screening phase and fell to 2.26 by the final Node scenario. The comparison uses individual runtime results and paired ranges.

The timing tables are in milliseconds. Each cell is the median of the three per-run statistics. Active steps start at first impact (step zero for a resting scene) and exclude steps on which every body sleeps. The ratio is paired by repetition. Values greater than 1 mean lower step time for Zorza. Ray-query time remains a separate column.

## Measurements

### node/v26.13.0 step times

| Scene | Configuration | Mean | After step 1 | Step 1 | Active median / p95 | Active steps | Settled median | 100 rays | Common limits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| pile1000 | Zorza default | 1.479 | 1.472 | 5.723 | 5.263 / 8.563 | 190 | 0.006 | — | Pass |
| pile1000 | Jolt qualified | 2.140 | 2.126 | 10.173 | 3.448 / 8.253 | 293 | 0.000 | — | Pass |
| pile1000 | Jolt default | 7.098 | 7.101 | 5.208 | 7.448 / 9.981 | 577 | — | — | Outside |
| pile1000 | Zorza loosened | 1.307 | 1.301 | 5.031 | 1.478 / 4.938 | 392 | 0.003 | — | Pass |
| rest2000 | Zorza default | 0.414 | 0.319 | 57.121 | 5.690 / 15.799 | 30 | 0.011 | — | Pass |
| rest2000 | Jolt qualified | 1.436 | 1.365 | 43.639 | 6.798 / 6.975 | 120 | 0.000 | — | Pass |
| rest2000 | Jolt default | 0.158 | 0.123 | 21.665 | 1.882 / 17.296 | 29 | 0.000 | — | Outside |
| rest2000 | Zorza loosened | 0.280 | 0.205 | 45.065 | 3.067 / 12.971 | 31 | 0.007 | — | Pass |
| cylinders200 | Zorza default | 0.551 | 0.545 | 4.291 | 2.219 / 7.190 | 116 | 0.002 | — | Pass |
| cylinders200 | Jolt qualified | 4.708 | 4.701 | 8.363 | 19.764 / 22.111 | 143 | 0.000 | — | Pass |
| cylinders200 | Jolt default | 0.543 | 0.536 | 4.697 | 7.266 / 11.363 | 45 | 0.000 | — | Outside |
| cylinders200 | Zorza loosened | 1.449 | 1.445 | 4.129 | 0.883 / 3.607 | 595 | — | — | Pass |
| rays1000 | Zorza default | 0.730 | 0.716 | 4.819 | 0.567 / 1.334 | 262 | — | 0.192 | Outside |
| rays1000 | Jolt qualified | 1.744 | 1.734 | 4.659 | 1.970 / 2.593 | 262 | — | 0.103 | Pass |
| rays1000 | Jolt default | 0.463 | 0.454 | 3.467 | 0.504 / 0.698 | 262 | — | 0.105 | Outside |
| rays1000 | Zorza loosened | 0.642 | 0.628 | 4.581 | 0.477 / 1.222 | 263 | — | 0.175 | Pass |
| chain20 | Zorza default | 0.119 | 0.112 | 5.132 | 0.095 / 0.165 | 584 | — | — | Outside |
| chain20 | Jolt qualified | 0.321 | 0.317 | 2.584 | 0.309 / 0.362 | 583 | — | — | Pass |
| chain20 | Jolt default | 0.083 | 0.079 | 2.037 | 0.077 / 0.092 | 586 | — | — | Outside |
| chain20 | Zorza loosened | 0.198 | 0.190 | 5.354 | 0.164 / 0.271 | 583 | — | — | Pass |
| pour | Zorza default | 5.802 | 5.798 | 9.839 | 5.887 / 6.363 | 1195 | — | — | Pass |
| pour | Jolt qualified | 20.005 | 20.020 | 2.476 | 26.273 / 28.353 | 974 | 0.000 | — | Pass |
| pour | Jolt default | 0.497 | 0.496 | 2.068 | 4.034 / 7.683 | 156 | 0.000 | — | Outside |
| pour | Zorza loosened | 1.000 | 0.993 | 9.447 | 0.010 / 6.973 | 1195 | — | — | Pass |
| bin | Zorza default | 7.810 | 7.804 | 15.593 | 8.529 / 9.750 | 1177 | — | — | Outside |
| bin | Jolt qualified | 1.558 | 1.550 | 12.026 | 1.954 / 10.397 | 433 | 0.000 | — | Pass |
| bin | Jolt default | 7.652 | 7.653 | 6.247 | 7.873 / 9.163 | 1177 | — | — | Outside |

### node/v26.13.0 paired ratios

| Scene | Zorza setting | Median Jolt / Zorza | Range |
| --- | --- | --- | --- |
| pile1000 | default | 1.44 | 1.43–1.45 |
| pile1000 | loosened | 1.64 | 1.39–1.66 |
| rest2000 | default | 3.47 | 3.45–3.48 |
| rest2000 | loosened | 5.16 | 5.13–5.17 |
| cylinders200 | default | 8.55 | 8.22–8.60 |
| cylinders200 | loosened | 3.25 | 3.00–3.26 |
| rays1000 | loosened | 2.72 | 2.65–2.79 |
| chain20 | loosened | 1.62 | 1.57–1.71 |
| pour | default | 3.45 | 3.32–3.50 |
| pour | loosened | 20.09 | 19.42–20.11 |

### Chrome/158.0.8127.36 step times

| Scene | Configuration | Mean | After step 1 | Step 1 | Active median / p95 | Active steps | Settled median | 100 rays | Common limits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| pile1000 | Zorza default | 1.437 | 1.430 | 5.535 | 5.210 / 8.640 | 190 | 0.005 | — | Pass |
| pile1000 | Jolt qualified | 2.156 | 2.143 | 10.100 | 3.460 / 8.275 | 293 | 0.000 | — | Pass |
| pile1000 | Jolt default | 7.145 | 7.149 | 5.125 | 7.550 / 10.140 | 577 | — | — | Outside |
| pile1000 | Zorza loosened | 1.244 | 1.238 | 4.675 | 1.410 / 4.760 | 392 | 0.005 | — | Pass |
| rest2000 | Zorza default | 0.372 | 0.301 | 43.165 | 5.640 / 8.215 | 30 | 0.010 | — | Pass |
| rest2000 | Jolt qualified | 1.468 | 1.393 | 46.530 | 6.860 / 7.445 | 120 | 0.000 | — | Pass |
| rest2000 | Jolt default | 0.167 | 0.130 | 22.530 | 1.990 / 18.300 | 29 | 0.000 | — | Outside |
| rest2000 | Zorza loosened | 0.249 | 0.190 | 36.055 | 3.135 / 7.780 | 31 | 0.005 | — | Pass |
| cylinders200 | Zorza default | 0.554 | 0.547 | 3.935 | 2.390 / 7.000 | 116 | 0.000 | — | Pass |
| cylinders200 | Jolt qualified | 4.923 | 4.917 | 8.425 | 20.965 / 23.645 | 143 | 0.000 | — | Pass |
| cylinders200 | Jolt default | 0.578 | 0.571 | 4.660 | 7.720 / 12.330 | 45 | 0.000 | — | Outside |
| cylinders200 | Zorza loosened | 1.553 | 1.547 | 3.800 | 1.140 / 3.775 | 595 | — | — | Pass |
| rays1000 | Zorza default | 0.712 | 0.699 | 4.665 | 0.550 / 1.265 | 262 | — | 0.196 | Outside |
| rays1000 | Jolt qualified | 1.807 | 1.796 | 4.880 | 2.015 / 2.730 | 262 | — | 0.104 | Pass |
| rays1000 | Jolt default | 0.514 | 0.503 | 3.575 | 0.565 / 0.760 | 262 | — | 0.114 | Outside |
| rays1000 | Zorza loosened | 0.620 | 0.604 | 4.355 | 0.465 / 1.125 | 263 | — | 0.175 | Pass |
| chain20 | Zorza default | 0.114 | 0.107 | 4.595 | 0.090 / 0.150 | 584 | — | — | Outside |
| chain20 | Jolt qualified | 0.340 | 0.337 | 2.615 | 0.330 / 0.380 | 583 | — | — | Pass |
| chain20 | Jolt default | 0.089 | 0.086 | 1.990 | 0.085 / 0.100 | 586 | — | — | Outside |
| chain20 | Zorza loosened | 0.191 | 0.182 | 5.745 | 0.160 / 0.230 | 583 | — | — | Pass |
| pour | Zorza default | 5.872 | 5.869 | 8.700 | 5.955 / 6.450 | 1195 | — | — | Pass |
| pour | Jolt qualified | 19.706 | 19.720 | 2.255 | 25.955 / 28.090 | 974 | 0.000 | — | Pass |
| pour | Jolt default | 0.496 | 0.495 | 1.845 | 3.970 / 7.635 | 156 | 0.000 | — | Outside |
| pour | Zorza loosened | 0.990 | 0.983 | 8.465 | 0.010 / 7.075 | 1195 | — | — | Pass |
| bin | Zorza default | 8.336 | 8.331 | 13.375 | 8.415 / 9.515 | 1177 | — | — | Outside |
| bin | Jolt qualified | 1.531 | 1.522 | 11.820 | 1.985 / 10.495 | 433 | 0.000 | — | Pass |
| bin | Jolt default | 7.637 | 7.638 | 6.095 | 7.850 / 9.090 | 1177 | — | — | Outside |

### Chrome/158.0.8127.36 paired ratios

| Scene | Zorza setting | Median Jolt / Zorza | Range |
| --- | --- | --- | --- |
| pile1000 | default | 1.50 | 1.44–1.51 |
| pile1000 | loosened | 1.75 | 1.71–1.83 |
| rest2000 | default | 3.98 | 3.89–3.99 |
| rest2000 | loosened | 5.99 | 4.49–6.24 |
| cylinders200 | default | 8.76 | 8.57–8.88 |
| cylinders200 | loosened | 3.13 | 3.13–3.19 |
| rays1000 | loosened | 2.90 | 2.90–3.79 |
| chain20 | loosened | 1.78 | 1.77–1.80 |
| pour | default | 3.35 | 3.26–3.48 |
| pour | loosened | 20.08 | 19.46–20.41 |

### Node accuracy and settling

| Scene | Configuration | Overlap max (mm) | Pairs >0.1/0.5/1 mm | Peak joint gap (mm) | Bodies lost | Rest after impact (s) | Asleep after impact (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| pile1000 | Zorza default | 0.024 | 0/0/0 | — | 0 | 2.30 | 2.50 |
| pile1000 | Jolt qualified | 1.128 | 514/81/4 | — | 0 | 4.27 | 4.25 |
| pile1000 | Jolt default | 28.390 | 1814/1748/1700 | — | 12 | — | — |
| pile1000 | Zorza loosened | 0.018 | 0/0/0 | — | 0 | 5.63 | 5.85 |
| rest2000 | Zorza default | 0.000 | 0/0/0 | — | 0 | 0.00 | 0.50 |
| rest2000 | Jolt qualified | 0.000 | 0/0/0 | — | 0 | 0.00 | 2.00 |
| rest2000 | Jolt default | 0.000 | 0/0/0 | — | 0 | 0.00 | 0.48 |
| rest2000 | Zorza loosened | 0.000 | 0/0/0 | — | 0 | 0.00 | 0.52 |
| cylinders200 | Zorza default | 0.060 | 0/0/0 | — | 0 | 1.07 | 1.73 |
| cylinders200 | Jolt qualified | 3.288 | 174/91/23 | — | 0 | 2.18 | 2.17 |
| cylinders200 | Jolt default | 6.556 | 814/727/604 | — | 36 | 0.43 | 0.50 |
| cylinders200 | Zorza loosened | 0.536 | 25/1/0 | — | 0 | — | — |
| rays1000 | Zorza default | 0.003 | 0/0/0 | — | 0 | — | — |
| rays1000 | Jolt qualified | 36.473 | 303/220/172 | — | 0 | — | — |
| rays1000 | Jolt default | 50.493 | 406/400/397 | — | 0 | — | — |
| rays1000 | Zorza loosened | 0.003 | 0/0/0 | — | 0 | — | — |
| chain20 | Zorza default | 0.000 | 0/0/0 | 14.060 | 0 | — | — |
| chain20 | Jolt qualified | 0.000 | 0/0/0 | 10.008 | 0 | — | — |
| chain20 | Jolt default | 0.000 | 0/0/0 | 26794.466 | 0 | — | — |
| chain20 | Zorza loosened | 0.000 | 0/0/0 | 5.538 | 0 | — | — |
| pour | Zorza default | 0.942 | 45/2/0 | — | 0 | — | — |
| pour | Jolt qualified | 3.512 | 542/493/379 | — | 0 | 13.92 | 13.90 |
| pour | Jolt default | 8.636 | 862/688/540 | — | 13 | 0.38 | 0.58 |
| pour | Zorza loosened | 3.117 | 241/157/88 | — | 0 | — | — |
| bin | Zorza default | 1.626 | 29/3/1 | — | 14 | — | — |
| bin | Jolt qualified | 14.690 | 690/290/147 | — | 1 | 1.73 | 2.07 |
| bin | Jolt default | 35.977 | 1572/1551/1537 | — | 0 | — | — |

### Zorza active-step work on Node

| Scene | Configuration | Active steps | Narrow calls | Constraints | Visits | Passes | Visits / end-of-step manifolds | Passes / substep | Broad / narrow / solve / position / events / islands / sleep (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| pile1000 | Zorza default | 190 | 1090.8 | 1083.6 | 17473.4 | 82.8 | 19.1 | 20.7 | 0.059 / 1.043 / 3.191 / 0.126 / 0.065 / 0.016 / 0.041 |
| pile1000 | Zorza loosened | 392 | 463.9 | 435.2 | 6854.0 | 34.8 | 7.0 | 17.4 | 0.036 / 0.549 / 1.478 / 0.058 / 0.052 / 0.020 / 0.042 |
| rest2000 | Zorza default | 30 | 4000.0 | 4000.0 | 8066.7 | 8.0 | 4.0 | 2.0 | 0.118 / 1.950 / 5.036 / 0.337 / 0.112 / 0.025 / 0.071 |
| rest2000 | Zorza loosened | 31 | 2000.0 | 2000.0 | 4064.5 | 4.0 | 2.0 | 2.0 | 0.115 / 1.206 / 3.269 / 0.234 / 0.083 / 0.025 / 0.067 |
| cylinders200 | Zorza default | 116 | 511.9 | 414.1 | 11361.2 | 100.7 | 45.8 | 25.2 | 0.030 / 0.646 / 1.738 / 0.041 / 0.080 / 0.017 / 0.036 |
| cylinders200 | Zorza loosened | 595 | 230.4 | 171.7 | 8732.9 | 127.6 | 40.9 | 31.9 | 0.011 / 0.286 / 1.044 / 0.015 / 0.048 / 0.008 / 0.018 |
| rays1000 | Zorza default | 262 | 715.5 | 636.2 | 1595.0 | 43.8 | 3.2 | 11.0 | 0.135 / 0.090 / 0.364 / 0.124 / 0.017 / 0.004 / 0.011 |
| rays1000 | Zorza loosened | 263 | 749.3 | 667.5 | 896.4 | 25.0 | 1.8 | 12.5 | 0.109 / 0.094 / 0.272 / 0.125 / 0.018 / 0.004 / 0.013 |
| chain20 | Zorza default | 584 | 0.5 | 0.0 | 0.1 | 8.0 | 3.8 | 2.0 | 0.007 / 0.003 / 0.085 / 0.013 / 0.000 / 0.000 / 0.001 |
| chain20 | Zorza loosened | 583 | 0.6 | 0.3 | 1.4 | 16.3 | 10.5 | 2.0 | 0.007 / 0.008 / 0.156 / 0.013 / 0.000 / 0.001 / 0.001 |
| pour | Zorza default | 1195 | 1981.3 | 902.8 | 35438.5 | 82.0 | 76.3 | 20.5 | 0.010 / 2.504 / 3.150 / 0.026 / 0.058 / 0.012 / 0.028 |
| pour | Zorza loosened | 1195 | 283.9 | 145.9 | 4393.0 | 42.4 | 8.8 | 10.6 | 0.006 / 0.497 / 0.461 / 0.008 / 0.012 / 0.003 / 0.005 |
| bin | Zorza default | 1177 | 3446.7 | 2137.4 | 35834.5 | 72.4 | 26.2 | 18.1 | 0.016 / 2.070 / 5.399 / 0.095 / 0.161 / 0.033 / 0.074 |

### Collision-substep fit inputs

| Scene | Substeps | Narrow calls / active step | Solver visits / active step | Solver phase (ms / active step) |
| --- | --- | --- | --- | --- |
| pile1000 | 2 | 463.9 | 6854.0 | 1.583 |
| pile1000 | 3 | 606.1 | 13369.5 | 2.791 |
| pile1000 | 4 | 526.4 | 15605.8 | 3.093 |
| rest2000 | 2 | 2000.0 | 4064.5 | 5.657 |
| rest2000 | 3 | 2000.0 | 6064.5 | 6.278 |
| rest2000 | 4 | 2000.0 | 8064.5 | 7.480 |
| cylinders200 | 2 | 1051.8 | 17364.6 | 2.203 |
| cylinders200 | 3 | 681.0 | 18681.4 | 2.598 |
| cylinders200 | 4 | 265.7 | 10472.8 | 1.808 |
| rays1000 | 2 | 381.6 | 1319.2 | 0.439 |
| rays1000 | 3 | 386.7 | 1812.9 | 0.461 |
| rays1000 | 4 | 391.2 | 2436.4 | 0.585 |
| chain20 | 2 | 3.1 | 2.3 | 0.087 |
| chain20 | 3 | 3.9 | 5.2 | 0.103 |
| chain20 | 4 | 3.3 | 6.3 | 0.126 |
| pour | 2 | 1250.0 | 18005.9 | 3.257 |
| pour | 3 | 1128.2 | 27578.7 | 4.322 |
| pour | 4 | 1077.1 | 35513.1 | 5.467 |
| bin | 2 | 1500.1 | 13385.1 | 12.127 |
| bin | 3 | 2273.5 | 31236.2 | 22.636 |
| bin | 4 | 2228.3 | 41545.7 | 27.220 |

### Pour with both piles at rest

The Zorza setting `{"contactSlop":0.001}` passed the same limits and reached rest and sleep before the scene ended in both runtimes. The follow-up used one timing repetition per runtime with the same scene seed.

| Runtime | Zorza (ms) | Qualified Jolt (ms) | Jolt / Zorza | Zorza / Jolt overlap (mm) | Zorza / Jolt rest after impact (s) |
| --- | ---: | ---: | ---: | ---: | ---: |
| node | 2.513 | 21.576 | 8.59 | 1.064 / 3.512 | 10.17 / 13.92 |
| Chrome | 2.534 | 19.918 | 7.86 | 1.064 / 3.512 | 10.17 / 13.92 |

## Diagnostic probes

### Narrow-phase relative motion

Each percentage uses all active narrow-phase calls as the denominator, including first observations. Motion is a conservative bound from relative translation and angular displacement at the smaller collider's bounding radius. Probe call counts equaled the engine counter and all seven final pose hashes agreed with the respective uninstrumented Node analyses.

| Scene | Calls | <1 µm | <10 µm | <100 µm | <1,000 µm |
| --- | ---: | ---: | ---: | ---: | ---: |
| pile1000 | 207245 | 12.5% | 31.8% | 78.9% | 92.3% |
| rest2000 | 120000 | 98.3% | 98.3% | 98.3% | 98.3% |
| cylinders200 | 59379 | 63.4% | 81.3% | 87.5% | 91.2% |
| rays1000 | 187472 | 11.7% | 12.1% | 12.3% | 17.3% |
| chain20 | 278 | 0.0% | 0.0% | 0.7% | 11.9% |
| pour | 2367619 | 2.0% | 11.5% | 68.9% | 95.6% |
| bin | 4056769 | 30.5% | 61.8% | 88.3% | 96.3% |

### Serial substep fit and V8 profiles

These diagnostic fits use one Node analysis per point with one collision substep. The time is the mean sum of the instrumented phases over active steps.

| Scene | 2 substeps (ms) | 3 (ms) | 4 (ms) | Fitted fixed part (ms) | Fitted cost per substep (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| rest2000 | 6.055 | 7.344 | 8.136 | 4.056 | 1.041 |
| chain20 | 0.100 | 0.115 | 0.130 | 0.069 | 0.015 |

The cold Node CPU profiles sampled every 100 µs. The functions below had the highest sampled self time in Zorza.

- `rays1000` `queries.ts#rayTree` 64.6 ms, `broadphase.ts#query` 45.4 ms, `solver.ts#solve` 32.6 ms, `solver.ts#prepare` 14.1 ms.

- `chain20` `joints.ts#pointMass` 6.8 ms, `joints.ts#applyLinear` 5.8 ms, `joints.ts#solve` 5.4 ms, `joints.ts#frames` 4.9 ms.

The relative-motion data and CPU profiles are stored in the local raw results. The padded-versus-trimmed cache-miss experiment needs a Linux host with `perf stat`.

## Bin fixture and retention correction

The original canonical fixture started with 41 box–wall overlaps deeper than 0.1 mm, with a maximum depth of 52.979 mm. Jolt used a 50 mm box convex radius, while Zorza used sharp boxes. The new fixture centres all layers inside the existing walls, preserving the box mass, size, spacing, drop heights, and friction. Every box clears the opening, including those starting above the rim. Jolt uses zero convex radius for all boxes in this scene.

The benchmark now counts lateral losses when the whole nominal body has cleared an exterior wall face or floor edge. It uses the sampled height at the last outward crossing to describe wall exits, and compares total lateral losses across engines. The seed summary includes bodies lost over the wall. Earlier timing results remain attached to the original fixture.

Node 26.13.0 on the Apple M5, 1,200 fixed steps per run, default Zorza and the qualified Jolt settings from above.

| Seed | Minimum initial wall clearance | Initial overlapping pairs | Lost, Zorza / Jolt | Awake at end, Zorza / Jolt | Final pose hashes, Zorza / Jolt |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 | 21.447 mm | 0 | 0 / 0 | 0 / 0 | `57973f31` / `235beb79` |
| 2 | 1.830 mm | 0 | 0 / 0 | 20 / 0 | `1bbbe29a` / `bf37e622` |
| 17 | 2.107 mm | 0 | 0 / 1 | 0 / 0 | `fa097171` / `3794f7fc` |

Reading the built poses back from both adapters found at most 0.252 µm of initial position difference from the shared descriptor. On seed 1 both scenes also finished with every centre inside the inner faces, which gives zero lateral losses under the previous rule as well. Peak final overlap was 0.023 mm in Zorza and 0.996 mm in Jolt. Zorza's seed 2 still had 20 awake bodies at the simulation horizon.

`pour` reproduced the previous trajectories and retained all 200 cylinders in each checked configuration. At seed 1 its 46 initial overlap pairs are unchanged.

| Configuration | Pose hash | Rest from step | Asleep from step |
| --- | --- | ---: | ---: |
| Zorza default | `14fd1d08` | — | — |
| Zorza with 1 mm contact slop | `16b7716b` | 751 | 750 |
| Qualified Jolt | `f809712f` | 980 | 979 |

```sh
node bench/physics/node-run.ts --engine engine --scene bin --seed 1 --analyze
node bench/physics/node-run.ts --engine jolt --scene bin --seed 1 --settings '{"collision":4,"velocity":20,"slop":0.001}' --analyze
node bench/physics/node-run.ts --engine engine --scene pour --settings '{"contactSlop":0.001}' --analyze
node bench/physics/node-run.ts --engine jolt --scene pour --settings '{"collision":4,"velocity":20,"slop":0.001}' --analyze
```

The follow-up collected correctness data. A fresh `match-scan` is required before timing the corrected fixture.
