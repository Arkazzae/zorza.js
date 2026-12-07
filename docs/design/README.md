# Design RFCs

> [!NOTE]
> Every RFC admitted here must serve at least two unrelated game genres without special-casing, and its base path must run without compute shaders ([ARCHITECTURE.md §1](../../ARCHITECTURE.md#1-ground-rules)).

These documents hold architecture proposals for upcoming engine modules and extensions, split out from the main architecture doc. Owner decisions referenced by number below are recorded in [Decisions](../architecture/decisions.md).

| RFC | Module / feature | Current state |
| --- | --- | --- |
| [16: Text and UI](16-text-and-ui.md) | Engine-drawn text and retained UI tree (`src/text/`, `src/ui/`) | HTML anchors built; engine UI planned |
| [17: Atmosphere](17-atmosphere.md) | Analytic sky, height fog, and moving sun (`src/render/`) | Exp² distance fog built; sky/height fog planned |
| [18: Particles](18-particles.md) | Volume emitters, mesh particles, ribbons, compute sim (`src/fx/`) | GPU billboard particles built; extensions planned |
| [19: Vertex deformation](19-vertex-deformation.md) | Named WGSL vertex deformers (`src/render/`, `shaders/`) | Planned (becomes §20 `vertex` hook) |
| [20: Custom shaders and glass](20-custom-shaders.md) | 5-rung shader ladder & refractive glTF glass (`src/render/`, `shaders/`) | Feature word (W), split pass (G2), routing (G1), and glass shading (G3) built |
| [21: Liquids](21-liquids.md) | 7-layer liquids: buoyancy, water, ripples, PBF, SSR | Buoyancy & water volumes built in `physics`; visual layers planned |
| [22: Scene editing](22-scene-editing.md) | Staged atomic runtime scene edits (`SceneOptions.editable`) | Planned (Node prototypes measured) |
| [23: Environments](23-environments.md) | Hemisphere ambient, 16² ambient cube, GPU IBL environments | Built (`scene.ambient`, `createEnvironment`, `parseRgbe`) |
| [24: World streaming](24-world-streaming.md) | Regions and detail levels loaded, swapped and released by view and budget (`src/scene/streaming.ts`) | Scheduler, scene side and pack levels built; public once the scene offers RFC 22's editor |

The [0.6.0 plan](../development/plan-0.6.0.md) brings RFC 20 and RFC 22 together with physics bindings, cameras, picking, region streaming and baked impostors. Its rendering work includes [TAA and SSR](../development/plan-0.6.0.md#temporal-antialiasing-and-screen-space-reflections), WebGL 2 for 3D and native 2D, and an opt-in transparent 3D canvas. Each feature has an acceptance fixture under the [architecture contract](../../ARCHITECTURE.md#1-ground-rules).
