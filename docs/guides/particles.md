# Particles

Fire, smoke, sparks, dust, debris and bursts: how to declare kinds of particle emitter, place and move emitters, and what each choice costs. It is written for someone replacing hand-made instance pools moved one `setTransform` at a time. The GPU computes where every particle is. The CPU only writes the particles that are born, so a particle that is alive costs no JavaScript. Volume emitters (rain or snow around the camera), mesh particles, ribbons, collisions with the world and custom particle shaders are planned and not built ([ARCHITECTURE.md §18](../../ARCHITECTURE.md#18-particles-srcfx-shadersparticleswgslts)).

## Kinds and emitters

A **kind** is decided when the scene is built: its motion, look, blending, capacity and how many emitters of it can exist. The scene compiles one pipeline per set of features while it loads, so nothing is ever compiled during play. **Emitters** of those kinds are added, moved and removed at any time, allocation-free.

```ts
const scene = await engine.createScene(content, {
  particles: [
    {
      name: 'fire', capacity: 1500, maxEmitters: 4, rate: 700, life: [0.5, 0.9],
      shape: { kind: 'disc', radius: 0.3 }, speed: [0.6, 1.4], spread: 0.25, gravity: [0, 2.2, 0], drag: 1.2,
      size: [0.25, 0.45], sizeOverLife: [[0, 0.5], [0.25, 1], [1, 0.25]],
      color: [[0, 5, 3.2, 0.9, 0.9], [0.35, 3.5, 0.9, 0.12, 0.8], [0.75, 0.35, 0.06, 0.02, 0.35], [1, 0, 0, 0, 0]],
    },
    {
      name: 'sparks', capacity: 1200, rate: 140, life: [1.2, 2.2], speed: [3, 5.5], spread: 0.7,
      gravity: [0, -9.81, 0], ground: { height: 0, bounce: 0.45, friction: 0.7 },
      size: [0.025, 0.04], align: 'velocity', stretch: 0.025, color: [[0, 6, 4, 1.5, 1], [1, 0.4, 0.05, 0, 0]],
    },
  ],
});

const p = scene.particles!;                              // null in a scene built without SceneOptions.particles
const brazier = p.addEmitter('fire', { position: [-2.5, 0.6, 0] });
const hit = p.addEmitter('sparks', { rate: 0 });         // bursts only
// On an impact, in the frame's update:
p.setEmitterPosition(hit, x, y, z);
p.burst(hit, 80);
```

`addEmitter` returns a handle. It returns 0 when every emitter of the kind is in use: `maxEmitters`, 4 by default. Every call with a dead handle does nothing. Handles have the shape of instance handles ([scenes and instances](scenes-and-instances.md#handles-and-their-limit)).

Every field of `ParticleKindDesc` is in the [API reference](../reference/api-reference.md#particles). A field the engine cannot draw fails `createScene` with an `EngineError` that names the kind and the field.

## Where particles start and where they go

| You want | Fields |
| --- | --- |
| A point, a ball, a box, a disc, a cone's mouth | `shape: { kind: 'point' }`, `{ kind: 'sphere', radius, surface? }`, `{ kind: 'box', size: [x, y, z] }`, `{ kind: 'disc', radius }`, `{ kind: 'cone', radius, angle }` |
| A direction and a cone around it | `direction` (default up, in the emitter's frame), `spread` (half-angle, radians; π is every direction) |
| An explosion | `shape: { kind: 'sphere', radius }`, `radial: true` (each particle flies out through its start point) |
| A speed | `speed: 4` or `speed: [3, 6]` |
| Particles that keep some of a moving emitter's speed | `inherit: 0.5` |
| Falling, rising (heat), wind | `gravity: [x, y, z]` |
| Smoke that slows down | `drag` (1/s): the velocity relaxes towards gravity / drag |
| A drifting wander | `turbulence: { amplitude, frequency }` (metres, Hz) |
| Bouncing on the floor | `ground: { height, bounce, friction }`: `bounce` is the share of the vertical speed kept, up to 0.95; `friction` is the horizontal speed kept per bounce. Needs `drag: 0`. |
| Dying on the floor (rain, drops) | `ground: { height, kill: true }` |

Bounces are exact, not stepped. A particle hops lower and lower and then rests where the series of hops ends, as a ball would. Drag and bouncing do not go together: under drag a hop has no exact landing point, so the engine refuses the pair instead of approximating it.

Particles live in the world. Moving an emitter leaves its particles where they are, and new ones start along the path it took during the frame, so a fast emitter draws a continuous trail rather than clumps.

## How particles look

- **Size** in metres (`size`, a number or a range per particle), multiplied by `sizeOverLife` keys `[t, factor]`.
- **Colour** in linear RGB, above 1 for light that should bloom, with straight alpha. Give one RGBA, or keys `[t, r, g, b, a]` over the life. Before the first key and after the last the colour holds.
- **Billboards** face the camera (`align: 'camera'`) with `rotation` and `spin`, or stretch along the velocity (`align: 'velocity'`, longer by speed × `stretch`) for sparks, rain and tracers.
- **Sprites.** Without `texture` a particle is a round soft dot. With `texture` (an index into the scene's textures, straight alpha) it is that image. With `sheet: { columns, rows, frames?, fps?, randomStart? }` it is a sheet of frames, played at `fps`, or once over the life when `fps` is 0.
- **Lighting.** Particles are emissive by default: their colour is what you see. `lit: true` shades a kind with the scene's environment and its first directional light, with no shadows. Use it for smoke and dust that should darken at night.

## Blending and order

| `blend` | For | Order |
| --- | --- | --- |
| `'additive'` (default) | Fire, sparks, magic, glows: light added to what is behind | None needed |
| `'premultiplied'` | Smoke, dust, debris: hides what is behind by its alpha | Spawn order, or with `sort: true` far to near |

`sort: true` makes the CPU place every particle of each such emitter in view and sort them every frame: about 45 ns per particle (0.55 ms for 10 000, measured under Node on the desktop's i7-12700K), and 4 bytes per particle uploaded. It is shown in `stats.particles.sorted` and `cpuMs.particles`. Use it for thick smoke whose puffs visibly overlap. Thin smoke usually looks right unsorted.

Emitters are drawn far to near, each as a whole, after the scene's blended materials. A particle is not sorted against particles of another emitter or against glass: smoke behind a window draws over the window.

## Soft particles

`soft: 0.5` fades a kind out over the last half metre in front of any surface. Without it a large billboard that cuts into the floor or a wall shows a hard line along the cut. It needs the scene depth, which only the high and ultra tiers have. On a frame where such an emitter is in view, the main pass is drawn in two parts so the particles can read the depth of the first. On the desktop it was measured at +0.07 ms of GPU time at 1920×1080, with 19 MB more of render targets. On low and medium the same kind draws without fading, so the hard line is back.

## Fog

In a scene with fog ([fog](fog.md)) particles are fogged like any blended surface: a puff of smoke fades to the fog colour, and the light of an additive spark fades out. Set `fog: false` on a kind that should stay clear, such as a signal flare.

## Following an instance, and removal

```ts
const torch = scene.spawn('torch');
const flame = p.addEmitter('fire', { attach: torch, offset: [0, 0.4, 0] });   // follows it every frame
// …
p.removeEmitter(flame);         // stops spawning; its particles live out their lives
p.removeEmitter(other, true);   // its particles vanish now, and its slot is free at once
```

An attached emitter reads its instance's position and rotation every frame, after attachments are resolved. When the instance is despawned, the emitter is removed with it and its particles finish their lives. A removed emitter keeps its slot until its last particle dies. With `maxEmitters: 4` and short bursts, removed emitters free their slots after the kind's longest `life`.

## The particle clock

Particles move on the scene's own clock, `scene.particles.time`. It advances by the frame's time multiplied by `timeScale`. With `timeScale = 0` every particle holds where it is and nothing spawns, for a pause menu or a deterministic screenshot. The viewer's `scene=particles` holds it in shot mode. A game that runs at a fixed step (`createEngine({ fixedDt })`) gets the same particles in every run: the randoms are seeded per emitter.

## Cost

- **A scene without `SceneOptions.particles`** pays nothing: no pipeline, buffer, upload or draw. The particle module (38 kB minified, 15 kB with gzip, in a Vite build) is loaded by the first `createScene` that declares particles, so a game without them does not download it.
- **Per kind:** one or two pipelines at load, and `maxEmitters × capacity × 32` bytes of GPU buffer.
- **Per frame, on the CPU,** each emitter is advanced, culled and drawn with one draw call. Each spawned particle costs about 0.15 µs and 32 bytes of upload. A live particle costs nothing, unless its kind is sorted.
- **On the GPU,** each particle is one quad, shaded only where it covers pixels. Large overlapping billboards (smoke, mist) cost overdraw, like any blended surface.

The bench's `particles100k` scene (four fountains of 25 000 live particles, additive) was measured on the desktop's RTX 4070 SUPER, the machine in use:

| | Zorza | three.js (CPU-simulated sprites) | Babylon.js (`GPUParticleSystem`) |
| --- | --- | --- | --- |
| Engine CPU per frame | 0.26 ms, of it 0.11–0.14 ms for particles (832 spawns) | 2.07 ms | 0.51 ms |
| Uploaded per frame | 27 KB | 3.2 MB | uniforms |
| Uncapped frames per second | 2 563 | 405 | 1 905 |

The stats to watch are `stats.particles` and `cpuMs.particles` ([stats](../reference/stats.md#particles)). `dropped` above 0 means a ring is too small for its rate × life: raise `capacity`.
