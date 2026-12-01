# RFC 19: Vertex deformation (`src/render/`, `shaders/`)

**Status:** Planned. Integrates as the `vertex` hook of [RFC 20](20-custom-shaders.md) (step 3).

## Contract

- Named WGSL deformation function applied **after skinning** in both forward and shadow depth vertex shaders.
- Built-in deformers: foliage wind sway, travelling wave, and Gerstner `waves` ([RFC 21](21-liquids.md) Layer 1, driven by the physics world clock). Games can register additional deformer hooks before scene build (Decision 13).
- Per-material deformer parameters live in the deformer's group-1 storage array, indexed by material slot.
- Reads frame uniform `time` so deterministic `shot=1` runs reproduce identical frames.

## Bounds and shadows

- Every deformer must declare `maxDisplacement` (meters):
  - Pads mesh culling bounds so displaced vertices never pop out of the frustum.
  - Prevents static merging into immovable chunks.
  - Marks shadow views containing deformed casters as dynamic/moving so cached shadows stay accurate.
- Deformed meshes do not cast shadows unless explicitly enabled.
