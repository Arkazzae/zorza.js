# Zorza.js 0.8.2 implementation and checks

These checks cover the [0.8.2 changes](release-notes-0.8.2.md). The package used for the hardware checks came from `2093e1dc`. The two Linux hosts ran Chrome 159 on AMD Radeon and Chromium 156 on NVIDIA RTX 3060.

## First frame and app controls

The [2D fixture](../../examples/2d-check/main.ts) checks sizing before the first observer callback. At a device pixel ratio of two, a 200 × 100 CSS content box gets a 400 × 200 backing buffer. The fixture also covers hidden canvases, manual resizing and teardown.

| Checks on each GPU | WebGL 2 | WebGPU |
| --- | ---: | ---: |
| 2D fixture at DPR 2 | 41/41 | 28/28 |
| [Imported scene with loadGlb](../../examples/authored-scene-check/README.md) | 19/19 | 19/19 |
| App helpers from the installed package | 26/26 | 26/26 |

The package test drew a red sprite and a lit cube twice on each backend, first with the app helpers and then with explicit engine setup. The two paths produced identical RGBA bytes within each backend. The test also picked the cube before drawing, stopped and resumed the loop, and cancelled a pending start.

The [2D tests](../../test/2d/app.test.ts), [3D tests](../../test/render/app3d.test.ts) and [shared loop tests](../../test/core/render-loop.test.ts) cover failed preparation, object names, getters, cleanup and delayed starts.

## Package size

All 57 package checks passed without changing the limits. The table uses the [normalised Brotli measurements](setup-and-testing.md) for existing engine entry points. Applications that import the new helpers include additional code.

| Entry | WebGL 2 bytes | WebGPU bytes |
| --- | ---: | ---: |
| 2D startup | 19,765 | 21,024 |
| First sprite frame | 19,912 | 21,185 |
| 3D startup | 74,128 | 111,299 |

## Import compatibility and work per hierarchy

The default packer produced identical SHA-256 digests to 0.8.1 for all 42 source models in the [quality suite](../../bench/quality/README.md). All 42 packs with `authored: true` opened successfully. MultiUVTest and TransmissionTest each exposed a camera with a finite view-projection matrix. These checks cover data compatibility.

Selecting 128 names among 4,096 nodes used to scan the names 128 times. The [selection test](../../test/pack/hierarchy-cost.test.ts) requires 4,096 reads in total and zero for selection by index. The [camera test](../../test/asset/authored-view.test.ts) reads three local matrices for two cameras sharing a parent in a 4,100-node scene. Reading the lamp separately needs one.

## Imported instances

The [instance test](../../bench/quality/README.md#frame-cost-of-the-expanded-meshes) measures the current expanded geometry. For 125 copies it stores 72,000 bytes of vertices and 9,000 bytes of indices. Both the original and the translation-only version draw 1,500 triangles. The meshes still contain the baked transforms.

The following medians are diagnostic. The RTX 3060 host limited the container to one CPU. Node 26.13.0 repeated each pack 21 times. Chromium rendered 60 measured frames after 30 warm-up frames at 1920 × 1080 with a fixed camera per model. The median callback interval was 16.7 ms throughout.

| Sample | Pack ms | WebGL 2 GPU ms | WebGPU GPU ms |
| --- | ---: | ---: | ---: |
| Original 125 | 9.20 | 0.222 | 0.203 |
| 1 translation | 0.50 | 0.200 | 0.184 |
| 8 translations | 1.01 | 0.970 | 0.841 |
| 125 translations | 14.06 | 1.321 | 1.076 |
| 1,000 translations | 136.93 | 3.219 | 2.549 |

Each row had 60 GPU samples per backend. WebGL 2 uses elapsed queries. WebGPU uses the timestamp span for the submitted view. Camera distance and screen coverage vary by row. Compare a future importer against the same row on the same backend.
