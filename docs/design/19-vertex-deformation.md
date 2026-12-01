# RFC 19: Vertex deformation (`src/render/`, `shaders/`)

Planned as the `vertex` hook of [RFC 20](20-custom-shaders.md) (step 3).

## Contract

A named WGSL deformation function runs **after skinning** in both the forward and shadow depth vertex shaders. Built-in deformers will cover foliage wind sway, travelling waves, and Gerstner `waves` ([RFC 21](21-liquids.md) Layer 1, driven by the physics world clock). Games can also register their own deformer hooks before scene build (Decision 13).

Per-material deformer parameters live in the deformer's group-1 storage array, indexed by material slot. Deformers read the frame uniform `time` so deterministic `shot=1` runs still produce identical frames.

## Bounds and shadows

Every deformer declares `maxDisplacement` in meters. The engine uses that margin to pad mesh culling bounds so displaced vertices never pop out of the frustum, prevents static merging into immovable chunks, and marks shadow views containing deformed casters as dynamic so cached shadows stay accurate. Deformed meshes don't cast shadows unless explicitly enabled.
