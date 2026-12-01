# RFC 18: Extended particles (`src/fx/`, `shaders/particles.wgsl.ts`)

Core GPU billboard particles (closed-form motion, rings, sorting, soft fade, fog, and attachments) are already built; see [Particles internals](../architecture/fog-and-particles.md). The planned extensions build on the same emitter architecture:

- Volume emitters for rain, snow, and dust motes will wrap a tiled grid around the camera and evaluate motion procedurally with zero per-frame CPU uploads.
- Mesh particles will draw instanced 3D debris and projectiles using the existing closed-form motion equations and ring buffers.
- Ribbons and trails will generate connected camera-facing strips from ring-buffered history points per trail handle.
- An optional compute variant will add stateful GPU particle simulation for world depth/SDF collisions and attractors, paired with a `compat` fallback as required by §1.
- Custom particle fragment effects will plug into [RFC 20](20-custom-shaders.md) rung 1 `unlit` hooks.
- Liquid spray will emit directly from [RFC 21](21-liquids.md) Layer 4 and Layer 5 splash events.
