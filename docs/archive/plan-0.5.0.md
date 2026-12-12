# Plan for 0.5.0: performance and first use

Roadmap and release gate for 0.5.0. Measured numbers, root-cause hypotheses, new-scene specs, and the first-use findings behind tracks A, T and V live in [Plan 0.5.0: baseline and hypotheses](plan-0.5.0-baseline.md).

The December 3, 2026 publication decision is recorded under [Release gate](#release-gate).

## Goals

1. **Performance target.** Beat `three-webgpu`, `babylon-webgpu` (including `:snapshot=fast`), and `playcanvas-webgpu` across the full benchmark suite with identical visuals, along with any faster parity-passing documented path such as three's `BatchedMesh`, plus WebGL rows on macOS for CPU, uncapped frame time, and cold load.
2. **First use.** A newcomer gets from `npm install zorzajs` to a lit, moving mesh in under 20 lines of code, never needs a clone of this repository, and cannot write a call that compiles but means something else.
3. **Statements match the product.** Every claim in `README.md` and `docs/start/` is either checked by a test or printed from a measured run of the released version.

Goal 1 was the whole of 0.5.0 until an outside review of `dev` found that the first minutes with the engine are harder than they need to be. The review was checked point by point; the results are in [the baseline](plan-0.5.0-baseline.md#first-use-and-packaging-findings). Goals 2 and 3 come from it.

## Ground rules

- **Breaking changes are free in 0.5.0.** The owner decided this: the engine has no users to keep working yet. A piece that changes the public API removes the old form in the same commit. No aliases, no deprecated exports, no second set of types kept for compatibility. The migration notes (F4) list every break, and that list is the only compatibility there is.
- **The engine's invariants stand.** Zero steady-state allocations, no pipeline compiled after `createScene`, no dependencies, no WebAssembly. A piece that touches a frame path proves them again with the existing tests.
- **One piece is one change that can be verified and reverted alone.** Each piece below names its acceptance and how it is verified.
- **Timings run one at a time on a quiet machine.** Pieces that only edit documentation or tools may overlap; anything that measures does not.
- **Feature scope.** 0.5.0 finishes what was stopped when 0.4.0 shipped (track C), the design pieces that a gated scene depends on, and the native 2D renderer (track D). [Unfinished designs](#unfinished-designs) records the remaining proposals.

## Preconditions

| # | Precondition | Why it comes first |
| ---: | --- | --- |
| 1 | 0.4.0 is published: npm `latest` serves the compiled package, the `v0.4.0` tag exists, and the default branch shows that release | `README.md` and `docs/start/` already describe the compiled 0.4.0 package. Until it is out, they describe something nobody can install |
| 2 | The stopped work of track C has landed | Glass shading edits `src/render/content-types.ts`, the file A1 rewrites, and water adds names to `zorzajs/physics`, the entry A2 renames |
| 3 | The contribution checks run on `dev` (T5) | Every piece after this one relies on them |

## Workstreams at a glance

| Track | Delivers | Pieces | Breaks the API |
| --- | --- | --- | --- |
| `C` | The work that was stopped when 0.4.0 shipped, finished and landed | `C1`–`C7` | No |
| `A` | Scene descriptions and physics shapes that are safe to write by hand | `A1`–`A5` | Yes |
| `T` | The packer inside the npm package, a tested TypeScript range, checks on `dev` | `T1`–`T7` | No |
| `V` | A README with code in it, docs that describe what installs, a glTF support table | `V1`–`V6` | No |
| `G` | Glass finished and a quality suite with no unexplained difference | Glass steps of [design 20](../design/20-custom-shaders.md), second UV set | No |
| `D` | Native WebGPU 2D entry, standalone rigid-body solver and packaged integration | [Native 2D plan](plan-2d.md) | No |
| `B` | Bench fixes and measurement tools | `B1`–`B9` | No |
| `S` | New benchmark scenes | `S1`–`S15` | No |
| `R` | Clean baselines | `R1`–`R2` | No |
| `O` | Optimizations, one per measured loss | `O1`–`O10+` | No |
| `F` | macOS release run and publication | `F2`–`F4` | No |

The order and the reasons for it are in [Order of work](#order-of-work).

## C: carry-in from 0.4.0

0.4.0 shipped with work still in progress, and the owner moved that work into 0.5.0. It comes first, because tracks A and R both build on top of it.

| Step | Work | State at 0.4.0 | Verification and remaining work |
| --- | --- | --- | --- |
| `C1` | Preserve carry-in work | Work sat on local branches and uncommitted trees | C4–C7 have independent commits on `dev`, with tests and verification recorded alongside each change |
| `C2` | Version on `dev` | `0.4.0` | `dev` uses `0.5.0-dev` |
| `C3` | Full release check of 0.4.0 | 79 viewer runs passed. The example audit had 23 passes in its first 25 runs | Completed the example and quality audits on macOS and ran 90 browser physics launches with zero browser errors. The audio correction at `66e8be0` measured 1.605 s RT60 for a 1.600 s request in Chrome 148 and 158. The Chrome 158 lifecycle churn rerun reached 1.038× its bound. The quiet rerun and maintenance-release decision remain open |
| `C4` | Box–cylinder contact | The `pour` pile could use the far face with a flipped normal and a 43 mm contact | Fixed at `23f943e`. The pile gate covered 432 launches across both builds, and the post-fix `pour` traces had zero flipped normals. Settling across the `pour` seeds remains part of O9.1 |
| `C5` | Water volumes and buoyancy ([design 21](../design/21-liquids.md), piece B1) | Allocation and determinism checks were in progress | Landed through `9cc316c`. Node and Chrome produced identical hashes and water events over 900 steps in six scenes, and both replayed the snapshot for another 600 steps. The allocation gate passed. With all 200 bodies crossing the surface and side of a finite volume, the measured median was 1.854 ms per step, above the 0.5 ms budget |
| `C6` | Glass shading ([design 20](../design/20-custom-shaders.md), step G3) | Refractive shading, packing, animated maps and a viewer scene awaited GPU verification | Landed through `5450a08`. All 25 existing viewer scenes matched the pre-G3 build pixel for pixel in Chrome 158. The five Khronos cases gave repeatable frames. The G track records remaining comparison differences and later glass features |
| `C7` | Environments ([design 23](../design/23-environments.md), pieces A2 and A3) | A2 and A3 had landed at `8c93a02` and `5513e12` | Shared-source rechecks, the five A4 quality cases and the opt-in `ibl=1` benchmark variant landed through `f8046c4`. R1 still needs clean HDR benchmark timings |

C4 and C5 landed independently from the renderer. C6 landed before C7, and all four preceded the API merge.

## A: an API you can write by hand

The scene description types in `src/render/content-types.ts` were shaped for the packer, which always writes every field. A person writing them by hand has to do the same. The spinning-cube example in the README needed 46 lines for one mesh, one material and one light, and was removed.

The [first-use API design note](plan-0.5.0-api.md) specifies the defaults, shape factory migration and export audit.

### A1: descriptions with defaults

**Evidence.** `MaterialDesc` has 10 required fields. `LightDesc` requires `position` and `range` for a directional light, although its own comments say a directional light ignores both, and it requires `layer`. `SceneContent` requires `textures` and `statics` even when they are empty. `StaticInstanceDesc` requires `position`, `rotation` and `scale`.

**Change.**

- The public description types become the ones a person writes: every field with one obvious value is optional. There is no second, "input" set of types beside them.
- `LightDesc` becomes a union on `kind`. A directional light has a `direction` and no `position` or `range`; a point light has a `position` and a `range`; a spot light has both plus its angles. A field that a kind ignores does not exist on that kind. `layer` defaults to 0.
- `SceneContent` requires only `meshes`. Proposal: when `materials` is omitted, every mesh uses one default material.
- `StaticInstanceDesc` defaults to the identity transform.
- The same pass covers every description the public API accepts: `MaterialDesc`, `LightDesc`, `ShadowDesc`, `SceneContent`, `StaticInstanceDesc`, `TextureDesc`, `MeshInput`, `SpawnOptions`, `FogDesc`, `AmbientDesc` and `ParticleKindDesc`. A short design note lists each field as required or optional, with its default and the reason.
- Defaults are filled in one place. `createScene` resolves the content into internal records, which are not exported and which the renderer reads. The pack reader keeps returning fully filled descriptions; they satisfy the same public types.
- `scene.setLight` takes a description at run time. It reads the fields with their defaults in place and allocates nothing.
- The default values themselves are set in the design note and printed in the API reference (Q18).

**Main files.** `src/render/content-types.ts`, `src/render/materials.ts`, `src/render/lights.ts`, `src/render/renderer.ts`, `src/render/static-world.ts`, `src/engine.ts`, `docs/reference/api/content-and-geometry.md`.

**Acceptance.**

- The sketch below type-checks and draws the cube.
- The shader hash test and the pipeline counts are unchanged, and every viewer scene is pixel-identical to the build before the piece.
- The frame allocation tests pass with `setLight` called every frame.

A sketch of the README example after A1. The calls are today's; only the descriptions are shorter. The exact field list is the design note's to settle.

```ts
import { buildMesh, createEngine, geometry, lookAt } from 'zorzajs';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const engine = await createEngine(canvas, { tier: 'high' });

const scene = await engine.createScene({
  meshes: [buildMesh({ name: 'cube', ...geometry.box(1, 1, 1), material: 0 })],
  materials: [{ baseColorFactor: [0.6, 0.12, 0.08, 1], roughnessFactor: 0.4 }],
  lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
});

const cube = scene.spawn('cube');
const camera = engine.createCamera();
lookAt(camera, 2.5, 2, 3.5, 0, 0, 0);
engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

engine.start(scene, camera, (_dt, time) => {
  const half = time * 0.5;
  scene.setTransform(cube, 0, 0, 0, 0, Math.sin(half), 0, Math.cos(half), 1);
});
```

### A2: physics shape names

**Evidence.** `zorzajs/geometry` and `zorzajs/physics` both export `box`, `sphere`, `capsule`, `cylinder` and `plane`, and only `sphere` means the same thing in both. `box` takes full sizes in one and half extents in the other. `capsule` takes its two numbers in the opposite order. `plane` is a finite rectangle in one and an infinite half-space in the other. All of these compile with the wrong meaning, and two pages of `docs/start/` carry a warning about it. The full comparison is in [the baseline](plan-0.5.0-baseline.md#names-exported-twice).

**Change.** The physics builders get names of their own, and the old names are removed, so every existing call fails to compile instead of changing size. Taking full sizes under the old names would not cover `capsule`, `cylinder` or `plane`, and would silently halve or double every existing box.

Proposal for the new names and arguments (Q13): where geometry has a builder for the same solid, the physics builder takes the same sizes.

| Today | Proposed | Arguments |
| --- | --- | --- |
| `box(hx, hy, hz, rounding)` | `boxShape(width, height, depth, rounding)` | Full sizes, as `geometry.box` |
| `sphere(radius)` | `sphereShape(radius)` | Unchanged |
| `capsule(halfHeight, radius)` | `capsuleShape(radius, height)` | As `geometry.capsule`: `height` is the straight part |
| `cylinder(halfHeight, radius, rounding)` | `cylinderShape(radius, height, rounding)` | Full height |
| `plane(nx, ny, nz, offset)` | `halfSpace(nx, ny, nz, offset)` | Unchanged; the name says what it is |

The solver keeps half extents inside. Halving a float is exact, so a migrated scene steps to the same bits.

**Main files.** `src/physics/shapes.ts`, `src/physics/index.ts`, the physics tests, examples and bench adapters, `docs/guides/physics.md`, `docs/reference/api/physics.md`, `docs/start/first-game.md`.

**Acceptance.** The determinism tests produce the same hashes as before the piece. The old names are no longer exported. The two warnings in `docs/start/` are gone because nothing is left to warn about.

### A3: no name means two things

A test over the package entries: a name exported by more than one entry must be the same binding in each. It runs with `npm test`. The [first audit](plan-0.5.0-api.md#a3-and-a4-export-collisions-and-misleading-inputs) found 12 collisions. The shape factory migration removes five. The remaining seven are resolved by renaming tags, types and event writers. The package-entry test requires zero collisions.

### A4: the same mistake in other places

One read of the whole public API for the other forms of the two problems above:

- a field that is required but ignored;
- one word with two units or two conventions in different modules (sizes, angles, color spaces, handedness);
- neighbouring numeric arguments that can be swapped without a compile error where an options object would be clearer and the call is not on a frame path.

The output is a list with a proposed fix per item, for the owner to accept or drop. Each accepted fix lands as a piece of its own inside 0.5.0, while breaking is still free.

### A5: examples, tests, bench adapters and docs

Hand-written material literals sit in 31 example files, 23 test files, 2 bench files and 2 documentation pages. They are rewritten to the short form, so that the repository shows the API the way a user would write it. `docs/start/quick-start.md` and `docs/start/first-game.md` are rewritten around the shorter descriptions and the new physics names.

**Acceptance.** `npm test`, the type check and the build pass; every viewer scene is pixel-identical to the build before the piece.

## T: package and tools

### T1: the packer in the npm package

**Evidence.** The published package holds `dist/` and the notices, and has no `bin`. To turn a `.glb` into a pack, a user who installed from npm is told to clone this repository at a matching tag and run `tools/pack.ts` under Node 24. A clone at another tag can write a pack format version that the installed reader refuses.

**Change.**

- `tools/build-package.ts` learns a `bin` entry: `tools/pack.ts` and everything it reaches are built into `dist/` as plain JavaScript with a `#!/usr/bin/env node` line. The published `package.json` gets `bin`.
- The CLI is not in `exports`, so no browser bundle can reach `node:fs`.
- The packer imports the pack format from the same `src/` the reader is built from. Shipped in one package, the two cannot be at different versions.
- Proposal for the name (Q14): one bin called `zorzajs` with subcommands, `zorzajs pack` and `zorzajs inspect`. `npx <name>` without a local install fetches the package called `<name>`. So `npx zorzajs pack level.glb --out public/level.bin` works both inside a project and from an empty directory, while a bin called `zorza-pack` would work only inside a project and would send `npx` looking for an unrelated package anywhere else.
- `node tools/pack.ts` keeps working in a clone; it is the same file.

**Acceptance.** `tools/check-package.ts` installs the tarball into an empty project, runs the CLI on a sample `.glb`, and opens the result with `zorzajs/asset` from the same tarball. The lowest Node version the built CLI runs on is measured there and stated in the docs; it is unmeasured today.

### T2: the audio tools as a subcommand

`tools/audio/` becomes `zorzajs audio …` the same way. It runs `ffmpeg`, so it needs `ffmpeg` on `PATH`, and it says so by name when it is missing.

### T3: a packer entry for build scripts (stretch)

`zorzajs/pack`, a Node-only entry that exports `buildPack`, so that a build script or a bundler plugin can pack without starting a process. Only if T1 leaves room.

### T4: a tested TypeScript range

**Evidence.** The docs say TypeScript 6.0 or newer is required. Measured on the package built from `dev`: TypeScript 5.9.3 with `@webgpu/types` passes with library checking on; 5.4 and 5.6 pass only with `skipLibCheck: true`; 5.7 and 5.8 were not run. The numbers are in [the baseline](plan-0.5.0-baseline.md#typescript-versions). The requirement in the docs is stricter than what the package needs.

**Change.** `tools/check-package.ts` gets a row for TypeScript 5.9 with `@webgpu/types` under the same strict consumer settings as the 6.0 and 7.0 rows, and 5.7 and 5.8 are measured once to find the floor. `README.md` and `docs/start/installing.md` then state exactly what is tested: 6.0 and newer alone, or the 5.x floor with `@webgpu/types`.

### T5: checks on `dev`

`.github/workflows/contributions.yml` runs the contribution checks on pushes and pull requests to `main` and `dev`.

### T6: a pack from another version says so

Check what the reader says today for a pack written by another format version. The message must name both versions and the command that repacks.

### T7: type check of `tools/` and `test/`

An earlier count put about 800 type errors in `tools/` and `test/`, which are checked only when `@types/node` is present. The figure has not been re-measured. Measure it, fix it, and make the check part of T5.

## V: what a visitor sees

### V1: code in the first screen of the README

The example from A1 goes back into `README.md` right after the install command. `tools/check-package.ts` extracts it from the README and type-checks it against the built package, so it cannot go stale.

### V2: docs describe what installs

A test: every `zorzajs` version number in `README.md` and `docs/start/` names a released version (a `v*` tag), or the version in `package.json` when that has no pre-release suffix. It never names the `-dev` version of the branch. The release steps (F4) publish to npm before the default branch shows the new docs.

### V3: a glTF support table

A new page, `docs/reference/gltf-support.md`: every core glTF feature and every extension the packer knows, each marked as supported, rejected with the reason, or planned with the step that will build it. The packer's own accept and reject lists in `tools/pack/glb.ts` are the source, and a test compares the page with them. The rows for transmission, volume and IOR say what is built on the day, not what is designed.

### V4: examples on the web (proposal, Q15)

A workflow publishes the output of `node tools/build.ts` to GitHub Pages on each release, and the README links to it. The pages use `checkSupport` to tell a browser without WebGPU what is missing.

### V5: a picture in the README (proposal)

One still from the viewer, made with `tools/shot.ts`, below the banner.

### V6: numbers in the README

Full render comparisons use the macOS F2 report. Physics comparisons cite the matched-accuracy settings of O9 and show the default settings alongside. For this publication, each performance claim names the measured workload and conditions. Keep noisy timings marked as diagnostic and leave any overall performance verdict to the full comparison.

## G: glass and the quality suite

**Evidence.** In the quality run of 0.3.0, 38 of 45 Khronos cases agree. Five of the six that differ are glass (`TransmissionTest`, `CompareTransmission`, `CompareVolume`, `AttenuationTest`, `CompareIor`), the sixth is `MultiUVTest`, and `PotOfCoalsAnimationPointer` is not packed yet.

**Work.** After glass shading (C6): the later glass steps of [design 20](../design/20-custom-shaders.md) in their order, the second UV set for `MultiUVTest`, and packing `PotOfCoalsAnimationPointer`. Glass changes the forward pass, so each step shows that scenes without glass are pixel-identical and no slower (B8).

**G6/S13.** The glass benchmark supports 64 objects, a single sphere, and opaque controls. The 1080p opaque control passes look parity. The glass frames show a reference disagreement on rough spheres. Clean G6 timings and the resulting tier decision are follow-up work. [Benchmark and tier decision](../design/20-custom-shaders.md#g6-benchmark-and-tier-decision) · [Low-tier preflight](../../bench/results/050-g6-low-preflight.md)

**Full quality run.** On Apple M5, Chrome 158.0.8127.36 rendered all 51 cases at 1280×960. The 12 calibration cases set limits of 6.19 mean and 18.48 worst tile. The suite marked 47 cases as agreeing, including seven with warnings. There were no missing or rejected cases.

| Remaining case | Result |
| --- | --- |
| `PotOfCoalsAnimationPointer` | Differs in one undisputed tile on the copper-pot highlight. The asset uses the clear-coat layer listed as unsupported in V3. Its animated heat dome agrees within the disputed-tile rule. |
| `DispersionTest` | The two references use different IOR spreads. Zorza agrees with three.js at 3.59 mean and 12.23 worst tile. [Dispersion verification](../design/20-custom-shaders.md#piece-g5-verification) |
| `EnvironmentSpecular` and `EnvironmentOrientation` | The references differ by means of 8.22 and 7.90. All six images match the earlier C7 results pixel for pixel. [Environment verification](../design/23-environments.md#verification-and-open-items) |

The [recorded measurements](../../bench/results/g6-khronos-full-quality.json) include per-case distances and warnings. The command below also writes a Markdown report and local screenshots. The browser build hash was `6ba788e870dadf47`. The quality source hash including the packer was `0793338108a37bbe`. Reproduce the report with `node tools/bench.ts --suite quality --res 1280x960 --out g6-khronos-full`.

**Quality gate.** Each Khronos case in the quality registry either agrees or is listed in V3 as unsupported, with the reason.

## D. Native WebGPU 2D and rigid-body physics

The `zorzajs/2d` entry covers an orthographic camera, atlas sprites, lines and texture uploads during play. An external integration compares the packaged module with a Canvas2D presenter on the same simulated state. The standalone `zorzajs/physics2d` entry supplies XY rigid bodies, contacts, sensors, queries, circle CCD and deterministic replay. Both entries and their reproducible fixtures land before R1. The [2D plan](plan-2d.md) defines the API and release checks.

## Unfinished designs

Every design in [docs/design](../design/README.md) has parts that are not built. Items marked "after the gate" are scheduled after the full benchmark run.

| Design | Built | Not built | Where it goes (proposal, Q16) |
| --- | --- | --- | --- |
| [20: custom shaders and glass](../design/20-custom-shaders.md) | Feature word, split pass, glass routing, material animation | Glass shading (C6) and the later glass steps; the five rungs of the shader ladder (`hook`, `material`, `pass`, `compute`, `raw`) | Glass in 0.5.0 (track G, scene `S13`); the ladder after the gate |
| [23: environments](../design/23-environments.md) | A1 hemisphere and ambient cube, A2 HDR decode, A3 static environments, A4 lighting quality cases and frame variant, A5 BRDF for custom environments | A6 dynamic environments | S15 before R1. Q21 covers the studio BRDF. A6 follows the gate |
| [21: liquids](../design/21-liquids.md) | – | B1 buoyancy (C5), then the other ten pieces: water surface, ripples, particle fluids, their renderer, baked meshes | B1 in 0.5.0; the rest after the gate |
| [17: atmosphere](../design/17-atmosphere.md) | Exp² distance fog in HDR and sRGB | Analytic sky, height fog, moving sun | The sky before R1 only if `S14 aurora` is to be gated (Q20); otherwise after the gate |
| [22: scene editing](../design/22-scene-editing.md) | – | All five pieces (`E0`–`E4`) | After the gate |
| [18: particles](../design/18-particles.md) | GPU billboard particles | Volume emitters, mesh particles, ribbons, compute simulation | After the gate |
| [19: vertex deformation](../design/19-vertex-deformation.md) | – | Becomes the `vertex` hook of design 20 | With the ladder |
| [16: text and UI](../design/16-text-and-ui.md) | HTML anchors | Engine-drawn text and a UI tree | After the gate |
| WebGL 2 tier and transparent canvas (`ARCHITECTURE.md` §1) | – | [Proposed for 0.6.0](plan-0.6.0.md) | Not in 0.5.0 |

The owner can pull any "after the gate" row into 0.5.0. A pulled piece lands before R1 and brings a bench scene with it, or it waits.

## Performance: tracks B, S, R, O and F

### B: bench fixes and measurement tools (before any baseline)

| Step | Scope |
| --- | --- |
| `B1` | Linux clean-launch probes (100 ms GPU clock logging, dirty if SM clock `< 90%` working clock; `/proc/pressure/cpu`; concurrent `gamescope`; `--launch-when`; `--cpus`), plus a sustained 0.5 s GPU warm-up and `≥ 2 ms` reference burst to fix the 0.019 ms ref bug that dirtied 28/32 baseline launches |
| `B2` | GPU busy time (union of pass intervals), per-pass attachment records, wrapped `getCurrentTexture`/`queue.submit` timing |
| `B3` | Gate evaluator in report (`zorza-aa1`/`zorza-aa2`, fixed margins, paired sign test, floors, `test/bench/gate.test.ts`) |
| `B4` | `bench/harness/census.ts` (WebGPU buffer/texture census, passes, draws/bundles, upload bytes) |
| `B5` | Render look parity check (frames 60/180/420, black `clearColor`) |
| `B6` | Competitor adapter audit (three `BatchedMesh`, Babylon `:snapshot=fast` always on, PlayCanvas light/specular parity to fix its 4/5 parity failures) plus one-time vendor version pin |
| `B7` | Bundle sizes (gzip + brotli), 9-rep cold `load`, and `load:ktx2` variant |
| `B8` | `--zorza-tree name=path` for interleaved A/B optimization runs |
| `B9` | Route `skinned200` through `src/anim` (keeping old FK as `skinned200:fk=1`) |

B1 is implemented. Chrome 158 on macOS verified the launch condition and calibration. The before/after calibration spent 519 ms and 505 ms respectively on the GPU, with every sampled burst above 2 ms. The Linux probe tests cover missing data, CPU pressure, concurrent Gamescope and the 90% clock threshold.

B2 records GPU busy time, representative per-pass attachments, and the two synchronous WebGPU API costs. On Chrome 158 and macOS, the six-row smoke run captured 749 of 750 GPU frames across the five WebGPU rows and logged one unavailable frame. The 1,100-frame Zorza run across multiple query pages captured all 1,100 frames. These runs verified the instrumentation. R1 supplies comparable timings.

B3 evaluates paired performance in the render report and writes the A/A margins for later runs. Tests cover the fixed sign rule, floor ties, the Linux and macOS profiles, and a single eligible rerun. Synthetic reports have exercised a validated margin, a win, and a failing tie. [Using the performance gate](../../bench/render.md#performance-gate)

B4 writes a separate WebGPU census for the sampled frame. Chrome 158 verified frame 180 in the four WebGPU engines and the `null` control, including Zorza's render bundles and per-frame upload counts. The WebGL launch recorded no WebGPU census. These runs verified the counters. R1 supplies comparable measurements. [WebGPU resource census](../../bench/render.md#webgpu-resource-census)

B5 captures the same frames in Zorza, three.js, and Babylon.js against black. All 16 comparisons passed at 1080p in Chrome 158, including frames 60, 180 and 420 of each of the five frame scenes and the first frame of cold load. The shadow and post-effect checks follow their S1 and S6 scenes. [Look parity command](../../bench/render.md#look-parity)

B6 verified six 1080p BatchedMesh frames with merged and unmerged statics. Babylon FAST now records the meshes needed for later camera poses. PlayCanvas originally differed in four of five frame scenes. The shared punctual light equations and GGX gave 16 agreeing WebGPU frames, including cold load, and six agreeing WebGL frames. The pinned versions were three.js 0.187.0, Babylon.js 9.38.0 and PlayCanvas 2.24.3. Qualification of BatchedMesh as a faster path awaits clean timings. [Adapter settings](../../bench/render.md#how-each-adapter-is-set-up)

B7 records minified, gzip and Brotli sizes for the render adapters. The bundle-only run measured two Zorza checkouts and passed all three A/A columns. Chrome 158 completed nine cold launches on Zorza and all 14 format checks at 1080p across the WebGPU and WebGL rows. The KTX2 GLB preserves the 40 geometry accessors and reduces the GLB from 53.23 to 50.39 MiB. Both references agreed in the KTX2 look-parity check. The smoke timings were dirty. [Cold-load and bundle commands](../../bench/render.md#gpu-heap-and-load-measurements)

B8 serves each named checkout's engine modules alongside the shared benchmark harness. Chrome verified two distinct trees, alternating render rows, and cold loads through each tree's own packs. The local run verified build selection and execution. Clean A/B measurements remain part of the optimization and glass gates. [Interleaving checkouts](../../bench/render.md#comparing-zorzajs-checkouts)

B9 gives both skinning paths the same 200-character pose stream. The default feeds local rotations into the animation world. `skinned200:fk=1` runs the original palette writer. The two paths produced identical 1080p captures at frames 60, 180 and 420 and both passed comparison with three.js and Babylon.js. [Render scenes](../../bench/render.md#scenes)

The numbers that rank the optimizations below come from a run in which the old reference workload marked 28 of 32 launches dirty. They order the investigation. R1 supplies the clean baseline.

### S: new benchmark scenes (S1–S15)

Each render comparison uses hardware Chrome on the release Mac. The 1080p look check captures frames 60, 180 and 420 against Three.js WebGPU and Babylon.js WebGPU. The full benchmark uses the qualified scenes in the R1 manifest. [Scene specifications](plan-0.5.0-baseline.md#new-scenes-s1s15)

| Scenes | Result on the release Mac |
| --- | --- |
| S1 shadows | The directional-bias repeat passes all nine effects-off controls and reaches at least 98.70% reference mask agreement. The references still exceed the 6.17 RGB mean limit outside shadow-edge tiles. [Shadow captures and surface probes](../../bench/results/050-shadow-look-parity.md#directional-bias-per-cascade) |
| S2 animation blend and S15 ambient | All 72 candidate-frame comparisons pass across three ambient variants and the 300-character, 60-joint animation scene. The terrain study also records linear and display RGB under both fog modes. [Ambient and animation](../../bench/results/050-s15-s2-look-parity.md) · [Terrain RGB](../../bench/results/050-terrain-rgb.md) |
| S3 materials, S4 blend and S8 churn | All 54 comparisons pass. The work includes 256 material changes per frame, 5,000 translucent panes and 2,000 replacements per frame in a population of 50,000 live instances. [Captures and replay](../../bench/results/050-macos-render-parity.md#materials-and-instance-replacement) |
| S5 particles | All 36 comparisons pass with rendered opaque depth, including the shifted panel and depth-off controls. All eight configurations reproduce frame 60 in both layouts and soft modes. `particles100k` runs the separate four-emitter workload. [Particle comparisons](../../bench/results/050-s5-rendered-depth.md) |
| S6 post processing | `post:optics=shared` passes all six 1080p WebGPU comparisons on `38c0ee0` across 48 captures. Native `post` passes all six effects-off checks. Native bloom and depth-of-field references still exceed the effect-on tolerances. [Integrated results](../../bench/render.md#post-benchmark-s6) · [Native reference profiles](../../bench/results/050-s6-native-optics.md) |
| S7 fog, S11 physics-render and S12 anchors | All 45 comparisons pass. The physics scene advances a common 1,000-box simulation. The anchors scene verifies text, visibility and screen positions for 500 HTML labels. [Rendering and label measurements](../../bench/results/050-macos-render-parity.md) |
| S9 low tier | All six low-tier launches rendered the 10,000-object scene at 1280×720 with zero GPU errors or device losses. Other processes used 0.90–2.75 CPU cores, so every timing is marked dirty. The sampled frame recorded 479 draws and 37.7 MiB of live GPU resources. [720p report](../../bench/results/release-050-s9-low.md) · Frame 180 is in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/raw/release-050-s9-low/`. |
| S10 streaming | All 18 streaming comparisons and six cold-load controls pass. The camera flies across 16 file-backed sections. [Streaming results](../../bench/results/050-stream-look-parity.md) |
| S13 glass | The opaque control passes. The references disagree on rough spheres in the full glass scene. Tier cost requires clean paired timings. [Glass measurements and tier policy](../design/20-custom-shaders.md#g6-benchmark-and-tier-decision) |
| S14 aurora | This scene depends on the analytic sky described in Q20. |

### R: clean baselines

- `R1` calibrates and validates the A/A noise margins on the release Mac at both gated resolutions (5 reps, `--strict`).
- `R2` measures the render competitors on the same Mac at `2560×1664` and `1920×1080` (5 reps, `--strict`), including WebGL. The physics results come from the separate [physics suite](../../bench/physics/README.md).

R1, R2 and F2 use the same [render scene manifest and capture commands](../../bench/render.md#collecting-the-macos-release-data).

The deterministic bundle columns were measured on `38c0ee0`. Both A/A controls matched Zorza byte for byte in all three formats. Across seven competitor configurations, Zorza had the smaller build in all 21 comparisons. Browser timings require their own calibration. [Bundle A/A](../../bench/results/release-050-r1-bundle.md) · [Raw sizes and comparisons](../../bench/results/release-050-r2-bundle.md)

### O: optimizations

Each measured loss gets its own piece, verified via B8 5-rep interleaved A/B runs. Each entry below is the baseline's hypothesis and the measurement that confirms or drops it. A piece starts with that measurement, and a hypothesis that fails it is dropped without a change to the engine.

| Step | Target | Hypothesis | Confirmed by |
| --- | --- | --- | --- |
| `O1` | Fixed frame cost | The HDR target, its resolve and the output pass cost a fixed amount per frame, which competitors avoid by tone mapping straight to the swapchain. A direct-to-canvas path only per Q2 | B2 per-pass intervals on the `null` scene; the B4 census of every target with its format and size (the `74.6 MB` at 1080p) |
| `O2` | Opaque draw order | Opaque static chunks and skinned meshes are not drawn near to far, so near surfaces do not hide far ones early | A/B with near-to-far order forced behind a bench flag; an overdraw picture of frame 180 |
| `O3` | Fragment and interpolant cost | The fragment stage does more per pixel than the competitors' for the same picture | A/B variants that compile out one term at a time on `static10k`, `skinned200` and `lights500` |
| `O4` | Skinned vertex path | Joint fetch and decode in the vertex stage cost more than the competitors' path | `skinned200` against the same meshes drawn rigid, after B9 |
| `O5` | Cluster grid fit and CPU build | The `16×9×24` log-Z grid walks 28.9 lights per fragment where 7.3 are in range (a PlayCanvas-style grid walks 16.8) | The froxel audit on frame 180, printed as an audit column |
| `O6` | Transform upload path | `writeBuffer` cost per megabyte rose with Chrome 158; `instances100k` uploads 3.2 MB of transforms per frame | B2's wrapped upload timing; mapped staging against `writeBuffer`; upload bytes from B4 |
| `O7` | Dynamic instance culling | `cull` takes about 1 ms at 100k instances | CPU profile of `instances100k` |
| `O8` | Static culling granularity | 16 m chunks submit 6–18% more triangles than the competitors draw | Triangle counts per engine from B4 at several chunk sizes |
| `O9` | Physics step (SoA solver, small-world overhead, rays) | `solver.ts#solve` is 35–40% of the step; small worlds pay a fixed overhead; ray traversal is slow | See [O9 in detail](#o9-in-detail-physics) |
| `O10+` | Any remaining losses | Surfaced by R1 or R2, including the new scenes | – |

Rules for every O piece:

- The picture does not change: the look parity gate holds before and after.
- No pipeline is compiled after `createScene`, and steady-state allocation stays at zero.
- A win in one column is not paid for in another gated column of the same scene. Sorting draws to save GPU time (O2) must not cost that time back on the CPU.
- A piece that does not reach its win is reverted and recorded with its numbers, so the next attempt starts from them.

### O9 in detail: physics

The full comparison targets a win in every physics cell. Where ordinary tuning falls short, O9 considers published work, other engines and alternative designs.

Where it stands (Node, 3 reps, default settings): `pile1000` takes 2.23 ms a step against 0.43 for Rapier SIMD, `rest2000` 0.60 against 0.11 for Havok, and `chain20` 0.18 against 0.046. Zorza holds overlap to 0.024 mm where the others, at their defaults, allow 7.4–40 mm, so these numbers compare different amounts of work.

| Step | What | Output |
| --- | --- | --- |
| `O9.1` | Fix the box–cylinder contact (C4), which corrupts the `pour` scene, and settle pile sleep (piece P3 of 0.4.0 has three recorded attempts) | Pile scenes whose numbers mean something, and a decision on the sleep criterion |
| `O9.2` | Step times at matched accuracy, in both directions: the competitors tightened until they pass Zorza's stacks, and Zorza loosened until it overlaps as much as they do at their defaults | How much of the gap is the price of precision and how much is the implementation. This is the table Q1 asks for |
| `O9.3` | A reading pass over published work and other engines | A ranked list of candidates, each scored as below |
| `O9.4` | The top candidates as Node prototypes on the gate scenes (`pile1000`, `rest2000`, `chain20`, `cylinders200`, `rays1000`, `pour`, `bin`) | A number per candidate; each is kept or dropped, with the record |
| `O9.5` | Build the winners | The physics gate passes; determinism hashes are recorded again where the algorithm changed |

O9.3 is recorded in [the physics reading pass](physics-reading-pass.md). [O9.2's Apple M5 development run](../../bench/results/050-o92-physics.md) compared Zorza and qualified Jolt in Node and Chrome. The six scenes that met the common accuracy limits favoured Zorza on mean step time. In the [corrected `bin` follow-up](../../bench/results/050-physics-release.md), Zorza retained all 1,000 boxes and won all nine pairs in each runtime at the common accuracy limits. The release-wide timing series remains separate.

Each candidate in O9.3 is scored on expected gain, on cost, and on which rule of the engine it touches:

| Rule | A candidate that touches it |
| --- | --- |
| Bit-identical results in Node and Chrome | Goes to the owner with numbers |
| Only `+ − × ÷`, `sqrt` and the module's own `sin` and `cos` | Goes to the owner with numbers |
| Zero steady-state allocations | Is dropped |
| No `eval` and no code generated at run time (strict CSP) | Is dropped; kernels specialised at build time are fine |
| No WebAssembly, no Workers, no `SharedArrayBuffer` (Q7) | Goes to the owner with numbers |
| The base path runs without compute shaders | Goes to the owner with numbers, as an opt-in mode |

#### What the reading pass found

The reading pass read the sources below, each marked there as read in full, read in part, or only found. Its expected gains are guesses until O9.2 and the prototypes measure them.

- **SIMD is not the main gap.** On `pile1000`, Rapier SIMD is 1.5× faster than scalar Rapier per active step, and scalar Rapier is still 6.6× faster than Zorza (1.22 ms against 8.05 ms, active medians). WebAssembly SIMD alone would not close a 5.2× gap.
- **Zorza does more solver work per contact.** In `bin` it makes at least 20.7 solver visits per manifold per step, each with 4 sweeps over the block, and it runs the narrow phase twice per step. Box2D 3.2 runs one narrow phase and, at 4 substeps, 8 one-sweep visits. Whether that extra work is the price of the 0.024 mm overlap, a cost of the implementation, or both is what O9.2 has to say.
- **The 0.3.0 report already holds one tightened data point.** At the strongest Rapier setting it tried (16 iterations, allowed penetration 0.05 mm), the active step on `pile1000` is 6.53 ms for scalar Rapier and 3.64 ms for Rapier SIMD, against Zorza's 8.05 ms, and neither Rapier build falls asleep there.
- **Which competitors pass the correctness bar is not settled.** In the same report no Rapier setting that was tried lets both stacks stand without the disc tunnelling, Havok offers nothing to tune, and only a tuned Jolt passes. The physics gate compares only configurations that pass, so this decides who is in the comparison at all. O9.2 has to try more settings before anyone concludes from it, and it makes Q1 the decision that matters most for physics.
- **The competitor already has the newer techniques.** The Rapier in the benchmark (`0.21.0`) contains persistent islands, manifold reduction and contact recycling.
- **Two starting points of this plan were wrong.** Zorza already reduces a manifold to four points, so that is not a candidate. Augmented Vertex Block Descent has figures only for the GPU at 10⁵–10⁶ bodies, which says nothing about gate scenes of 21–2,000 bodies on the CPU.

Candidates that touch no rule, best expected gain per effort first:

| # | Candidate | Scenes | Why it ranks here |
| ---: | --- | --- | --- |
| `K1` | Contact recycling: keep a pair's manifold while its relative pose has hardly moved, and skip the narrow phase (with `K7`, one narrow phase per step, as its configuration-only first test) | `rest2000`, `pour`, `pile1000`, `bin` | Box2D, Rapier and Jolt all ship it on by default, and Box2D 3.2 credits it with about 40% of a threefold gain. The risk is the tolerance: Box3D and Rapier recycle within 5 cm and Jolt within 1 mm, against Zorza's 0.024 mm overlap target |
| `K17` | Fixed work per collision substep and per step | `chain20`, `rest2000`, small worlds | By a two-point fit, `chain20`'s fixed part (about 0.05 ms) is already above Havok's whole step (0.028 ms) |
| `K9` | Find what keeps `cylinders200` awake | `cylinders200` | The cell is 5% from a win; the discs are at rest after 1.07 s and asleep only after 1.73 s |
| `K4` | Joint frames and masses computed once per stage, not once per pass | `chain20` | Small, and bit-identical |
| `K6` | The support pass only where a stack exists | `rest2000` | About 15% of that scene's profile, in a scene with no stacks |
| `K2` | Fewer visits and sweeps per step (accuracy traded) | All | The one measured variant gained 9.5% on `pile1000` and lost `cylinders200`; the other knobs belong in O9.2's sweep |

The reading pass ranks seven more places below these, down to a CPU port of Augmented Vertex Block Descent. Candidates that touch a rule: WebAssembly SIMD or Workers (an expected 1.5–2× on the solver), a GPU mode, and warming the solver up at load time, which changes what the gate measures (Q22).

Its plainest statement: no candidate it read makes `pile1000`'s 5.2× look likely in scalar JavaScript without trading accuracy. So O9.2 is the step that decides the terms, and it can run now on the scenes the contact bug does not touch; `pour` waits for C4. If Zorza loosened to the competitors' overlap is still more than about twice scalar Rapier, the gap is implementation. If it is close, the gap is the price of precision.

Sources read include Erin Catto's [Solver2D comparison](https://box2d.org/posts/2024/02/solver2d/), [contact recycling](https://box2d.org/posts/2026/10/contact-recycling/) and [Box2D 3.2](https://box2d.org/posts/2026/10/box2d-3.2/) posts, [Rapier pull 895](https://github.com/dimforge/rapier/pull/895), the [Jolt documentation](https://jrouwe.github.io/JoltPhysics) and [Augmented Vertex Block Descent](https://graphics.cs.utah.edu/research/projects/avbd/). The full list, with what was and was not read, is in the reading pass.

### F: release run and publication

- `F2` runs the 9-rep `--strict` release suite on the same Mac as R1 and R2.
- `F3` archives the full comparison and updates `bench/README.md`, `README.md` and the baseline tables when the results are ready.
- `F4` writes the migration notes, with one entry per break made by track A, then follows the publication checks below.

## Release gate

**December 3, 2026 decision.** Use a publication window of at most one hour for 0.5.0. Full R1/R2/F2, G6 timings and optimizations that depend on those measurements move to follow-up work. Keep the full benchmark manifest, tools, screenshots and recorded results. Retain the noise and cleanliness labels on diagnostic timings and keep release claims specific to verified workloads and metrics.

### Publication checks for 0.5.0

1. On the release revision, pass `npm test`, `node tools/typecheck.ts` with the release compiler, and `node tools/build.ts`.
2. Publish the release candidate to npm `next`. In a clean project install `zorzajs@next`, verify the resolved RC version, and check a plain Node import, a Vite production build, strict TypeScript and the installed pack CLI.
3. Smoke-test representative scenes in Chrome using the installed RC. Exercise paths such as the README moving mesh, a packed 3D scene and native 2D. Check that they render and respond as expected without console or WebGPU errors.
4. Once the candidate checks pass, publish the stable 0.5.0 package to npm `latest`. Verify that the dist-tag and a fresh `npm install zorzajs` both resolve to 0.5.0, then run the README example from that installation. Update the default-branch docs after confirming the published package.

These checks determine publication. The sections below retain the criteria for evaluating the full comparison and its supporting evidence.

### Published 0.5.0

GitHub and npm published `v0.5.0` from `d720f1b` on December 3, 2026. A fresh `npm install zorzajs` resolved to 0.5.0. The stable tarball matched the artifact tested by GitHub Actions byte for byte (SHA-256 `27b60abab89483dcc71418055aa5db87828fa05770a70ecd308bf7f3c5e512e0`). [GitHub release](https://github.com/Arkazzae/zorza.js/releases/tag/v0.5.0) · [npm publication workflow](https://github.com/Arkazzae/zorza.js/actions/runs/47198657990)

On the release Mac, all 1,193 tests passed with the real Fox pack enabled. Both npm versions (`0.5.0-rc.0` and `0.5.0`) passed all 19 package checks, including the CLI on Node 24.0.0. Chrome 158 on Apple Metal rendered the rotating README cube, changed a sprite from red to green and loaded a triangle packed by the installed CLI. Each scene finished without console or WebGPU errors. The deployed viewer also rendered on hardware WebGPU with 16 draw calls and zero GPU errors at frame 31. [Live viewer](https://arkazzae.github.io/zorza.js/examples/viewer/) · [Pages deployment](https://github.com/Arkazzae/zorza.js/actions/runs/47199866887)

The first push of the release to `main` checked all 117 commit messages since 0.4.0. One historical subject (`b3d5e51`) exceeded the 72-character limit by one character. The code, type and package checks passed on the same release commit on `dev`. [Initial main check](https://github.com/Arkazzae/zorza.js/actions/runs/47199875935) · [Release commit checks](https://github.com/Arkazzae/zorza.js/actions/runs/47198635818)

### Performance gate

#### Gated columns (10)

| # | Column | Definition |
| ---: | --- | --- |
| 1 | Engine CPU | Capped mean (`sync + render`), with uncapped CPU minus `getCurrentTexture`/`queue.submit` beside it |
| 2 | GPU busy | Union of GPU pass intervals (uncapped median; gated on macOS laptop only when GPU-bound within 15%) |
| 3 | Uncapped frame time | `ms/frame` from `requestAnimationFrame` timestamps |
| 4 | Hitches | Capped p99 engine CPU |
| 5 | Allocation | `B/frame` plus GC count and time over 900 frames |
| 6 | Retained heap | Net heap plus ArrayBuffer growth over 900 frames (must also pass §11 bound) |
| 7 | JS heap after build | Post-GC heap after scene construction |
| 8 | Cold load | Navigation start to first finished GPU frame (`load` and `load:ktx2`, ≥ 9 cold launches each) |
| 9 | GPU memory | WebGPU census of alive buffers and textures (excluding swapchain) |
| 10 | Bundle size | esbuild minified ESM (`es2022`), `gzip -9` and `brotli 11` |

Draws, triangles, upload bytes, and pass counts print alongside as non-gated audit columns.

#### Hardware and resolutions

The release host is the Apple M5 Mac running Chrome 158 headless on Metal. It gates the WebGPU columns at `2560×1664` and `1920×1080`, plus CPU, uncapped frame time and cold load for WebGL. Reports identify the tested host and browser.

#### Statistical win rule

Each repetition computes the paired ratio `r_i = competitor_i / zorza_i`. The noise margin `m = max(5%, p90(|r - 1|) of R1's zorza-aa1 row per column & scene)` gets fixed once after R1 and validated on `zorza-aa2` (requiring at least 95% ties).

In a 9-rep release run, a win requires `median(r) >= 1 + m` and at least `8/9` reps with `r_i > 1` (`p ≈ 0.02`). In a 5-rep dev A/B run, a win requires `median(r) >= 1 + m` and `5/5` reps with `r_i > 1` (`p ≈ 0.03`).

Each bundle column compares one exact pair of byte counts at a fixed 5% margin. Both A/A controls must produce identical sizes.

A cell passes the gate if it wins or ties **at floor** (both uncapped `≤ 1.25 × null`, p99 at vsync with 0 dropped frames, and allocations/GCs within the `null` spread). Non-floor ties fail the gate just like losses. Each failing cell gets at most one fixed 9-rep re-run, replacing the original only when a dirty cause or A/A failure is confirmed.

The full comparison targets a win in every physics cell (see [Decided](#decided)). Q12 covers how to report cells that miss their target.

### Visual parity gate

Frames `60`, `180`, and `420` at 1080p (and the first frame for `load`), with Zorza's `clearColor` set to black, are judged with the quality suite's `comparePictures` and `judge()` at tolerance `6.17 / 18.46` (`three` and `babylon` must agree first).

For scenes with post or shadow effects enabled, the effect-off version must first pass full tolerance, after which the effect-on version uses targeted checks: shadows must reach at least `98%` shadow-mask agreement (`< 0.5` unshadowed luma) plus full tolerance outside mask-edge tiles; bloom must match added luma within 5% overall and 10% across 4 rings around 8 emissive probes; and depth of field must pass full tolerance in focus and match 10–90% step-edge blur width within 1 px.

Run the [terrain comparison](../../bench/quality/README.md#terrain-comparison-for-050) alongside A4's ambient cases. It records linear and display RGB at two distances, compares partial fog in both spaces, and checks the full-fog endpoint.

### Physics gate

3D physics configurations that pass the `CANDIDATES` stacks and `disc-ccd` are compared on mean step time in Node and Chrome, with the default-settings table published alongside. The new XY solver must pass its stack, platform, sensor and thin-wall fixtures and match the Node and Chrome replay digest, including continuation from snapshots. [2D physics fixtures](plan-2d.md#initial-physics-fixtures)

### First-use gate

Every line is a check that a machine runs, not a judgment.

| # | Check | Where it runs |
| ---: | --- | --- |
| 1 | The README example type-checks against the built package (V1) | `tools/check-package.ts` |
| 2 | The CLI, run from the installed tarball, packs a sample `.glb`, and the reader from the same tarball opens the result (T1) | `tools/check-package.ts` |
| 3 | The package type-checks under every TypeScript version the docs name, `@webgpu/types` included where the docs say so (T4) | `tools/check-package.ts` |
| 4 | No name is exported by two entries with different meanings (A3) | `npm test` |
| 5 | `zorzajs` version numbers in `README.md` and `docs/start/` name released versions only (V2) | `npm test` |
| 6 | The glTF support table matches the packer's accept and reject lists (V3) | `npm test` |
| 7 | All of the above, the tests, the type check and the build run on every push to `dev` (T5) | `contributions.yml` |

### Quality gate

Each Khronos case in the quality registry agrees with the references or is listed in the glTF support table as unsupported, with the reason (track G).

## Order of work

The order follows from four constraints.

1. **Track A lands before B6, the S scenes and R1.** A1, A2 and A5 rewrite the examples, the tests and the bench adapters. Bench scenes written before them would be written twice, and R1 fixes the noise margins for everything after it, so the code it measures should already have its final API.
2. **Track C lands before track A** (precondition 2). Glass shading and A1 both edit `src/render/content-types.ts`, and water adds names to `zorzajs/physics`, the entry A2 renames.
3. **Nothing else runs during R1, R2 or F2.** They need a quiet machine. Documentation and tool pieces fill the time between them, not the time during them.
4. **Only O pieces and fixes change the engine between R1 and F2 in the full comparison.** A feature that changes a frame path would move the baseline under the optimizations.

| Phase | Work | Ends when |
| ---: | --- | --- |
| 0 | T5; C1–C3 | Checks run on `dev`; the stopped work is pushed; 0.4.0 has had its full check, and 0.4.1 is out if the check confirmed a defect |
| 1 | C4 and C5 (physics); C6, then C7 (render); T1, T4, T6, T7; V2, V3; B1–B5, which touch only the bench harness; O9.2 and O9.3, which change no engine code | The stopped work is on `dev`; the bench tells a clean launch from a dirty one; the physics candidates are ranked |
| 2 | A3's test first (it lists the collisions), then A1 → A2 → A5, with A4's list going to the owner in parallel; V1 (needs A1); accepted A4 fixes; B6–B9; S scenes that are ready; environments A4 and the later glass steps; D renderer and benchmark | The first-use checks pass, the 0.5.0 API is final, and render and 2D verification results are recorded |
| 3 | F4 and the 0.5.0 publication checks | npm `latest` is verified and the default branch shows 0.5.0 |
| Follow-up | R1, R2, G6 timings, measurement-driven O work, then F2, F3 and V6 | Noise margins, qualified results and any remaining losses or uncertainties are documented |

T2, T3, V4 and V5 follow their own scopes in tracks T and V.

## Decisions and open questions

### Decided

| Decision | Effect |
| --- | --- |
| Breaking changes are free in 0.5.0 | No aliases, no deprecation period, no compatibility types; migration notes instead |
| The work stopped when 0.4.0 shipped moves into 0.5.0 | Track C, before track A and before R1 |
| The Mac is the release hardware for 0.5.0 (Q6, Q8) | R1, R2 and F2 use the local Mac. The Linux desktop run (F1) was removed from the release scope. |
| Physics performance target | The full comparison targets a win in every physics cell. Q7 still applies to proposals for WebAssembly, Workers or compute shaders |
| December 3, 2026 publication decision | Run the [short publication checks](#publication-checks-for-050) for 0.5.0. The full timing campaign and its dependent optimizations follow separately |

### Open, with a recommendation

Each recommendation is the default this plan follows until the owner says otherwise.

| # | Question | Recommendation |
| --- | --- | --- |
| Q1 | Gate physics on equal correctness or default settings? This is the decision that matters most for physics: in the 0.3.0 report no Rapier or Havok setting passes the correctness bar, so under equal correctness only a tuned Jolt is compared (see [O9 in detail](#o9-in-detail-physics)) | Equal correctness (publish defaults alongside), once O9.2 has tried more competitor settings |
| Q2 | Add direct-to-canvas SDR bypass when post-processing is off? | Measure O1 first; opt-in only if still needed after O2–O4 |
| Q3 | Do non-floor ties fail the gate? | Yes |
| Q4 | Include WebGL rows in the gate? | macOS laptop only (CPU, uncapped, load) |
| Q5 | Freeze competitor versions for 0.5.0? | Pin once at B6 |
| Q7 | Add Workers / `SharedArrayBuffer` / WASM SIMD in 0.5.0? | No |
| Q9 | Keep `babylon-webgpu:snapshot=fast` in the gate? | Yes |
| Q10 | Particles scene: shared closed-form shader or stock paths? | Shared closed-form gated; stock paths as info row |
| Q11 | Measure real phones in 0.5.0? | No; use 720p `low` tier (S9) |
| Q12 | How should the full comparison report a gated cell outside physics that misses its target? | Decide per cell, with its numbers |
| Q13 | The physics builders get new names (A2), which follows from the decision above. Do the new ones also take the same sizes as the geometry builders? | Yes (`boxShape(width, height, depth)`); the alternative keeps half extents under the new names, as Rapier and Jolt do |
| Q14 | What is the CLI called? | One bin `zorzajs` with subcommands, so `npx zorzajs pack` works without a local install |
| Q15 | Publish the examples to GitHub Pages? | Yes, on each release |
| Q16 | Which designed pieces that are not built join 0.5.0? | The stopped work (track C), glass, and environments A4; the rest as placed in [Unfinished designs](#unfinished-designs) |
| Q17 | Keep the glTF field names (`baseColorFactor`, `roughnessFactor`) or shorten them (`color`, `roughness`)? | Keep: one vocabulary for packs and for code |
| Q18 | Which defaults does a hand-written material get where glTF's default is awkward (glTF's `metallicFactor` default is 1)? | glTF's defaults except `metallicFactor` 0; settled in A1's design note |
| Q19 | Which TypeScript floor do the docs name? | The lowest version T4 finds passing with `@webgpu/types`, and 6.0 without it |
| Q20 | Are `S14 aurora` and `S15 ambient` gated in 0.5.0? | `S15` yes, with environments A2–A4; `S14` only if the analytic sky is pulled in |
| Q21 | Does the environment BRDF (A5 of design 23) also become the default for the studio? It currently applies to custom environments | The owner's call; measure the studio before R1 if changing it |
| Q22 | Does the physics gate count the first step in the mean? In `rest2000` one step of 81.5 ms is 0.136 ms of Zorza's 0.600 ms mean | O9.2 records step 1 separately for every engine; decide with those numbers |

## Risks

| Risk | What limits it |
| --- | --- |
| Track A collides with feature work that edits the same files | A pieces land in one short window, in order, each small; precondition 2 |
| A default changes how an existing scene looks | A1 and A5 must leave every viewer scene pixel-identical |
| An optimization breaks an invariant (allocation, late compiles) or the picture | The rules for every O piece; the look parity gate |
| The bench cannot tell a real difference from noise | B1, `--strict`, A/A margins from R1, 5-rep interleaved A/B |
| Chrome changes under the measurements, as buffer uploads did between 148 and 158 | One browser version from R1 to F2 |
| Pure TypeScript physics does not reach WebAssembly SIMD solvers at matched accuracy | O9: measure at matched accuracy first, then read, then prototype; an option that touches a rule of the engine goes to the owner with numbers |
| The stopped work is lost or goes stale | C1 first; C4–C7 land before track A |
| A doc states something no test checks and goes stale | The first-use gate: the README example, the versions and the glTF table are tested |

## Out of scope for 0.5.0

- Networking and saves.
- A WebGL 2 fallback.
- WebAssembly, Workers and `SharedArrayBuffer` (Q7).
- A visual editor, and loading arbitrary `.glb` files in the browser without packing.
- Real phones (Q11).
- The designs placed "after the gate" in [Unfinished designs](#unfinished-designs), unless the owner pulls one in.

## Done means

- The [publication checks](#publication-checks-for-050) pass, including the fresh `latest` install and README example.
- `npx zorzajs pack` (or the name Q14 settles) turns a `.glb` into a pack without a clone.
- No two package entries export one name with two meanings.
- The work stopped when 0.4.0 shipped has landed.
- The migration notes list every break, and the README and `docs/start/` describe exactly the version that installs.
