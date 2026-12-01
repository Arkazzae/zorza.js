# RFC 17: Atmosphere (sky, fog, and a moving sun) (`src/render/`)

Exponential-squared distance fog is already built (see [Fog internals](../architecture/fog-and-particles.md)). Analytic sky rendering, height fog, and dynamic sun movement are planned extensions in `src/render/`.

## Unified `scene.atmosphere`

A live `scene.atmosphere` record will group the existing `scene.fog` object with sun direction, color, intensity, and sky parameters. Height fog will layer alongside distance fog with an exact formulation that keeps zero branch cost when disabled.

## Analytic sky pass

The sky pass will run only on far-depth pixels (`depth == 0.0` in reverse-Z), using either the built-in analytic sky model or a §20 `background` hook. Pixels already covered by opaque geometry pay nothing.

## Sky-driven ambient light

The analytic sky will feed into [RFC 23](23-environments.md) dynamic environments. Each frame updates one source cubemap face, prefilters double-buffered specular and irradiance levels within a frame budget, and swaps atomically on a single frame.

## Moving sun

Sun direction will quantize to discrete angular steps so slow time-of-day movement doesn't invalidate the static shadow cache every frame. Once baked lightmaps land, they will cross-fade across light layers for multiple sun positions.
