# Fog and particles internals (§17 & §18 built)

Deep-dive contracts for the built exponential-squared distance fog (`src/render/fog.ts`) and GPU billboard particle system (`src/fx/`). For upcoming sky/height-fog and particle extensions, see [RFC 17](../design/17-atmosphere.md) and [RFC 18](../design/18-particles.md).

---

## Exponential squared distance fog (§17 built)

- **Formula:** `f = 1 - exp(-(ρ * d)²)`, where `d = near / max(position.z, 1e-30)` is view depth (matches three.js `FogExp2`; costs no extra interpolant and works identically with MSAA and dynamic resolution).
- **Linear HDR mixing:** Applied after `shadeSurface` before exposure and tone mapping:
  - Opaque / mask: `mix(color, fogColor, f)`
  - Blended (premultiplied): `(c * a * (1 - f) + fogColor * a * f, a)`
  - Additive: `(c * a * (1 - f), 0)` (fades out rather than becoming a fog-colored disc)
  - Clear color is unfogged; `MaterialDesc.fog: false` skips `FEATURE_FOG` (bit 26).
- **Display-color inversion:** `sceneColorForDisplay(out, srgb, toneMapper, exposure)` (`post-settings.ts` / `post-tonemap.ts`) inverts exposure, tone mapping (exact analytic for Neutral/ACES/none, bisection to `1e-9` sRGB for AgX), and sRGB encoding for porting `WebGLRenderer` colors.
- **Uniform & draw order:** `SceneOptions.fog` appends a 16-byte `FrameFogStruct` (`vec4(r, g, b, density)`) to the frame uniform. Static draws in fogged scenes sort by their non-fog variant key (`static-world.ts`) to keep overdraw order identical (eliminated an initial `+0.31–0.39 ms` 4K `stress` regression).
- **Verification:** `AlphaBlendModeTestFog` and `UnlitTestFog` agree with both references; 14 viewer scenes pixel-identical when off.

---

## GPU billboard particles (§18 built)

Zero-compute, zero per-frame CPU simulation base path (`src/fx/`, `shaders/particles.wgsl.ts`):

### Storage and spawning

- **Spawn record (32 B, 2× `vec4`):** `(startPos.xyz, spawnTime)` + `(startVel.xyz, u32 seed)`.
- **Per-emitter ring buffer:** `capacity × 32 B` (`maxEmitters × capacity × 32 B` in scene scope, max `4,194,304` particles/kind). Full rings drop spawns and increment `stats.particles.dropped`.
- **CPU work:** Advances emitter clocks, emits along the emitter's frame motion path (with `inherit`), writes only newly born 32 B records (1–2 `writeBuffer` calls across wrap), and frustum-culls emitters. Living particles cost zero CPU unless `sort: true`.
- **Clock:** `Float64` `scene.particles.time` (`dt * timeScale`), wrapped modulo `PARTICLE_PERIOD = 1024 s` on GPU (`0.12 ms` precision indefinitely; max lifetime `256 s`).

### Closed-form vertex shader motion

`PARTICLE_MOTION_WGSL` (mirrored in `particle-motion.ts` for CPU sorting):

- PCG seed hash derives lifetime, size, rotation, spin, sprite start frame, and turbulence phase; 32-sample size and color curves live in the kind uniform.
- **Gravity + linear drag `k`:** Exact closed form via `S = (1 - e^(-kt)) / (kt)`, `R = (1 - S) / (kt)` (12-term Taylor below `kt = 0.5`, exact at `k = 0`).
- **Ground plane:** Exact geometric hop series for `bounce ≤ 0.95` + horizontal `friction` (or `kill: true`). Drag + bounce is rejected at load (no closed-form landing time).
- **Turbulence & velocity align:** Sinusoidal per-axis wander plus exact analytical velocity derivative for velocity-stretched quads.

### Rendering, sorting, soft fade, and bundle split

- **Draw:** 1 instanced 4-vertex strip draw per visible emitter at the end of the main pass (`LateDraws`, end of Part B when split), depth-tested without depth writes, premultiplied `(one, one-minus-src-alpha)` (additive emits alpha `0`).
- **Optional CPU sort (`sort: true`):** Places and radix-sorts live particles per visible emitter (`+4 B/particle` upload; `~45 ns/particle` in Node on i7-12700K). Emitters draw far-to-near; particles do not cross-sort between emitters or against scene glass.
- **Soft fading (`soft > 0`):** On `high`/`ultra` tiers, requests a §20 main-pass split with `readerDepth` and fades over `soft` meters against scene depth (`+0.07 ms` GPU and `+19.4 MB` targets at 1080p on RTX 4070 SUPER). Ignored on `low`/`medium`.
- **Lazy import:** `src/engine.ts` dynamically imports `src/fx/` only when `SceneOptions.particles` is present (`+37.9 kB` minified / `15 kB` gzip lazy chunk; zero cost if unused).

### Measured performance (RTX 4070 SUPER, Chrome 158)

`particles100k` (4 fountains × 25,000 live additive particles):

| Metric | Zorza | three.js WebGPU (CPU sprites) | Babylon.js (`GPUParticleSystem`) |
| --- | ---: | ---: | ---: |
| Uncapped FPS | `2,563` | `405` | `1,905` |
| GPU span | `0.20 ms` | `0.27 ms` | `0.33 ms` |
| Engine CPU | `0.263 ms` | `2.065 ms` | `0.505 ms` |
| Upload / frame | `27 KB` | `3.2 MB` | uniforms |

**Known limits of built version:** World-space only, teleporting smears for 1 frame, dead particles within the ring window still invoke the vertex shader, no per-emitter tint, no sprite frame blending, no cross-emitter sorting, no drag + bounce, uniform-scale instance attachment only.
