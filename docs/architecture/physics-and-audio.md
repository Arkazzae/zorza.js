# Physics and audio internals (§12 & §13)

Deep-dive contracts, measured performance, and known limits for `src/physics/` and `src/audio/`.

---

## Physics (`src/physics/`, §12)

Pure TypeScript 3D rigid-body engine (`~10k` lines, zero WASM, zero dependencies, runs identically in browser and Node).

### Simulation & solver architecture

- **Stepping:** Fixed `1/60 s` step (`maxStepsPerCall = 8`), `2` collision substeps × `2` solver substeps (`4` substeps/step). All state lives in `StateRegistry` typed arrays. Steady-state allocation gate: `< 32 B/step` best, `< 128 B` median, `< 64 KiB` retained (`pile1000` over 2,000 steps measured `2,952 B`).
- **Broad phase:** Dual dynamic AABB trees (static + moving, SAH + AVL). Leaf padding `min(0.25 * thickness, 5 cm) + speculativeDistance`.
- **Narrow phase:** Analytic sphere-sphere, capsule-capsule, convex-plane; SAT box-box; disc intersection for cylinder cap-on-cap; GJK + EPA with face snapping and clipping to 4-point persistent manifolds with feature IDs.
- **Contact solver (`contactMode: 'rigid'` default):** Block manifold solve, `10 µm` slop, `maxPushVelocity = 1 m/s`, adaptive relax pass (removes push momentum), bottom-up support pass (stops tall/heavy stacks sinking). Optional `'soft'` and `'ngs'` modes. 2D centroid friction, rolling/spinning resistance, restitution above `0.2 m/s` (approach speed read from the bodies' velocities between substeps, [P3](#toward-piles-that-come-to-rest-piece-p3)), gyroscopic torque, island sleeping, speculative + sweep CCD (`ccd: true`).
- **Shapes:** Sphere, box, capsule, cylinder (special thin-disc handling), convex hull (`buildHull`), compound, rounded margins, static/kinematic plane, active-edge BVH triangle mesh, on-demand heightfield.
- **Joints & helpers:** Fixed, ball, hinge, slider, distance, spring, cone-twist (breakable); ray/shape cast, overlaps, closest point (`QueryFilter`, 4,096-event ring); `CharacterController`; builders (`stack`, `pyramid`, `chain`, `ragdoll`); `writeTransforms` (7 f32/body), `writeMatrices` (3×4), `debugDraw`.

### Handles (`#handles`)

Body, collider, and joint handles use the §15 generation-checked integer format (`< 2³⁰`, never `0`). One split (`handleSplit(max(maxBodies, maxColliders, maxJoints) - 1)`) gives 13 slot bits and `generationLimit = 131,071` at defaults.

- Public API validates handles in O(1); dead handles are safe no-ops on reads/writes and throw `EngineError` on dependent creation (`addCollider`, `createJoint`). Destroying a body kills its colliders and joints without emitting `EVENT_JOINT_BREAK`.
- **LIFO slot reuse (deviation from scene FIFO):** Preserves deterministic iteration order across snapshots and replays. Measured handle overhead: `0.988–1.010×` (within noise).

### Determinism (`#determinism`)

Enforced across all of `src/physics/` by `tools/check-architecture.ts` (zero exceptions):

- Permits only `+ - * /`, `Math.sqrt`, and exact ECMA-262 Math operations. Rejects trig functions, `**`, `Math.random`, `Date`, `performance`, and `crypto`.
- Uses its own double-precision trig (`src/physics/math.ts`: Taylor/Horner `sin`/`cos` within 1 ULP on `±2π` and 2 ULP to 20k rad; arithmetic `atan2`).
- `hash()` (32-bit FNV-1a), `snapshot()`, and `restore()` verified bit-identical between Node 26.11.1 and Chrome 158 across all 11 benchmark scenes. Piece P3 ([below](#toward-piles-that-come-to-rest-piece-p3)) changed the step since, within these rules (`check-architecture`: 0 violations); its runs repeat bit for bit in Node and a snapshot taken mid-pour restores bit for bit (`test/physics/determinism.test.ts`), but the Node–Chrome comparison has not been rerun.

### Measured baseline & known limits (`#limits`)

Measured on i7-12700K (Node 26.11.1, mean ms/step at defaults):

| Scene | Zorza | Rapier | Rapier SIMD | Havok | Jolt | cannon-es |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `pile1000` | `2.30` (0.024 mm overlap, all asleep) | `0.63` | `0.46` | `0.96` | `9.01` | `24.4` |
| `rest2000` | `0.63` | — | — | `0.11` | `0.22` | — |
| `cylinders200` | `0.79` | — | `0.73` | — | `7.55` (tuned) | — |
| `cylinderstack20` | `0.066` *(only default that stands)* | fails | fails | fails | fails | fails |
| `boxstack10` | `0.052` | — | — | `0.019` | `0.039` (tuned) | — |
| `rays1000` | `1.31` | — | — | `0.30` | `2.49` (tuned) | — |
| `chain20` | `0.20` (5.7 mm gap) | — | — | `0.046` | — | — |

Measured before piece P3, which leaves every final pose in this table unchanged except `rays1000`'s (274 bodies awake at the end instead of 280). Bundle size: `179.6 KiB` minified / `68.2 KiB` gzip (vs Rapier `1,624 KiB`, Havok `656 KiB`, Jolt `933 KiB`).

**Known limits:**
- Dense poured piles do not yet settle ([P3](#toward-piles-that-come-to-rest-piece-p3)): in the benchmark suite's own scenes `pour` has 186/200 discs awake at 20 s (≈ `9 ms/step`; deepest overlap 0.98 mm, 63 pairs > 0.1 mm) and `bin` 258/1,000 boxes (≈ `12.5 ms/step`; 1.63 mm, 29 pairs, 14 boxes over the wall as before); before P3 these scenes left 0.71 mm and 47 pairs, 1.44 mm and 22 (piece 1 alone: `pour` 1.15 mm and 30 pairs, `bin` unchanged), single-run differences that the 12-seed medians do not show. Over 12 gate seeds `pour` never sleeps (on 2, only 1–3 discs rolling on their rims stay awake) and `bin` stays awake on 3.
- `pile1000` mean step time is `2.4–3.6×` slower than Havok/Rapier (`solver.ts#solve` ~40% V8 self-time); tracked in [Plan 0.5.0](../development/plan-0.5.0.md).
- `shapeCast` and `closestPoint` skip triangle meshes and heightfields.
- Body/collider/joint capacities are fixed at world construction (`maxBodies` default 4,096, max `2²⁴`).

### Toward piles that come to rest (piece P3)

Goal: dense poured piles (`pour`, `bin`) come to rest and sleep. An island sleeps once every body in it has stayed slow and in place for `timeToSleep` (0.5 s), so one body that keeps resetting its timer keeps a heap of 200 awake. A first attempt traced the resets in the settled `pour` heap to six causes and changed the step for four; an independent review and the gate runs below landed two parts and held the rest. **The goal is not reached:** `pour` still does not sleep.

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

No body lost on any seed. *Piece 1 leaves `bin` (restitution 0) bit-identical; the gate's "last impact" is a begin event faster than 5 cm/s, and with lower event speeds one seed's last impact comes 9 s earlier. With piece 2 `bin`'s trajectories part from the first wake on; the later sleepers were held by the overlap sleep block (item 3) on one seed and by a box sliding at 4 cm/s on another; neither change is significant (p 0.86 for active steps). Where `pour`'s heap slept, the discs still awake stand on their rims (alone, against a rail, or leaning on a flat disc their island keeps awake) rolling or spinning at up to 1.6 cm/s or 2.3 rad/s: slow rolling keeps a body awake by design.

Cost: neither piece adds work the gate counts (`pour` 35,348 → 35,343 → 35,257 constraint visits per active step); piece 1 adds one sweep over the constraints per substep. Node runs of the suite's engine adapter (`bench/physics/node-run.ts`, one fresh process per run, the four builds interleaved in rotating order, 4 repetitions; i7-12700K, Node 26.11.1, shared machine, 1-minute load average 4.1–12.6, median 6.2), mean ms per step, median of the runs (least-disturbed run in brackets), base → 1 → 1 + 2:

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

**Next attempt** (not built):

- **Sleep criterion:** let bodies in contact sleep on the existing bounded-movement test (position and rotation within `min(0.1 × thickness, 0.5 mm)` over the window) plus a window-averaged speed, instead of a per-step speed threshold that reads push-out jitter as motion; the bodies keeping `pour` awake are reset by a step or two of push-out or jam rocking at a time, not by going anywhere.
- **Gate metric:** report heap islands' sleep separately from single discs rolling on their rims, which keep "asleep at end" false on seeds where the heap itself sleeps.
- **Cost:** a dedicated cylinder narrow phase (analytic rim–plane, cap–cap, rim–rim) instead of GJK + EPA, which carry `pour`'s ~2,100 disc pair calls per step.
- **Freezing quiet bodies inside an awake island**, so the settled part of a heap stops costing solver passes while a few bodies at its edge still move.

---

## Audio (`src/audio/`, §13)

Standalone Web Audio API engine (`zorzajs/audio`, zero renderer dependency):

- **Lifecycle:** Lazy `AudioContext` creation, gesture unlock, auto-suspend on page hide/silence, separate `hostVolume` multiplier for embedding platforms. Never fetches unsolicited URLs.
- **Sources & playback:** Multi-format selection, decoded `AudioBuffer`s (short SFX) and `<audio>` streams (long music/ambience), Howler-compatible sprites, library scanning (`scanLibrary`), explicit preload/unload cache.
- **Voices:** Pooled handle-addressed voices (`48` real / `128` virtual default), volume/rate/detune/pan/loop/seek/pause/fades/sample-accurate start, variant selection (`random`/`round-robin`/`shuffle`), pitch/volume jitter, per-sound steal policy (`oldest`/`quietest`/`refuse`), cooldowns, global priority stealing, and virtualization of inaudible loops.
- **Mixing & spatialization:** 6 default buses (`master`, `music`, `ambience`, `effects`, `voice`, `interface`) + `reverb` send return, master limiter (`-1 dBFS`), per-bus filters/compressors, ducking, snapshots, procedural convolution reverb (`generateImpulse`), and camera-driven equal-power/HRTF spatial audio with distance rolloff and directional cones.
- **Music & dialogue:** Crossfading tracks, sample-aligned intro+loop, synchronized stems; prioritized dialogue queue with subtitle callbacks, automatic music/ambience ducking, and loudness envelopes for lip-sync (`mouth(speaker)`).
- **Verification:** Pure logic tested under `node --test` (`test/audio/`); signal-level mixing verified via `OfflineAudioContext` in `examples/audio/index.html`.
