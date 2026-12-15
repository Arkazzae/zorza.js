# Design RFCs

> [!NOTE]
> Every RFC admitted here must serve at least two unrelated game genres without special-casing, and its base path must run without compute shaders ([ARCHITECTURE.md §1](../../ARCHITECTURE.md#1-ground-rules)).

These documents hold the design history of engine modules and proposed extensions, split out from the main architecture doc. Owner decisions referenced by number below are recorded in [Decisions](../architecture/decisions.md).

| RFC | Module / feature | Current state |
| --- | --- | --- |
| [16: Text and UI](16-text-and-ui.md) | Engine-drawn text and retained UI tree (`src/text/`, `src/ui/`) | HTML anchors built; engine UI planned |
| [17: Atmosphere](17-atmosphere.md) | Analytic sky, height fog, and moving sun (`src/render/`) | Exp² distance fog built; experimental `createAtmosphere` drives shared fog, clouds and lights; analytic sky planned |
| [18: Particles](18-particles.md) | Volume emitters, mesh particles, ribbons, compute sim (`src/fx/`) | GPU billboard particles built; extensions planned |
| [19: Vertex deformation](19-vertex-deformation.md) | Named WGSL vertex deformers (`src/render/`, `shaders/`) | `vertex` hook built (§20 rung 1); built-in named deformers planned |
| [20: Custom shaders and glass](20-custom-shaders.md) | 5-rung shader ladder & refractive glTF glass (`src/render/`, `shaders/`) | Feature word (W), split pass (G2), routing (G1), glass (G3–G5), rung 1 hooks and rung 2 material definitions built; `background` hook and rungs 3–5 planned |
| [21: Liquids](21-liquids.md) | 7-layer liquids: buoyancy, water, ripples, PBF, SSR | Buoyancy & water volumes built in `physics`; experimental `createWaterScreen` built; other visual layers planned |
| [22: Scene editing](22-scene-editing.md) | Staged atomic runtime scene edits (`SceneOptions.editable`) | Available through `scene.edit()` |
| [23: Environments](23-environments.md) | Hemisphere ambient, 16² ambient cube, GPU IBL environments | Built (`scene.ambient`, `createEnvironment`, `parseRgbe`) |
| [24: World streaming](24-world-streaming.md) | Regions and detail levels loaded, swapped and released by view and budget (`src/scene/streaming.ts`) | Available through [`createWorldStreamer` and `createSceneStreamTarget`](../reference/api/streaming.md) |

The [API reference](../reference/api-reference.md) lists the available entry points. See the [architecture contract](../../ARCHITECTURE.md#1-ground-rules) for the requirements for new features.
