# Clip planes on a material

Decision for row 84-8 of the [ledger](../status-0.9.0.md). No field was built.

## Question

Should a material take up to three clip planes, live, with shadows, velocity, outline, picking and occlusion culling
agreeing with the picture?

## Decision

Not in 0.9.0. A [surface hook](../../guides/materials.md#cutting-a-surface-at-planes) on a mask material cuts the picture
today and adds no byte to a page. A view into a texture has `CameraView.clip`, which cuts everything that view draws.

## Why the field is not in

**Bytes.** An estimate, not a measurement: 700 to 1,000 B minified and 250 to 400 B brotli on every 3D page. About
250 B minified and 100 B brotli of the row's budget were left when it was made.

**Three passes would need pipelines keyed by the second feature word.** Shadow depth, the velocity redraw and the outline
pick their pipelines by layout and alpha mode only. An opaque caster has no fragment stage there at all. Each would need
a variant that discards, on both backends.

Picking would need a plane test, and `Material` a live setter.

## The way after 0.9.0

Carry a hook's surface function into the masked depth pipelines and the velocity redraw. The recipe's shadows and motion
would then be right, and so would the shadows of a dissolve written as a surface hook. It was not estimated. The
composition would sit in the hook modules, which load only with a hook. The outline and picking would still see the whole
mesh.

## Row 84-8, part by part

| Part | State | Evidence |
| --- | --- | --- |
| Depth bias | In: `MaterialDesc.depthBias` | `test/render/depth-bias.test.ts`, `examples/depth-bias-check` |
| Depth test and write | In: `depthTest`, `depthWrite`, blended surfaces only | `examples/render-states-check` |
| Multiply and premultiplied blending | In: `alphaMode` | `examples/render-states-check` |
| Alpha to coverage | In: `alphaToCoverage` | `test/render/coverage.test.ts`, `examples/coverage-check` |
| Alpha hash | In: `alphaHash`, the 4 × 4 ordered dither | `test/render/alpha-hash.test.ts`, `examples/render-states-check` |
| Wireframe | In: `zorzajs/wireframe` | `test/render/wireframe.test.ts`, `examples/wireframe-check` |
| Stencil | Not built | [Costing](stencil.md) |
| Clip planes on a material | Not built; a hook cuts the picture | This page, `examples/clip-hook-check` |
