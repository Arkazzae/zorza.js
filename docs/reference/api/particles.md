# Particles API

Exposed on `scene.particles` when `SceneOptions.particles` is provided to `engine.createScene()`. All runtime methods are allocation-free; dead emitter handles are safe no-ops (`0` is never live).

## `Particles`

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `kinds`, `kindIndex` | `readonly string[]`, `(name) => number` | Kind names in `SceneOptions.particles` order; throws `EngineError` if unknown |
| `addEmitter` | `(kind: number \| string, options?: EmitterOptions) => number` | Returns emitter handle, or `0` if all `maxEmitters` slots are in use |
| `removeEmitter` | `(emitter, immediate = false) => boolean` | Kills handle and stops spawning; `immediate: true` clears live particles and frees slot immediately |
| `isEmitterAlive` | `(emitter) => boolean` | Liveness check |
| `setEmitterTransform` | `(emitter, px, py, pz, qx, qy, qz, qw) => void` | Moves emitter (spawns interpolate along frame path and inherit velocity) |
| `setEmitterPosition` | `(emitter, px, py, pz) => void` | Moves emitter keeping rotation |
| `setEmitterRate`, `stopEmitter` | `(emitter, rate)`, `(emitter)` | Adjusts spawn rate (particles/s); `stopEmitter` sets `0` |
| `burst` | `(emitter, count) => void` | Spawns `count` particles on the next frame (drops excess past ring capacity) |
| `attachEmitter`, `detachEmitter` | `(emitter, instance, offset?)`, `(emitter)` | Follow scene instance (`offset`: `[px, py, pz]` or `[px, py, pz, qx, qy, qz, qw]`); drains when parent despawns |
| `timeScale`, `time`, `emitters` | `number` (`1`), readonly `number`, readonly `number` | Clock multiplier (`0` pauses), elapsed particle time (s), active + draining emitter count |

**`EmitterOptions`:** `{ rate?, position?, rotation?, attach?, offset? }`.

## `ParticleKindDesc`

Validated at `createScene` (invalid values throw `EngineError` naming kind and field).

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | required | Unique kind name |
| `capacity` | required | Ring buffer capacity per emitter |
| `maxEmitters` | `4` | Max concurrent emitters (`maxEmitters × capacity ≤ 4,194,304`) |
| `rate` | `0` | Default stream rate (particles/s) |
| `life` | required | Seconds: number or `[min, max]` (`0 < life ≤ 256`) |
| `shape` | `{ kind: 'point' }` | `'point'`, `'sphere'` (`radius`, `surface?`), `'box'` (`size: [x,y,z]`), `'disc'` (`radius`), `'cone'` (`radius`, `angle`) |
| `direction`, `spread`, `radial` | `[0, 1, 0]`, `0`, `false` | Emission axis, cone half-angle (rad), or outward from shape center |
| `speed`, `inherit` | `0`, `0` | Initial speed (m/s, number or range); emitter velocity inheritance share |
| `gravity`, `drag` | `[0, 0, 0]`, `0` | Acceleration (m/s²); linear drag (`1/s`, cannot combine with bouncing `ground`) |
| `turbulence` | none | `{ amplitude, frequency }` (m, Hz) |
| `ground` | none | `{ height = 0, bounce = 0.4 (≤ 0.95), friction = 0.8 }` or `{ height = 0, kill: true }` |
| `size`, `sizeOverLife` | required, `1` | Billboard width (m, number or range) × `[t, factor]` keys (`t ∈ [0, 1]`) |
| `color` | white | Linear RGBA (HDR > 1 allowed, straight alpha) or `[t, r, g, b, a]` keys |
| `rotation`, `spin` | `0`, `0` | Initial angle (rad) and spin (rad/s), numbers or ranges (camera-aligned) |
| `align`, `stretch` | `'camera'`, `0` | `'camera'` or `'velocity'` (length extended by `speed × stretch` m) |
| `blend`, `sort` | `'additive'`, `false` | `'additive'` or `'premultiplied'`; `sort: true` sorts live particles per emitter on CPU |
| `texture`, `sheet` | none | Texture index in `SceneContent.textures`; sprite sheet `{ columns, rows, frames?, fps?, randomStart? }` |
| `soft` | `0` | Depth fade distance in meters (`high`/`ultra` tiers) |
| `lit`, `fog` | `false`, `true` | Shade with the ambient light (environment diffuse + `scene.ambient`) + first directional light; apply scene fog |
