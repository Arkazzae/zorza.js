# Captured environments

From 0.9.0, a capture renders the scene from a point into six faces and filters them into an environment. Use it when reflections and diffuse light must show the scene itself, and change with it.

```ts
import { createCubeCapture } from 'zorzajs/capture';

const BALL = 2;
const capture = await createCubeCapture(engine, { position: [0, 1, 0], mask: ~BALL });
const scene = await engine.createScene(content, { environment: capture.environment });
await capture.attach(scene);
engine.frame(scene, camera, now);
capture.update();
```

Give the reflective object its own visibility bit (`BALL` here) and leave it out of `mask`. It is then not in its own reflection.

## Update it over frames

`update(1)` runs one step: a face, a specular level or the irradiance. It returns `true` on the step that finishes a cycle.

```ts
function tick(now: number): void {
  engine.frame(scene, camera, now);
  capture.update(1);
}
```

A 128 capture has 12 steps. Until the cycle ends, rough and sharp reflections can come from different moments.

## Feed a probe

`probe()` reads the captured light back as one irradiance probe, in the layout `scene.updateIrradianceGrid` takes.

```ts
const irradiance = await capture.probe();
scene.updateIrradianceGrid({ irradiance, firstProbe: 0 });
```

## Reflections of many rooms

One environment reflects the same light everywhere. [`zorzajs/reflection-probes`](../reference/api/reflection-probes.md) gives each room its own: a box, and the light seen inside it. A surface takes the light of the boxes around it, corrected to their walls.

```ts
import { createReflectionProbes } from 'zorzajs/reflection-probes';

const probes = await createReflectionProbes(scene, { max: 16 });
for (const room of level.rooms) {
  const light = await engine.createEnvironment(room.panorama);
  probes.add({ position: room.centre, size: room.size, fade: 0.5, environment: light });
  light.destroy();
}
```

The light can be a file or a capture. For a capture, place it at a point in the room, call `capture.update()` and give `capture.environment` to `add` or `replace`. Do it when the room's lights change, not each frame.

Let neighbouring boxes overlap by their fade width at doorways, so one room's reflection turns into the next.

A game with 30 rooms fills them once, while loading. It needs `max: 30` and one attached capture of the probes' `size`. For each room, set `capture.position`, call `capture.update()` and pass `capture.environment` to `add`; then call `capture.destroy()`. Each probe keeps its own copy until `remove()`: about 0.17 MB at 128 or 0.7 MB at 256, so 5 MB or 21 MB in all.

## What it costs

A whole update of a capture draws the scene six times, at `size` texels a face and never fewer than 32. Each face costs the scene's shadow and main passes at that size.

The filter then copies six faces and builds the mips. It draws six faces for each of the `log2(size / 8)` specular levels and for the irradiance.

At 128 the capture and its environment hold about 2.3 MB of maps. An attached scene adds the face targets and their buffers, about 0.7 to 0.95 MB.

## Limits

- The first update sees the environment black. A second one adds one bounce of its light.
- Particles are not captured.
- A scene with display-space fog is refused. WebGL 2 needs `EXT_color_buffer_float`.
- The environment has no parallax: it reflects as if it were far away.
- On WebGL 2, the diffuse light follows a few frames late, and only in the attached scene.

Reference: [`zorzajs/capture`](../reference/api/capture.md).
