# RFC 18: Extended particles (`src/fx/`, `shaders/particles.wgsl.ts`)

**Status:** Core GPU billboard particles (closed-form motion, rings, sorting, soft fade, fog, attachments) are built ([Particles internals](../architecture/fog-and-particles.md)). The extensions below are planned.

## Planned extensions

1. **Volume emitters:** Camera-wrapping infinite volumes (rain, snow, dust motes) evaluated procedurally from a tiled grid with zero per-frame CPU uploads.
2. **Mesh particles:** Instanced 3D debris/projectiles reusing the same closed-form motion equations and ring buffers.
3. **Ribbons / trails:** Connected camera-facing strips generated from ring-buffered history points per trail handle.
4. **Optional compute variant:** Stateful GPU particle simulation for world depth/SDF collisions and attractors (requires `compat` fallback per §1).
5. **Custom shading (`unlit` hook):** Integrates with [RFC 20](20-custom-shaders.md) rung 1 `unlit` hooks for custom particle fragment effects.
6. **Liquid spray emission:** Integrates with [RFC 21](21-liquids.md) Layer 4/5 splash events.
