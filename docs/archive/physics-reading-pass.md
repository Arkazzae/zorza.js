# O9.3: physics reading pass

The reading pass for step O9.3 of [Plan 0.5.0](plan-0.5.0.md#o9-in-detail-physics), done 2026-12-01 on `dev` at `2ee6bf6`. Nothing in the repository was changed and nothing was run. The plan's rules for scoring a candidate are in that section; "rule 1" to "rule 6" below are its six rows in order.

This is the pass's own report: "I" is its author, and each reading status is as its author recorded it. Checked independently afterwards: a sample of the code references, the bench figures quoted in section 0, Rapier pull 895 and the Rapier build the benchmark uses, and the two Box2D posts of October 2026. The Zorza figures come from the report of the 0.3.0 physics run, `bench/results/release-0.3.0-physics.md`, which is not in the repository (bench results are git-ignored); its headline numbers are also in [the baseline](plan-0.5.0-baseline.md#physics-and-quality-baselines-release-030).

Where the figures come from:

- **Zorza:** `bench/results/release-0.3.0-physics.md` (Node, 3 reps), `docs/architecture/physics-and-audio.md` (P3), or the code.
- **Other engines:** a source listed with its reading status.
- **Neither:** marked **guess**, or **derived** when it is arithmetic on the report's own figures.

Candidates are numbered `K1`–`K17`, because the plan already uses C1–C7.

Reading status:

- **READ IN FULL**: I fetched the whole text and read it.
- **READ IN PART**: I read only the parts named.
- **FOUND ONLY**: found, not read, and nothing is claimed from it.

## 0. What the numbers say before any candidate

### Where each cell is lost

| Scene | Zorza mean | Best competitor mean | Factor to win | What the gap is made of |
| --- | ---: | ---: | ---: | --- |
| `pile1000` | 2.23 ms | Rapier SIMD 0.431 | ×5.2 | **Active step cost.** Zorza's active median is 8.05 ms against Rapier scalar 1.22, Rapier SIMD 0.81, Havok 0.92 (Havok never sleeps here: 718/1000 awake). Time awake is similar: Zorza's last impact comes at 1.05 s and sleep 2.5 s after it (about 3.55 s awake); Rapier SIMD's at 2.67 s and 1.27 s after (about 3.9 s). |
| `rest2000` | 0.600 | Havok 0.106 | ×5.7 | **Awake steps before sleep, plus one spike.** Zorza's median is 0.016 ms (asleep). About 30 awake steps cost 8.21 ms median (p95 19.0) for 2,000 isolated boxes; Havok's cost 1.86 ms and it sleeps after 0.383 s (Zorza after 0.5 s). Zorza's max is 81.5 ms, which is 0.136 ms of the mean on its own. It is presumably the first step: the report gives the max, not which step it was. |
| `cylinders200` | 0.771 | Rapier SIMD 0.732 | ×1.05 | **Sleep latency.** Zorza's active median is the cheapest of all (3.0 ms against Rapier SIMD 4.26 and Havok 7.3). The discs are at rest by speeds 1.067 s after the last impact, but asleep only after 1.733 s. Rapier SIMD is at rest by speeds after 1.1 s and asleep after 1.133 s. |
| `rays1000` | 1.241 (rays 0.306) | Havok 0.299 (rays 0.189) | ×4.1 | **Mostly the step, not the rays.** Zorza's non-ray step is 0.93 ms against Havok's 0.11. On rays alone the gap is 0.12–0.19 ms. No profile exists for this scene. |
| `chain20` | 0.182 (median 0.139) | Havok 0.046 (median 0.028) | ×4 | **Fixed cost per step, then joint work** (see the fit below). Zorza's chain gap is 5.7 mm, Havok's 16 mm and Rapier's 55 mm. Zorza's max is 9.1 ms (about 0.015 ms of the mean). |
| `pour` / `bin` | active 8.55 / 13.4 ms | Rapier SIMD 3.12 / 1.54 | – | Neither sleeps at defaults in Zorza. P3 measured `pour`'s narrow phase at 3.3 ms of about 9 ms per step. On the current build `bin` makes 35,194 constraint visits and 3,398 narrow-phase pair calls per active step (P3 table, build "1 + 2"). |

### The SIMD question

The report itself answers it, so this is not a guess. Rapier SIMD is only 1.5× faster than Rapier scalar on `pile1000`'s active steps (0.81 against 1.22 ms, means 0.431 against 0.614). Rapier *scalar* WebAssembly is still 6.6× faster than Zorza per active step. Most of the gap is therefore not SIMD: it is work per step, the price of precision, or both. Splitting the two is O9.2's job.

### The substep lever is already measured

The report's `tuned` rows are `{"substeps":1}`. Since `n = round(substeps / collisionSubsteps)` (`world.ts:1566`) and `Math.round(0.5)` is 1, this runs 2 solver substeps per step instead of 4. `{"substeps":2}` is the same configuration.

| Scene | Default → tuned (mean) | Side effects |
| --- | --- | --- |
| `pile1000` | 2.23 → 2.02 (−9.5 %) | Active median 8.05 → 3.61, but sleep came 4.1 s after the last impact instead of 2.5 s |
| `rest2000` | 0.600 → 0.486 | Active median 8.21 → 6.10 |
| `rays1000` | 1.241 → 1.061 | – |
| `chain20` | 0.182 → 0.135 | Median 0.139 → 0.095; chain gap 5.7 → 8.8 mm |
| `cylinders200` | 0.771 → **3.849** | 160/200 awake at the end, overlap 3.1 mm: **the near-win cell is lost** |
| `bin` | – | 967 boxes awake at the end instead of 258 |
| `pour` | – | Deepest overlap 0.71 → 1.37 mm |

**Derived two-point fits**, assuming time ≈ fixed + k × solver substeps between 2 and 4 substeps:

- **`chain20`, medians:** k ≈ 0.022 ms per substep. The fixed part, ≈ 0.051 ms, is already above Havok's 0.028 ms median for the whole step.
- **`rest2000`, active medians:** k ≈ 1.06 ms per substep. About **4.0 ms of the 8.2 ms awake step is not solver-substep work**: narrow phase, `prepare`, support order, restitution, store and finalize, all run per collision substep.
- **`pile1000`:** the fit gives a negative fixed part. Per-substep cost is not constant there, because the adaptive pass counts and the dynamics change with the substep count, so this fit is not used.

### Pass structure per 1/60 s step at defaults

From the code: `world.ts:1514–1551`, `world.ts:1562–1704`, `config.ts:190–240`.

- **2 collision substeps** (`collisionSubsteps 2`). Each one runs:
  - `updatePairs`, then `collide`: the narrow phase on every active pair;
  - the solve prologue: `buildAwake` over all body slots, `delta.fill`, world inverse inertias, the manifold list, `prepare` of every constraint (`solver.ts:126`), support levels and support order (`world.ts:1608`, `solver.ts:702`);
  - **2 solver substeps.** Each one runs:
    - integrate velocities;
    - `trackApproach` (full constraint sweep, `solver.ts:938`);
    - joint and contact warm start (full sweep);
    - `jointPasses` (4) joint-only passes;
    - **biased passes**: one full pass, then adaptive passes on the bodies that changed, up to 16 passes or 4,096 extra visits (`world.ts:1629–1637`), each preceded by a full joint pass;
    - support pass over the support contacts (`solver.ts:748`);
    - integrate positions;
    - **relax passes** from the pushed bodies, adaptive, with the same limits (`world.ts:1647–1657`), each with a joint pass;
    - unsupport;
    - joint projection ×2;
    - `accumulateTotals` (full sweep);
  - joint projection ×3 (`world.ts:1700`);
  - restitution (full sweep) and `store` (full sweep);
  - `finalizeBodies` (sleep test, speculative distance, collider poses and broad-phase update per awake body), CCD and events.
- **Once per step:** `updateSleep` (union–find over the active contacts, `world.ts:1968`) and joint breaks.
- **What one visit does.** Each `solve()` visit to a 4-point manifold runs **4 projected Gauss–Seidel sweeps** over a 4×4 block, a 2D friction block, twist, rolling when it is on, and a convergence measure (`solver.ts:400–605`).
- **Constraint record size.** One record is **207 doubles = 1,656 bytes** per manifold (`solver.ts:21–50`).

The `bin` counters give at least 20.7 visits per manifold per step. This is a **derived lower bound**: 35,194 visits ÷ (3,398 pair calls ÷ 2), and pair calls are at least the manifold count.

For comparison:

- **Box2D v3.2** (read in `solver.c`): one narrow phase and one `prepare` per step. Each substep runs 1 biased push pass with **normal rows only** and 1 relax pass (normal + friction + rolling), each with one sweep. The substep count is the caller's argument and was not read; Solver2D's comparisons used 4, which would give 8 solve/relax visits per contact per step.
- **Rapier** in the benchmarked package: 4 "solver iterations", each with 1 PGS and 1 stabilization iteration. Friction is off in the biased pass, contact recycling is on, and islands are persistent (§1).

## 1. Rapier pull 895: what it is (settled)

Source: <https://github.com/dimforge/rapier/pull/895>, read through the GitHub API. Description: **READ IN FULL**. The performance graphs are images and were not read.

- **Title:** "feat: persistent islands + manifold reduction".
- **Status:** **merged** 2026-01-09 16:04 UTC into `master`, 12 commits, +2,087/−1,102 lines in 40 files.
- **Manifold reduction.** Quote: "each contact manifold only result in up to 4 solver contacts (in 3D)". There are two strategies. The chosen one is "naive": the deepest point, the one farthest from it, and the two farthest from the segment those two form. The other is a port of Bepu's reduction, "kept for comparison".
- **Persistent islands.** Quote: "both awake and sleeping islands are persisted across frames and updated incrementally". A body that wants to sleep triggers a connected-component traversal in a later frame. An "islands optimizer … ensure[s] … islands are neither too small nor too big … better cache utilisation".
- **Claimed gain.** "between 10% to 20% depending on the stress test" on Rapier's `all_benchmarks3`. Threads and SIMD for those graphs are not stated in the text.

**Released?** Tag `v0.32.0` (CHANGELOG date 09 Jan 2026) is 1 commit ahead of the merge commit `48de838`, so it contains the change. The CHANGELOG entry for v0.32.0 does not mention it (**READ IN PART**, entries v0.30–v0.36.1: <https://github.com/dimforge/rapier/blob/master/CHANGELOG.md>).

**Is it in the benchmark?** Yes. npm `@dimforge/rapier3d-compat@0.21.0` was published 2026-09-25 from `dimforge/rapier` at `gitHead b716d375`, which is 135 commits ahead of the merge. So the benchmarked Rapier (0.431 ms on `pile1000`) already includes 895. It also includes the v0.35 rework, which matters more for us; per its CHANGELOG and `src/dynamics/integration_parameters.rs` at `b716d375` (**READ IN PART**, the field docs and defaults):

- `contact_recycling: true`. Quote: "a contact pair whose relative pose moved less than `contact_recycle_distance` … skips contact determination and keeps its existing points". The distance is `0.05` × length unit.
- `friction_in_bias_pass: false`. Quote: "This makes contact kernels much cheaper and is load-bearing for tall stacks".
- Sleep "judged on the actual per-step pose displacement (measured at the body's farthest point) instead of the velocities", with `time_until_sleep 0.5`.
- "caching the constraints angular jacobians instead of recomputing them at each solver iteration".
- `normalized_allowed_linear_error 0.005`, described as "NOT a deadzone".

**What this means for us.** Zorza already caps manifolds at 4 points (`manifold.ts:236` `reduceManifold`, `world.ts:1433`) and solves them as a 4×4 block, so "reduce to four solver contacts" is **not a candidate**. The parts of 895 and v0.35 that are new to Zorza are persistent islands (K12), contact recycling (K1) and friction outside the biased pass (K3).

## 2. Candidates

Each candidate is marked with one of three classes:

- **[same result]**: cheaper, bit-identical, or identical within the existing arithmetic;
- **[new algorithm]**: aims at the same accuracy;
- **[accuracy traded]**: O9.2 prices it.

Prototypes use the existing tools:

- `tools/bench-physics.ts` for phase times plus `World.counters` (`COUNT_NARROW`, `COUNT_CONSTRAINTS`, `COUNT_VISITS`, `COUNT_PASSES`);
- `bench/physics/node-run.ts` with interleaved fresh processes;
- `test/physics/pile-gate.ts` for 12 seeds with Mann–Whitney and Fisher tests;
- `bench/physics/overlap.ts`.

### K1. Contact recycling across steps and collision substeps [new algorithm]

**What it is.** Keep a pair's last full narrow-phase manifold while the pair's relative pose has moved less than a tolerance since that manifold was computed. Skip GJK, SAT and clipping, and update each point's separation from the bodies' motion: `sep = baseSep + dot(dc + R(dqB)·rB − R(dqA)·rA, n)`, with the normal and anchors held fixed. The cached transform is set only on fresh steps; updating it while recycling "causes drift".

**Sources**

- Catto, "Contact Recycling", <https://box2d.org/posts/2026/10/contact-recycling/>. **READ IN FULL.**
- Box3D `src/contact.c` (`b3UpdateRecycledManifolds`) and `include/box3d/constants.h`, <https://github.com/erincatto/box3d>. **READ IN PART.**
- Box2D 3.2 post, <https://box2d.org/posts/2026/10/box2d-3.2/>. **READ IN FULL.**
- Rapier `integration_parameters.rs` at `b716d375`. **READ IN PART.**
- Jolt `PhysicsSettings.h`, <https://github.com/jrouwe/JoltPhysics/blob/master/Jolt/Physics/PhysicsSettings.h>. **READ IN FULL.**

**What the sources measured**

- **Box2D 3.2** is "roughly triple the performance of version 3.1", with "Contact recycling (~40%)" as the largest share. The benchmark, thread count and SIMD settings behind that breakdown are not stated, and Box2D 3.2 has an AVX2/SSE2 solver.
- **Tolerances.** Box3D uses `10 × B3_LINEAR_SLOP` (slop is 5 mm, so 5 cm) and 10°. Rapier uses 0.05 × length unit. Jolt's body-pair cache uses 1 mm and 2° and is on by default.
- **Stability.** Catto reports that the separation update allows "very large tolerances, up to several centimeters" and "increased stacking stability". This is qualitative, from a video.

**What Zorza does.** Every active pair with an awake body is re-collided on each of the 2 collision substeps (`world.ts:1242–1301`, `1529–1545`), followed by a full `mergeInto` (`world.ts:1418`). The separation update across solver substeps already exists in `stageValues` (`solver.ts:365–398`), which is the same algebra. Separated pairs already early-out on a cached axis in `collideConvex` (`manifold.ts:415–420`). `boxBox` stores its separating axis id (`narrowphase.ts:293, 302, 326`) but computes all 15 axes before reading the cache (`:333`).

**Scenes moved**

- **`rest2000`**: after the first step the 2,000 box–ground pairs barely move. By the derived fit, about 4 of the 8.2 ms awake step is per-collision-substep work, which includes this. `boxBox` 4 %, `clipToReference` 2.9 % and `mergeInto` 2.3 % of the profile would mostly go. **Guess:** 10–20 % of an awake step.
- **`pile1000` and `bin`**, in the settling tail of the active phase. Named narrow-phase entries are about 12.8 % of `pile1000`'s profile: `boxBox` 4.9, `clipToReference` 2.9, `collide` 1.8, `reduceManifold` 1.8, `support` 1.4. **Guess:** 5–10 %.
- **`pour` and `cylinders200`**: the narrow phase is 3.3 ms of about 9 ms per step in `pour` (P3, measured). **Guess:** a larger gain there.

**The case against**

- Zorza's precision target (0.024 mm overlap) is about 1,000× tighter than the tolerances the sources use. A recycled manifold keeps a stale normal and stale anchors.
- Thin discs that rock change their rim contact point while hardly moving: P3 found discs rocking 0.4–2.3 mm at the rim.
- The touch flags that events and islands use (`KF_GEOM`, `touchSlop`) must come from the updated separation.
- P3 attempt 4 (contact persistence) cost +8 % per step with no sleep gain. That attempt kept the narrow phase and added work per call. Recycling *removes* calls, but it does add per-contact snapshot state: two cached rotations and the centre difference.
- Box2D's 40 % sits next to a SIMD solver, which makes the narrow phase a larger share there than in Zorza, where the solver dominates.

**Rule touched:** none. It adds snapshot state, which is a cost, not a rule hit.

**Prototype.** In `collide()`, store per contact the bodies' rotations and centre difference at the last fresh manifold. Skip `collideConvexPair` under a translation/angle tolerance and update `P_SEP`. Sweep the tolerance from 1 µm to 1 mm. Measure:

- narrow-phase time and `COUNT_NARROW` per active step;
- overlap through `overlap.ts`;
- the pile gate (sleep, deepest overlap, pairs > 0.1 mm);
- the two stacks and `disc-ccd`;
- the mean per gate scene.

Also try the cheap `boxBox` variant: test the cached separating axis first, as `collideConvex` already does.

### K2. Solver pass budget: fewer visits and fewer sweeps per step [accuracy traded]

**What it is.** Bring the visits per manifold per step and the sweeps per visit toward the Soft Step and Rapier structure: one biased pass and one relax pass per substep, each with one sweep. The adaptive passes and the 4-sweep block solve would become opt-in, or a tighter budget would apply.

**Sources**

- Catto, "Solver2D", <https://box2d.org/posts/2024/02/solver2d/>. **READ IN FULL.** It measured behaviour, not speed: all samples used "primary/velocity iterations : 4 … secondary … 2", unoptimized, and it compares "Constraint Loops" (TGS_Soft 10 against PGS 6).
- Box2D v3.2 `src/solver.c` (`ITERATIONS 1`, `RELAX_ITERATIONS 1`, substep loop at lines 1091–1168). **READ IN PART.**
- Rapier defaults (§1).
- Bepu `Documentation/Substepping.md` and `PerformanceTips.md`, <https://github.com/bepu/bepuphysics2/tree/master/Documentation>. **READ IN FULL.** Quote: "allowing you to drop velocity iteration counts massively (even to just 1 per substep)".
- Macklin et al., "Small Steps in Physics Simulation", <https://mmacklin.com/smallsteps.pdf>. **READ IN PART:** the abstract and the first-page figure caption only. Quote: "1 substep and 30 XPBD iterations … 12.4ms/frame but shows visible stretching … 30 substeps, each performing only 1 XPBD iteration … 13.5ms/frame but shows significantly less stretching". The scene type and hardware are not in the part I read.

**What Zorza does.** See §0: at least 20.7 visits per manifold per step in `bin`, each with 4 sweeps (`blockSweeps 4`, `config.ts:238`). The adaptive limits are `maxRelaxIterations 16` and `relaxBudget 4096` (`config.ts:196–198`).

**Scenes moved.** The one variant already measured is the substep count (§0 table):

- the gated `pile1000` mean fell only 9.5 %;
- `rest2000`, `rays1000` and `chain20` fell 12–26 %;
- `cylinders200` was lost (3.85 ms, 160 bodies awake);
- `bin` stopped sleeping (967 awake);
- `pour` doubled its overlap.

The untested sub-knobs (`blockSweeps`, the adaptive caps) are the open question. **Guess:** `blockSweeps 1–2` saves 20–40 % of `solve` time.

**The case against**

- This is the precision trade itself: stacks, the 0.024 mm overlap and `cylinderstack20` are what the extra passes buy.
- The measured variant already shows fewer passes delaying sleep and costing pile quality.
- Without SIMD each remaining visit costs the same; only the count falls.

**Rule touched:** none.

**Prototype.** Config only, with no code: a one-factor-at-a-time sweep on every gate scene, recording the counters, active and settled times, active steps, overlap, stacks and the pile gate:

- `blockSweeps` {1, 2, 4};
- `maxRelaxIterations` {1, 2, 4, 16};
- `relaxBudget` {0, 512, 4096};
- `supportPass` on/off;
- `substeps` {2, 3, 4} at `collisionSubsteps 1` (at `collisionSubsteps 2` only 4 and 8 differ, because of the rounding).

This doubles as most of O9.2's "Zorza loosened" half.

### K3. Normal rows only in the biased pass; friction, twist and rolling only in relax [new algorithm]

**What it is.** The biased (push-out) pass solves only non-penetration. Friction is solved in the unbiased relax pass, which then has to cover all constraints.

**Sources**

- Box2D v3.2 `contact_solver.c`, `b2PushContacts_Overflow`: "Solve the non-penetration constraints with the soft bias. No friction and no restitution." It is also a single sequential sweep in which "Point 2 only depends on the impulse from point 1". **READ IN PART** (lines 260–400).
- Rapier `friction_in_bias_pass` doc (§1).
- PhysX 5.6.1 Rigid Body Dynamics, <https://nvidia-omniverse.github.io/PhysX/physx/5.6.1/docs/RigidBodyDynamics.html>. **READ IN PART, through a summarizer:** "PGS by default applies friction throughout the last 3 position iterations and all velocity iterations".
- None of them gives a measured speed-up for this change alone.

**What Zorza does.** Every visit in every pass solves the 2D friction, twist and rolling blocks (`solver.ts:533–589`). In rigid mode the relax pass visits only bodies a push touched (`world.ts:1647–1657`), so for most contacts friction is solved *only* in the biased passes.

**Scenes moved.** **Guess:** about a third of a 4-point visit's arithmetic is friction, twist and the convergence measure. The net effect is uncertain, because relax would have to become a full pass.

**The case against**

- In rigid mode the relax pass is nearly free for resting piles today. Moving friction there makes it a full pass again, which could cancel the gain.
- Results change. Rapier's note says friction in the bias pass "pumps [stacks'] coherent lean mode", which suggests a quality gain, but Zorza already has a support pass for stacks.

**Rule touched:** none.

**Prototype.** Add a `useBias` branch that skips the friction, twist and rolling blocks, and make the first relax pass full. A/B on visits, time, `boxstack10`, `cylinderstack20`, the pile gate and the `slow` scene (friction must still hold slopes).

### K4. Joints prepared once per stage [same result]

**What it is.** Compute each joint's frames, anchors and effective masses once per stage, meaning per run of passes in which body rotations do not change, as contacts already do with `C_STAGE`. Today they are recomputed on every pass.

**Sources**

- Box2D v3.2 `solver.c`: a `b2_stagePrepareJoints` stage runs once per step, before the substeps. **READ IN PART.**
- Rapier v0.35 CHANGELOG: "Improved 3D solver performance by caching the constraints angular jacobians instead of recomputing them at each solver iteration". **READ IN PART.** No figure given.

**What Zorza does**

- `JointStore.solve` calls `frames()` for every active joint on every pass (`joints.ts:350–357`). That is 2 `quatRotate`, 2 `quatMul` and 2 `frameAxes` per joint, and `angularMass` inside the row code.
- Per solver substep: 1 warm start (with frames), 4 `jointPasses`, 1 biased pass (+J), 1 relax pass (+J) and 2 projections. I assume no contact rows in `chain20`, since the links leave 1–2 cm gaps at the joints; not verified.
- Per collision substep, 3 more projections.
- That is about **42 joint sweeps per step, 14 of them projections**.
- Rotations change only in `integratePositions` and in projection, and the world inverse inertia is fixed per collision substep (`world.ts:1578`). So the 7 frame computations for velocity rows per substep fall into 2 stages.

**Scenes moved.** `chain20` only. **Guess:** 20–35 % off the joint part. By the §0 fit the fixed part (≈ 0.05 ms) is the larger obstacle, so K4 alone cannot reach Havok's 0.028 ms median (see K17).

**The case against.** The gain is small in absolute terms. Bit-identity holds only if each cached value is computed by the same expression, evaluated once.

**Rule touched:** none.

**Prototype.** Add a per-joint stage stamp with cached `rA`, `rB`, `ax`, `bx` and effective masses. Check that the hashes are bit-identical on `chain20` and the joint tests, then run `node-run.ts` A/B on `chain20`.

### K5. Constraint record layout: touch fewer bytes per visit [same result, or accuracy traded if float32]

**What it is.** The ideas are:

- Split the 207-double record into hot and cold parts.
- Drop the 17 rolling-resistance slots when `roll = 0`.
- Store the symmetric 4×4 `K` as 10 values.
- Move event-only fields out of the hot path: `Q_TOTAL`, `Q_MAXL`, `Q_LS`.
- Optionally keep the geometric Jacobians in a `Float32Array`.
- Fold the per-substep bookkeeping sweeps (`trackApproach`, `accumulateTotals`) into passes that already touch the data, where the order allows it. `trackApproach` must see the velocities before any warm start, so it cannot be merged naively.

**Sources**

- Box3D `src/contact_solver.h`. **READ IN FULL** (the header). A manifold point is 13 floats: `rA`, `rB`, base separation, relative velocity, three impulses, normal mass, lever arm. The manifold holds the normal, tangents, friction centres, twist, a 2×2 tangent mass and rolling, all in float32. By my count that is about 300–350 bytes for a 4-point manifold, against Zorza's 1,656.
- "SIMD Matters", <https://box2d.org/posts/2024/08/simd-matters/>. **READ IN FULL.** Quote: "This random access is the ultimately the bottleneck in game physics".
- "Releasing Box2D 3.0", <https://box2d.org/posts/2024/08/releasing-box2d-3.0>. **READ IN FULL.** Quote: "more than twice as fast as v2.4. This is mainly due to the data oriented design of v3 and the use of SIMD". No breakdown.
- V8 "Pointer Compression", <https://v8.dev/blog/pointer-compression>. **READ IN PART** (the double-field-unboxing section): number-crunching code can be written "by storing data in Float64 TypedArrays". It says nothing about float32 against float64 speed.

**What Zorza does.** `CS = 207` doubles (`solver.ts:21–50`); a 4-point visit reads about 160 of them. **Guess:** `pile1000`/`bin` hold 1,700–3,000 manifolds, a working set of 3–5 MB, larger than a typical L2.

**Scenes moved.** `pile1000`, `bin`, `rest2000` and `pour`, *if* `solve` is memory-bound. **Guess:** 0–25 %. Rapier went the other way (it caches more Jacobians), which shows the balance is platform-specific.

**The case against**

- In JavaScript the visit may be bound by computation and bounds checks, not by bandwidth.
- Float32 storage changes results and accuracy. IEEE rounding of `Float32Array` stores is specified, so this is not a rule-1 hit, but the hashes must be recorded again.

**Rule touched:** none.

**Prototype.**

1. First measure without changing code. Run `perf stat -e cache-misses,LLC-load-misses` on a Node `pile1000` run, with a variant that pads `CS` to 256 against one trimmed to the fields actually read. If neither shows a clear time difference, drop K5.
2. Then try a hot-record layout, keeping f64.

### K6. Support pass only where a stack exists [new algorithm, possibly same result]

**What it is.** Skip support-order building and the support pass for constraints whose upper body has nothing resting on it, or for islands at most one body high. Alternatively, build the order once per step instead of once per collision substep.

**Sources**

- The Zorza profile (`release-0.3.0-physics.md`) is the main evidence.
- Guendelman, Bridson and Fedkiw 2003, "Nonconvex rigid bodies with stacking", for shock propagation. **FOUND ONLY.**
- Solver2D lists shock propagation only as future work. **READ IN FULL.**

**What Zorza does.** `supportPass` is 10.1 % and `buildSupportOrder` 4.8 % of `rest2000`'s profile, a scene with no stacks at all: every box–ground manifold is a level-1 support contact. In `pile1000`, `supportPass` is 5.7 %. Code: `solver.ts:702–738, 748–834`; `world.ts:1608, 1638, 1659`.

**Scenes moved.** `rest2000` awake steps (**guess:** −10–15 %), plus a little on `pile1000`/`bin`.

**The case against.** Results may change where the check `vn < target` fires by tiny amounts. Stacks and heavy-on-light cases must still pass (`stack40`, `stack60` and `boxes10` in the pile gate, `boxstack10` in the bench).

**Rule touched:** none.

**Prototype.** Add a level-2+ filter in `buildSupportOrder`. Check the hashes on `rest2000` (they may stay unchanged), then run stacks and the pile gate.

### K7. One narrow phase per step at the default [accuracy traded]

**What it is.** Make `collisionSubsteps 1` with `substeps 4` the default, so contacts are refreshed once per step and the solver substeps update separation from motion. Pairs that need the second refresh would get it, per pair, through K1's criterion.

**Sources**

- Bepu `Substepping.md`. **READ IN FULL.** Quote: "There's only one execution of collision each stage per call to `Timestep`". Its Limitations section names "an out of date contact lever arm can let a body 'fall' into another body ever so slightly, which over many substeps ends up sustaining oscillation".
- Solver2D. **READ IN FULL.** Quote: "contact point updating has made sub-stepping a viable approach".
- Box2D v3.2 `solver.c`. **READ IN PART.**

**What Zorza does.** It runs two full cycles of narrow phase, solve prologue, restitution, store and finalize per step (`world.ts:1529–1545`, `1700–1703`). The code comment gives the reason: "thin, fast-turning bodies need fresher contact points".

**Scenes moved.** Every contact scene. This attacks the per-collision-substep half of the derived `rest2000` fit (about 4 ms of 8.2). **Guess:** 10–25 % on the box scenes; more in `pour`.

**The case against.** Zorza's own reason above is real: P3 traced a disc pushed 6 mm into a table within one collision substep. Bepu's stale-lever-arm oscillation is close to P3's rocking discs.

**Rule touched:** none.

**Prototype.** Config only (inside K2's sweep): `{"collisionSubsteps":1}`. Then check `disc`, `disc-ccd`, `pour` and `columns` specifically.

### K8. Dedicated cylinder narrow phase [new algorithm]

**What it is.** Analytic rim–plane, cap–cap (it exists: `narrowphase.ts:443`) and rim–rim instead of GJK + EPA + face snapping for cylinder pairs.

**Sources**

- Zorza P3 "Next attempt" (`physics-and-audio.md:128`), with `pour` at about 2,100 disc pair calls per step and a narrow phase of 3.3 ms per step (measured).
- Bepu `PerformanceTips.md`. **READ IN FULL.** Quote: cylinders and hulls "can be an order of magnitude slower than spheres and capsules". Measured on Bepu's SIMD pair testers, on two Intel CPUs.

**Scenes moved.** `pour` and `cylinders200`. **Guess:** up to 20–30 % of `pour`'s step if the pair cost halves.

**The case against**

- High effort and fragile geometry: plan item C4 is exactly a box–cylinder defect.
- K1 may remove most resting disc calls more cheaply.

**Rule touched:** none.

**Prototype.** Do it after O9.1, and only if K1 leaves `pour`'s narrow phase large. Measure the time per call on `pour` (`COUNT_NARROW` and narrow-phase ms), the overlap of disc pairs and the far-face rate from P3.

### K9. Sleep latency on `cylinders200`: find what holds the discs [measurement first, then policy]

**What it is.** The discs are at rest by speeds (under 5 mm/s) 1.067 s after the last impact but asleep only at 1.733 s. Rapier is asleep 0.03 s after its own at-rest time, so its sleep test is passed while bodies still move faster than 5 mm/s. Up to 0.5 s of Zorza's 0.67 s may be `timeToSleep` itself, if Zorza's test is passed only near the 5 mm/s level. The rest is a reset by some rule.

**Sources**

- Jolt docs, <https://jrouwe.github.io/JoltPhysics/index.html>, "Sleeping" and the step description. **READ IN PART.** Jolt tracks 3 points (centre of mass and two box-face centres) with bounding spheres; `mPointVelocitySleepThreshold 0.03`, `mTimeBeforeSleep 0.5`.
- Rapier v0.35 (§1): sleep on pose displacement at the farthest point.
- Box2D contact-recycling post. **READ IN FULL.** `maxVelocity = |v| + |ω|·maxExtent` for sleep.
- Box2D "Simulation Islands", <https://box2d.org/posts/2023/10/simulation-islands/>. **READ IN FULL.** Island-wide minimum sleep time.

**What Zorza does**

- A speed test plus a bounded-motion test (`world.ts:1906–1945`).
- The overlap sleep block, up to 2 s (`world.ts:1316–1321, 1987–2005`).
- `sleepDamping` after 0.6 × `timeToSleep`.

P3 already measured alternative criteria on `pour`/`bin` and held them. The pile-gate scene `columns` resembles `cylinders200` (not verified to be the same) and sleeps 1.5 s after its last impact.

**Scenes moved.** `cylinders200`, which is only 5 % from a win. **Guess:** 0.2–0.6 s less awake time at about 3 ms per step is −0.06 to −0.18 ms on the mean. Maybe also `pile1000`, which is at rest by speeds at 2.3 s but asleep at 2.5 s.

**The case against.** P3 showed that looser criteria freeze real motion (in `pen`, `columns`) and freeze discs inside the table.

**Rule touched:** none. It is a behaviour policy.

**Prototype.** Log, per body and step on `cylinders200` seeds 1–12:

- when each body first passes the engine's own test;
- which reason resets it: speed, bound, overlap block or joint.

Report what holds the island minimum after "at rest". Change nothing until that is known.

### K10. Broad phase: enlarge in place and rebuild stale parts once per step [new algorithm]

**What it is.** When a fat box is left, grow the leaf and its ancestors in place and mark them. Once per step, rebuild the marked subtrees with binned SAH and keep nodes in depth-first order. This replaces remove-and-reinsert with AVL rotations.

**Sources**

- Box2D v3.2 `dynamic_tree.c` (`b2DynamicTree_EnlargeProxy`, `b2DynamicTree_Rebuild`, `b2PartitionSAH` after Wald) and `broad_phase.c`. **READ IN PART.**
- Jolt GDC 2022 slides, <https://d3d3g8mu99pzk9.cloudfront.net/JorritRouwe/ArchitectingJoltForHFW.pptx>. **READ IN PART:** slide text 1–44 of 49, speaker notes not read. Quad tree, "Widened bounding box … need tree rebuild!", static and dynamic trees. The measurements there concern lock contention, not single-threaded cost.
- "Dynamic Tree Improvements", <https://box2d.org/posts/2025/03/dynamic-tree-improvements/>. **READ IN FULL.** Insertion heuristic only, no numbers.

**What Zorza does.** `moveProxy` removes and reinserts with a SAH descent, AVL rotations and a refit to the root (`broadphase.ts:87–92, 127–201`), triggered from `updateProxy` (`world.ts:687–707`) on each collision substep a body leaves its fat box.

An unmerged branch (the water volumes of plan step C5, at a revision that is not in this branch's history, not on `dev`) measured about 96 bytes allocated per non-inlined `moveProxy` call, because its six double arguments are boxed.

**Scenes moved.** `rays1000` (500 falling and rolling spheres) and the falling phase of `pile1000` and `bin`. **Guess:** small outside `rays1000`; no broad-phase function appears in `pile1000`'s top profile entries.

**The case against.** Rebuild cost is paid every step that anything moved. Snapshots must restore the exact tree, so the rebuild must be a pure function of the leaf order.

**Rule touched:** none.

**Prototype.** First run `tools/bench-physics.ts --scene rays` for the broad-phase share. Only if it is above about 10 %, build `enlarge` plus a stale rebuild.

### K11. Ray traversal: near child first, segment test, ordered nodes, built static tree [same result for closest hit]

**What it is.** In `rayTree`, add:

- an AABB-overlap check plus the segment separating-axis test (Gino p. 80) instead of the slab test;
- pushing the nearer child last;
- sibling nodes stored as adjacent pairs in depth-first order;
- a one-off SAH build of the static tree.

**Sources**

- Box2D v3.2 `dynamic_tree.c` `b2DynamicTree_CastRay`: "A lot of optimization work went into this. It beats the slab test by a significant margin". **READ IN PART.**
- Box2D 3.2 release notes, <https://github.com/erincatto/box2d/releases/tag/v3.2.0>: "Faster broad-phase and ray casts". **READ IN FULL.**
- Jolt docs: 4-wide quad tree, "handle 4 children at the same time". **READ IN PART.**
- No figures are given.

**What Zorza does.** `rayTree` (`queries.ts:319–356`) runs a slab test with branches per node, pushes children unordered (`:351–352`), and calls `passes()` with 6 typed-array reads per leaf (`:92–103`). The static tree is built by incremental insertion.

**Scenes moved.** `rays1000` ray time 0.306 ms against Havok 0.189 and Rapier SIMD 0.116. This is a bounded gain (≤ 0.19 ms of the 1.24 ms mean): necessary for the cell, not sufficient.

**The case against.** Without SIMD, Jolt's 4-wide node test has no advantage. The step part of the scene (0.93 ms against Havok's 0.11) is the real loss.

**Rule touched:** none. Closest-hit results are unchanged if ties resolve the same way, which must be checked.

**Prototype.** A traversal-order A/B on `rays1000`'s ray time, with hits compared bit for bit.

### K12. Persistent islands, with constraints ordered by island [new algorithm]

**What it is.** Keep islands across steps. Merge on contact begin, split lazily, and order solver bodies and constraints by island for locality.

**Sources**

- Rapier 895 (§1): 10–20 % on its own stress tests, conditions not given.
- Box2D "Simulation Islands". **READ IN FULL.** Quote: "pyramids … DFS 0.69 (0.98) / Persistent 0.01 (0.45); tumbler 0.43 (0.87) / 0.08 (0.43)", in ms, for island management only, in a multithreaded engine (10,010 and 2,000 bodies).

**What Zorza does.** It builds union–find from scratch every step over the active contacts, plus three more contact sweeps (`world.ts:1968–2037`). `updateSleep` is 1.5 % of `cylinders200`'s profile and does not appear in `pile1000`'s top entries.

**Scenes moved.** **Guess:** ≤ 2 % directly. Any larger effect would come through locality (see K5).

**The case against.** Both sources' gains come largely from removing a serial bottleneck in multithreaded engines, which Zorza does not have.

**Rule touched:** none.

**Prototype.** Only after K5 shows that the solver is memory-bound.

### K13. AVBD: CPU port or opt-in WebGPU mode [new algorithm]

**What it is.** A primal block-descent solver: a per-body Newton step on an augmented-Lagrangian energy with hard constraints, warm-started stiffness and dual variables, and graph colouring by body. The paper says the per-vertex system is solved "by directly inverting H_i"; for a rigid body that is a 6×6 matrix. It can run with or without substeps: the card-tower figure uses "5 substeps … and 5 iterations per substep", while Table 1 uses iterations only.

**Sources**

- Giles, Diaz and Yuksel, "Augmented Vertex Block Descent", SIGGRAPH 2025 paper PDF from <https://graphics.cs.utah.edu/research/projects/avbd/>. **READ IN PART:** abstract, the start of section 3, section 4 (implementation), section 5.5 and Table 1, the parameter discussion and the limitations.
- VBD, <https://arxiv.org/abs/2403.06321>. **READ IN PART:** abstract only.
- three-avbd, <https://github.com/sbobyn/three-avbd>. **READ IN PART:** the first part of the README, plus a summarizer pass over the page. The wiki URL shows no wiki content.
- avbd-demo3d README. **READ IN FULL.**

**What the sources measured.** All of it on the **GPU** (RTX 4090, DirectX 11 compute):

| Scene | AVBD | Sequential impulses | XPBD | VBD |
| --- | ---: | ---: | ---: | ---: |
| 110,000 bodies | 3.5 ms (4 iterations) | 14.1 ms (15 iterations) | 19.5 ms (6 substeps) | 10.8 ms |
| 510,000 bodies | 10.3 ms | 78.4 ms | 524.7 ms | 26.5 ms |

Collision detection adds 6.3–7.2 ms. The paper says "the performance differences between methods is mainly due to the number of iterations used", and that iteration cost "scales linearly with the number of bodies for primal methods". three-avbd states: "No CCD, native sleeping or cross-device bitwise determinism is promised" and "no performance winner … is established".

**What Zorza does.** Sequential impulses on a block solver (above).

**Scenes moved.** Unknown. No CPU figures exist in anything read. A single-threaded CPU version still accumulates every contact's contribution into both bodies on every iteration, plus a 6×6 solve per body (inference).

**The case against.** No published CPU evidence. It would rewrite the solver, joints and friction. The paper's own limitations include slow force propagation through long chains, which bears on `chain20`, and implicit-Euler damping.

**Rules touched.**

- **CPU port:** none, assuming a direct 6×6 solve needs only + − × ÷ (my inference).
- **GPU mode:** rule 1 (bit-identical results across devices are not offered) and rule 6 (compute).

**Prototype.** Not within O9. At most, a CPU spike on `boxstack10` and `pile1000` to read the iterations needed for Zorza's overlap target.

### K14. SIMD or threads via WebAssembly or Workers [new implementation]

**What it is.** Run the contact solver (graph-coloured, 2–4 wide) in WebAssembly SIMD, or split islands or colours across Workers.

**Sources**

- "SIMD Matters". **READ IN FULL.** Large pyramid (5,050 bodies), 4 workers: AVX2 0.90 ms, SSE2 1.02 ms, scalar 1.91 ms (AMD 7950X). Quote: "SSE2 is about 2x faster than scalar".
- "Determinism", <https://box2d.org/posts/2024/08/determinism/>. **READ IN FULL.** Cross-platform determinism in native code needs no fast-math and no FMA, plus a custom `atan2`.
- Zorza's own report, Rapier SIMD against scalar: 1.5×.

**What Zorza does.** Scalar TypeScript, one thread.

**Scenes moved.** Everything solver-bound, up to about 1.5–2× (the sources' ratio). That does not close `pile1000`'s ×5.2 alone, per §0.

**The case against.** Measured on this suite, scalar WebAssembly Rapier already beats Zorza by 6.6× per active step, so the language and SIMD are not the main gap.

**Rules touched.**

- Rule 5 (WebAssembly, Workers, `SharedArrayBuffer`).
- Rule 1 needs care. That WebAssembly scalar and non-relaxed SIMD float arithmetic is bit-exact across engines, while relaxed SIMD is not, is my understanding; I read no source for it.
- Threads need Box2D-style deterministic ordering.

**Prototype.** Only if the owner opens rule 5, and only after K1, K7 and K17 have shown what scalar JavaScript reaches.

### K15. Freeze quiet bodies inside an awake island [accuracy traded]

**What it is.** Treat bodies that have been quiet for a while as immovable in the solver while their island stays awake. The idea comes from P3's "Next attempt" list.

**Sources against it**

- Box2D "Simulation Islands": "Sleeping must be done per island, not per body … you will see shapes begin to overlap and joints begin to dislodge". **READ IN FULL.**
- Rapier v0.35: "an island sleeps and wakes strictly as a unit, so a body is never frozen while something it touches still moves". **READ IN PART.**

**What Zorza does.** Adaptive passes already skip unchanged bodies after the first full pass (`world.ts:1629–1657`).

**Scenes moved.** `pour` and `bin` (heaps that never sleep); these are not cells that others win by their defaults.

**Rule touched:** none.

**Verdict.** Ranked last; K1 gives the narrow-phase half of this safely.

### K16. First-step and JIT cost [changes what is measured, not the engine]

**What it is.** Steady-state means include step 1. Possible responses:

- warm the hot paths at load time, as Bepu's `PerformanceTips.md` recommends (**READ IN FULL**: "consider running a small simulation that hits all the relevant codepaths … at load time");
- or report step 1 separately.

**Evidence.** `rest2000`'s max of 81.5 ms is 0.136 ms of its 0.600 mean; `chain20`'s 9.1 ms is about 0.015 ms of 0.182. Havok's spikes are smaller (12.2 and 7.2 ms). That these maxes are first steps is presumed, not shown.

**Rule touched:** none. It moves cost into "time to first step", which is also reported. **This is the owner's call;** it is listed so that O9.2 records step 1 separately.

### K17. Fixed overhead per collision substep and per step [same result where order is kept; otherwise accuracy traded]

**What it is.** Work that does not scale with solver substeps, which by the derived fits dominates the small scenes and half of `rest2000`'s awake step:

- loops over every body slot: `buildAwake` five times per step, `delta.fill` and a fill of the activity flags on every adaptive pass;
- joint projection (3 passes) at the end of each collision substep, with frames recomputed per pass;
- full restitution and `store` sweeps per collision substep;
- `prepare`, support levels and support order per collision substep;
- `finalizeBodies` per collision substep: collider poses, `quatToMat3`, AABB and proxy test per body;
- `joints.prepare` and the joint warm start over all joint slots.

**Sources**

- Box2D v3.2 `solver.c`: one `prepare`, restitution and store per step, not per collision pass. **READ IN PART.**
- The plan's own hypothesis that "small worlds pay a fixed overhead".

**What Zorza does.** `world.ts:1514–1560`, `1562–1612`, `1700–1703`, `1896–1957`; `joints.ts:283–347`.

**Scenes moved**

- **`chain20`:** the derived fixed part is ≈ 0.051 ms against Havok's whole median of 0.028.
- **`rest2000`:** the derived non-substep part is ≈ 4.0 ms.
- **`boxstack10` and `cylinderstack20`** also have small worlds.
- **Guess:** halving the per-collision-substep work (with K7) and removing the per-slot loops could take `chain20`'s fixed part to about 0.025–0.03 ms.

**The case against**

- Moving joint projection, restitution or store from per collision substep to per step changes results.
- Some loops guard correctness: woken islands, events.
- The fit is two points; it may misattribute.

**Rule touched:** none.

**Prototype.** First measure: `setClock` phase times on `chain20`, `boxstack10` and `rest2000`, and a count of the passes over body slots per step. Then:

- build the awake list once per collision substep and keep it current;
- replace the per-pass fills with stamp counters, as `C_STAGE` does;
- project joints once per fixed step (an A/B, since results change).

## 3. Ranking

Expected gain per effort. Every figure in this section is a guess unless it cites §0.

### (a) Candidates that touch no rule

1. **K1 contact recycling, with K7 (one narrow phase per step) as its config-level first test.** Three independent engines ship recycling on by default (Box2D/Box3D, Rapier, Jolt), and Box2D credits it with the largest share of a 3× release gain. The derived `rest2000` fit puts about half of an awake step in exactly this per-collision-substep work, and it attacks `pour` and the settling tail of `pile1000`/`bin`. The open risk is Zorza's tolerance scale. Effort: K7 free, K1 medium.
2. **K17 fixed overhead.** Low to medium effort. For `chain20` (derived fixed part ≈ 0.05 ms against Havok's 0.028 whole step) and the small scenes, this is the main lever, ahead of the joint passes.
3. **K9 sleep-latency instrumentation on `cylinders200`.** Low effort, and the cell is 5 % from a win. Measure first; note that K2's substep cut loses this cell.
4. **K4 joint per-stage cache.** Low effort and bit-identical. `chain20` only, and partial.
5. **K6 support-pass scope.** Low effort. About 15 % of `rest2000`'s profile.
6. **K2 pass budget.** Free to test, but the one measured variant gained only 9.5 % on `pile1000`'s mean and lost `cylinders200`, `bin` sleep and `pour` overlap. The untested knobs (`blockSweeps`, adaptive caps) still belong in O9.2's sweep.
7. **K3 friction only in relax.** Medium effort, uncertain net gain in rigid mode.
8. **K5 record layout.** Measure whether `solve` is memory-bound first. Medium to high effort.
9. **K11 ray traversal, then K10 broad phase.** These help `rays1000` and are needed for that cell, but its main loss is the non-ray step, and no profile of that scene exists yet.
10. **K8 cylinder narrow phase.** High effort; after O9.1, and only if K1 leaves `pour`'s narrow phase large.
11. **K12 persistent islands.** Small direct gain.
12. **K15 freezing quiet bodies.** The sources argue against it.
13. **K13 AVBD on CPU.** No CPU evidence and a very large effort; a research spike at most.

### (b) Candidates that touch a rule

1. **K14 WebAssembly SIMD or Workers (rule 5, care for rule 1).** Expected 1.5–2× on the solver, from the sources and from Rapier's own SIMD/scalar ratio. It goes to the owner only after items 1–2 of (a) have shown what scalar JavaScript reaches.
2. **K13 AVBD as an opt-in WebGPU mode (rules 1 and 6).** GPU evidence only, at 10⁵–10⁶ bodies. It does not bear on the gate scenes, which are 21–2,000 bodies.
3. **K16 warm-up at load time.** No rule, but it changes what the gate measures; owner decision.

### What reaching the targets would take (guess)

| Scene | Target | What would likely be needed |
| --- | --- | --- |
| `cylinders200` | ×1.05 | Reachable with K9 and/or K1, without K2's substep cut |
| `chain20` | ×4 | K17 first, then K4, then a joint-pass budget priced in O9.2 |
| `rest2000` | ×5.7 | K1/K7, K6, K17 and the first-step question (K16) together |
| `pile1000` | ×5.2 | K1/K7 plus the solver work per step (K2 sub-knobs, K3, K5), at whatever accuracy O9.2 says is fair. **No candidate read here makes that factor look likely in scalar JavaScript without trading accuracy.** |
| `rays1000` | ×4.1 | A profile first; then whatever the step profile shows, plus K11 |

## 4. What O9.2 should record to confirm or drop these

**Per engine, configuration and gate scene** (`pile1000`, `rest2000`, `cylinders200`, `rays1000`, `chain20`, `pour`, `bin`):

- **Time:** the mean; the active median and p95; the settled median; the number of active steps; and the **time of step 1 separately** (K16).
- **Sleep:** last-impact → asleep, and last-impact → at rest by speeds (K9).
- **Accuracy:** overlap from `overlap.ts` (max, pairs > 0.1, 0.5 and 1 mm); stack pass and fail; chain gap; `disc-ccd`.

**For Zorza in every configuration:**

- `World.counters` per active step: narrow-phase calls, constraints prepared, visits and passes. These are deterministic, so they separate work from noise. Report visits per manifold per step and passes per substep.
- `World.setClock` phase times on **all** gate scenes, `rays1000` and `chain20` included, since neither has a profile today.
- A V8 CPU profile for `rays1000` and `chain20`.
- At least three substep counts at `collisionSubsteps 1` (2, 3 and 4), so the fixed/per-substep split behind K7 and K17 is fitted on more than two points.

**Zorza loosened** (K2/K7 sweep), one factor at a time, then the best combination:

- `contactSlop` toward 5 mm (Rapier's and Box3D's linear slop);
- `blockSweeps` {1, 2, 4};
- `maxRelaxIterations` {1, 2, 16};
- `relaxBudget` {0, 4096};
- `collisionSubsteps` {1, 2};
- `supportPass` on/off;
- `jointPasses` {0, 2, 4} and `jointSubstepProjection` {0, 2}, for `chain20` against Havok's 16 mm gap;
- `timeToSleep` and `sleepThreshold` as seen by each competitor.

The question to answer: **at Rapier's or Havok's overlap and chain gap, how many visits and narrow-phase calls does Zorza do, and what is its active step?** If the loosened active step on `pile1000` is still more than about 2× Rapier scalar's 1.22 ms, the gap is implementation (K1, K5, K6, K17, K14). If it is close, the gap is the price of precision.

**Competitors tightened** until Zorza's stacks stand:

- Rapier `lengthUnit` with `iterations` (none passed up to 16 in the tune phase, so also try `numInternalPgsIterations`);
- Jolt `slop` with velocity and position steps;
- Havok cannot be tuned through `HP_*`, so record it as "not tunable".

**One memory-boundness probe for K5:** `perf stat` cache misses on a Node `pile1000` run, with the stride padded and with it trimmed.

**For K1, before building it:** the fraction of active-phase pairs whose relative pose moved less than 1 µm, 10 µm, 100 µm and 1 mm since the previous narrow phase, per scene. This is cheap to log from the poses and bounds K1's gain at each tolerance.

## 5. Could not find, could not read, and claims without a primary source

### Could not find or read

- **Havok:** no public documentation of its solver, iteration counts, substeps or deactivation rule; only Babylon forum threads, not used. `rest2000` shows it sleeps after 0.383 s.
- **Box2D 3.2's speed breakdown** ("~40 % recycling, ~20 % solver algorithm refinement …"): the post does not say which benchmark, thread count or SIMD level. "Solver algorithm refinement" is not described in the post or the release notes.
- **Box2D's default substep count:** set by the caller and not read.
- **Rapier 895's figures:** the graphs are images and were not read. "10–20 %" has no stated thread or SIMD conditions.
- **Jolt GDC 2022:** speaker notes and slides 45–49 not read; the video not watched. Jolt's release notes not read.
- **three-avbd wiki:** the URL shows no wiki content. Only the first part of the README was read; it gives no performance numbers.
- **`isaac-mason/javascript-physics-library-tests`:** a 2017 fork of a 2016 **2D** comparison (Nape, Box2DWeb, p2.js, Matter.js, PhysicsJS) with no numbers. It does **not** cover crashcat.
- **crashcat** (<https://github.com/isaac-mason/crashcat>; README **READ IN PART**: feature list, sleeping, optimization tips, determinism; bench README **READ IN FULL**):
  - a Jolt-style design with plain, JSON-serializable objects (not typed arrays) and pooled bodies;
  - "determinism … not deeply tested yet";
  - a PEEL- and Jolt-derived benchmark suite of its own, but **no published cross-engine numbers** were found.
- **Papers only found:**
  - XPBD rigid bodies (Müller et al. 2020): Solver2D (read) and AVBD (read in part) report its friction, precision and pile-stability problems;
  - mass splitting (Tonge et al. 2012);
  - shock propagation (Guendelman et al. 2003);
  - Giles and Andrews 2024, "Adaptive Sub-stepping for Constrained Rigid Body Simulations" (MIG): worth reading next for adaptive iteration counts;
  - Gregorius, GDC 2013, on SAT caching.
- **Bullet:** not read.
- **PhysX:** read only through a summarizer (one page). Its PCM and contact-cache performance was not found in that page.

### Repeated without a primary source

- **"V8 boxes a double passed as an argument to, or returned from, a non-inlined call"** (the repository's own comments: `solver.ts:83–84`, `manifold.ts:336–338`). No v8.dev page was found that states it. The only support is the in-repository measurement on another branch, at a revision that is not in this branch's history, and the V8 pointer-compression post, which is about double *fields*.
- **"One kernel per constraint type keeps call sites monomorphic, and that is what V8 rewards"** (the plan's starting point): no source read.
- **"Float32 typed arrays are faster or slower than Float64 in V8"** and **"V8 removes typed-array bounds checks in loops"**: no primary source found. Measure instead (K5).
- **"WebAssembly float arithmetic is bit-exact across engines"** (used in K14): my understanding, no source read.
- **"Physics in WebAssembly is N× faster than JavaScript":** no source read. The suite's own numbers argue against blaming the language for most of the gap (§0).
- **"Reduce manifolds to four solver contacts as Rapier does"** (plan wording): Zorza already does this (§1).
- **"Box2D v3 is 2× v2.4 mainly due to data-oriented design and SIMD":** the author's statement, with no breakdown.
