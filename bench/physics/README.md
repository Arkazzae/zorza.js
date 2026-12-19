# Physics benchmark suite

Compares `zorzajs/physics` (`engine`) against Rapier, Havok, Jolt, and cannon-es on identical scenes in Node and Chrome.

## Running

```sh
sh bench/fetch-vendors.sh                                                    # once
node tools/bench.ts --suite physics --no-browser --out <name>                # Node phases, all engines
node tools/bench.ts --suite physics --physics-engines engine --physics-phases tune,node --reps 1
node tools/bench.ts --suite physics --physics-phases seeds --seeds 12 --physics-jobs 4
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--physics-engines a,b` | `engine,rapier,rapier-simd,havok,jolt,cannon` | Engines to include (`engine` is Zorza `src/physics`) |
| `--physics-scenes a,b` | all 16 scenes | Filter scenes |
| `--physics-phases a,b` | `tune,node,heap,browser,profile,settle` | Phases to run (`seeds`, `qualify`, `match-scan`, and `match-time` are opt-in) |
| `--no-browser` | off | Skip the Chrome phase |
| `--seeds N`, `--seed-timing N`, `--physics-jobs N` | `12`, `3`, `1` | Multi-seed `seeds` phase sizing and parallel workers for `seeds` and `match-scan` |

## Engines

| ID | Package / build | Notes |
| --- | --- | --- |
| `engine` | Zorza `src/physics` | Pure TypeScript, no WASM |
| `rapier` | `@dimforge/rapier3d-compat` | WASM (scalar) |
| `rapier-simd` | `@dimforge/rapier3d-simd-compat` | WASM SIMD |
| `havok` | `@babylonjs/havok` (1.3.14) | Separate `HavokPhysics.wasm` |
| `jolt` | `jolt-physics` (`wasm-compat`, single-threaded) | Cylinder convex radius lowered to 0.5 mm (from 5 cm default) |
| `cannon` | `cannon-es` | Pure JS; 16-sided convex polyhedron for cylinders; no CCD |

## Scenes

All scenes use SI units, gravity `(0, -9.81, 0)`, fixed `dt = 1/60 s`, default friction `0.5`, and restitution `0` unless noted.

| Scene | Content | Steps |
| --- | --- | ---: |
| `pile1000` | 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a 10 m walled pen | 600 |
| `rest2000` | 2,000 non-touching boxes resting on ground (sleep and idle cost) | 600 |
| `cylinders200` | 200 thin cylinders (r 19.5 mm, h 3.3 mm, 11.5 g) poured onto a 2 m slab | 600 |
| `pour` | 200 thin cylinders poured randomly from 15–25 cm onto a 1 m rimmed slab (10 every 6th step, restitution 0.2) | 1,200 |
| `bin` | 1,000 sharp-edged boxes (0.5 m, 125 kg) in ten centred 10×10 layers dropped into an 8 m bin (friction 0.6) | 1,200 |
| `cylinderstack20` | 20-cylinder vertical stack (correctness: stands after 10 s) | 600 |
| `boxstack10` | 10-box vertical stack (correctness: stands after 10 s) | 600 |
| `disc`, `disc-ccd` | 4 cm × 4 mm disc (12 g) fired at 10 m/s into a 2 cm plate 1 m away (CCD off / on) | 60 |
| `rays1000` | 100 ray casts per step among 500 static boxes and 500 falling spheres | 300 |
| `chain20` | 20 ball-jointed links (0.2 m, 0.5 kg) holding a 20 kg end weight, released horizontally | 600 |

The five additional workloads use the same scene description in every adapter. The character is a separate controller, so the body counts below exclude its capsule.

| Scene | Bodies | Content | Steps |
| --- | ---: | --- | ---: |
| `terrain` | 801 | 200 each of boxes, spheres, capsules and convex rocks on a 128 × 128 heightfield at 0.5 m spacing | 900 |
| `trimesh` | 601 | 150 of each shape dropped on three ramps and stairs around a bowl, 34,758 triangles | 900 |
| `compound` | 305 | 100 L shapes, 100 T shapes and 100 five-part tables in a pen | 1,200 |
| `ragdolls` | 461 | 40 dolls of 11 parts, 400 joints with hinge or swing and twist limits, collisions disabled between linked parts | 900 |
| `character` | 50 | Nine waypoints through 36 loose obstacles, six steps, a high ledge and 30° and 60° ramps | 1,500 |

| Adapter | Terrain, mesh | Compound | Ragdolls | Character |
| --- | --- | --- | --- | --- |
| Zorza | yes | yes | yes | yes |
| Rapier, Rapier SIMD | yes | yes | no swing and twist limits on a spherical joint | yes |
| Havok | yes | yes | no circular swing cone in the HP interface | no controller in this interface |
| Jolt | yes | yes | yes | yes |
| cannon-es | no capsule for the mixed pile | yes | no capsule or hinge limits | no controller |

Unsupported combinations record `supported: false`, a reason and no timings. Zorza and Rapier use a kinematic capsule, Jolt uses its virtual character. The command stream steers toward the next waypoint from the actual position, applies gravity, and requests the same speed, slope and step limits in all three. Rapier and Jolt use 70 kg for character interactions. Zorza pushes obstacles through its kinematic body. A successful course finishes grounded, reaches the platforms, stays below both push limits and never falls through the floor.

Use the following commands to validate adapters and inspect individual scenes.

```sh
node --test test/bench/physics-scenes.test.ts test/bench/physics-coverage.test.ts
node bench/physics/node-run.ts --engine engine --scene ragdolls --analyze
node bench/physics/node-run.ts --engine jolt --scene terrain --steps 60
```

The tests pin the eleven original scene definitions at three seeds under deterministic math, then check body poses, ray hits, overlaps and trajectory hashes in each installed adapter. Run `sh bench/fetch-vendors.sh` first for the complete matrix. Short runs have `complete: false`, omit any pass verdict and cannot enter timing summaries. The step limit must include every scheduled spawn.

`--analyze` records joint gaps in mm and peak swing and twist violations in radians. Linked parts that intentionally intersect are excluded from pair depth. Surfaces are tested separately against the input triangles. Terrain and mesh pass when all dynamic centres remain in bounds and above the surface at the end. `maxSurfaceDepthMm` measures nominal penetration independently of this verdict. A low final gap or depth alone does not establish accuracy throughout a run.

### Coverage checks and accuracy

With all six adapters installed, the five extra scenes produce 22 supported combinations and eight explicit exclusions. A seed-1 Node run of `--analyze` completed all 24,000 fixed steps across the supported combinations. The final retention checks found no lost bodies. The adapter tests also compare short timing and analysis runs at two steps, or all 1,500 steps for the character course.

In the 900-step Zorza `ragdolls` run, applying the cone correction together with a reaction at the anchor reduced angular drift. Compared with the original solver, the peak anchor separation and final body overlap both increased. Of 440 dynamic bodies, 363 were still awake at the end in both runs.

| Seed 1, default settings | Before cone projection | Coupled cone and anchor correction |
| --- | ---: | ---: |
| Final swing excess (rad) | 0.3341 | 0.000155 |
| Final twist excess (rad) | 2.1429 | 0.000112 |
| Peak swing excess (rad) | 0.3341 | 0.1963 |
| Peak twist excess (rad) | 2.3404 | 0.2518 |
| Peak anchor gap (mm) | 1.52 | 6.92 |
| Deepest final body overlap (mm) | 0.039 | 0.190 |

These are single-seed diagnostics. The O9.2 joint-gap criterion applies to `chain20`. The ragdoll workload has no qualifying gap threshold. The separate joint tests check anchor separation under gravity with eight lock configurations, a one-metre arm initially outside its angular limit, and a single ragdoll coming to rest after an impulse.

A stack counts as standing when top sideways drift stays under `0.5r` (cylinders) or `1/8` width (boxes), height loss is under 2 elements, and max tilt is `≤ 10°`. `disc-ccd` passes if the disc center doesn't cross the plate's far face.

> [!NOTE]
The benchmark `bin` starts with positive clearance between all boxes and the walls. Every layer fits through the opening, including boxes above the rim. Jolt uses zero convex radius for the boxes, floor and walls in this scene. The standalone Zorza stress scene keeps its offset layers and deliberate wall overlaps. `pour` keeps its original spawn batches, which have 46 nominal overlaps deeper than 0.1 mm at seed 1.

The retention check counts a body after its entire nominal projection clears an outer wall face or floor edge. It measures floor penetration with the body's vertical support. The labels for wall exits use the height of the last outward crossing of the inner wall face by the centre, interpolated between steps. They describe the sampled trajectory.

### Six-seed ragdoll diagnostic

Run `node bench/physics/ragdoll-gate.ts` for an untimed JSON report. Each seed runs 440 dynamic bodies for 900 steps. The diagnostic records the peak anchor gap and counts each part that goes entirely below the floor after any step, even if it returns. It measures overlap every tenth step from 610 to 900, excluding linked pairs. The report gives the largest sampled depth and the final depth in mm.

To run the seeds in separate processes, use `--seed 1` through `--seed 6`. Save each result in its own file. The command below checks completeness and combines the files from one revision and Node version.

```sh
node bench/physics/ragdoll-gate.ts seed-1.json seed-2.json seed-3.json seed-4.json seed-5.json seed-6.json
```

Add `--check` to either six-seed command to apply the [section 8](../../docs/development/plan-0.8.0.md#8-ragdoll-anchors-with-cone-limits) accuracy targets from `1af31a27`. It checks the median peak gap, both median overlap depths and the median final swing and twist errors in radians. A floor loss in any seed fails the check. The regular qualification suite runs separately.

## Phases

The suite runs up to 8 phases:

1. `sizes` (always runs): minified bundle + `.wasm` size with `gzip -9`.
2. `tune`: steps through a fixed candidate table per engine to find the cheapest tuned config where both stacks stand and `disc-ccd` doesn't tunnel.
3. `node`: fresh `node --expose-gc` process per run, interleaved and rotating across engines, configs (`default`, `tuned`), and `--reps`.
4. `heap`: JS heap plus ArrayBuffer (WASM memory) growth over 2,000 steps of `pile1000` between forced GCs.
5. `browser`: headless Chrome (`bench/pages/physics.html`), default configs on `pile1000`, `rest2000`, `cylinders200`, `rays1000`, `chain20`, and the five additional workloads. Because native `Math.sin/cos/hypot` can differ by 1 ULP between Node and Chrome, compare pose hashes within a single runtime.
6. `profile`: V8 CPU self-time profile per function inside `src/physics/`.
7. `settle`: records poses at every step on `pour`, `bin`, `pile1000`, `cylinders200`, and `rest2000`, splits timings into active (first impact until all asleep) and settled phases, measures residual interpenetration against nominal shapes (`bench/physics/overlap.ts`), counts lost bodies and sleep delay, and runs a shape-rounding probe.
8. `seeds` (opt-in): runs `--seeds` seeds (`--seed-timing` timed) on `pour`, `bin`, `pile1000`, and `cylinders200`, reporting medians, p10–p90, worst case, and pass rates for overlap ≤ 0.1 / 0.5 / 1 mm and sleep ≤ 3 s.

## Correctness qualification for 0.5.0

```sh
node tools/bench.ts --suite physics --physics-phases qualify --skip-build --out 050-qualify
```

The qualification pass runs both stacks and `disc-ccd` for every candidate on Node. A configuration qualifies only if all three scenes pass. It checks each engine's default first, tries the earlier tuning candidates, and sweeps Rapier's solver iterations, internal PGS iterations, and length units plus Jolt's penetration slop and velocity and position steps. Havok supplies its default settings. Cannon's default records its unavailable CCD as unsupported.

`bench/.runs/050-qualify/physics/raw/qualification.json` records each scene's verdict, effective settings, version, checks, and final pose hash when available. `--physics-engines` filters the engines. This pass records no timings. If a scene fails to execute, the command writes the result and exits with an error.

The 0.5.0 qualification run used engine revision `047fe3d` on macOS arm64 with Node 26.13.0. All 321 scene runs completed or reported unsupported. The default verdicts and qualification totals were:

| Engine | Cylinder stack | Box stack | Disc with CCD | Qualified trials |
| --- | --- | --- | --- | ---: |
| Zorza | Pass | Pass | Pass | 6 / 6 |
| Rapier 0.21.0 | Fail | Pass | Pass | 0 / 36 |
| Rapier SIMD 0.21.0 | Fail | Pass | Pass | 0 / 36 |
| Havok 1.3.14 | Fail | Pass | Unsupported | 0 / 1 |
| Jolt 1.1.2 | Fail | Pass | Pass | 1 / 27 |
| cannon-es 0.20.0 | Fail | Fail | Unsupported | 0 / 1 |

Every Rapier trial passed the disc check and failed the thin-cylinder stack, including both builds with 16 solver iterations, eight internal PGS iterations, and 0.05 mm allowed penetration. Jolt qualified with `{"collision":4,"velocity":20,"slop":0.001}` and the default two position steps.

## O9.2 same-accuracy limits and timings

```sh
node tools/bench.ts --suite physics --physics-phases match-scan --physics-jobs 4 --skip-build --out 050-o92
node tools/bench.ts --suite physics --physics-phases match-time --reps 3 --out 050-o92
```

`match-scan` uses qualified Jolt as the reference. On each scene, Zorza must lose no more bodies laterally (over or through the wall, or off the floor) and have no more losses in either floor-penetration category. It must also have no more overlap pairs at 0.1, 0.5, or 1 mm. Its deepest overlap and the chain's peak joint separation have a 0.1 mm allowance against the reference. The chain probe measures all ball-joint anchor pairs at every fixed step. The rays dry run checks nearest-hit distances against 25 analytic intersections in each engine's own scene, with no hit mismatches and a 0.1 mm limit. Timing also checks hit coverage over all 30,000 queries.

The scan changes one solver factor at a time, keeping both substep counts in the collision-substep sweep. It tries a combination of the lowest-work matching one-factor candidates, then selects the lowest documented work proxy per scene among those that also pass both stacks and CCD. It sums narrow calls, constraint visits and solver passes during active steps and divides by the scene's full step count. The ranking includes the benefit of early sleep. The parallel scan's phase timings are diagnostic. `match-time` reruns the checks in each runtime, runs one launch at a time with the order reversed every other repetition, and confirms each timing trajectory against a separate analysis by final pose hash. The two defaults remain visible alongside the qualified Jolt and matching Zorza settings. A scene outside the common limits remains an informational timing.

The three JSON files under `bench/.runs/050-o92/physics/raw/` contain the scan, Node timings and Chrome timings. Timings include the whole-scene mean, first step separately, mean after step one, active median and p95, settled median and ray-query time. Analyses record sleep and rest, the overlap distribution, peak and final chain gap, and Zorza's work and phase time. Use `--no-browser` for a Node-only run.

[Recorded O9.2 results](../results/050-o92-physics.md)

For the optional contact-recycling probe, run `node bench/physics/node-run.ts --engine engine --scene pile1000 --analyze --pair-motion`. It counts active narrow-phase calls whose measured relative movement bound remains below 1, 10, 100, or 1,000 µm since the same pair's previous call. First observations count in the denominator.

## Standalone Zorza physics tools

When iterating on `src/physics/` without waiting for competitors, use these two Node tools:

`tools/bench-physics.ts` times Zorza's step phase by phase (`broad`, `narrow`, `solver`, `positions`, `events`, `islands`, `sleep`) beside deterministic `World.counters` work counts (`narrowPhase`, `constraints`, `visits`, `passes`) across `pour`, `bin`, `columns`, `pen`, `resting`, and `rays` (warming up a throwaway copy for 240 steps first):

```sh
node tools/bench-physics.ts
node tools/bench-physics.ts --scene pour --options '{"substeps":2}' --json
```

`test/physics/pile-gate.ts` is a multi-seed statistical gate across 9 scenes (`pour`, `bin`, `columns`, `pen`, `wake`, `slow`, `stack40`, `stack60`, `boxes10`), because settled piles are chaotic across `10⁻¹² m` perturbations. Each scene's `seedText` (in the `--json` output) says what a seed changes; in `slow` (spheres and a cylinder rolling, a sphere spinning in place, a box sliding down a slope just past its friction angle, all of which must keep their speed), seed `k` sets the speed `1 + 0.5·k` cm/s.

Sleep is reported three ways: everything asleep at the end; the heap asleep (no awake island of more than 4 bodies, whatever single bodies still do), with each body still awake classed as travelling (beyond the at-rest allowance over the last second), wobbling (out of the `min(0.1 × thickness, 0.5 mm)` bound within the last 0.5 s, but going nowhere), still, or jammed (a contact deeper than the overlap sleep block limit); and every fall asleep checked for a body with no touching contact, a speed above its sleep threshold when the engine put it to sleep, or travel beyond the allowance over the 0.5 s before:

```sh
node test/physics/pile-gate.ts                                     # 24 seeds, all scenes
node test/physics/pile-gate.ts --seeds 8 --scene columns,pen
node test/physics/pile-gate.ts --root <tree> --options '{"blockSweeps":2}' --json variant.json --label variant
node test/physics/pile-gate.ts --compare base.json variant.json    # Mann-Whitney & Fisher exact p-values
```
