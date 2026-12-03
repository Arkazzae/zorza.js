# Native 2D plan for Zorza 0.5.0

Zorza 0.5.0 delivers a WebGPU 2D renderer for pixel-art sprites and live pixel surfaces, with Pyre as an integration pilot. The same release adds a standalone, deterministic rigid-body solver for the XY plane. A physics playground exercises both modules together.

| Target | Entry | What a game can do | Proof |
| --- | --- | --- | --- |
| 0.5.0 | `zorzajs/2d` | Draw and animate atlas sprites, upload a pixel surface, draw simple overlays, and map a pointer through an orthographic camera | Installed-package sprite example, a 2D benchmark, and a packaged Pyre comparison |
| 0.5.0 | `zorzajs/physics2d` | Simulate circles and convex bodies with solid contacts and sensors, query the world, and replay a fixed-step run | Headless tests and an interactive playground with a stack, moving platform, sensor and fast projectile |
| Follow-on 2D work | Existing 2D entries | Add chunked tilemaps, additional atlas filters and the collision features required by the next game | A game workload exercising each addition |

The 0.5.0 plan schedules the renderer and solver before R1. Pyre's gameplay comes from a cellular simulator with its own matter, air, gravity and light rules. The integration starts at its pixel buffer. [0.5.0 release plan](plan-0.5.0.md#d-native-webgpu-2d-and-rigid-body-physics) · [Pyre simulation](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/world.ts#L1786)

## 0.5.0 renderer

### Package boundary and frame

Add a public entry under `src/2d/` that uses `src/core/`, `src/gpu/` and its own WGSL. Reuse adapter discovery, resource accounting, error handling and handle generation where their contracts fit. Give the 2D factory its own canvas configuration and graphics pipelines. An engine owns its canvas and GPU device. A scene owns sprite and line records, and refers to textures owned by its engine. Keep the two package entries independently tree-shakeable and apply the existing zero-dependency and compute-free base-path rules. Extend the architecture checker and the package-entry tests at the same time as the new entry. [Architecture](../../ARCHITECTURE.md#1-ground-rules) · [Module rules](../../tools/check-architecture.ts) · [GPU lifecycle](../../src/gpu/gpu.ts) · [Packaging](../../tools/build-package.ts)

The host drives `render(scene, camera)` from its existing loop or calls it after an edit. On a render call, update the camera, gather visible instances in painter order, upload the required records, encode one color pass and submit. Allocate typed instance data and sort scratch at scene creation. Cache pipeline objects before the first frame and reuse texture views, samplers and bind groups for application textures. Keep real GPU resource errors visible in the existing error channel. A view of the current swapchain texture follows the current frame's lifetime. [WebGPU canvas configuration](https://www.w3.org/TR/webgpu/#canvas-configuration)

### Rendering contract

- **Coordinates.** World units increase rightward and downward. One unit can represent one source pixel. Camera position is the world point at the viewport center. Zoom is CSS pixels per world unit. The forward transform is `css = (world - cameraCenter) * zoom + cssSize / 2` on each axis. `resize(cssWidth, cssHeight, dpr)` controls the backing size. Map browser client coordinates to the canvas's logical CSS size through its displayed rectangle before calling `screenToWorld`. For anchored zoom, read the world point before changing scale and solve for the camera center that keeps that point under the cursor. Apply integer pixel snapping as an explicit option for an axis-aligned pixel-art view. Test fractional DPR, zero-sized and resized viewports, and zoom around an off-center cursor.
- **Sprites.** Give each sprite a texture region in source pixels, a position, size, angle, pivot, tint and integer layer. Resolve omitted pivot to the top-left corner and positive angles clockwise. Draw ascending layers, then insertion order within a layer. Batch consecutive draws with the same texture and pipeline. An A–B–A texture sequence of overlapping translucent sprites must still draw as A–B–A. Frame selection changes the atlas rectangle and can use the clock already in the game.
- **Color and overlays.** Start with nearest sampling for RGBA8 sRGB textures with straight source alpha. Sample into linear space, premultiply in the shader and blend in linear space using an sRGB-compatible swapchain view. Configure opaque presentation, and verify opaque swatches and known alpha blends with readback or screenshot fixtures. Draw solid lines as quads with world positions and width in declared 2D units. Verify transforms and painter order for lines and sprites together. [WebGPU color conversions](https://www.w3.org/TR/webgpu/#color-space-conversions) · [WebGPU blending](https://www.w3.org/TR/webgpu/#blend-state)
- **Dynamic textures.** Create the GPU texture at a fixed size, at one mip level. `writeTexture` accepts a caller-owned `Uint8Array` or `Uint8ClampedArray` of tightly packed RGBA8. The engine submits the bytes with `GPUQueue.writeTexture` and the caller can reuse the array after the call. Validate length, dimensions and ownership. Cover nonzero typed-array offsets and a width whose row size is off a 256-byte boundary. Start with whole-texture writes. Add partial writes when a measured workload benefits from them. [WebGPU texture writes](https://www.w3.org/TR/webgpu/#dom-gpuqueue-writetexture)
- **Lifetime.** Make a repeat call to scene or engine destruction safe. Reject stale handles and scene/engine mismatch at the API boundary. Release dependent sprites before destroying their texture. Recreate textures when source dimensions change. Test failed initialization and GPU loss as explicit lifecycle paths. Report counts for draw calls, uploaded bytes, live resources, late compiles and GPU errors.

### Proposed API

An interactive game and Pyre should use the same entry points. Names here express the consumer contract for the first implementation. Verify it from the installed package before stabilizing the exports.

```ts
import { createEngine2D } from 'zorzajs/2d';

const engine = await createEngine2D(canvas);
const scene = engine.createScene({ spriteCapacity: 32, lineCapacity: 128 });
const camera = engine.createCamera({ x: width / 2, y: height / 2, zoom: 1 });
const surface = engine.createTexture({ width, height });
scene.addSprite({ texture: surface, x: 0, y: 0, width, height });
engine.resize(cssWidth, cssHeight, dpr);

function drawChangedSurface(rgba: Uint8Array | Uint8ClampedArray) {
  engine.writeTexture(surface, rgba);
  engine.render(scene, camera);
}
```

The second consumer is an original top-down example. It loads a static atlas from bytes, animates a moving character by changing its source region, follows it with the camera and draws a pointer marker in world space. Both examples use the public API. Give coordinate helpers caller-provided output storage for hot paths. Measure engine-owned JavaScript allocations and report WebGPU per-frame objects and calls separately. [Render measurements](../../bench/render.md#gpu-heap-and-load-measurements)

## Pyre integration

Pyre uses a 448 × 252 grid and a 40 Hz simulation at 1×. Its renderer colors pixels, composites decoration and applies bloom on the CPU. Flow, speed and gravity draw extra arrows after pixel upload. The browser loop already redraws only when dirty and samples the minimap at up to 10 Hz. A full board write is 451,584 bytes, or 441 KiB. Forty full writes per second move 17.23 MiB/s of source bytes. This is a workload size for the benchmark. [Pixel buffer and overlays](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/render.ts#L399) · [Simulation and draw loop](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/main.ts#L1985)

1. **Establish the Canvas2D reference.** Record the default chamber, a saved chamber with different dimensions, a scene with bloom and moving matter, and each of the seven inspection views. Capture CPU pixel output and composed screenshots at fixed input and ticks. Record pointer, pinch, line preview, minimap and capture behavior. Store benchmark fixtures that can be replayed identically.
2. **Extract presentation from pixel generation.** Make pixel generation fill the existing reusable RGBA buffer. Expose view arrows and the line preview as presentation inputs. First feed those inputs into Canvas2D and compare the seven views, screenshots and controls with the reference. Pyre keeps the same simulation revision, save schema, command stream and lockstep hash.
3. **Run WebGPU as an opt-in presenter.** The presenter draws a board-sized quad and uploads only on a changed pixel frame. A line preview update can render against the existing texture. Give the two canvas elements identical backing sizes and CSS placement for the first comparison. Retain the CSS viewport in Pyre and exercise Zorza's camera transforms in its sprite example. Use a stable board element for pointer capture and focus across presenter changes. If initialization fails or the device is lost, present the current buffer on Canvas2D, preserving the live chamber and active view. Cancel or supersede pending initialization when the chamber is replaced. [Pyre viewport and load handling](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/main.ts#L723) · [WebGPU canvas contexts](https://www.w3.org/TR/webgpu/#canvas-context)
4. **Route captures through an explicit source.** Compose a scratch Canvas2D image from the latest CPU pixels and the applicable overlays for existing PNG and clipboard export, library thumbnails, room previews and the minimap. Keep the existing size and cadence for each consumer. Verify every caller of `drawImage(canvas, …)`, `canvas.toDataURL()` and `canvas.getContext('2d')` that touches the main board. Include an idle or paused frame and the first frame after a scene switch. [PNG and clipboard](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/main.ts#L850) · [Room thumbnails](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/main.ts#L2399)
5. **Ship a self-contained activity build for the pilot.** Pyre currently type-strips and copies local modules, which leaves bare specifiers for the browser to resolve. Its pilot build should take a pinned Zorza tarball, stage the compiled 2D entry and its relative module graph inside the activity, and load through a local browser module. Validate both the final packaged activity and the tracked source/JavaScript conventions in Pyre, including SDK versions and the package's offline runtime. [Pyre build](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/tools/build.mjs#L16) · [Pyre source twin test](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/test/twins.test.ts#L19)

Verify pixel parity on the opaque board and check overlays separately for placement, endpoints, order and appearance. Replay identical commands against both presenters at matching ticks and require the same serialized state and hashes. In a shared-room smoke test, mix a Canvas2D guest and a WebGPU guest, then switch the WebGPU client back to Canvas2D after a simulated device failure. Verify brush targeting after zoom on mouse and touch, minimap panning, pause and single-step, palette and view switches, `.osyp` load, and PNG export in the packaged Stellarr host. [Lockstep contract](https://github.com/Arkazzae/StellarrActivities/blob/b29244d59844d964249884f127997f83444d95fb/pyre/src/lockstep.ts#L28)

## 0.5.0 implementation order and release checks

| Piece | Acceptance |
| --- | --- |
| Camera, texture and one quad | A 448 × 252 color pattern renders at 1:1 with the expected orientation and colors. Repeat at fractional DPR and an odd-width texture. The world/screen transform round-trips and the cursor stays over the same world point during anchored zoom. |
| Atlas, layers and lines | One atlas batch draws 1,000 visible sprites with one instanced draw. A multi-texture alpha fixture proves order. Tests cover clipping, pivots, stale handles and repeated resize/destroy. |
| Installed package and benchmark | Clean Node import is side-effect-free, strict TypeScript and the Vite consumer build pass, the 2D import graph excludes the 3D renderer, and the 3D consumer's bundle and viewer are checked against the pre-feature baseline. Add the example to the existing browser shot harness and record the 2D benchmark before R1. |
| Pyre pilot | The two presenters pass the parity and lifecycle checks in the activity build. A real WebGPU adapter passes the Stellarr host smoke test. Keep Canvas2D available to the activity and make any default change a decision based on the paired results. |

Build the render benchmark around three workload classes:

| Workload | Fixed input | Measure |
| --- | --- | --- |
| Pixel surface | Same captured Pyre frames, fixed resolution and update cadence, repeated at a larger surface size | Upload bytes, CPU present cost, GPU busy time when available, and capped p99 frame intervals |
| Sprite batches | 1,000 and 10,000 visible animated sprites on one atlas, plus a short overlapping multi-texture case | Draw calls, instance upload bytes, CPU batch/encode time, and allocation behavior |
| Embedded Pyre | Same scene, inputs, viewport and tick count with Canvas2D and WebGPU, including pause, zoom and a visible minimap | Simulation and pixel-generation time separately from presentation, frame intervals, cold load, and capture overhead |

Run the release checks on the local Apple M5 Mac with Chrome 158 and Metal. Pair A/B runs on the same host and browser with equal output. Establish the noise floor with A/A runs before comparing timings. Record adapter, browser, resolution, backing dimensions and artifact revision with results. For 3D, keep the current release gate and confirm the changes that reach shared GPU code against the existing viewer and performance harness. For 2D, require passing visual fixtures, package checks and the allocation test, with zero GPU errors and late compiles. Keep Pyre opt-in while results are within measurement noise. Consider making it the default after a measured improvement to presentation time, with frame intervals, cold load and captures inside the agreed budgets on pilot hardware. [GPU testing](gpu-testing.md) · [0.5.0 release gate](plan-0.5.0.md#release-gate)

Start the implementation with the camera, one RGBA texture and one quad, exercised on a synthetic 448 × 252 grid in `examples/2d/`. Run `npm test`, the architecture and type checks, and `node tools/build.ts` at each engine piece. Once the example exposes `__zorza`, use `node tools/shot.ts --page examples/2d/index.html` for screenshots and the sandbox smoke test. Keep the package validated by `tools/check-package.ts` as the tarball used for the Pyre pilot.

The development build now has `fixture=1`, `surface=1`, `sprites=1000` and `sprites=10000` modes in the shot harness. Chrome on Metal rendered 10,000 atlas sprites in one draw at DPR 1.25. Pyre's seven inspection views matched Canvas2D pixel for pixel in the browser fixture. The same fixture exercised the minimap, PNG capture, a different-sized save and device loss. The paired volcano-scene timings and local Stellarr voice test cover the packaged presenter. The WebGPU pilot stays opt-in. The [0.5.0 results](../../bench/results/050-native-2d.md) record both renderer and physics comparisons.

## 0.5.0 rigid-body physics

`zorzajs/physics2d` is a TypeScript module that runs in Node and browsers. It stores X/Y positions and velocities, one angle, one angular velocity and scalar inertia in typed arrays. It uses meters, seconds and radians, with +Y up and positive angles counterclockwise. The example binds a physics pose to the 2D scene with `spriteX = originX + x * unitsPerMeter`, `spriteY = originY - y * unitsPerMeter` and `spriteAngle = -angle`. The current 3D `planar` mode implements axis locks on its 3D bodies. [Existing planar body setup](../../src/physics/world.ts#L269)

### Public contract

- **World and bodies.** Expose `World2D` with a fixed tick, a bounded `step(dt)` accumulator, and an exact tick entry for replay. Start the fixtures at 1/60 s per tick. When a host frame exceeds the configured catch-up limit, report dropped time through the step counters. Support static, kinematic and dynamic bodies, plus forces, impulses, damping and optional rotation lock. Use generation-checked body and collider handles. Each collider owns a local transform, density, friction, restitution, filter and sensor flag. Test off-center collider mass and parallel-axis inertia.
- **Shapes and queries.** Circles specify radius, boxes specify full size, and convex polygons have finite vertices and canonical counterclockwise winding under a documented vertex limit. Reject invalid or degenerate input before inserting it. Expose ray, point and AABB queries with caller-owned hit storage. Define boundary hits and equal-distance tie-breaking. Use the same coordinates and filter rules for queries, contacts and debug geometry.
- **Events and replay.** Buffer begin/end events with a stable order and report them after stepping. Specify event behavior for a removed collider, a filter change, and a begin/end within one public `step(dt)` that runs multiple ticks. Serialize the state needed to resume, including accumulator state, handle generations, sleep state and warm-start cache. Define a versioned snapshot format, reject incompatible blobs before changing the world and compare post-restore event traces as well as hashes.

The headless example should be able to advance the same world one tick at a time and the game loop should read poses without allocating. This sketch uses the same full-size box convention as the current 3D shape factories.

```ts
import { World2D, boxShape2D } from 'zorzajs/physics2d';

const world = new World2D({ timestep: 1 / 60, gravity: [0, -9.81] });
const floor = world.createBody({ type: 'static', position: [0, -0.5] });
world.createCollider(floor, { shape: boxShape2D(8, 1) });
const crate = world.createBody({ position: [0, 3] });
world.createCollider(crate, { shape: boxShape2D(0.5, 0.5), density: 1 });
const pose = new Float64Array(3);

world.stepFixed();
world.writePose(crate, pose); // x, y, angle
```

### Implementation order

| Piece | Implementation | Acceptance |
| --- | --- | --- |
| World storage and math | Fixed-capacity typed arrays, XY transforms, angle integration, mass and inertia, collision filters and deterministic tick traversal. Share deterministic trig with 3D through a core utility if the 3D hash test shows identical results. | Free fall and torque agree with reference equations at the chosen step. Handle churn, invalid inputs and capacity errors are covered. Identical command logs reproduce positions, rotations and hashes in Node and Chrome. |
| Broad phase and contacts | Start with stable sweep-and-prune and two-axis AABB rejection. Measure adversarial X overlap as well as sparse motion. Narrow phase uses analytic circle contacts and SAT plus clipping for convex pairs. Persist up to two points with consistent signed normals, feature IDs and pair ordering. | Candidate pairs match brute force on seeded fixtures. Exercise grazing, containment, coincident circles, face/face contact, and continuity at vertex/edge transitions. Sensor overlap events and queries match the contact geometry. |
| Impulse solver and sleep | Solve normal and friction constraints using warm-started sequential impulses and bounded position correction. Apply restitution to impacts above a documented speed threshold. Add island sleep and wake on forces, contact or kinematic movement. Define limits and diagnostics for pairs, contacts and events so overflow has an explicit, testable outcome. | A stack and a slope stay within scene-level penetration and settling tolerances. Oblique impacts exercise bounce and spin. A kinematic platform wakes nearby bodies and carries a body through friction. Contacts retain stable order under repeated runs. |
| CCD and debug view | First gate a fast tagged circle against static boxes and convex polygons. Use swept broad-phase bounds, a time-of-impact query, deterministic ordering for simultaneous hits, and a bounded number of impacts per tick. Output debug geometry into reusable buffers. | A fast circle cannot tunnel through the documented minimum wall thickness within the supported speed range. The playground shows its contact, a stack, a moving platform and a sensor. Additional swept shape pairs get their own tests before widening the supported CCD contract. |
| Snapshot, package and performance | Version the binary state, validate before restore, and rebuild transient broad-phase structures in canonical order if they can be derived from the serialized state. Exercise replay and churn, build the Node consumer without `lib.dom`, and add the determinism rules for the new source path. | Compare per-tick hashes and event traces in Node and Chrome, including continuation from a snapshot. Check bounded memory across repeatable long runs. Install the tarball in a fresh project and run the playground and Node example from that package. |

### Initial physics fixtures

Freeze scene sizes, solver settings and tolerances after validating the reference fixtures and before comparing performance. Use the same initial conditions across engines and compare results only for settings that pass the correctness checks.

| Fixture | Proposed starting configuration | Check |
| --- | --- | --- |
| Stack | Twelve 0.5 m boxes, 60 Hz, zero restitution | The full stack settles within 5 s and stays asleep for 2 s. Track contact penetration against an initial 5 mm tolerance. |
| Projectile | Circle of radius 0.05 m at 100 m/s, 0.01 m static wall, starts 0.5 m from the wall | The circle hits in the first tick and stays on the approach side. Repeat with an oblique shot and a rotated obstacle. |
| Replay | 900 ticks of seeded inputs with snapshots at ticks 300 and 600 | Node and Chrome agree at every tick, both from a fresh run and from each snapshot onward. Check event order as well as state. |
| Broad phase and sensor churn | Sparse movement, a dense pile, mostly shared X intervals, and repeated sensor creation/removal | Seeded overlap oracle, stable event records, candidate counts, and p50/p95 step time after warm-up. |

Use the Box2D manuals as references for contact, query and event behavior. Follow the repo's notice process for source-derived code. [Box2D collision](https://box2d.org/documentation/md_collision.html) · [Box2D simulation](https://box2d.org/documentation/md_simulation.html) · [Zorza third-party notices](../../THIRD_PARTY_NOTICES.md)

The development solver passes the 12-box stack, the moving platform, the seeded sensor overlap oracle and the 1 cm wall fixture. The playground compares the digest of the 900-tick stream, including its events and continuations from snapshots at ticks 300 and 600. Run the node fixture and the same browser workload before comparing step times:

```sh
node --input-type=module -e "import { measurePhysics2D } from './examples/physics2d/workloads.ts'; console.table(measurePhysics2D())"
node tools/build.ts
node tools/shot.ts --page examples/physics2d/index.html --url-params 'replay=1&bench=1'
```

The timing fixture warms up each scene for 180 ticks and reports the median and p95 of 48 eight-tick samples, normalized per tick. The sensor and projectile rows include their fixture commands. The full release performance run compares engines after establishing correctness on the same scenes.

Distance and revolute joints are the next solver additions once the contact, sleep and replay fixtures pass. A platformer workload can then drive chain edges, one-way platforms and a character controller. Any future attempt to couple rigid bodies with Pyre's cellular world needs explicit rules for grid occupancy, force exchange and lockstep order. Test that coupling as its own game feature once the two systems have separate baselines.
