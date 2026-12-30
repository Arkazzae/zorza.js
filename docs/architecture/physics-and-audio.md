# Physics and audio internals (§12 & §13)

Technical contracts, measured baselines, and known limits for `src/physics/` and `src/audio/`.

## Physics (`src/physics/`, §12)

A pure TypeScript 3D rigid-body engine (~10k lines, zero WASM, zero dependencies) that runs in browsers and Node; [Determinism](#determinism-determinism) says what is verified about running identically in both.

### Simulation and solver

`step(dt)` runs up to `maxStepsPerCall` (`8`) fixed `1/60 s` steps, each split into `2` collision substeps × `2` solver substeps (`4` total substeps). All state lives in `StateRegistry` typed arrays; steady-state allocation stays below `32 B/step` best, `128 B` median, and `64 KiB` retained (`pile1000` over 2,000 steps measured `2,952 B`).

The broad phase maintains two height-balanced AABB trees (static and moving). Insertion chooses the child with the least increase in summed axis spans. Each moved collider creates new contacts in collider-slot order. Both trees use leaf padding `min(0.25 * thickness, 5 cm) + speculativeDistance`. The narrow phase runs analytic routines for sphere-sphere, capsule-capsule, and convex-plane, SAT for box-box, disc intersection for cylinder cap-on-cap, and GJK + EPA with face snapping and clipping to 4-point persistent manifolds with feature IDs for everything else.

The default `contactMode: 'rigid'` solver solves each manifold as a block with `10 µm` slop, `maxPushVelocity = 1 m/s`, an adaptive relax pass (to strip out push momentum), and a bottom-up support pass so tall and heavy stacks don't sink (`'soft'` and `'ngs'` are optional). It includes 2D centroid friction, rolling and spinning resistance, restitution above `0.2 m/s` (with the approach speed read from the bodies' velocities between substeps, [P3](#toward-piles-that-come-to-rest-piece-p3)), gyroscopic torque, island sleeping, speculative plus sweep CCD (`ccd: true`), 7 breakable/motorized joint types, scene queries (`QueryFilter`, 4,096-event ring), `CharacterController`, builders, `writeTransforms` (7 f32/body), `writeMatrices` (3×4), and `debugDraw`.

Hinges retain only the warm-start torque perpendicular to the current hinge axis. A rotation lock first restricts the world inertia tensor to the free axes. Inverting that smaller tensor accounts for the lock's reaction torque. When either body locks an axis, the hinge solver eliminates the three anchor rows from the two alignment rows with a Schur complement. This keeps nearly parallel rows from passing large impulses back and forth. Position projection applies both torques in one rotation.

[The locked-hinge regressions](../../test/physics/hinge-energy.test.ts) preserve the two largest final deviations from a seed-1 sweep of 1,500 pairs, with masses from 1 to 1,000 kg, gravity and sleeping disabled, and 600 fixed steps. Case 1397 uses masses 365.6044 and 5.3756 kg and lock masks 35 and 15. Solving the blocks independently let the anchor gap reach 0.289 m, axis tilt reach 0.866 rad, and peak kinetic energy grow by 5.28%. The test bounds peak separation at 1 mm, tilt at 0.001 rad and energy gain at 0.1%.

### Handles (`#handles`)

Body, collider, and joint handles use the §15 generation-checked integer format (`< 2³⁰`, never `0`). One split (`handleSplit(max(maxBodies, maxColliders, maxJoints) - 1)`) gives 13 slot bits and `generationLimit = 131,071` at defaults. A `Body`, `Joint` or `WaterVolume` object carries its slot and handle and checks both in O(1) before each call; the world's internal methods take the checked slot and trust it. A removed body reads zeros and ignores writes, and `body.addCollider` or `createJoint` with it throws `EngineError`. Removing a body kills its colliders and joints without emitting `EVENT_JOINT_BREAK`.

Unlike scene instances (FIFO), physics reuses free slots **LIFO** to keep iteration order deterministic across snapshots and replays. Measured handle overhead sits within noise (`0.988–1.010×`).

### Determinism (`#determinism`)

> [!IMPORTANT]
> `tools/check-architecture.ts` enforces strict determinism on every file in `src/physics/` with zero exceptions: only `+ - * /`, `Math.sqrt`, and exact ECMA-262 Math operations are allowed (native trig functions, `**`, `Math.random`, `Date`, `performance`, and `crypto` are rejected).

`src/physics/math.ts` supplies double-precision Taylor/Horner `sin`/`cos` (within 1 ULP on `±2π`, 2 ULP to 20k rad) and arithmetic `atan2`. `test/physics/determinism.test.ts` checks repeated runs and a restore mid-pour in Node.

[The replay suite](../../tools/replay/scenes.ts) exercises 3D and 2D stacks, piles, continuous collision, rays, snapshot restoration, joints, the character controller, water and the fixed stepper. It records digests at step zero and every ten steps. On 14 December 2026 Node 26.13.0 and headless Chrome 158.0.8127.108 agreed on all 539 digests in 17 scenes. The hinge correction changed two recorded sequences, `joint-ragdoll` and `snapshot`. Run [the comparison](../reference/tools.md#replay-browsersts) to check another build or browser.

The CCD correction changes two recorded sequences. In `ccd` the first difference is the order of two contact ends at step 5. Rebuilding the motion bounds before pair discovery now includes impulses and velocity changes made between steps. In `ccd-2d` four swept impacts first enter the contact table at step 2. This records their events even if the circles bounce clear before the next discrete check. On 30 December 2026 Node 26.15.0 and headless Chrome 148.0.7778.178 agreed on all 539 digests in 17 scenes after the change.

[The determinism test](../../test/physics/engine-independence.test.ts) checks the imported runtime code, including shared core modules, for host-dependent operations, ambiguous literals and unreviewed sorts. A triangle mesh now rejects non-finite vertex coordinates before building its hierarchy.

On 12 December 2026 Linux replays on a Ryzen 9 9900X desktop compared the trees at `e06f34ca` and `38e18926` separately under Node 26.13.0 and Chrome 158.0.8127.107. The earlier Apple M5 run used `383c7f38` and Chrome 158.0.8127.36. The 11 [benchmark scenes](../../bench/physics/scenes.ts) used the default engine settings and their full step counts. Node generated the seed-1 inputs once, including all ray directions and signed zeros, so both runtimes started with identical numbers. This isolates differences in the solver from native trigonometry in the scene generator.

All 6,431 initial and per-step `hash()` values (32-bit FNV-1a) matched. The initial, midpoint and final snapshots in each scene matched byte for byte across runtimes (33 comparisons, 119,777,968 bytes). Each runtime also restored each midpoint in the same world, checked the restored bytes, repeated the remaining 3,210 steps across the scenes and reproduced every hash and the final snapshots. Each run covers one seed on one machine.

### Measured baseline and known limits (`#limits`)

Measured on desktop Linux (Node 26.11.1, mean ms/step at defaults):

| Scene | Zorza | Rapier | Rapier SIMD | Havok | Jolt | cannon-es |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `pile1000` | `2.30` (0.024 mm overlap, all asleep) | `0.63` | `0.46` | `0.96` | `9.01` | `24.4` |
| `rest2000` | `0.63` | n/a | n/a | `0.11` | `0.22` | n/a |
| `cylinders200` | `0.79` | n/a | `0.73` | n/a | `7.55` (tuned) | n/a |
| `cylinderstack20` | `0.066` *(only default that stands)* | fails | fails | fails | fails | fails |
| `boxstack10` | `0.052` | n/a | n/a | `0.019` | `0.039` (tuned) | n/a |
| `rays1000` | `1.31` | n/a | n/a | `0.30` | `2.49` (tuned) | n/a |
| `chain20` | `0.20` (5.7 mm gap) | n/a | n/a | `0.046` | n/a | n/a |

Measured before piece P3, which leaves every final pose in this table unchanged except `rays1000`'s (274 bodies awake at the end instead of 280). Bundle size is `179.6 KiB` minified / `68.2 KiB` gzip (compared to Rapier `1,624 KiB`, Havok `656 KiB`, Jolt `933 KiB`).

Current limits: dense poured piles don't settle yet ([P3](#toward-piles-that-come-to-rest-piece-p3)); `pile1000` mean step time trails Havok/Rapier by 2.4–3.6× (`solver.ts#solve` is ~40% of V8 self-time, tracked in Plan 0.5.0); and world capacities are fixed at construction (`maxBodies` default 4,096, max `2²⁴`).

In the benchmark suite's own scenes, `pour` has 186/200 discs awake at 20 s (≈ `9 ms/step`; deepest overlap 0.98 mm, 63 pairs > 0.1 mm) and `bin` 258/1,000 boxes (≈ `12.5 ms/step`; 1.63 mm, 29 pairs, 14 boxes over the wall as before). Before P3 these scenes left 0.71 mm and 47 pairs, 1.44 mm and 22 (piece 1 alone: `pour` 1.15 mm and 30 pairs, `bin` unchanged), single-run differences that the 12-seed medians don't show. Over 12 gate seeds, `pour` never sleeps (on 2 its heap sleeps and 1–3 discs rocking in place on their rims stay awake) and `bin` stays awake on 3.

### Toward piles that come to rest (piece P3)

Goal: dense poured piles (`pour`, `bin`) come to rest and sleep. An island sleeps once every body in it has stayed slow and in place for `timeToSleep` (0.5 s), so one body that keeps resetting its timer keeps a heap of 200 awake. A first attempt traced the resets in the settled `pour` heap to six causes and changed the step for four; an independent review and the gate runs below landed two parts and held the rest. A third attempt measured what holds the heaps and tried a sleep criterion that ignores jitter: it landed sleep measures in the gate and held the criterion. **The goal is not reached:** `pour` still does not sleep.

**Landed** (no new state, no allocation):

1. **Restitution's approach speed is read between substeps** (`ContactSolver.trackApproach`). It was the fastest closing speed seen during the velocity passes, where a light body moves fast for a moment (a warm start or a neighbour's impulse that the next pass takes back): in the settled `pour` heap 20–60 points per step crossed the `0.2 m/s` threshold, at up to `3 m/s`, and bounced (the first attempt's trace). Now it is read once per substep from the bodies' velocities, after gravity and before the warm start, for points in contact or reaching it within the substep. It is also the event `speed` (impact speed), so event speeds in piles are lower; scenes without restitution keep their poses bit for bit.
2. **A woken island's contacts join the pass that woke it** (`World.collide`). The waking contact is found mid-way through a narrow-phase pass that walks only the contacts of bodies awake when it began, so the island's bodies were integrated for half a step with nothing under them (falling `g·h/2 = 8 cm/s`): a sleeping stack of five boxes touched by a pebble sank `0.44 mm`, now `0` (`test/physics/mechanisms.test.ts`). The newly woken bodies' contacts are appended to the pass.

Gate (`test/physics/pile-gate.ts`, 12 seeds, seed 0 = the benchmark scene), base → after 1 → after 1 + 2, medians; p from the gate's Mann–Whitney/Fisher test against the build before:

| Scene | Asleep at end | Asleep ≤ 3 s after last impact | Last impact → asleep | Active steps | Deepest overlap | Pairs > 0.1 mm |
| --- | --- | --- | --- | --- | --- | --- |
| `pour` | 0 → 0 → 0 of 12 (heap asleep, 1–3 discs awake: on 0 → 1 → 2 seeds) | 0 → 0 → 0 | never | 1,200 | 0.72 → 0.62 → 0.74 mm | 54.5 → 56 → 53.5 |
| `bin` | 9 → 9 → 9 | 3 → 3 → 2 | 4.9 → 8.1* → 8.6 s | 856 → 856 → 934 | 0.85 → 0.85 → 0.80 mm | 18.5 → 18.5 → 18 |
| `columns` | 12 → 12 → 12 | 9 → 12 → 12 | 1.7 → 1.5 → 1.5 s | 262 → 156 → 150 (p 0.05 overall) | 0.032 → 0.054 (p 0.05) → 0.055 mm (worst 0.077 → 0.072) | 0 |
| `pen` | 12 of 12 | 11 → 11 → 10 | 2.6 → 2.6 → 2.7 s | 199 → 199 → 205 | 0.023 mm | 0 |
| `wake` | 12 of 12, both piles asleep before and after the drop; whole test 6 → 6 → 6 | 12 of 12 | 1.0 → 1.0 → 0.5 s (p 0.01) | 375 → 375 → 327 | 0.098 mm | 0.5 |
| `stack40`, `stack60`, `boxes10` | unchanged: same poses on every seed, all stand, asleep at step 30 | | | | | |

No body lost on any seed. *Piece 1 leaves `bin` (restitution 0) bit-identical; the gate's "last impact" is a begin event faster than 5 cm/s, and with lower event speeds one seed's last impact comes 9 s earlier. With piece 2 `bin`'s trajectories part from the first wake on; the later sleepers were held by the overlap sleep block (item 3) on one seed and by a box sliding at 4 cm/s on another; neither change is significant (p 0.86 for active steps). Where `pour`'s heap slept, the discs still awake stand on their rims (alone, against a rail, or leaning on a flat disc their island keeps awake) moving at up to 1.6 cm/s or 2.3 rad/s. Read at the time as slow rolling, this is rocking in place: the gate's motion measure (third attempt, below) shows their rims leaving the start of each 0.5 s window by 3.1–4.5 mm and ending it 0.3–2.6 mm away; none travels.

Cost: neither piece adds work the gate counts (`pour` 35,348 → 35,343 → 35,257 constraint visits per active step); piece 1 adds one sweep over the constraints per substep. Node runs of the suite's engine adapter (`bench/physics/node-run.ts`, one fresh process per run, the four builds interleaved in rotating order, 4 repetitions; Node 26.11.1, shared machine, 1-minute load average 4.1–12.6, median 6.2), mean ms per step, median of the runs (least-disturbed run in brackets), base → 1 → 1 + 2:

| Scene | Mean ms/step | Final poses |
| --- | --- | --- |
| `pile1000` | 2.32 → 2.36 → 2.28 (2.29 → 2.29 → 2.25) | unchanged (same hash), all asleep |
| `rest2000` | 0.604 → 0.625 → 0.629 (0.593 → 0.617 → 0.613) | unchanged |
| `cylinders200` | 0.788 → 0.759 → 0.779 | unchanged |
| `pour` | 8.98 → 8.77 → 8.96 (8.85 → 8.60 → 8.91) | changed by both; 189 → 187 → 186 awake at the end |
| `bin` | 12.96 → 12.60 → 14.58 (12.65 → 12.49 → 12.38) | changed by 2; 258 awake, as before |
| `cylinderstack20`, `boxstack10` | 0.054 → 0.055 → 0.057, 0.049 → 0.050 → 0.051 | unchanged; both stand and sleep |
| `disc`, `disc-ccd` | 0.245 → 0.284 → 0.253, 0.266 → 0.253 → 0.270 | unchanged |
| `rays1000` (100 rays) | 1.30 → 1.31 → 1.18 (0.355 → 0.354 → 0.351) | changed by 2; 274 awake at the end (was 280) |
| `chain20` | 0.192 → 0.187 → 0.186 | unchanged |

No cost change is resolvable above the noise (5 % treated as noise on this shared machine). `bin`'s 14.58 is two runs at 16.6–17.4 ms with p95 doubled beside two at 12.4–12.5 ms; the same scene is the gate's `bin` seed 0, where 1 + 2 does less work than 1 (36,097 → 35,194 constraint visits and 3,484 → 3,398 narrow-phase pairs per active step), and in a second session pinned to the performance cores (6 repetitions) its three least-loaded runs (load 5–13) were the fastest of the three builds (12.65–12.91 ms). One small scene leans one way: `disc` (one disc, 0.25 ms per step) has a median 3–16 % higher with piece 1 in all three sessions (10 repetitions pinned at load 5: 0.273 → 0.294 → 0.282 ms), while its least-disturbed runs agree within 2 % (0.251 → 0.250 → 0.246); `rest2000`'s +3.5 % did not repeat (0.697 → 0.680 → 0.699 in that session). Every build gave the same hash in every repetition.

**Held:**

3. **Overlap sleep block counted from the first hold.** An overlap being pushed out holds a body awake for 2 s, counted over the steps that held it, so an overlap at the limit held on only some steps (30–120 of 300 in the `pour` heap) takes up to half a minute. Counting every step from the first hold matches the documented contract but changes sleep policy; measured on top of 1 + 2, against 1 + 2:
   - *Reset only on wake* (the first attempt's form): `bin` slept sooner on 9 of 12 seeds (active steps 934 → 788, asleep ≤ 3 s 2 → 4, neither significant) but deeper: pairs > 0.1 mm 18 → 25.5 (p 0.007), > 0.5 mm 1.5 → 4.5 (p 0.02), deepest 0.80 → 1.29 mm (seeds 0.28 → 1.64, 1.28 → 3.31); its benchmark seed ended with 861 boxes awake instead of 258. `pour` unchanged.
   - *Reset on any step without the overlap:* an overlap that comes and goes is held forever; `bin` asleep at the end on 1 of 12 seeds instead of 9 (p < 0.001).
   - *Spent budget re-armed after `timeToSleep` clear:* `bin` later (active steps 934 → 1,016, last impact → asleep 8.6 → 14 s) and deeper (0.80 → 1.08 mm); `pour` unchanged.

   None is a net gain; the block still counts only the steps that hold a body.
4. **Contact persistence** (the first attempt's figures; a cylinder cap's 8-gon fixed in the body plus the exact deepest rim point as a ninth vertex, reduction hysteresis, old points carried with the bodies' last displacement — new snapshot state — with a distance-gated feature-id match, and a centre-of-pressure-preserving redistribution of inherited impulse on cylinder pairs). The warm start kicked less (median spin change of a disc after a narrow phase 0.38 → 0.29 rad/s, largest 89 → 54), but a step cost about 8 % more (`pour` narrow phase 3.3 → 3.9 ms/step: 7 % more pair calls, 9 % more time per call) and sleep did not change significantly (`pour` asleep at the end on 2 of 12 seeds instead of 0, p 0.07–0.5).
5. **Holding a jammed overlap in place** once pushing has not halved it in 2 s (tried and measured by the first attempt): for every body, `bin`'s boxes kept overlaps up to 7.4 mm; for overlaps deeper than 1/50 of the thinner body only, `pour` slept on 3 of 12 seeds instead of 2, deeper (median 0.78 vs 0.63 mm).

**Third attempt: what holds the heaps, and a criterion that ignores jitter.**

*Landed: sleep measures in the gate* (`test/physics/pile-gate.ts`; no engine change). "Asleep at end" is false while any one body is awake, so the gate also reports the heap asleep (no awake island of more than 4 bodies, islands as the engine builds them) and classes each body still awake: travelling (beyond the at-rest allowance over the last second), wobbling (out of the `min(0.1 × thickness, 0.5 mm)` bound within the last 0.5 s, but going nowhere), still, and jammed (a contact deeper than the overlap sleep block limit). Every fall asleep is checked for no touching contact (mid-air), a speed above the threshold when the engine put the body to sleep, and travel beyond the allowance over the 0.5 s before (mid-slide). A `slow` scene (spheres and a cylinder rolling, a sphere spinning in place, a box sliding down a slope just past its friction angle) must keep its speed. On the current engine `pour`'s heap sleeps on 2 of 12 seeds and `bin`'s on 9; across the 12 `pour` seeds a median 192 discs are awake at the end: 144 wobbling, 42 still, 85 jammed, 0–2 travelling. No body falls asleep in mid-air or above its threshold; one `pour` and one `bin` seed each have a body fall asleep after creeping past the allowance over its last 0.5 s (the creep allowance grows with the whole quiet time). `slow` keeps going from 1.5 cm/s; at 1 cm/s the spinner sleeps, as the creep allowance intends.

*What holds the heaps.* Over the last 10 s of `pour` seed 0, the disc holding the 186-disc heap's sleep-time minimum is, on about half the steps, one rocking in place: in 0.5 s windows its rim leaves the window's starting pose by a median 0.4–2.3 mm and ends 0.4–2.2 mm away, at peaks of up to 7 cm/s (one of them on a 0.62 mm jam). On the other half it is a disc that does not move (median window excursion under 0.1 mm) but sits on a jammed contact, reset by the overlap sleep block (15–28 held steps in 5 s each). A disc alone outside the heap rocks by 4.0 mm. Of the 187 discs awake, 33 stay within the bound (0.165 mm) in a median window and 176 within five times it. `bin` seed 0 is held by a column of boxes against a wall (1.2–2.3 mm per window, a 1.27 mm jam), seed 11 by a column of ten boxes whose top sways 8.6 mm. Neither kind is jitter within the bound: the rockers move 2.5 to 14 times it, and the still discs are held by the overlap block, which no change to the motion test reaches.

*Held: a sleep test without the per-step speed threshold for bodies in contact.* Variants applied to dynamic bodies with a touching contact and no joints (free and jointed bodies kept the current test), 12 seeds each, p against the current engine:

| Variant | `pour` heap asleep, all asleep | `bin` heap asleep | `pour` deepest overlap, median (worst) | Falls asleep above threshold, after travel past the allowance |
| --- | --- | --- | --- | --- |
| current engine | 2, 0 of 12 | 9 | 0.74 (1.28) mm | 0, 2 |
| bounded movement as now, plus a window-averaged velocity (exponential average over `timeToSleep / 4`) under the threshold, no per-step test | 3 (p 1), 1 | 10 (p 1) | 2.99 (5.34) mm, p 0.09 | 0, 8 |
| the same without the averaged velocity | 2, 1 | 9 | 5.23 (5.43) mm, p 0.009 | 3, 7; one in mid-air |
| the bound of a whole window (`min(0.1 × thickness, 0.5 mm) + 0.2 × threshold × timeToSleep`, 5.2 mm for the discs) from each window's start, re-anchored every `timeToSleep`; reset above 4 × threshold | 6 (p 0.19), 4 (p 0.09) | 11 (p 0.59); seed 0: 921 awake instead of 258 | 0.65 (1.10) mm | 17 (`columns` 6 at up to 82 mm/s, `pen` 5 at up to 99 mm/s, `wake` 6), 15 (`pen`, p < 0.001); `bin` overlap 0.80 → 1.09 mm (worst 2.31) |
| the bound never smaller than a whole window's; an island sleeps only on a step where all its bodies are under the threshold | 7 (p 0.09), 6 (p 0.014) | 11; seed 4: 984 awake | 4.86 (5.49) mm, p 0.003 | 0, 24 (`pen` 14, p 0.001) |

The stacks stood and slept at step 30 with the same poses under every variant, `slow` kept going, and both `wake` piles slept before and after the drop on every seed (whole test 5–9 of 12, against 6). None is a net gain; two things the current test catches are lost:

- *Push-out leaves no velocity.* The narrow phase now and then drives a disc resting on the table 6 mm into it (below). The rigid solver's relax pass strips the push-out velocity, so the disc climbs back 1.6 mm, then less, per step at under 1 cm/s, and only the bound's tight start (0.165 mm after each reset) keeps it awake. In three of the four variants discs fall asleep 3–5 mm inside the table.
- *A bound loose enough for the rocking holders also passes motion.* Boxes in `pen` fall asleep moving at up to 99 mm/s or right after travelling past the allowance, a column of discs in `columns` falls asleep moving together at 57 mm/s, and a disc that lost its support for one collision substep (cause not traced) falls asleep at 82 mm/s. Requiring every body in the island to be under the threshold on the step it sleeps stops the fast ones, but not the in-table sleeps or `pen`'s 14 sleeps right after travelling past the allowance.

Sleeping these heaps means freezing discs that rock by millimetres at 6–7 cm/s: motion the current test rightly calls motion. The engine is unchanged; the trial code is not kept. Freezing quiet bodies inside an awake island was not tried.

*Found: a box–cylinder contact that takes the box's far face.* A disc lying on the table sometimes gets a contact point 43.3 mm deep (the table's 40 mm plus the disc's 3.3 mm) with the normal flipped, and the solver pushes the disc 6.1 mm into the table within one collision substep (`pour` seed 1, step 328: centre 1.65 → −4.43 mm). After step 300, narrow-phase points deeper than a disc's thickness come up in 14, 115 and 38 of 900 steps on seeds 0, 1 and 4 (against the table: 15 of 51, 721 of 810 and 165 of 221 points; seed 0's deepest is 45.4 mm, and its disc–disc points were not looked into); none in `bin` or `columns` (seed 0). Only the seed 1 event was traced. It is a defect of its own; how much of the heaps' rocking it causes was not measured.

The C4 fix uses the sign of the GJK tetrahedron's determinant, with a roundoff bound to detect flat simplexes. The recorded pose at step 328 now contacts the top face, with separation within 1 µm of zero. Tracing steps 300–1199 across 24 `pour` seeds found zero table contacts deeper than 3.3 mm after the fix. On the three traced baseline seeds (0, 1, 4), 22 contacts had a downward normal and a depth over 40 mm.

The nine-scene pile gate ran 24 seeds per scene on each version. `pour` still had awake bodies on all 24 seeds, with a median deepest final overlap of 0.768 mm (baseline 0.721 mm). All 24 `columns` runs slept within 3 s of the last impact, with the median delay rising from 1.42 s to 1.92 s and median active steps falling from 157.5 to 133. The gate lost zero bodies across all scenes.

**Remaining pile work**

- **What holds the heaps:** discs rocking 0.4–2.3 mm at the rim and still discs on jammed contacts held by the overlap sleep block, about half each; neither is jitter within the bound, so the next gain is in the step (why resting discs rock: warm start, jams, the far-face kicks) and in how the overlap block treats jams that never resolve, not in the motion test. A looser test tried again needs a check for push-out still in progress (an overlap shrinking step by step) and damping that stops the rocking before sleep without braking the `slow` scene.
- **Cost:** a dedicated cylinder narrow phase (analytic rim–plane, cap–cap, rim–rim) instead of GJK + EPA, which carry `pour`'s ~2,100 disc pair calls per step.
- **Freezing quiet bodies inside an awake island**, so the settled part of a heap stops costing solver passes while a few bodies at its edge still move.

## Audio (`src/audio/`, §13)

Standalone Web Audio API engine (`zorzajs/audio`, zero renderer dependency):

- Lazy `AudioContext` creation with gesture unlock, auto-suspend on tab hide or silence, and a separate `hostVolume` multiplier for embed platforms. Never fetches unsolicited URLs.
- Multi-format source selection, decoded `AudioBuffer`s for short SFX, `<audio>` streams for long music/ambience, Howler-compatible sprites, `scanLibrary()` folder mapping, and explicit preload/unload caching.
- Pooled voices (`48` real / `128` virtual default). Each play is handed out as a `Sound` object that holds its voice and the voice's serial number. Once its play is over (ended, stopped or stolen), it reads as ended and ignores writes.
- Voices support volume, rate, detune, pan, loop regions, seek, pause, sample-accurate fades and scheduling, and variant selection (`random`/`round-robin`/`shuffle`). They also have pitch and volume jitter, per-sound steal policies (`oldest`/`quietest`/`refuse`), cooldowns, global priority stealing, and virtualization of inaudible loops.
- Six default buses (`master`, `music`, `ambience`, `effects`, `voice`, `interface`) plus a `reverb` send return, `-1 dBFS` master limiter, per-bus filters and compressors, ducking, snapshots, procedural convolution reverb (`generateImpulse`), and camera-driven equal-power/HRTF spatialization with distance rolloff and directional cones.
- Crossfading music player with sample-aligned intro+loop and synchronized stems; prioritized dialogue queue with subtitle callbacks, automatic music/ambience ducking, and lip-sync loudness envelopes (`mouth(speaker)`). Both are opt-in, `createMusic(audio)` and `createDialogue(audio)`, so a game that only plays sounds does not download them (nor the envelope code, which `createDialogue` hands to the engine). They register with the engine: `update(dt)` runs them, `dispose()` ends them.
- From 0.9.0 a playing sound has its own gain, low-pass and reverb sends (`shaping.ts`), with nodes made once a channel needs them. `createRooms(audio)` (`rooms.ts`, opt-in like music) adds reverbs as buses under `reverb` and asks the game about occlusion, a few sounds a frame. `test/audio/rooms-alloc.test.ts` holds 64 such voices at 0 B a frame.
- In the engine's own code, `update()` with loops held, music playing and a line speaking, and writes to a sound's volume, pitch and position, allocate nothing. Reads allocate nothing where V8 inlines the getter. `test/audio/alloc.test.ts` counts this by allocation site under three inlining settings, on the mock context with its `AudioParam` calls stubbed. What a browser's `AudioParam` call costs is not measured. `play()` makes its `Sound` and stays under a bound in bytes a call.
- Pure logic tested under `node --test` (`test/audio/`); signal-level mixing verified via `OfflineAudioContext` in `examples/audio/index.html`.
