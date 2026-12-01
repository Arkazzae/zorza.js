# Physics benchmark suite

Compares `zorzajs/physics` (`engine`) against Rapier, Havok, Jolt, and cannon-es on identical scenes in Node and Chrome.

## Running

```sh
sh bench/fetch-vendors.sh                                                    # once
node tools/bench.ts --suite physics --no-browser --out <name>                # Node phases, all engines
node tools/bench.ts --suite physics --physics-engines engine --physics-phases tune,node --reps 1
node tools/bench.ts --suite physics --physics-phases seeds --seeds 12 --physics-jobs 4
```

### Physics CLI flags (`tools/bench.ts`)

| Flag | Default | Meaning |
| --- | --- | --- |
| `--physics-engines a,b` | `engine,rapier,rapier-simd,havok,jolt,cannon` | Engines to run (`engine` = Zorza `src/physics`) |
| `--physics-scenes a,b` | all 11 scenes | Scene filter |
| `--physics-phases a,b` | `tune,node,heap,browser,profile,settle` | Phases to run (`seeds` is opt-in) |
| `--no-browser` | off | Skip Chrome phase |
| `--seeds N`, `--seed-timing N`, `--physics-jobs N` | `12`, `3`, `1` | Multi-seed `seeds` phase sizing and worker count |

## Engines

| ID | Package / build | Notes |
| --- | --- | --- |
| `engine` | Zorza `src/physics` | Pure TypeScript, no WASM |
| `rapier` | `@dimforge/rapier3d-compat` | WASM (scalar) |
| `rapier-simd` | `@dimforge/rapier3d-simd-compat` | WASM SIMD |
| `havok` | `@babylonjs/havok` (1.3.14) | Separate `HavokPhysics.wasm` |
| `jolt` | `jolt-physics` (`wasm-compat`, single-threaded) | Cylinder convex radius set to 0.5 mm (vs 5 cm default) |
| `cannon` | `cannon-es` | Pure JS; 16-sided convex polyhedron for cylinders; no CCD |

## Scenes

All scenes use SI units, gravity `(0, -9.81, 0)`, fixed `dt = 1/60 s`, default friction `0.5`, and restitution `0` unless noted.

| Scene | Content | Steps |
| --- | --- | ---: |
| `pile1000` | 1,000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a 10 m walled pen | 600 |
| `rest2000` | 2,000 non-touching boxes resting on ground (sleep/idle overhead) | 600 |
| `cylinders200` | 200 thin cylinders (r 19.5 mm, h 3.3 mm, 11.5 g) poured onto a 2 m slab | 600 |
| `pour` | 200 thin cylinders poured randomly from 15–25 cm onto a 1 m rimmed slab (10 every 6th step, restitution 0.2) | 1,200 |
| `bin` | 1,000 boxes (0.5 m, 125 kg) in ten 10×10 layers dropped into an 8 m bin (friction 0.6) | 1,200 |
| `cylinderstack20` | 20-cylinder vertical stack (correctness: stands after 10 s) | 600 |
| `boxstack10` | 10-box vertical stack (correctness: stands after 10 s) | 600 |
| `disc`, `disc-ccd` | 4 cm × 4 mm disc (12 g) fired at 10 m/s into a 2 cm plate 1 m away (CCD off / on) | 60 |
| `rays1000` | 100 ray casts/step among 500 static boxes and 500 falling spheres | 300 |
| `chain20` | 20 ball-jointed links (0.2 m, 0.5 kg) holding a 20 kg end weight, released horizontally | 600 |

**Correctness rules:**
- A stack **stands** when sideways top drift `< 0.5r` (cylinders) or `< 1/8` width (boxes), height loss `< 2` elements, and max tilt `≤ 10°`.
- `disc-ccd` passes if the disc center does not cross the plate's far face.
- **Initial overlaps:** `pour` starts with 46 overlapping pairs > 0.1 mm (up to 19 mm) and `bin` starts with 41 pairs (outer boxes up to 5 cm into walls). Every engine receives the identical initial state; initial overlaps are printed in reports.

## Phases and metrics

1. **`sizes`** *(always)*: minified bundle + `.wasm` size (`gzip -9`).
2. **`tune`**: walks a fixed candidate list per engine to find the cheapest `tuned` config that keeps both stacks standing and stops `disc-ccd` tunneling.
3. **`node`**: fresh `node --expose-gc` process per run, interleaved and rotating across engines × `{default, tuned}` × `--reps`.
4. **`heap`**: JS heap + ArrayBuffer (WASM memory) growth over 2,000 steps of `pile1000` between forced GCs.
5. **`browser`**: headless Chrome (`bench/pages/physics.html`), default configs on `pile1000`, `rest2000`, `cylinders200`, `rays1000`, `chain20`. *(Note: 1-ULP `Math.sin/cos/hypot` differences between Node and Chrome alter initial poses slightly; compare pose hashes within one runtime.)*
6. **`profile`**: V8 CPU profile self-time per function inside `src/physics/`.
7. **`settle`**: records every step's poses on `pour`, `bin`, `pile1000`, `cylinders200`, `rest2000`, splits timings into **active** (first impact to all asleep) and **settled** (all asleep), measures residual interpenetration against nominal shapes (`bench/physics/overlap.ts`), lost bodies, sleep delay, and runs a shape-rounding probe.
8. **`seeds`** *(opt-in)*: runs `--seeds` seeds (`--seed-timing` timed) on `pour`, `bin`, `pile1000`, `cylinders200`, reporting median, p10–p90, worst case, and pass rates for overlap ≤ 0.1 / 0.5 / 1 mm and sleep ≤ 3 s.

## Standalone Zorza physics tools

For fast local iteration on `src/physics/` without competitors:

### `tools/bench-physics.ts`
Times Zorza's step phase by phase (`broad`, `narrow`, `solver`, `positions`, `events`, `islands`, `sleep`) alongside deterministic `World.counters` work counts (`narrowPhase`, `constraints`, `visits`, `passes`):

```sh
node tools/bench-physics.ts
node tools/bench-physics.ts --scene pour --options '{"substeps":2}' --json
```

Scenes: `pour` (1,200 steps), `bin` (1,200), `columns` (600), `pen` (600), `resting` (300, sleep off), `rays` (300). Each scene warms up a throwaway copy for 240 steps first.

### `test/physics/pile-gate.ts`
Multi-seed statistical gate across 8 scenes (`pour`, `bin`, `columns`, `pen`, `wake`, `stack40`, `stack60`, `boxes10`) — needed because settled piles are chaotic across 10⁻¹² m perturbations:

```sh
node test/physics/pile-gate.ts                                     # 24 seeds, all scenes
node test/physics/pile-gate.ts --seeds 8 --scene columns,pen
node test/physics/pile-gate.ts --root <tree> --options '{"blockSweeps":2}' --json variant.json --label variant
node test/physics/pile-gate.ts --compare base.json variant.json    # Mann-Whitney & Fisher exact p-values
```
