# Low-end performance programme

The owner's aim, stated on 12 December 2026: the engine is to beat every alternative on speed and on the resources it uses, and to run well on the weakest machines people actually own. This page says what that means in numbers, what the engine already does toward it, what it lacks, and the order in which to find out what pays. It starts after 0.7.0 is tagged; nothing here is 0.7.0 scope.

Every expected gain below is a hypothesis. Nothing is built until a prototype has been measured on a weak machine against the best alternative.

## What "top" means

Four budgets, each measured on the same device and scene against three.js, Babylon.js and PlayCanvas in 3D and PixiJS and Canvas2D in 2D:

| Budget | Measure | Gate |
| --- | --- | --- |
| Time | CPU and GPU time a frame, and the 99th-percentile frame | A win under the paired rules of [plan-0.7.0.md](plan-0.7.0.md) |
| Start | Bytes downloaded and time to the first frame on a throttled connection and processor | Smaller and sooner than every alternative |
| Memory | Peak JavaScript heap plus GPU bytes for the scene | Lower than every alternative |
| Energy | Joules a frame while playing, and watts while nothing moves | Lower than every alternative |

The release gates today measure only the first two, and only on an Apple M5. Memory and energy have no gate, and no weak machine has ever run the engine.

## The machines

A claim about weak hardware needs weak hardware. The ladder, cheapest first to obtain:

1. **Throttled M5** (available now): Chrome's processor throttle at 4 and 6 times, for JavaScript cost only. It says nothing about a weak GPU.
2. **A Windows laptop with an Intel integrated GPU and 4 GB of memory.** The most common weak machine, and the only way to see Direct3D shader compile times and memory pressure. The engine has never run on Windows.
3. **A low-end Android phone** (Mali or Adreno of about 2020), driven over remote debugging. A tile-based GPU where precision qualifiers and pass structure decide the cost.
4. **A Raspberry Pi or ARM Chromebook.** The real audience of the WebGL 2 fallback.

Each runs the existing page runner unattended over remote debugging, so the paired gates need no new method, only a device profile.

## What the engine already has

Checked in the source on 12 December: a 116 kB compressed 3D start; zero steady-state allocations; render bundles on WebGPU; GPU-compressed textures; a packed HDR target; quantised vertex formats; dynamic resolution; a direct-to-canvas pass that skips the post chain; a low tier with no shadows, one sample, a 0.6 to 0.85 render scale and 1,024-texel textures; island sleeping in physics.

## What it lacks, by where a weak machine loses time

**Not drawing at all**

- *Idle frames.* No frame is ever skipped. When no transform, camera, animation, particle or time-dependent shader changed, the frame can return before any GPU work. The engine already tracks dirty ranges, so the test is cheap. For menus, pauses, turn-based and many 2D games this is most of the energy.
- *Cached static layers in 2D.* A static tile layer is redrawn every frame. Drawn once into a target, it costs one quad.
- *A tile layer in one draw.* No tile-map shader exists. One quad that looks its tile up in an index texture costs the same for any map size.
- *Amortised passes.* Shadow maps, the environment and ambient passes run every frame. Shadows of static casters under a static light can be kept until something moves.

**Calling the GPU less**

- *WebGL 2 multi-draw.* The engine issues one call a draw. Its meshes already share arena buffers, so `WEBGL_multi_draw` can issue one call a program. On a slow processor the per-call cost of WebGL dominates above a few hundred draws.
- *Indirect draws on WebGPU.* None are used. With the same arena, culling can write an indirect buffer and each pipeline becomes one call where the browser offers multi-draw.
- *Fewer bind groups.* Texture arrays would let more materials share a group and make those batches larger.

**Cheaper pixels**

- *Precision.* GLSL runs at high precision almost everywhere. On mobile GPUs medium precision halves the cost of colour math; WGSL has half floats behind a feature.
- *A lighter shading model on the low tier.* The low tier removes passes, not shader cost.
- *Sharper upscaling.* Dynamic resolution upsamples with a plain filter. A small edge-aware filter would let the low tier render at half scale.
- *No level of detail.* Distant meshes draw at full density, and far characters animate at full rate.

**Starting sooner**

- *Compile hints.* None are emitted. Chrome can compile marked functions off the main thread during load.
- *Progressive pipelines.* All pipelines compile before the first frame. Compiling a minimal set first would show a frame sooner on Direct3D, where compiles take seconds; "no compile after loading" still holds.
- *No frame-rate cap.* A game cannot ask for 30 frames a second with even pacing.

**Using less memory**

- A texture budget exists only as the tier's size limit; there is no mip streaming under a byte budget, and no memory gate.

## Order of work

Measure before building. Each step ends with a number and a decision.

1. **Where the time goes.** On the throttled M5 and the first Windows laptop, split a frame of each stock scene into JavaScript, browser GPU process and GPU. This decides which column above matters.
2. **Three one-day prototypes**, each against the best alternative: idle-frame skipping with watts at rest and in a slow 2D scene; WebGL 2 multi-draw on the static class with calls and CPU time a frame; half-scale rendering with the sharper filter with GPU time and an image error.
3. **Gates.** Add the memory and energy budgets and one weak-device profile to the paired harness.
4. **Build what won**, one technique a release slice, each behind its gate, on both backends.

## Risks

- A weak GPU cannot be emulated. Until a device is in the lab, steps 1 and 2 show only the JavaScript side.
- Several techniques add shader variants. The material feature word has one free bit; see [audit-0.7.0.md](audit-0.7.0.md), item S5.
- The two renderers are kept in step by hand (item S1). Each technique above would be written twice until the frame plan is shared, so that refactor comes first.
