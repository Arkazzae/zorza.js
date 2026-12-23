# Backgrounds

From 0.9.0, a scene can draw a background where no surface is. It is a screen image, a sky that turns with the camera or a shader hook, and it does not light the scene. `SceneOptions.environment` still does that.

```ts
import { createEngine, parseRgbe } from 'zorzajs';
import { createBackground } from 'zorzajs/background';

const engine = await createEngine(document.querySelector('canvas')!);
const hdr = parseRgbe(await (await fetch('sky.hdr')).arrayBuffer());
const scene = await engine.createScene(content);
const sky = await createBackground(scene, { sky: hdr });
sky.rotation = Math.PI / 2;
```

The background goes through exposure and tone mapping with the rest of the picture.

## Show a screen image

`image` fills the view, and `fit` says what happens when the shapes differ.

```ts
const menu = await engine.createScene(content);
const shown = await createBackground(menu, { image: picture, fit: 'cover' });
```

`'cover'` crops the image, `'contain'` shows all of it with bars of `scene.clearColor`, and `'stretch'` distorts it. An image stays fixed on screen under temporal antialiasing on the canvas.

## Show a sky

`sky` takes an equirectangular panorama or six cube faces, in the form `engine.createEnvironment` takes.

```ts
sky.set({ sky: { faces: [px, nx, py, ny, pz, nz] } });
sky.intensity = 0.5;
```

To light the scene with the same picture, also pass it to `engine.createEnvironment`.

## Draw it with a hook

A hook is WGSL in the [portable subset](../reference/api/shaders-and-hooks.md#portable-shader-hooks) that returns the radiance along a direction.

```ts
const evening = await engine.createScene(content);
const dusk = await createBackground(evening, { hook: {
  name: 'dusk',
  wgsl: 'fn background(c: BackgroundHookIn) -> vec3f { return mix(c.params.low, c.params.high, max(c.dir.y, 0.0)); }',
  params: { low: 'vec3f', high: 'vec3f' },
}, params: { low: [0.8, 0.4, 0.2], high: [0.05, 0.1, 0.3] } });
dusk.setParam('high', [0, 0, 0.1]);
```

`c.dir` is a unit world direction, `c.uv` the pixel's place in the view and `c.time` the engine clock in seconds.

## Limits

- Fog does not cover the background. A scene with display-space fog (`fog.space: 'srgb'`) refuses one.
- The image and sky are sampled without mips, so a source much larger than the view shimmers.
- Under temporal antialiasing, a view target can smear a screen image while its camera turns.
- `set` uploads pixels, so call it at load time. A hook background takes no image or sky.

Reference: [`zorzajs/background`](../reference/api/background.md).
