# Fog and particles internals (§17 & §18 built)

Contracts for the built exponential-squared distance fog (`src/render/fog.ts`) and GPU billboard particle system (`src/fx/`). Upcoming sky/height-fog and particle extensions live in [RFC 17](../design/17-atmosphere.md) and [RFC 18](../design/18-particles.md).

## Exponential squared distance fog (§17 built)

Fog evaluates `f = 1 - exp(-(ρ * d)²)`, where `d = near / max(position.z, 1e-30)` is view depth. The depth matches three.js `FogExp2` and works with MSAA and dynamic resolution. The clear colour supplies the background and `MaterialDesc.fog: false` skips `FEATURE_FOG` (bit 26).

- In HDR, surfaces mix in scene-linear RGB before exposure and tone mapping. Blended surfaces write `(c * a * (1 - f) + fogColor * a * f, a)`. Additive surfaces write `(c * a * (1 - f), 0)`, fading the emitted light.
- In sRGB, the forward pass converts each fragment's straight colour to display RGB, mixes fog, and then premultiplies and blends. Additive surfaces add the fogged colour scaled by the surface alpha, matching the WebGL blend order. Particles use the same scene colour conversion. `FEATURE_DISPLAY_COLOR` (bit 28) selects the forward pass's sRGB variants for all materials. The `rgba16float` targets preserve grading and blending precision before output. On compact HDR adapters the two scene modes use separate target sets, each allocated when first used and reused when switching scenes. The output pass reads display colour directly for grading and dither. HDR scenes meter auto exposure and run bloom.

`sceneColorForDisplay(out, srgb, toneMapper, exposure)` (`post-settings.ts` / `post-tonemap.ts`) inverts exposure, tone mapping (exact analytic for Neutral/ACES/none, bisection to `1e-9` sRGB for AgX), and sRGB encoding. Use it when supplying scene-linear colours from a display reference.

`SceneOptions.fog` appends a 16-byte `FrameFogStruct` (`vec4(r, g, b, density)`) to the frame uniform. For HDR fog, static draws with base material words use their non-fog sort key (`static-world.ts`). This keeps their overdraw order and fixes an initial `+0.31–0.39 ms` 4K `stress` regression. Both `AlphaBlendModeTestFog` and `UnlitTestFog` agree with three.js and Babylon.js. In checks with fog off, 14 viewer scenes match pixel for pixel.

## GPU billboard particles (§18 built)

The base particle system (`src/fx/`, `shaders/particles.wgsl.ts`) uses zero compute shaders and zero per-frame CPU simulation for living particles.

### Storage and spawning

Each particle is a 32-byte spawn record (`2 × vec4`: start position + spawn time, start velocity + 32-bit seed) inside a per-emitter ring buffer (`capacity × 32 B`, total `maxEmitters × capacity × 32 B` in the scene scope, capped at `4,194,304` particles per kind). Full rings drop spawns and increment `stats.particles.dropped`.

Each frame, the CPU advances emitter clocks, spreads new spawns along the emitter's movement path (applying `inherit`), writes only newly born 32 B records (1–2 `writeBuffer` calls across ring wrap), and frustum-culls emitters. `Float64` `scene.particles.time` advances by `dt * timeScale` and wraps modulo `PARTICLE_PERIOD = 1024 s` on the GPU (`0.12 ms` precision indefinitely; max lifetime `256 s`).

### Closed-form shader motion and rendering

`PARTICLE_MOTION_WGSL` (mirrored in `particle-motion.ts` for CPU sorting) hashes the 32-bit PCG seed for lifetime, size, rotation, spin, sprite start frame, and turbulence phase, reading 32-sample size and color curves from the kind uniform. Gravity plus linear drag `k` evaluates in exact closed form via `S = (1 - e^(-kt)) / (kt)` and `R = (1 - S) / (kt)` (12-term Taylor below `kt = 0.5`, exact at `k = 0`). Ground planes solve exact geometric hop series for `bounce ≤ 0.95` and horizontal `friction`, or kill on impact (drag + bounce is refused at load because no closed-form landing time exists). Velocity-aligned quads use the analytical velocity derivative.

Visible emitters render as one instanced 4-vertex strip draw each at the end of the main pass (`LateDraws`, end of Part B when split), depth-tested without depth writes under premultiplied `(one, one-minus-src-alpha)` (additive emits alpha `0`). Lit kinds (`lit: true`) read the scene's ambient cube at level 0 by a normal bent from the view direction towards the billboard corner (the environment's diffuse light and the hemisphere, §23 A1, skipped when `frame.time.w` is 0; before A1 the environment cube's last level) and add the first directional light with a wrapped Lambert. When that light casts, the lit vertex stage reads its cascade at each corner with one comparison tap (shaders/particles-lit.wgsl.ts `sunShadow`), and its text joins the module only then.

Lit kinds also take the lamps and the irradiance grid (`shaders/particles-lit.wgsl.ts`, loaded with the first scene that has a lit kind). The vertex stage reads them at one point per particle, the centre moved into the frustum, through the forward pass's light clusters, where the scene has them.

A lamp's wrap `(1 + n·L) / 2π` is linear in the normal, so any number of lamps becomes a constant and three axis colours, which the fragment stage evaluates. Group 0 of these pipelines is their own: the forward layout shows lights and clusters to fragments only. Each lit kind has a buffer of its emitters' light masks. Setting `sort: true` places and radix-sorts live particles per visible emitter on the CPU (`+4 B/particle` upload; ~45 ns/particle in Node); emitters draw far-to-near and don't cross-sort against other emitters or glass.

Soft particles (`soft > 0`) on `high`/`ultra` tiers request a §20 main-pass split with `readerDepth` and fade over `soft` meters against scene depth (`+0.07 ms` GPU and `+19.4 MB` targets at 1080p on a desktop GPU; ignored on `low`/`medium`). `src/engine.ts` lazily imports `src/fx/` only when `SceneOptions.particles` is present (`+37.9 kB` minified / `15 kB` gzip).

With one sample the depth target stays attached in part B. So WebGPU copies it between the parts (`src/fx/particle-depth.ts`, one copy with that of `sceneDepthAt`), and WebGL 2 blits it.

Kinds with `forces` move the position of a particle's age by up to four pushes and swirls before the vertex stage reads it (`shaders/particles-forces.wgsl.ts`, `src/fx/particle-forces.ts`). Nothing is stored; culling grows an emitter's box by what the forces in reach can do to it.

### Measured performance (desktop GPU, Chrome 158)

`particles100k` (4 fountains × 25,000 live additive particles):

| Metric | Zorza | three.js WebGPU (CPU sprites) | Babylon.js (`GPUParticleSystem`) |
| --- | ---: | ---: | ---: |
| Uncapped FPS | `2,563` | `405` | `1,905` |
| GPU span | `0.20 ms` | `0.27 ms` | `0.33 ms` |
| Engine CPU | `0.263 ms` | `2.065 ms` | `0.505 ms` |
| Upload / frame | `27 KB` | `3.2 MB` | uniforms |

Current limits: world-space only, teleporting smears for one frame, dead particles within the live ring span still invoke the vertex shader, no per-emitter tint, no sprite frame blending, no cross-emitter sorting, no drag + bounce, and uniform-scale instance attachment only.

## Fog distance and cost

The fragment shader reads the fog distance `d` straight from fragment depth, so fog adds no interpolant. Each fogged fragment adds one `exp()`. A scene built without `SceneOptions.fog` compiles no fog variants and adds nothing to the frame uniform.

## Volume march

The volume pass (`SceneOptions.volumes`) clips each march at opaque scene depth, lights it with the ambient cube and the first directional light, and applies HDR scene fog. Under TAA, visible boxes blend with a clamped, reprojected sample of the previous frame. With `glass: true`, rough glass blurs the opaque capture and samples the low-resolution volume at the refracted point.

The first directional light's shadow is read once every `max(1, count / 8)` steps and held for them. The read sits anywhere among those steps by the pixel's dither, so an interval of one step reads at the step itself. Held reads from fixed places drew beam edges as spots in a march of 40 steps.

With `localLightSteps`, each local lighting sample stands for the midpoint of an equal interval of the visible ray. The renderer averages those intervals across the density steps they overlap. Without it, the tier's cadence reuses a jittered density sample for several steps.

With `localLightShadows`, each local light sample projects its point into the light's view (the cube face for a point light) and makes one comparison tap in the shadow atlas, the point moved towards the light by `depthBias` texels. The temporal filter needs no rejection for a moving light: it clamps the old value to the current neighbourhood, so a texel inside a new shadow takes the dark at once, and only texels at the edge blend over a few frames.

## Atmosphere timeline

In the `createAtmosphere` example of the [volumes reference](../reference/api/volumes-and-atmosphere.md#shared-atmosphere), background cover reaches 1 at 88 seconds and hides both fronts. Their circles leave the box by 168 seconds. At about 5,030 seconds the wind exceeds 250 m/s, which moves the noise more than one grid cell per 60 Hz update. Double-precision drift can begin to merge adjacent grid coordinates at about 1.2 billion seconds.
