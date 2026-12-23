# Animation throttling

Trial T1 of the [optimisation trials](../plan-0.9.0-performance.md#optimisation-trials).

## Question

Does posing small or distant skinned characters less often than every frame save enough on a crowd to be worth a public
option, with events, root motion, attachments, shadows and motion vectors still right?

## What existed

`createAnimWorld` skips work for two kinds of instance. An instance the game marks invisible only advances its graph.
A visible instance whose clip contributions did not change is not posed again, unless it has IK, look-at or spring
chains or `dirty` is set.

The animation world has no camera. Who is invisible is the game's decision: `world.setVisible` for your own world, and
the object's `visible` flag for packed models in a scene. Frustum culling does not reach it, so an instance outside the
view, a shadow caster or a mirror, is posed every frame.

## What was built

- `world.setInterval(instance, frames)` poses an instance on every `frames`-th update and holds the pose between them.
  The phase comes from the instance's id slot, so instances of one interval are spread over the frames.
- `createAnimThrottle` in `zorzajs/anim` chooses the interval from the joints' box height against each view's height.
  Several views take the largest. Frustum visibility does not change the interval; an instance that enters a view takes
  a fresh pose.

It is off until a game creates a throttle or calls `setInterval`.

## Held or blended

Held. Blending between the last two poses avoids extrapolation, so it shows the pose one interval late, which was a
larger error than holding. It also has to write and upload every instance on every frame.

Farthest joint of an instance against the full-rate pose, in pixels of a 1080-line view (walk-like two-clip blend,
1,000 instances at 4 to 80 m, default steps):

| Interval | Held, mean / p99 / max | Blended, mean / p99 / max |
| --- | --- | --- |
| 2 | 0.47 / 1.89 / 2.13 | 1.88 / 3.91 / 4.25 |
| 3 | 0.47 / 1.80 / 2.13 | 1.40 / 2.88 / 3.19 |
| 4 | 0.49 / 1.52 / 1.60 | 1.30 / 2.08 / 2.12 |

A lerp of the joint rows alone would add about 0.75 ms a frame for 1,000 instances in Node.

In the browser check, 60 characters 4 to 60 m from the camera at 960 × 540 differ from full rate in at most about 1,200
of 518,400 pixels of a frame (more than 8 of 255 in a channel). Single pixels at a limb's edge differ by up to about
145. That is the price of the default steps.

## Numbers

Host: Linux 6.18, 20 threads, RTX 4070 SUPER, Chrome 158, Node 26.15. Feature commits on base `a6a0ba71`. Other builds
ran at the same time (load average about 25 at the end), so **every time here is preliminary**.

```sh
node test/anim/throttle-bench.ts                       # CPU, upload range, pose error
node tools/build.ts
node tools/shot.ts --page examples/anim-throttle-check/index.html --frames 3 --url-params "backend=webgpu&report=1"
node tools/shot.ts --page examples/anim-throttle-check/index.html --frames 3 --url-params "backend=webgpu&bench=1&count=1000&report=1"
```

The browser runs need the GPU set-up of [GPU testing](../gpu-testing.md). The bench page times blocks of full rate,
throttled and full rate again (the control), 180 frames each after 60 warm-up frames, three times round.

Browser, medians per frame, default steps, shadows and TAA on:

| Backend, instances | Animation ms: full / throttled / control | Engine CPU ms | Uploaded KiB | GPU ms |
| --- | --- | --- | --- | --- |
| WebGPU, 200 | 0.8 / 0.5 / 0.8 | 1.5 / 1.1 / 1.4 | 338 / 338 / 338 | 2.5 / 3.6 / 4.1 |
| WebGPU, 1,000 | 4.5 / 3.2 / 4.7 | 6.6 / 5.6 / 6.8 | 1,691 / 1,691 / 1,691 | 5.2 / 5.3 / 5.1 |
| WebGL 2, 200 | 0.8 / 0.5 / 0.7 | 1.2 / 0.9 / 1.1 | 347 / 347 / 347 | 14.9 / 15.2 / 15.2 |
| WebGL 2, 1,000 | 3.8 / 2.5 / 3.7 | 4.8 / 3.4 / 4.6 | 1,734 / 1,734 / 1,734 | 14.8 / 15.0 / 11.3 |

The frame interval stayed at 16.7 ms in every run: the page is paced by the display, so frame time shows nothing. GPU
time does not move beyond its own noise, as expected: every instance is still skinned every frame.

Node, 1,000 instances of 37 joints at 4 to 80 m: the update took 5.2 ms at full rate, 2.7 ms throttled and 5.2 ms in
the control. About half the instances were posed each frame (496 to 507). At 200 instances: 1.48, 0.92 and 1.70 ms.

So the saving is 30 to 48 % of animation CPU time, or about 1 ms of engine CPU time per 1,000 characters in the browser.

## Behaviour

| Point | How it holds | Checked by |
| --- | --- | --- |
| Graph time, events, root motion | Advance on every update | [unit test](../../../test/anim/throttle.test.ts), equal to full rate on 300 updates |
| Attachments to joints | A held instance keeps `model` and `version`, so a socket stays on the drawn skin | [check page](../../../examples/anim-throttle-check/main.ts) |
| Motion vectors | Held joints are not rewritten, and the renderer's copy of last frame's joints is the pose drawn before | check page, TAA on |
| Shadows | Cast from the drawn joints. Instances out of view keep their distance's rate | check page; unit test |
| Return to view, cuts | `dirty`, visibility return, entering a view and `throttle.reset()` pose at once | unit tests |
| Picking and bounds | Picking reads the scene's joints; bounds are the mesh's, not the pose's | by construction |
| Allocation | None in steady state | [allocation probe](../../../test/anim/alloc-probe.ts) |

The check page's main comparison draws 12 walking characters with sockets, shadows and TAA, and compares every frame
with the ordinary full-rate path given each pose on the same frames. Both backends: 0 pixels differ. The same reference
one frame late differs, so the comparison can fail.

## Cost to games that do not use it

- A first frame: minified and brotli sizes of all 22 first-frame measures are the same as at the base.
- Pages with animated instances download the animation world, which grew by 297 B minified and 108 B brotli
  (esbuild, the one file).
- The update has one more branch per instance. No difference could be measured against the base (1,000 instances, four
  alternating runs, on a loaded machine).

## What failed

- **Uploaded bytes do not fall.** The renderer uploads one range from the first changed joint to the last. Posed
  instances are spread across the palette, so the range stays the whole palette, although the posed instances hold half
  of it. Saving the bytes needs several upload ranges in the renderer, or poses grouped by interval in the palette.
- Blending between poses (above).
- A grouped phase instead of a spread one was not tried: it would give uneven frames.

## Limits

- A held walk lags by about 0.025 × the character's height per held update. A fast clip lags more.
- The throttle reads an instance's world transform as last set. Packed models get theirs after the frame callback, so
  their rate is one frame behind. A teleport needs `throttle.reset()`.
- Morph weights are held with the pose.
- The throttle with packed models in a scene is covered by a unit test of its target shape only, not on a rigged pack.

## Decision

**Adopt in 0.9.0** as an option that is off by default. The animation CPU saving is well beyond the noise at both crowd
sizes, the ordinary path's first frame does not grow, and the picture matches the full-rate path given the same poses.
It is a CPU saving only. Measure the times again on a quiet machine.
