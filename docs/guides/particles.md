# Particles

GPU-evaluated billboard particles for fire, smoke, sparks, dust, and bursts. The CPU only writes spawn records (32 bytes per newly born particle); the GPU computes every living particle's position, size, and color.

## Declaring kinds and spawning emitters

Declare particle **kinds** up front in `SceneOptions.particles` so pipelines compile and ring buffers allocate during `createScene`. Add, move, burst, and remove **emitters** at runtime with zero allocations:

```ts
const scene = await engine.createScene(content, {
  particles: [
    {
      name: 'fire',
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
    {
      name: 'sparks',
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
  ],
});

const p = scene.particles!;
const brazier = p.addEmitter('fire', { position: [-2.5, 0.6, 0] });
const hit = p.addEmitter('sparks', { rate: 0 }); // burst-only

// On impact (allocation-free):
p.setEmitterPosition(hit, x, y, z);
p.burst(hit, 80);
```

- `addEmitter` returns a generation-checked handle, or `0` when all `maxEmitters` (default `4`) slots are busy. Dead handles are safe no-ops.
- Invalid `ParticleKindDesc` fields fail `createScene` with an `EngineError`. Full field reference: [Particles API](../reference/api/particles.md).

## Shapes and motion

| Behavior | Fields |
| --- | --- |
| Spawn volume | `shape`: `{ kind: 'point' }`, `{ kind: 'sphere', radius, surface? }`, `{ kind: 'box', size: [x, y, z] }`, `{ kind: 'disc', radius }`, `{ kind: 'cone', radius, angle }` |
| Emission cone | `direction` (default `[0, 1, 0]`), `spread` (half-angle in radians; `Math.PI` = omnidirectional) |
| Radial burst | `shape: { kind: 'sphere', radius }`, `radial: true` |
| Speed & emitter velocity | `speed` (number or `[min, max]`), `inherit` (fraction of emitter velocity) |
| Forces | `gravity: [x, y, z]` (m/s²), `drag` (1/s), `turbulence: { amplitude, frequency }` (m, Hz) |
| Ground bounce | `ground: { height, bounce, friction }` (`bounce ≤ 0.95`; requires `drag: 0`) |
| Ground kill | `ground: { height, kill: true }` |

- Particles simulate in world space and interpolate birth positions along a moving emitter's path so fast emitters leave smooth trails rather than clumps.
- Ground bounces solve analytically (exact hop series until rest). Combining `drag > 0` with bouncing is rejected at load.

## Appearance, blending, and sorting

- **Size & color:** `size` (meters, number or range) × `sizeOverLife` `[t, factor]` keys. `color` is linear RGBA (values > 1 drive bloom) or `[t, r, g, b, a]` keys.
- **Orientation:** `align: 'camera'` (with `rotation` and `spin`) or `'velocity'` (stretched by `speed * stretch`).
- **Sprites:** Defaults to a soft circular dot. Pass `texture` (index into `SceneContent.textures`, straight alpha) and optional `sheet: { columns, rows, frames?, fps?, randomStart? }` (`fps: 0` plays once over lifetime).
- **Lighting:** Emissive by default; `lit: true` shades with the environment and first directional light (no shadows).
- **Blending:**
  - `'additive'` *(default)* — fire, sparks, glow; order-independent.
  - `'premultiplied'` — smoke, dust, debris; add `sort: true` for thick overlapping puffs (sorts live particles per emitter on the CPU, +4 B/particle upload). Emitters draw far-to-near after scene blended meshes.
- **Soft particles:** `soft: 0.5` fades billboards over 0.5 m near scene surfaces on `high` and `ultra` tiers (ignored on `low` and `medium`).
- **Fog:** Fogged by default in scenes with fog; set `fog: false` for flares or UI-like effects.

## Attaching, removal, and clock

```ts
const torch = scene.spawn('torch');
const flame = p.addEmitter('fire', { attach: torch, offset: [0, 0.4, 0] });

p.removeEmitter(flame);       // stops spawning; live particles finish naturally
p.removeEmitter(other, true); // clears immediately and frees the emitter slot
```

- Removing a parent instance automatically removes attached emitters (draining live particles). A draining emitter holds its slot until its last particle expires.
- `scene.particles.timeScale = 0` freezes all particle motion and spawning (for pause menus or deterministic screenshots). With `createEngine({ fixedDt })`, per-emitter seeds make particle streams deterministic.

## Performance and stats

- Scenes without `SceneOptions.particles` load zero particle code (lazy-imported) and pay zero cost.
- Memory per kind: `maxEmitters × capacity × 32` bytes of GPU ring buffer.
- Watch `engine.stats.particles` (`emitters`, `live`, `drawn`, `spawned`, `dropped`, `sorted`, `draws`, `uploadBytes`) and `cpuMs.particles`. If `dropped > 0`, raise `capacity` above `rate × maxLife`.

See `examples/viewer/index.html?scene=particles`.
