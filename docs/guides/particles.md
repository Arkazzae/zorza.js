# Particles

Zorza evaluates billboard particles on the GPU. Your CPU code only writes a 32-byte record when a particle spawns; after that, living particles cost zero JavaScript unless you explicitly turn on CPU sorting.

## Kinds and emitters

Declare particle **kinds** up front in `SceneOptions.particles` so pipelines compile and ring buffers allocate during `createScene`. Create an **emitter** for each source and keep it for later bursts. You can also supply a list of kinds with a `name` on each entry.

```ts
const scene = await engine.createScene(content, {
  particles: {
    fire: {
      capacity: 1500,
      maxEmitters: 4,
      rate: 700,
      life: [0.5, 0.9],
      shape: { kind: 'disc', radius: 0.3 },
      speed: [0.6, 1.4],
      spread: 0.25,
      gravity: [0, 2.2, 0],
      drag: 1.2,
      size: [0.25, 0.45],
      sizeOverLife: [[0, 0.5], [0.25, 1], [1, 0.25]],
      color: [
        [0, 5, 3.2, 0.9, 0.9],
        [0.35, 3.5, 0.9, 0.12, 0.8],
        [0.75, 0.35, 0.06, 0.02, 0.35],
        [1, 0, 0, 0, 0],
      ],
    },
    sparks: {
      capacity: 1200,
      rate: 140,
      life: [1.2, 2.2],
      speed: [3, 5.5],
      spread: 0.7,
      gravity: [0, -9.81, 0],
      ground: { height: 0, bounce: 0.45, friction: 0.7 },
      size: [0.025, 0.04],
      align: 'velocity',
      stretch: 0.025,
      color: [[0, 6, 4, 1.5, 1], [1, 0.4, 0.05, 0, 0]],
    },
  },
});

const brazier = scene.addEmitter('fire', { position: [-2.5, 0.6, 0] });
const hit = scene.addEmitter('sparks', { rate: 0 }); // bursts only

// On impact (allocation-free):
hit.position.set(x, y, z);
hit.burst(80);
```

Check `hit.alive` if your scene can run out of emitters. When all `maxEmitters` slots (default `4`) are busy, `scene.addEmitter` returns an inactive emitter. Writes to inactive or removed emitters have no effect. Invalid fields in `ParticleKindDesc` fail `createScene` with an `EngineError` (full table: [Particles API](../reference/api/particles.md)).

## Shapes and motion

| What you want | Fields |
| --- | --- |
| Spawn volume | `shape`: `{ kind: 'point' }`, `{ kind: 'sphere', radius, surface? }`, `{ kind: 'box', size: [x, y, z] }`, `{ kind: 'disc', radius }`, `{ kind: 'cone', radius, angle }` |
| Emission cone | `direction` (default `[0, 1, 0]`), `spread` (half-angle in radians; `Math.PI` is every direction) |
| Radial explosion | `shape: { kind: 'sphere', radius }`, `radial: true` |
| Speed and emitter motion | `speed` (number or `[min, max]`), `inherit` (share of emitter velocity) |
| Gravity, drag, wander | `gravity: [x, y, z]` (m/s²), `drag` (1/s), `turbulence: { amplitude, frequency }` (m, Hz) |
| Floor bounce or kill | `ground: { height, bounce, friction }` (`bounce ≤ 0.95`, needs `drag: 0`) or `{ height, kill: true }` |

Particles live in world space and spread new spawns along the emitter's movement path during the frame, so fast emitters draw smooth trails instead of clumps. Bounces solve analytically as an exact hop series until rest, which is why `drag > 0` and bouncing can't be combined.

## Look, blending, soft fade, and fog

`size` (meters, number or range) multiplies by `sizeOverLife` `[t, factor]` keys. `color` takes linear RGBA (values above `1` trigger bloom) or `[t, r, g, b, a]` keys. Billboards default to camera-facing (`align: 'camera'` with `rotation` and `spin`); switch to `align: 'velocity'` and `stretch` for sparks, rain, and tracers.

Without a `texture`, particles render as soft round dots. Pass a texture index from `SceneContent.textures` (straight alpha) and optional `sheet: { columns, rows, frames?, fps?, randomStart? }` for animated sprites (`fps: 0` plays once over lifetime). Particles are emissive by default; `lit: true` shades smoke, steam and dust with the scene's light.

`'additive'` (the default) works best for fire, sparks, and glows since order doesn't matter. `'premultiplied'` is for smoke, dust, and debris; add `sort: true` only when thick overlapping puffs visibly pop (sorting runs on the CPU per visible emitter and uploads 4 bytes per particle). Setting `soft: 0.5` fades billboards smoothly over 0.5 m near solid surfaces on `high` and `ultra` tiers (ignored on `low` and `medium`). In fogged scenes, particles take fog by default unless you set `fog: false`.

From 0.9.0 `soft` works with `msaa: 1` too, so also beside the [upscaler](../reference/api/upscale.md). In a [clipped view](../reference/api/camera-and-views.md) particles are drawn hard.

## Smoke in a room with lamps

From 0.9.0, [lit particles](../reference/api/particles.md#lit-particles) take point and spot lights, so steam is bright beside a lamp and dark away from it. Give an emitter a `lightMask` to keep the lamps of another room out of it, as you do for instances.

```ts
const steam = scene.addEmitter('steam', { position: [2, 0, -1], lightMask: ROOM_A });
```

A sun with `castShadows: true` [is shadowed on them](../reference/api/particles.md#the-suns-shadow-on-particles), so dust lights up in the beam of a window and stays dim beside it. The sun's shadow reaches as far as its `shadow.distance`; dust beyond it is lit.

## Dust that gives way

A kind with `forces: true` takes [a push and a swirl](../reference/api/particles.md#forces). Set a push where the player is every frame, and dust parts around them and closes behind.

```ts
scene.particles!.forces!.set(0, { kind: 'push', position: [x, y, z], reach: 1.5, strength: 0.6 });
```

## Attaching, removal, and pausing

```ts
const torch = scene.add('torch');
const flame = scene.addEmitter('fire', { parent: torch, position: [0, 0.4, 0] });

flame.remove();       // stops spawning; live particles finish naturally
brazier.remove({ now: true }); // wipes live particles and frees the slot right away
```

The position and rotation are local to the parent. Setting `flame.parent = null` interprets those same values in world space.

> [!NOTE]
> Removing a parent instance removes attached emitters automatically and lets live particles drain. A draining emitter keeps its slot busy until its last particle dies; pass `e.remove({ now: true })` if you need the slot freed immediately.

Set `scene.particles.timeScale = 0` to freeze particles for a pause menu or screenshot. With `createEngine({ fixedDt })`, per-emitter seeds keep particle output deterministic.

## Cost and stats

Scenes without `SceneOptions.particles` don't even load the particle chunk (it's dynamically imported). Each kind allocates `maxEmitters × capacity × 32` bytes of GPU ring buffer. Watch `engine.stats.particles` and `cpuMs.particles`; if `dropped > 0`, raise `capacity` above `rate × maxLife`.

See `examples/viewer/index.html?scene=particles`.
