# WebXR sessions

Experiment for the 0.9.0 plan row [WebXR sessions for VR and AR](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can an immersive session be drawn with the engine as it is: stereo views, controller and hand poses, session loss and return to the ordinary camera? What do WebGL 2 and WebGPU each offer, and what would the engine have to add?

No headset was available. Everything below ran against a fake of the XR device in the page.

## Set-up

Base commit `bc1f65d2`. The code is [examples/webxr-experiment/](../../../examples/webxr-experiment/main.ts), with nothing in `src/` or in the package exports.

| File | Contents |
| --- | --- |
| `xr-types.ts` | The part of the WebXR API used, as TypeScript types |
| `xr-math.ts` | XR poses and projections to engine cameras, rays and pinches |
| `xr-session.ts` | The session's life and the copy into the XR layer |
| `xr-input.ts` | Boxes at controllers and hand joints, picking and teleport |
| `fake-xr.ts` | Head, two asymmetric eyes, controllers, a hand, a layer with a real framebuffer |
| `main.ts` | The room, the VR and AR buttons and the checks |

Chrome 158 on Linux 6.18, RTX 4070 SUPER, inside a headless gamescope session.

```
node --test test/examples/webxr-experiment.test.ts
node tools/build.ts && node tools/shot.ts --page examples/webxr-experiment/index.html --url-params "backend=webgl2&check=1"
```

`&mode=ar` checks an AR session on a transparent engine, and `backend=webgpu` the refusal.

## How it draws

On WebGL 2 the engine draws the two eyes as camera views side by side in the canvas. In the same task one `blitFramebuffer` copies the canvas into the framebuffer of `XRWebGLLayer`. `canvas.getContext('webgl2')` returns the engine's own context, and the copy puts its bindings back.

An eye's camera takes its position, target and up from the view's transform. `Camera.lens` writes the view's off-axis projection as the engine's reverse-Z one. Both eyes share the head's shadow cascades.

No line of the engine was changed.

## Results

17 checks of the page passed in VR and 18 in AR, on WebGL 2. Errors are in pixels of an eye of 320 × 360.

| Case | Result |
| --- | --- |
| A target's place in both eyes against the fake's poses and tangents | Within 0.16 px; with the head turned and tilted 0.10 px; with the player moved 0.11 px |
| Controller box at its grip pose | Within 1.2 px of the grip |
| Trigger aimed at a crate, then at the floor | The crate is picked; the floor spot comes under the head |
| Hand of 25 joints, pinch | Drawn; pinch read from thumb and index tips |
| Hidden session, blurred session, lost tracking | No frame, a frame, no frame |
| AR | Alpha 0 where nothing is drawn, 255 on geometry |
| The device ends the session | Canvas size restored, the ordinary camera's picture equal to the pixel, no XR framebuffer left |
| 20 sessions one after another | All drew correctly; GPU bytes equal after the first and the last |
| GPU errors and pipelines compiled in a frame | None |

Each eye is culled and drawn on its own: the stereo frame took 6 draw calls for the room's three, and a mono frame draws each once. Frame times were not measured: a desktop card says nothing about a headset's.

## What the engine does not give

| Gap | Effect |
| --- | --- |
| No output target of the caller's | The extra copy each frame. No depth reaches the XR layer, so the headset cannot reproject by depth |
| `prepareViews` is asynchronous and needs the eyes' rectangles | A session's first frames stay empty |
| View rectangles are fixed | `requestViewportScale` and a changed layer size would need a new view list |
| `engine.resize` ends the following of the canvas size for good | After a session the page must watch its canvas itself |
| Transparency is chosen at `createEngine` | One engine cannot do both an opaque VR room and AR without being transparent for both |
| Temporal antialiasing per view | Left off: the headset reprojects on its own, and the two were not tried together |

## WebGPU

A WebGPU session needs the [WebXR/WebGPU binding](https://github.com/immersive-web/WebXR-WebGPU-Binding/blob/main/explainer.md). It asks for an adapter with `xrCompatible: true` and a session with the `webgpu` feature. It draws into textures that `XRGPUBinding` gives, with projection matrices of depth 0 to 1. `XRWebGLLayer` cannot be used with it.

The engine asks for its adapter without that option and draws only into its own canvas and targets. So the page refuses WebGPU. In December 2026 the binding was still an editor's draft. Where a web search found it in Chrome and Quest Browser, it was behind flags or called experimental; Safari reported it for visionOS.

## Open: needs hardware

Not one of these was tested.

- Any headset or phone: comfort, frame rate at 72 to 120 Hz, distortion, reprojection without depth.
- Whether `makeXRCompatible` loses the context on a machine with two GPUs, and the engine's restore after it.
- A frame inside a frame-restricted embed, which needs the `xr-spatial-tracking` permission.
- Real controller profiles, real hand tracking and AR placement against the room.
- Views canted against each other (some headsets); the maths allows them, and no check drew them.
- Unsupported devices: none could be recorded.

## Cost

The session, maths and input code are about 390 lines and the types 70, the fake device about 260. No current page downloads any of it.

## Decision (proposal to the owner)

**Do not adopt in 0.9.0.** The plan asks for tests on hardware, and there were none.

**Adopt later, for WebGL 2 first, as an optional entry `zorzajs/webxr`,** once a headset can be borrowed. The example is most of it. The engine side worth doing first is an output framebuffer for a view list, which removes the copy and passes depth on.

**WebGPU: wait** until a browser ships the binding without a flag. It will need `xrCompatible` on the adapter and views that draw into textures handed in each frame.
