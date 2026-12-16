# Screen effects and portal projection in 0.7.1

Keep both helpers in the [example](../../examples/screen-stack-check/main.ts) while application code exercises them. They use the existing material and screen hooks. The renderer has no new default pass or binding.

```sh
node --test test/render/screen-stack.test.ts test/render/screen-hooks.test.ts
node tools/build.ts
node tools/gpu-pass.ts --only screen-stack-check --frames 3
node tools/shot.ts --page examples/screen-stack-check/resolve.html --frames 3
```

## Project a plane into a texture

A portal reveals a second camera's image at the same screen locations as the consuming view. The [plane helper](../../examples/screen-stack-check/plane.ts) takes the world position of the top-left corner and two vectors spanning the full width and height in increasing mesh UV order. An oblique plane changes clip W across the image. Keep the transformed corner and basis vectors homogeneous until the fragment shader divides XY by W. Interpolating three already divided points would shear the image.

1. Check `engine.caps.viewTargetMaxSize` and prepare a [view list](../reference/api/camera-and-views.md#camera-views-and-portals). Render the destination camera into the target first. Exclude the portal surface from its visibility mask.
2. Update the consuming camera after its final pose for the frame. Use the width and height of its canvas view, including when inset. The viewport origin only enters when locating pixels on the full canvas. Use the destination rectangle and full texture size for the top-left UV transform.
3. Give the panel an unlit material, the target as its base colour map, and `portalHook`. Write its three vec4 parameters, then call `frameViews`. The projection is specific to one consuming camera. Two simultaneous consumers with different projections need separate masked panels and materials.

```ts
// Allocate cols = new Float32Array(12) once.
updateCamera(consumer, viewport.width, viewport.height);
planeToTarget(cols, consumer, plane, target, rect);
scene.setHookParam(material, 'corner', cols[0], cols[1], cols[2], cols[3]);
scene.setHookParam(material, 'across', cols[4], cols[5], cols[6], cols[7]);
scene.setHookParam(material, 'down', cols[8], cols[9], cols[10], cols[11]);
engine.frameViews(scene, views, now);
```

The example spends all 12 material floats. Use shared primary UVs and an opaque panel. Keep decorative rim and transition effects in the application. `projectPlane` returns null for points behind the eye or beyond the depth range. It leaves lateral coordinates unclamped for edge tests. The GPU clips the panel itself. Leave room for filtering along the border when packing several destinations into one texture.

## Combine effects in one output draw

[screenStack](../../examples/screen-stack-check/effects.ts) builds one `ScreenHookDesc` at scene creation. It accepts trusted function bodies in the portable WGSL subset. Each receives the original `ScreenHookIn` as `c` and the preceding result in that stage as `value`. Effects within a stage run in declaration order. The [output shader](../../shaders/output.wgsl.ts) fixes the order across stages.

| Stage | Initial value | What follows |
| --- | --- | --- |
| `distort` | View UV from the top left | Scene, depth of field and bloom taps at the resulting UV |
| `grade` | Linear radiance after bloom | Vignette, exposure and tone mapping |
| `display` | Display RGB after tone mapping and LUT | Grain, dither and final canvas coverage |

Canvas views share the scene's values. A view writing to a texture skips the output draw. Display-space fog excludes HDR grading. Use UV for view-relative masks. `c.uv` in grade and display stays at the original output position.

Each effect gets its own function scope and generated parameter names. IDs must be unique. Two effects may both name a local parameter `gain`. Use `stack.param('flash', 'gain')` when setting a value. The engine validates the generated source and packs parameters in declaration order, starting with one `solo` float followed by each effect's fields. A field starts in the next vec4 when it cannot fit what remains. The four-vec4 budget includes padding. The five effects here use seven floats in two vec4s. Register a different screen name if the source or layout changes.

```ts
scene.setScreenParam(stack.param('flash', 'gain'), 0.16, 0.02, 0.07);
scene.setScreenParam('solo', stack.solo('flash')); // only this contribution
scene.setScreenParam('solo', -1);                  // bypass every effect
scene.setScreenParam('solo', 0);                   // whole stack
```

## Checks

One Apple Metal run under Chrome 158.0.8127.36 passed all 23 checks on each backend. The 300 × 200 output used a transparent 255 × 170 scene at 1× sampling on Low and an opaque full-resolution scene with 4× MSAA on Medium. Against an independent CPU transform, the bypass agreed exactly on the sampled interior. Each isolated effect and the combined image stayed within one sRGB code. The transparent margin stayed empty. The draw count and target bytes matched plain rendering in each mode. This checks composition and resource use. It does not measure a speedup.

At nine points along the approach, the projected centre and four inset corner samples matched the same destination drawn directly within two codes on WebGPU and exactly on WebGL 2. Both the canvas view and texture view used offset subrectangles. The [Node test](../../test/render/screen-stack.test.ts) independently back-projects all four actual corners and the centre using picking rays at 49 camera poses for both perspective and orthographic cameras, with an off-centre safe area.

## Depth decision

Defer a public depth tap. The [WebGPU resolve](../../shaders/post-depth.wgsl.ts) keeps the largest depth sample, the nearest under reverse-Z. A [WebGL 2 depth blit](../../src/render/gl/dof.ts) leaves sample choice to the context. A thin branch over the sky can therefore occlude a flare on one backend and leave it visible on the other. The portal uses ordinary depth-tested geometry. The stack needs colour alone.

A future read-only tap should read a nearest texel inside the current view's rendered rectangle. Convert a top-left UV with the rendered dimensions, clamp to the last active texel and invert rows for GL. Compare projected reverse-Z directly. Larger values occlude the marker and a clear value of zero leaves it visible. Preserve the final premultiplied canvas coverage, including zero coverage. Depth alone cannot represent blended opacity. The Node test exercises the proposed comparison at half scale. It does not expose a shader binding.

On WebGPU a readable single-sample depth texture can be reused. With MSAA, reuse a [valid resolve](../../src/render/post-chain.ts) when depth of field or TAA already requested one that frame. Otherwise storing and resolving depth has a cost. On GL the main depth is a renderbuffer, so sampling needs a texture copy even at 1×. Reuse an existing copy only for the same view, frame and depth stage.

[The optional diagnostic](../../examples/screen-stack-check/resolve.ts) requests depth through depth of field on High and reads only the existing WebGPU depth pass timestamps. It drops the first ten frames at each size and deduplicates delayed results by the originating frame. The byte counts below model a depth32float allocation, four sample reads and one resolved write per rendered pixel, plus a hypothetical single depth fetch per output pixel. They describe logical traffic. Cache behaviour, compression, stores of multisampled depth and physical memory bandwidth are unmeasured.

| Output | Scale | Resolved allocation | Resolve read + write per frame | One output tap per frame | Resolve p50 / p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,920 × 804 | 1 | 6,174,720 B | 30,873,600 B | 6,174,720 B | 0.983 / 1.049 |
| 3,840 × 1,608 | 1 | 24,698,880 B | 123,494,400 B | 24,698,880 B | 2.687 / 5.177 |
| 3,840 × 1,608 | 0.5 | 24,698,880 B | 30,873,600 B | 24,698,880 B | 1.507 / 3.539 |

This separate diagnostic recorded 36 distinct WebGPU samples per configuration on the same Chrome and Apple Metal setup. The timer measures the existing 4× depth resolve over a sloped wall. It excludes the proposed output tap. Scaling down keeps the allocation at the maximum size. There was no paired timing control and no equivalent WebGL 2 timing, so these numbers cannot establish whole-frame savings.
