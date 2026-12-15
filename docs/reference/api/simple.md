# A small 3D scene

`zorzajs/simple` sets up one canvas, a camera and a scene with a shared box mesh. Importing the main `zorzajs` entry leaves these helpers out of the application.

Give the canvas a CSS size so it can fill its container on high-density displays.

```html
<canvas id="canvas" style="display:block;width:100%;height:70vh"></canvas>
<script type="module" src="./main.js"></script>
```

In `main.js`, start the scene and turn the box one radian per second.

```js
import { createApp } from 'zorzajs/simple';

const app = await createApp('#canvas', { background: '#142033' });
const cube = app.box({ color: '#ff5533', size: 1 });
app.sun();
app.camera({ position: [3, 2, 4] });
app.loop(dt => cube.rotateY(dt));
```

## Scene controls

- `createApp(canvasOrSelector, options?)` resolves to an `App` once the scene is ready. Pass a canvas or a CSS selector. The options include [engine settings](engine-and-scene.md) such as `backend`, `tier` and `fixedDt`. The transparent canvas option takes precedence over `background`.
- `app.box({ size, position, color })` creates a white unit cube at the origin by default. Give it a side length or `[width, height, depth]`. All dimensions are full lengths. You can add boxes while the loop runs.
- `cube.rotateY(radians)` adds to the yaw. `cube.setPosition(x, y, z)` sets an absolute position. `cube.remove()` removes the instance.
- `app.sun({ direction, intensity, color })` adds or updates one directional light. The default white light travels along `[-0.45, -1, -0.35]` at intensity 3.
- `app.camera({ position, target })` sets either or both vectors. `app.camera()` returns the active camera. It starts at `[3, 2, 4]` looking at the origin.

Every colour accepts an sRGB string like `'#ff5533'` or an integer like `0xff5533`. The helpers convert these values to linear RGB. For access to the underlying [engine and scene](engine-and-scene.md), use `app.engine`, `app.scene` and the instance handle `cube.handle`.

## Lifetime and sizing

`app.loop((dt, time) => ...)` runs the callback before drawing each frame. Both arguments are in seconds. Calling `loop` again replaces the callback. `app.stop()` pauses rendering and `app.loop()` restarts it without an update callback.

The drawing buffer follows the canvas's CSS size and device pixel ratio, capped by the quality tier. A canvas sized by its own backing buffer stays at 1×. Pass `autoResize: false` to skip automatic observation after initial sizing and call `app.resize()` when the layout changes.

Call `app.destroy()` when removing the canvas. It stops the loop, disconnects the resize listeners and releases the engine and scene. Repeated calls are safe.
