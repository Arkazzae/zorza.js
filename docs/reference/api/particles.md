# Particles API

Declare `particles` in the scene options as a record keyed by kind name or a list of named descriptions. Without it, `scene.particles` is null.

## `Particles`

`scene.particles.kinds` lists the names in declaration order. `timeScale` multiplies the clock speed (default 1, set 0 to pause). Read `time` for elapsed particle seconds and `emitters` for the number of active and draining slots.

## Camera views

A list from `prepareViews` draws particles in every view, on both backends, canvas and texture views alike. Particles move once for each `frame` or `frameViews` call, whatever the number of views. Each view culls, sorts and draws them for its own camera. Soft particles fade against that view's depth.

A view draws an emitter when the emitter's `visibility` bits overlap the view's mask. The parent's bits are not taken over. A hidden emitter is still simulated, so it comes back without a burst. `Engine.frame` draws every emitter. `engine.stats.particles` adds up `drawn`, `sorted`, `draws` and `uploadBytes` over the views.

## `Emitter`

`scene.addEmitter(kind, options?)` takes a kind name and returns an emitter. An unknown name throws. A full kind returns an emitter with `alive === false`. Development builds warn once per full kind. Inactive emitters ignore writes.

| Member | Use |
| --- | --- |
| `position` | `set(x, y, z)`, `copy(v)` or write one component. The first move places the source. Later spawns follow its path. |
| `rotation` | `set(x, y, z, order?)` in radians. The initial order is `XYZ`. |
| `quaternion` | `set(x, y, z, w)` with a unit quaternion. Call `rotation.set` before using individual angles again. |
| `parent` | A live instance of the same scene or `null`. Position and orientation are local when attached. Changing parent retains the local numbers. Removing the parent drains the emitter. |
| `rate` | Particles per second. Zero stops the stream and still allows bursts. |
| `visibility` | Live visibility bits, as an instance's: a camera view draws the emitter when they overlap its mask. Not 0, default 1. The parent's bits are not taken over. Also an `addEmitter` option. |
| `lightMask` | The [lights](#lit-particles) a `lit` kind's emitter takes, as an instance's mask does; live. 32 bits, default `0xffffffff`. Also an `addEmitter` option. |
| `burst(count)` | Queue a nonnegative integer count for the next frame. The ring drops excess particles. While `timeScale` is 0 the count waits, and spawns in the first frame in which the clock runs again. |
| `alive` | True while the source can emit. |
| `remove(options?)` | Returns true on first removal. Existing particles finish their lives and hold the slot. Pass `{ now: true }` to clear them and free it immediately. |

`EmitterOptions` accepts `position`, `parent`, `rate`, `visibility`, `lightMask` and either `rotation` (three angles with an optional order) or `quaternion` (four numbers). The defaults are the origin, no parent, the kind's rate and no rotation.

## Lit particles

From 0.9.0 a `lit` kind takes the ambient light (environment diffuse and `scene.ambient`), the irradiance grid, the point and spot lights, and the first directional light. A light counts when its `channels` overlap the emitter's `lightMask`. Kinds that are not `lit` keep their plain colour.

- A particle shades like a soft ball, with no normal map. A lamp gives `(1 + n·L) / 2π` of its radiance at a normal `n`: half as much from the side as from the front, and nothing from behind.
- Lamps and grid are read once a particle, at its centre. A centre off the screen is read at the nearest point of the screen's edge, so the light clusters hold its lamps.
- A lamp with `castShadows` is shadowed by one comparison sample of its map for each of the particle's four corners.
- A [sun with `castShadows`](#the-suns-shadow-on-particles) shadows them too.
- Area, IES and projector lights count as their spot cone, without their shape, profile or picture.
- The cost is in the vertex stage, per particle and per lamp that reaches it. With light clusters only the lamps of the particle's cluster are walked, on both backends; without them every light of the list is.

### The sun's shadow on particles

From 0.9.0, when the first directional light casts and the tier has cascades, each corner reads them with one comparison sample. A large card gets a soft edge where the shadow crosses it.

- The cascade follows the corner's depth along the view axis, and fades into the next one as on surfaces. Past the last cascade a corner is lit.
- A billboard behind the camera is not drawn. A stretched particle that reaches behind it reads the first cascade there.
- A particle has no surface normal. The corner is moved towards the sun by `normalBias` plus `depthBias` texels, so dust touching a lit wall stays lit.
- The emitter's `lightMask` must overlap the sun's `channels`. A sun at layer intensity 0 adds nothing.
- Each camera view reads the cascades fitted to its own camera, as its surfaces do.
- Particles receive the shadow and cast none.

## Forces

From 0.9.0, a kind with `forces: true` takes a push from a point and a swirl round an axis, which the game sets while it runs. `scene.particles.forces` is null when no kind asks for them. A scene has four.

```ts
const forces = scene.particles!.forces!;
forces.set(0, { kind: 'push', position: [player.x, 1, player.z], reach: 1.5, strength: 0.6 });
forces.set(1, { kind: 'swirl', position: [0, 3, 0], axis: [0, 1, 0], reach: 6, strength: 0.8 });
forces.set(0, null);
```

| `set(index, force)` field | Value |
| --- | --- |
| `index` | An integer from 0 to 3. Forces act in this order, each on the position the one before it left. |
| `kind` | `'push'` or `'swirl'` |
| `position` | Three finite numbers: the centre, in world space |
| `reach` | Metres, 0 or more. A force acts within it, as `(1 − (d/reach)²)²` of its strength; 0 acts nowhere. |
| `strength` | A finite number. Push: metres a particle at the centre moves; negative pulls, at most to the centre. Swirl: radians a second of age. |
| `axis` | Swirl only: three finite numbers, not all 0, of any length; default `[0, 1, 0]` |

`set` copies the numbers and allocates nothing, so one object can be changed and set again every frame. It refuses anything else with an `EngineError`.

- A force moves the position a particle has at its age; nothing is stored. Particles return as soon as the force leaves, and the same values give the same picture.
- A swirl's angle is `strength × age`, so changing its strength makes living particles jump: set a swirl once, and move or ease a push instead.
- Lamps, the sun's shadow, the soft fade and volumes read the moved position. A stretched billboard keeps the direction of its own velocity.
- Forces act after gravity and the ground, so they can move a particle below `ground.height`.
- `sort: true` orders particles by their unmoved positions.

## `ParticleKindDesc`

Validated at `createScene` (invalid values throw `EngineError` naming kind and field).

A scene has no fixed limit on its number of kinds; each takes its own buffers, 32 bytes for each of its `capacity` × `maxEmitters` particles. Kinds that differ only in `ground.height` share their pipelines, so a building takes one kind for each storey.

<!-- members: zorzajs ParticleKindDesc -->
| Field | When left out | Meaning |
| --- | --- | --- |
| `name` | required in lists | Unique kind name |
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
| `volumeFade` | `false` | Fades and scatters each particle through the volume in front of it. Experimental |
| `soft` | `0` | Depth fade distance in meters (`high`/`ultra` tiers with MSAA: with `msaa: 1`, as the [upscaler](upscale.md) asks, edges stay hard) |
| `lit`, `fog` | `false`, `true` | [Shade with the scene's light](#lit-particles); apply scene fog |
| `forces` | `false` | Take the scene's [pushes and swirls](#forces) |
