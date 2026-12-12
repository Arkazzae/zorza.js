# WebGL 2 S1 look parity: silhouettes, not shadows (0.6.0)

The miss: S1 `shadows`, zorza-webgl2 against Babylon.js, judged by the spread rule from 852f199. At frame 180 the distance is 6.42 against a references' spread of 6.34; at frame 420 it is 6.68 against 6.61. Measured on h3, dev 852f199, engine hash c9af651aefe1e1ba, run `fpshadows-look`.

Inputs:
- the captures of that run;
- the h3 run `fpm1-look` at 5ccb397, with WebGPU HDR path rows (`zorza:direct=0`);
- the stored M5 run `gl-look-shadows` at a revision that is no longer in this branch's history;
- local viewer shots on the M5 at 23ad0ac.

## Finding: not a shadow difference

- **GL and WebGPU draw the same shadows.**
  - GL against WebGPU differs as much with shadows off as with them on. Mean absolute channel difference at frames 60/180/420: 0.590/0.488/0.537 with shadows off, 0.558/0.476/0.516 with shadows on.
  - The shadow mask agreement of each backend with each reference is equal to within 0.02%.
  - At the pixel where Zorza differs most from three.js (1688,682, a contact shadow), both backends give the same value: 131,126,115.
  - `shaders/gl/shadow-sample.glsl.ts` is the WGSL text line for line: taps, tent kernel, offsets, cascade cross-fade and the GEQUAL compare.
  - The caster state matches too: depth32f, GEQUAL, constant bias 0, no slope bias.
  - Clip depth is mapped by `glClip`, 2z − w. For a directional cascade its float precision costs about 6e-8 of the depth range.
- **92% of the larger differences sit on geometric silhouettes.** In the shadows-off control at frame 180, 33,740 of the 36,313 pixels that differ by more than 8 levels sit on silhouettes. GL is brighter there by +2.68 levels on average; away from edges it is brighter by +0.10.
- **Cause: the order of tone mapping and the MSAA resolve at antialiased edges.**
  - Since 5ccb397, WebGPU's default path tone-maps each sample before the resolve, as Babylon.js does by tone mapping inline into its multisampled canvas.
  - The WebGL 2 renderer resolves the HDR radiance first and tone-maps afterwards, as three.js's WebGPU renderer does with its half-float target.
  - The tone curve is concave, so edges come out brighter when the resolve comes first. On silhouettes in the control, against three.js: GL −0.03 levels, WebGPU direct −2.70, Babylon.js −2.43.
  - The references are split exactly along this line, and GL sits with three.js.
- **Interior: GL equals the WebGPU direct path exactly.** For example 157,151,139 against 157,151,139 on the ground at (1000,900). The WebGPU HDR path reads 0.2–0.3 levels darker, because rg11b10ufloat rounds before tone mapping. GL's rgba16float does not.
- **Why WebGPU passes and GL does not.**
  - WebGPU direct has Babylon.js-like edges.
  - WebGPU HDR (`direct=0`) also resolves first, but its rg11b10 rounding darkens it towards Babylon.js, which is darker: it scores 5.88/5.88/6.14 at frames 60/180/420.
  - GL has three.js-like edges and the accurate, brighter interior. On the judge's region (outside tiles at mask edges) that puts it 0.08/0.07 farther from Babylon.js than three.js is.
  - Over the whole frame, GL is actually nearer Babylon.js than three.js is: 4.600 against 4.653 at frame 180.
- **Size of the effect.** Measured against Babylon.js at frames 180/420, GL's extra distance over WebGPU direct is 0.27/0.33 on silhouette pixels and 0.10/0.10 elsewhere.
- **Side note.** GL against the WebGPU HDR path still differs by more than 8 levels on about 22k silhouette pixels on both the M5 (ANGLE Metal) and h3 (ANGLE Vulkan).
  - The sign is balanced: +0.41 and +0.59 on average.
  - The likely cause is the MSAA sample pattern being mirrored vertically against WebGPU's, since GL renders offscreen targets y-up.
  - With MSAA off, the M5 viewer `shadows` scene has 0 pixels above 8 levels between the backends.
  - This is antialiasing, not shading, and it is not the direction of the miss.

## What would fix it

There is no GL shadow patch to make: the shadow code agrees.

The fix that matches GL to WebGPU's default output is tone mapping before the resolve on GL: drawing straight into the canvas on WebGL 2, planned for 0.7.0. It would remove most of the 0.27/0.33 silhouette part, which is more than the 0.08/0.07 miss. That is an estimate from whole-frame shares, not a judged number.

The alternatives are not GL-only and not shadow work:
- Karis-style compressed-range resolve on the float path: it shifts blended layers, as the SDR path's caveat says.
- Rendering GL offscreen targets y-flipped: it matches the sample pattern, but not the order.
