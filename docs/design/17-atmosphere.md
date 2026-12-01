# RFC 17: Atmosphere — sky, fog, and a moving sun (`src/render/`)

**Status:** Exponential-squared distance fog is built ([Fog internals](../architecture/fog-and-particles.md)). Analytic sky, height fog, and dynamic sun movement are planned.

## Planned extensions

### Unified `scene.atmosphere`
- Live `scene.atmosphere` record referencing the existing `scene.fog` object plus sun direction, color, intensity, and sky parameters.
- Height fog layered alongside distance fog (exact formulation to preserve zero-branch cost when disabled).

### Analytic sky pass
- Renders only on far-depth pixels (`depth == 0.0` in reverse-Z) using an analytic sky model or a §20 `background` hook.
- Zero shading cost behind opaque geometry.

### Sky-driven ambient light
- Couples the analytic sky to [RFC 23](23-environments.md) dynamic environments: updates 1 source cubemap face per frame, prefilters double-buffered specular/irradiance levels within a frame budget, and swaps atomically on one frame.

### Moving sun
- Quantizes sun direction to discrete angular steps so slow time-of-day progression does not invalidate the static shadow cache every frame.
- Baked lightmaps (when added) cross-fade across light layers for multiple sun positions.
