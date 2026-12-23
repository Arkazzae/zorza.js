# CSS 3D elements

Experiment for the 0.9.0 plan row [CSS 3D elements](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can DOM elements be placed in a 3D scene so that they match the engine's camera, and what do they do that the
[HTML labels](../../reference/api/ui.md) cannot: nesting, clipping, pointer targeting on turned elements? What cannot
be made right?

## Set-up

Base commit `cd667dc4`. Code at that time: `examples/css-3d-experiment/`, with nothing in `src/` or in the package
exports. The command below ran there; since the adoption the code is in `src/css3d/` and the page in
[examples/css3d-check/](../../../examples/css3d-check/main.ts).

| File | Contents |
| --- | --- |
| `css-3d-math.ts` | Matrices only, no DOM, so a worker can compute them |
| `css-3d-layer.ts` | The DOM layer. Main thread only |
| `main.ts` | The page and its checks |

Each element gets one `matrix3d` holding viewport, camera view-projection, the element's place and its pixel size. No
CSS `perspective` property is used, and perspective and orthographic cameras take the same path. The layer is an outer
box that clips to the view and an inner box with `transform-style: preserve-3d`.

The page checks the browser against three references that do not use these matrices:

- the engine's own projection of the corners (`projectAnchors`), compared with zero-size children at the element's
  corners (`getBoxQuads` is not defined in this browser);
- the pixels of a quad of the same size and pose drawn by the engine, sampled 1.5 device pixels inside and outside
  each edge of the element;
- the ray from a screen point to the element's plane, on a grid of about 7,250 points, compared with
  `elementFromPoint` and with `offsetX` and `offsetY` of a synthetic mouse event. Points within a pixel of an outline
  are left out.

Chrome 158 on Linux 6.18, RTX 4070 SUPER, inside a headless gamescope session. No real input device was used.

```
node --test test/examples/css-3d-experiment.test.ts
node tools/build.ts && node tools/shot.ts --page examples/css-3d-experiment/index.html --url-params backend=webgpu --size 960x1000
```

Ratios 1.5 and 2 add `--dpr 1.5` and `--dpr 2`; `backend=webgl2` takes the other backend.

## Results

All 20 checks of the page passed on WebGPU and on WebGL 2 at device pixel ratio 1, on WebGPU at 1.5 and 2, and with
the browser's own page zoom at 125% and 80% (set in the profile, with a throwaway runner that is not in the
repository). The numbers below are WebGPU at ratio 1. Errors are in CSS pixels.

| Case | Result |
| --- | --- |
| Element corners against the engine's projection, turned and nested panels | 0.0012 perspective, under 0.0001 orthographic |
| A CSS child lifted and turned inside a panel, against its world position | 0.0006, under 0.0001 |
| `getBoundingClientRect` against the box of the projected corners | 0.0011, under 0.0001 |
| Element edges against the quad the engine drew, 1.5 device pixels in and out | 76 of 76 inside, 0 of 76 outside |
| Canvas resized to 641.5 × 360.25 and back, measured by the layer's `ResizeObserver` | 0.0012 at most |
| Two views side by side, a layer and a camera each | 0.0009 and under 0.0001 |
| A still camera | No style written |
| A panel seen from behind | Not drawn for the pointer (`backface-visibility: hidden`) |
| A panel over the edge of the canvas | Clipped |

Pointer targeting on the grid, with the event's pixel brought back to the screen:

| Case | Probes | Hits | Disagreements | Event pixel error |
| --- | ---: | ---: | --- | ---: |
| Perspective | 7,257 | 530 | 0 | 1.11 |
| Orthographic | 7,252 | 729 | 1, 1.1 px from an outline | 1.21 |
| Two panels crossing each other | 7,234 | 741 | 1, 1.1 px from an outline | 1.11 |
| A floor panel reaching behind the camera | 7,254 | 1,128 | 8: hit where the ray misses every panel (3 and 4 at ratios 1.5 and 2) | 1.47 |

The event pixel error includes the whole pixel that a synthetic event drops from the client point.

The 8 disagreements of the floor panel all met its plane within 3 element pixels (3 cm) outside one of its edges, so
they are the hit test's tolerance on a strip that is magnified near the camera. In the page's capture, crossing panels
are also painted by depth, split where they cut each other, and the floor is drawn up to the bottom of the canvas with
nothing of its part behind the camera showing.

With an ancestor at CSS `zoom: 1.25`, after `layer.fit()`, corners were off by 0.59 px at ratio 1 and by 0.002 px at
ratio 2.

With the transparent canvas over the layer, the canvas pixel's alpha was 255 over geometry in front of the element,
255 over geometry behind it and 0 where nothing was drawn. With `pointer-events: none` on the canvas the pointer
reaches the element.

## What cannot be made right, and why

**Scene geometry cannot cover an element.** The elements are in the page, over or under the whole canvas.

- Under the canvas they are drawn over everything the engine draws.
- Over them, a `transparent: true` canvas shows an element where nothing was drawn. Geometry in front of the element
  then covers it, correctly, but geometry behind it covers it too: the engine's pixel there is opaque. It is right
  only when nothing is drawn behind the element.
- A hole punched in the canvas needs a surface that writes alpha 0 and depth without blending. No path for it was
  found by reading the sources: opaque and mask materials, and opaque material definitions, write alpha 1; blended and
  premultiplied ones add their coverage; additive ones write no depth; screen hooks return colour only. It would take a
  new alpha mode with its own forward pipeline variant on both backends. It was not prototyped, because it changes
  `src/`.

Hiding a whole element when a ray to it is blocked, or a `clip-path` computed from known occluder boxes, are possible
in page code and were not built.

**One element stands in one place.** A split screen needs a layer and its own elements per view. State shown twice has
to be updated twice.

**Hit testing is the browser's.** It is good to about a pixel on screen, or a few element pixels where an element is
magnified.

**Steeply foreshortened elements alias.** In the capture, the far end of the floor panel has a broken border and
unreadable text: the browser does not filter it as the engine filters a texture.

**CSS `zoom` on an ancestor** was measured, not supported: see above. Page zoom is a different thing and works.

**Workers.** The DOM layer cannot run in a worker. With the engine on an `OffscreenCanvas` in a worker, the worker has
to post the camera matrix or the element matrices each frame, and the elements then lag the canvas by up to a frame.
That was not tried.

**Not checked:** real mouse input, Firefox and Safari, a phone, touch input, text selection and focus on turned elements, screen readers,
and animation smoothness. The sharpness of magnified text was not measured.

## Compared with HTML labels

| | `createLabels` | CSS 3D |
| --- | --- | --- |
| Turns, scales and foreshortens with the scene | No, stays flat and the same size | Yes |
| Nested frames | Follows one instance | Parent panels, and CSS children in 3D |
| Clips to the canvas | Yes | Yes |
| Covered by scene geometry | No | No |
| Elements cover each other by depth | No, page order | Yes, including crossing ones |
| Pointer target | The element's upright box | The turned outline |
| Behind the camera | Hidden | Cut at the camera's plane |
| Split views | Last canvas view | A layer and elements per view |
| Style written | A short `translate3d` when the place moves over 0.1 px | A `matrix3d` whenever the camera or the panel moves |
| Allocation | None while still | None claimed: each write builds a string |

For the same place, a label's centre and the panel's projected centre differ by 0.005 px. Name tags and markers are
served by labels. CSS 3D is for a screen, sign or menu that is part of the scene and stands in front of it.

## Size

The layer and its matrices, minified with esbuild as a bundle of their own: 4,101 B, 2,033 B gzip. No current page
downloads any of it.

## Proposed API

An optional entry, `zorzajs/css3d`:

```ts
const layer = createCss3dLayer(canvas);
const panel = layer.add(element, { width: 240, height: 150, unit: 0.01, position, quaternion, parent });
panel.position[0] = 1;
engine.frame(scene, camera, now);
layer.update(camera);              // after the frame
layer.setView(rect);               // one layer per view of a split screen
panel.remove(); layer.remove();
```

Adoption would also follow scene instances, as labels do, move the elements from the frame hook instead of a call, and
remove everything with the scene.

## Decision (proposal to the owner)

**Adopt later, as the optional entry `zorzajs/css3d`, for screens, signs and menus that stand in front of the scene.**
Placement and pointer targeting hold up: the browser draws the element where the engine draws the same quad, on both
backends, at every pixel ratio and page zoom tried. Do not adopt it in 0.9.0: occlusion is the limit most 3D uses will
meet, and no game has asked for the feature. If one needs elements inside the scene (a monitor that a character walks
in front of and behind), decide on the punch-through alpha mode together with the entry, and measure its cost then.
Name tags and markers stay with `createLabels`.

**Owner's decision, 2026-12-23: adopted in 0.9.0 as experimental.** It is the entry
[`zorzajs/css3d`](../../reference/api/css3d.md). Changed since the experiment:

- `createPanels(scene)` belongs to a scene as `createLabels` does. The frame hook moves the elements; there is no
  `update` call. Destroying the scene or the engine removes them.
- A panel can follow an instance or a group node. Hidden or removed objects, back faces and elements wholly behind the
  camera are defined, and a hidden element takes no focus.
- A view is named by its index in a view list, or by a camera and a rectangle.
- The box clips with `overflow: clip`, so that nothing past the edge scrolls the view.
- Tests are in [test/css3d/](../../../test/css3d/panels.test.ts). The check page's corner limit is 0.01 CSS pixels at
  ratio 1.

The limit on occlusion is unchanged. The punch-through alpha mode was not built.

