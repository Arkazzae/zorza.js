# Shaders, hooks, and screen effects API

Portable material hooks, WebGPU custom material definitions, post-pass screen hooks, depth-reading screen hooks. Water is in [its own page](water.md). For core engine, scene, camera, and post APIs, see [Engine](engine.md), [Scene options](scene-options.md), [Scene](scene.md), [Camera, views and labels](camera-and-views.md) and [Post-processing](post-processing.md).

## Portable shader hooks

A hook is WGSL that changes how a material's meshes are drawn, while they keep the engine's lighting, shadows, instancing and batching (RFC 20, rung 1). A scene registers hooks in `SceneOptions.hooks`, and a material names one in `MaterialDesc.hook`:

```ts
const sway = {
  name: 'sway',
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
    let bend = sin(v.time * 2.0 + v.position.x) * 0.05 * v.uv.y;
    return VertexHookOut(v.position + vec3f(bend, 0.0, 0.0), v.normal, v.tangent);
  }`,
  maxDisplacement: 0.05,
  castShadows: true,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'leaf', hook: 'sway' }] }, { hooks: [sway] });
```

| `HookDesc` field | Meaning |
| --- | --- |
| `name` | Unique in the engine for its life: a later scene may register it again only with the same description |
| `receiveIrradianceGrid` | Use the [stock diffuse receiver](gi.md#rendering-the-grid) on a lit opaque or masked hook. Defaults to false. |
| `surfaceFrame` | Experimental. Set to `true` for the active view and the optional `fn adjustUv(u: UvHookIn) -> vec2f` stage described below. Defaults to false. |
| `wgsl` | Any combination of `fn vertex(v: VertexHookIn) -> VertexHookOut`, `fn surface(s: SurfaceHookIn) -> SurfaceHookIn` and `fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f`, with helpers, structs and constants |
| `maxDisplacement` | Required for a vertex hook. Give the maximum distance a vertex can move in mesh units at scale 1, across every input and time. A bound that is too small can hide visible geometry or its shadow. |
| `castShadows` | From 0.9.0 defaults to `true` without `fn vertex` or with positive `shadowOpacity`. Otherwise set it to `true` for shadows that follow the vertex deformation. |
| `shadowOpacity` | From 0.9.0 a lit `blend` material can cast [a partial shadow](#partial-shadows) at `0.25`, `0.5` or `0.75`. Default `0` keeps the usual casting rules. |
| `params` | Default none. Parameters each material sets, by name and type (`'f32'`, `'vec2f'`, `'vec3f'` or `'vec4f'`), at most 12 floats with each parameter inside one `vec4f`. The hook reads them as `v.params.<name>` and `s.params.<name>` |
| `attributes` | Default none. Mesh vertex attributes the hook reads (`MeshDesc.attributes`, from `buildMesh` or a pack), by name and type: `'f32'` for an attribute of size 1 up to `'vec4f'` for size 4, at most 4. The hook reads them as `v.attributes.<name>` and, interpolated across the triangle, `s.attributes.<name>`. From 0.9.0 an entry may also be `{ type, format }` (`HookAttributeDesc`), to hold the stream in fewer bytes: see [Compact attribute formats](#compact-attribute-formats) |
| `textures` | Default none. Names of up to 8 textures the hook samples, each a `texture_2d<f32>` of that name, with `hookSampler`, the material's sampler: `textureSampleLevel` in a vertex hook, `textureSample` in a surface hook. Each material that names the hook gives them (`MaterialDesc.hookTextures`), white where it gives none. They share the fragment stage's sampled textures with the engine's, 16 on most devices: the engine's shaders take 9 (11 with `KHR_materials_specular`), so a hook's material takes 7 (or 5); `createScene` refuses a material past that, naming it |
| `textureTypes` | Default none. From 0.9.0, the shape of a name in `textures`: `'3d'` declares `texture_3d<f32>`, `'2d-array'` declares `texture_2d_array<f32>`. The material must give a typed texture of that shape |
| `instance` | Default none. The instance fields the hook reads (`SceneOptions.instanceFields`), by name and type: the first fields of the scene's layout, in its order. The hook reads them as `v.instance.<name>` and `s.instance.<name>` |

### Partial shadows

For a thin curtain, choose how much light the cloth blocks independently of how opaque it looks. Register the hook in `SceneOptions.hooks` and give the material its name.

```ts
import type { HookDesc, MaterialDesc } from 'zorzajs';

const voile: HookDesc = {
  name: 'voile',
  shadowOpacity: 0.25,
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }',
};
const curtain: MaterialDesc = {
  hook: 'voile', alphaMode: 'blend', alpha: 0.4, doubleSided: true,
};
```

In direct sun the curtain blocks a quarter of the light on the floor. The shadow follows the mesh as its joints move. Texture alpha, material alpha and tint affect the visible cloth only. Set the instance's `castShadows` to `false` to stop casting while it fades away.

The shadow pass writes one, two or three texels in each two-by-two square of the light's map. Filtering smooths the pattern. Overlapping folds cast only the stronger shadow. All sheets with this option sample the same reserved texel in each square, so they receive ordinary shadows and ignore each other. This keeps the folds lit and gives opaque shadows on the cloth a coarser edge.

Positive `shadowOpacity` requires a lit `blend` material. It enables casting even with a vertex hook and cannot be combined with `castShadows: false` on the hook. A static placement needs a single positive scale.

### Ambient and reflected light from a surface hook

From 0.9.0 a surface function may write more fields of `SurfaceHookIn`, for light the game computes itself, such as a room's own irradiance or a reflection probe:

| Field | Replaces | Taken through |
|---|---|---|
| `ambient: vec3f` | The engine's ambient light for this surface: the ambient cube, the environment's irradiance, lightmaps and the irradiance grid | The material's diffuse part and `occlusion`, as the engine's own |
| `reflection: vec3f` | The environment's specular light, the coat's too, whatever the environment and its intensity | The material's specular terms and `occlusion`, as the engine's own |
| `screenReflection: f32` | Nothing. It is the share of the reflection that [screen reflections](screen-effects.md#ambientocclusion-and-screenreflections) may replace | Clamped to 0…1 |

```wgsl
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.ambient = roomIrradiance(s.world, o.normal);
  o.reflection = probeRadiance(s.world, o.normal, o.roughness);
  return o;
}
```

`ambient` and `reflection` start negative, and a fragment that leaves their `x` negative takes the engine's value. Put light that is emitted in `emissive`, which occlusion does not darken. The engine has a field only when the source names it (`.ambient`, `.reflection`, `.screenReflection`), so another hook keeps its shader. A light function reads the values the surface function wrote. An unlit material refuses such a hook.

`ambient` also replaces the scene's own flat or hemisphere light (`SceneOptions.ambient`), which is part of the ambient cube: a hook that wants both adds it itself. `reflection` is the light that arrives, before the material's Fresnel factor. The engine applies that factor and the roughness response, so a value that already holds them counts them twice.

`screenReflection` starts at 1: screen reflections take the place of the whole reflection where a ray hits. 0 keeps the surface's own, and no ray is traced for it. Writing `reflection` alone changes nothing about that, so a reflection probe keeps the screen on top of it. The field has no effect in a scene without `screenReflections()`, on WebGL 2, or on a surface the effect does not reach.

### Values from the surface function to the light function

From 0.9.0 `SurfaceHookIn.custom` (`vec2f`) is for values of the hook's own. The surface function writes it and the light function reads it, for each light, so what is looked up once per fragment is not looked up again per light. It starts at zero and stays there when nothing writes it.

```wgsl
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.custom = vec2f(wetness(s.world), bakedSunlight(s.uv));
  return o;
}
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  let sun = select(1.0, s.custom.y, l.kind == 2u);
  return mix(l.brdf, l.brdf * 0.4, s.custom.x) * l.color * l.shadow * sun;
}
```

The values pass within one fragment and take no varying. A hook that does not name `.custom` keeps its shader.

### The scene behind a blended surface

From 0.9.0 the hook of a blended material (`alphaMode` `'blend'`, `'additive'`, `'premultiplied'` or `'multiply'`) may ask how far away the opaque scene is, for soft edges where a sheet of smoke, water or glow meets a wall. It has the three functions of a [screen hook with depth](#depth-in-a-screen-hook):

| Function | Result |
|---|---|
| `sceneDepthAt(uv: vec2f) -> f32` | The opaque depth at a screen point, top left first. The near plane is 1, the clear value 0 |
| `sceneWorldAt(uv: vec2f, depth: f32) -> vec3f` | The world position of that depth |
| `sceneProject(world: vec3f) -> vec4f` | A world position as `uv * w`, depth and `w` |

```wgsl
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  let uv = p.xy / p.w;
  let gap = length(sceneWorldAt(uv, sceneDepthAt(uv)) - s.world);
  o.alpha = s.alpha * clamp(gap / 0.5, 0.0, 1.0);
  return o;
}
```

In a [clipped view](camera-and-views.md#clip-a-view-at-a-plane) the depth is that view's own: it holds what the view drew, so nothing that the clip plane took away, and `sceneWorldAt` gives the world position as in any view. A frame that skips blended surfaces draws no such surface, and does not split.

The depth is raw, so metres come from `sceneWorldAt`, as above, and never from `near / depth`. A clipped view's depth does not follow the near plane at all: there `sceneWorldAt` still gives the place, and a distant point for depth 0. With a surface frame, `dot(wall - s.world, -s.view)` is the same distance signed. Where nothing lies behind, the depth is 0 and `sceneWorldAt` gives the far plane, or a very distant point with an infinite one.

The limits:

- A frame that draws such a surface splits its main pass and copies or resolves the depth between the parts, on every tier. A frame that draws none does neither.
- Its statics draw one by one like moving instances, not in chunks, and sort by distance with those, not with the blended statics in chunks. A static with a per-axis scale is refused.
- The functions belong to the fragment stage: `fn vertex` may not reach them. Opaque and masked materials, and those with glass or `volumeFade`, are refused by name.
- The depth holds opaque surfaces and [waters](water.md): over a pool it is the water surface, on both backends. It has one sample per pixel: an antialiased edge behind the sheet may differ by a pixel.
- It holds the world, not the instances of a [first-person layer](first-person.md), which are drawn later. Ambient occlusion and screen reflections have run before such a surface.
- Such a hook cannot draw on an instance of that layer, whose projection is not the depth's: the instance is left out and `onError` says so once.
- It is one more texture of the hook: a hook that declares eight textures may not call it, and it counts against the device's limit.

### Textures every hook shares

From 0.9.0 `SceneOptions.hookShared` gives a texture to all the hooks of a scene at once, for a table of lamps or a wear map that every material reads:

```ts
const scene = await engine.createScene(content, {
  hooks: [{ name: 'floor', textures: ['lampTable', 'wear'], wgsl }],
  hookShared: { textures: { lampTable: 3 } },
});
```

The hook declares and samples the name as any of its textures. Every material naming such a hook takes texture 3 of the content for `lampTable`, materials an edit adds too, and its `hookTextures` may not give that name. Changing what the table holds is `scene.writeTextureLayer` on a typed texture.

It counts as a texture of each such material: against the texture limit, and against releases by an edit while a material uses it. On WebGL 2 it takes one texture unit of the hooks that declare it, and none of the others. A shared texture no material uses may be released, after which an edit that adds such a material is refused.

### Values every hook shares

From 0.9.0 a hook declares values that the scene sets once for all of them, such as the sun's direction or a count of lamps. `shared` names them by type, at most 16 `vec4f` a hook, and the hook reads them as `s.globals.<name>` and `v.globals.<name>`:

```ts
import { setHookShared, type HookDesc } from 'zorzajs';

const floor: HookDesc = { name: 'floor', shared: { sun: 'vec3f', lampCount: 'f32' }, wgsl };

const scene = await engine.createScene(content, {
  hooks: [floor, wall],
  hookShared: { values: { sun: [0, -1, 0], lampCount: 12 } },
});

setHookShared(scene, { lampCount: 13 });
```

`setHookShared`, from `zorzajs`, writes every hook of the scene that declares the name. The canvas, camera views and shadows of the next frame read it, so a vertex hook's shadow moves with it. It allocates nothing, and a value that did not change uploads nothing.

The limits:

- Hooks of one scene that declare a name give it one type. `createScene` refuses two, and a name no hook declares is refused there and in `setHookShared`.
- A declared value nobody gave is 0, with a warning in a development build.
- They take no parameter floats, binding or texture unit: they lie in the material table, after its last region. That region costs 480 bytes a material slot, only in a scene with such a hook.
- [Point and line hooks](#point-and-line-hooks) do not read them yet.

### Point and line hooks

A set of [`scene.createLines`](scene.md#points-and-lines) can run a hook's `fn vertex`, which moves each point, segment end and strip vertex on the GPU. Name the hook in `SceneOptions.lineHooks`, then in the options of the set:

```ts
const sway = {
  name: 'sway', maxDisplacement: 0.2, params: { speed: 'f32' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
    let x = 0.2 * sin(v.time * v.params.speed + v.position.y);
    return VertexHookOut(v.position + vec3f(x, 0.0, 0.0), v.normal, v.tangent);
  }`,
} as const;
const scene = await engine.createScene(content, { lines: true, hooks: [sway], lineHooks: ['sway'] });
const reeds = scene.createLines(desc, { hook: 'sway', hookParams: { speed: 2 } });
reeds.hook!.setParam('speed', 3);
```

- The hook works in the set's model space, before its world matrix. Sizes stay in output pixels.
- `v.normal`, `v.tangent` and `v.uv` are 0. `v.user` belongs to the set: `user` in its options, then `set.hook.setUser(x, y, z)`. Neither setter allocates.
- `createScene` refuses a line hook without `fn vertex`. It also refuses one with `fn surface`, `surfaceFrame`, attributes, instance fields, textures or shared values.
- A hooked set cannot be `pickable`, because picking reads the positions you gave.

### Compact attribute formats

From 0.9.0 an attribute's `format` says how its stream is stored on the GPU. The hook reads `f32` to `vec4f` as with `float32`:

```ts
attributes: {
  bounce: { type: 'vec3f', format: 'unorm8x4' },   // 4 bytes a vertex in place of 12
  bend: { type: 'vec2f', format: 'float16x2' },    // 4 bytes in place of 8
  offset: 'vec3f',                                 // float32, 12 bytes
}
```

| `format` | Values a vertex | Bytes a vertex | Holds |
|---|---|---|---|
| `'float32'` (default) | 1 to 4 | 4 each | Any float |
| `'unorm8x4'` | 1 to 4 | 4 | 0 to 1 in steps of 1/255 |
| `'float16x2'` | 1 or 2 | 4 | About 3 decimal digits, up to ±65504 |
| `'float16x4'` | 1 to 4 | 8 | As `float16x2` |

A value the format cannot hold is refused when the scene is created. The mesh's own data may be stored in either form: `compactAttributes(mesh, { bounce: 'unorm8x4' })` from `zorzajs/geometry` returns a mesh whose attributes take fewer bytes in memory, and `--attribute bounce:unorm8x4` does the same in a pack. The hook's `format` decides the GPU stream, whichever form the mesh holds, so give both to save both. Hooks that declare the same attribute with the same size and format share one stream.

With `surfaceFrame: true` the fragment inputs also expose world-space `eye`, `view` (towards the active eye, constant camera back axis for orthographic views), `geometricNormal` before the normal map, `tangent`, and `cameraRight` and `cameraUp`, the active camera's unit right and up axes (the first two rows of its view matrix, the same for every fragment of the view). `cameraRight`, `cameraUp` and the camera's back axis make its view frame: `dot(n, s.cameraRight)` and `dot(n, s.cameraUp)` are a world normal's view-space x and y. Reconstruct the bitangent with `cross(s.geometricNormal, s.tangent.xyz) * s.tangent.w`. The handedness accounts for mirrored placement and back faces. Back faces reverse all three frame axes. The frame uses the primary mesh chart. A collapsed tangent projects to zero.

An optional `fn adjustUv(u: UvHookIn) -> vec2f` receives these fields together with `world`, `uv`, `time`, `user` and the declared parameters, attributes and instance data. It runs once per fragment before the stock color, normal, ORM and emissive samples. They keep the input UV gradients. The surface and light functions still receive the original UV. This prototype requires one common primary placement and rejects alpha masks, independent placements and secondary material UVs. Geometry, shadows and silhouette stay unchanged.

[The portable relief shader](../../../examples/parallax-check/parallax.ts) uses one extra linear height texture and two vec4 parameters. It bounds the ray to twelve steps, refines the crossing, clamps to a padded atlas tile when requested and fades at distance, grazing angles and large footprints. It bypasses missing or 1×1 maps, collapsed charts and zero scale. [The two-camera check](../../../examples/parallax-check/main.ts) uses one material without camera writes.

A helper or a texture must not take a name the engine's shaders declare, those of optional parts such as fog included (`toneMap`, `fogFactor`, `prev`). `createScene` refuses the hook and names it, whether or not the scene has the part.

A material can bend a mesh in `vertex` and use `dpdx`, `dpdy`, `fwidth` or gradient sampling to shade it in `surface`. WebGL 2 includes only the functions each shader stage calls. Common helpers must be legal in each stage that calls them. Derivatives and implicit-LOD sampling (`textureSample`, `textureSampleBias`) reached from `vertex` fail at scene creation with the hook name, line and column. Use `textureSampleLevel` when the vertex stage needs a texture. See the [animated mask and gradients test](../../../examples/hook-render-check/main.ts).

Camera and shadow culling account for the materials actually assigned to the instance, including overrides and subsequent `object.setMaterial` calls. An instance with multiple submeshes uses the largest of their displacements for its shared culling sphere. Other instances of the same mesh keep their own bounds.

- `VertexHookIn` holds `position`, `normal` and `tangent` in the mesh's own space after skinning, `uv`, the frame's `time` in seconds and the instance's `user` values. `VertexHookOut` returns the position, normal and tangent the mesh draws with, in the forward and shadow passes.
- A vertex hook's `uv` is the one `SurfaceHookIn` holds: the mesh's coordinates, with the material's placement and the instance's `uvScale` and `uvOffset`. From 0.9.0 it is not the stored value from 0 to 1. A merged chunk does not change it, as statics with a vertex hook are never merged. On a line it is (0, 0).
- `user` is three numbers per instance: `h.user.set(a, b, c)`, `AddOptions.user` and `StaticInstanceDesc.user` set them (default 0, 0, 0), so instances sharing a mesh, a material and a draw can sway in their own direction or show their own damage. A static with `user` values is drawn instanced, never merged.
- `SurfaceHookIn` holds the surface before lighting: `base`, `alpha`, `normal`, `roughness`, `metallic`, `occlusion`, `emissive`, the world position `world`, `uv`, `time` and `user`. It runs before a mask's alpha test. It does not reach the shadow pass yet, so a masked caster's shadow uses the material's alpha.
- `params` is per material: `MaterialDesc.hookParams` gives the values (`{ wind: [1, 0, 0], strength: 0.3 }`, 0 where unset) and `scene.materials[material].params[name] = value` changes them for every instance and static drawn with the material, its shadow included. Materials that differ only in their values share pipelines and draws. A hook that declares no parameters has no `params` field.
- `attributes` come from the mesh: every mesh drawn with a material naming the hook must have them with the declared sizes, and `createScene`, `scene.add` and `object.setMaterial` refuse one that does not, naming the attribute. A mesh may have attributes the hook does not read. The engine keeps each such hook's attributes in a vertex stream of their own, for every vertex of the scene's meshes of a layout that has a mesh with them (vertices × 4 bytes × the floats the hook reads), so a stream costs memory in proportion to all the scene's vertices of that layout.
- From 0.9.0, a [scene edit](scene.md#scene-edits) may add and replace meshes with attributes. The edit writes them into the hooks' streams, which follow the vertex buffers; no shader is compiled for them.
- `instance` fields come from the instance: `AddOptions.params`, `StaticInstanceDesc.fields`, `h.params[name] = value` and the bulk `scene.fields` view set them, so instances sharing a mesh, a material and a draw can each sway in their own direction, at their own phase and with their own wear. A hook's fields must be the first fields of every scene that registers it, in the same order and types, as its pipelines live for the engine's life: `createScene` refuses a scene whose layout does not start with them, naming the hook. A surface hook's attributes and field `vec4f`s share 6 varyings. A static with `fields` is drawn instanced, never merged.
- The source keeps to a portable subset of WGSL, so the same hook can run on WebGL 2. The subset leaves out `f16`, pointers, atomics, runtime-sized arrays, recursion, `discard`, `textureGather`, comparison and storage textures, 4 × 8 pack functions, `arrayLength`, and workgroup and subgroup operations. `createScene` reports a hook that leaves it, or that WebGPU's compiler refuses, at the hook's own line and column.
- Hooked materials draw with pipelines of their own, compiled while the scene loads. An engine has 341 combinations of hook (or definition) and material features for its life. A [scene edit](scene.md#scene-edits) can add materials that name a hook of the scene. Statics drawn with a vertex hook are never merged, and a scene with casting vertex hooks redraws its shadow maps every frame.
- On WebGL 2 a hook draws as on WebGPU: its vertex, surface and light functions, parameters, vertex attributes, instance fields, textures, user values and shadows; `createScene` refuses what it does not draw there yet, naming the hook. Portable hooks support per-axis instance scale (`MeshDesc.stretch`) and mirrored winding. The vertex function runs in mesh space before the stretch. Normals use the inverse transpose and the tangent sign includes the mirror parity. A hook cannot draw a glass material or a mesh with morph targets, and a hooked material that names a map in `secondaryUv` cannot draw a mesh with a second UV set. `createScene` and `scene.add` refuse those, naming the material. A mesh's attribute values cannot be edited after the scene is built. Instance fields and per-axis instance scale go together in one scene from 0.9.0.

### The light in a light hook

`fn light` runs once for each light that reaches the surface. `LightHookIn` holds `direction`, `view`, `normal`, `NoL`, `NoV`, `color`, `shadow` and `brdf`, and from 0.9.0 says which light it is:

| Field | Type | Meaning |
| --- | --- | --- |
| `index` | `u32` | The light's place in the scene's light list: the number `Light.index` gives. It stays for the light's life; a light added after another was removed may take its number |
| `kind` | `u32` | 0 point, 1 spot, 2 directional. IES and projector lights of `zorzajs/lights` are spots |
| `dist` | `f32` | Distance from the surface to the light's position, in world units; for a shaped light, to the position it was given. 0 for a directional light |

The sun is a directional light: its `index` is its own place in the list, like any light's. Area lights have no light-hook term, and a scene with an area light and a light hook is refused.

Baked visibility for each lamp uses `index`. Here a room's meshes carry how much of each of its four lamps reaches each vertex, and the material names the four:

On a [first-person layer with shadows of its own](first-person.md#shadows-of-its-own), `shadow` is the layer's map and `color` carries the world's share.

```wgsl
// params: { lamps: 'vec4f' }, the four lamps' Light.index; attributes: { visibility: 'vec4f' }.
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  let lamps = vec4u(s.params.lamps);
  let v = s.attributes.visibility;
  let seen = select(1.0, v.x, l.index == lamps.x) * select(1.0, v.y, l.index == lamps.y)
    * select(1.0, v.z, l.index == lamps.z) * select(1.0, v.w, l.index == lamps.w);
  return l.brdf * (l.color * l.shadow * seen);
}
```

## Custom material definitions

A definition is a whole vertex and fragment program (RFC 20, rung 2). It keeps the engine's instancing, batching, draw order, culling, lights, shadows and fog. A scene registers definitions in `SceneOptions.shaders`. A material names one in `MaterialDesc.shader`, with its values in `hookParams` and its textures in `hookTextures`:

```ts
import type { ShaderDesc } from 'zorzajs';

const glow: ShaderDesc = {
  name: 'glow', maxDisplacement: 0, castShadows: true, compat: 'omit',
  params: { tint: 'vec3f' }, varyings: { height: 'f32' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.position.y));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    let lit = shade(f, MaterialSurface(f.params.tint, f.normal, 0.5, 0.0, 1.0, vec3f(0.0)));
    return vec4f(lit * (0.5 + 0.5 * f.varyings.height), 1.0);
  }`,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'pillar', shader: 'glow', hookParams: { tint: [1, 0.6, 0.2] } }] }, { shaders: [glow] });
```

| `ShaderDesc` field | Meaning |
| --- | --- |
| `name` | Unique in the engine among hooks and definitions for its life. A later scene may register it again only with the same description |
| `wgsl` | `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut` and `fn fragment(f: MaterialFragmentIn) -> vec4f`, with any helper functions, structs and constants. A masked definition also has `fn coverage(f: MaterialFragmentIn) -> f32` |
| `maxDisplacement` | Required: how far the vertex program moves a vertex from where the mesh puts it, in the mesh's units at scale 1 (0 when it does not). Culling bounds grow by it |
| `compat` | Required: `'omit'` or the name of a material hook (`SceneOptions.hooks`) that stands in for the definition where it cannot run, as on WebGL 2. Parameters that both declare must have one type |
| `blend` | Default `'opaque'`. `'mask'` draws where `coverage` is at least the material's `alphaCutoff` and discards the rest, in its shadow too. `'premultiplied'` blends the fragment's `(rgb · a, a)`, and its materials draw with the blended ones |
| `cull` | Default `'back'`. `'none'` draws both faces (`f.front`) |
| `castShadows` | Default `false`. For opaque and masked definitions: the shadow pass runs the vertex program with the light's view, and a masked definition's coverage |
| `fog` | Default `true`: in a scene with fog, the fragment's color is fogged as the engine's materials' color is |
| `varyings` | Default none. Values the vertex program hands the fragment program, interpolated, by name and type, 8 at most |
| `params`, `textures` | As `HookDesc.params` (12 floats, `f.params.<name>` and `v.params.<name>`) and `HookDesc.textures` (8, with `hookSampler`) |

- `MaterialVertexIn` holds the vertex's `position`, `normal` and `tangent` in the mesh's space after skinning, its `uv` (with the instance's UV transform applied), the frame's `time`, the instance's `user` values and `params`. `MaterialVertexOut` returns `clip`, the `world` position and `normal` the fragment is lit at, and `varyings`.
- `toWorld(local)`, `toWorldNormal(n)` and `toClip(world)` place a point the way the instance places the mesh. In the shadow pass, `toClip` is the light's.
- `MaterialFragmentIn` holds `world`, `normal` (facing the viewer), `view`, `front`, `time`, `user`, `tint` (the instance's tint, `object.tint`), `params` and `varyings`. `shade(f, s)` lights a `MaterialSurface` (`base`, `normal`, `roughness`, `metallic`, `occlusion`, `emissive`) with the engine's lights, shadows, environment and ambient.
- A masked definition's `coverage` runs before its fragment program, on the same `f`, and the fragment is discarded where the coverage is below the material's `alphaCutoff` (default 0.5). The instance's tint applies only where the definition reads it: to cut and color as the engine's mask materials do, multiply `f.tint.a` into the coverage and `f.tint.rgb` into the color. In the shadow pass the coverage sees the light's fragment: `view` is its normal and `shade` returns `s.base`, so coverage that should cut the same holes in the shadow must not depend on either.
- A material that names a definition takes its blend and cull. It takes no engine textures or extensions. Materials of one definition share pipelines and draws. Values differ per material, and `user` values per instance. A masked definition's materials keep their own `alphaCutoff`.
- On WebGL 2 a definition's program does not run: `createScene` checks the definition as WebGPU does, then draws each material naming it with its `compat` stand-in. A material hook draws it with the definition's blend, cull and fog, and with the material's `hookParams` and `hookTextures` that the hook declares. `'omit'` draws nothing there: its fragments are discarded, so it leaves no color, depth or shadow, though its draws are made, and the engine reports it once through `EngineOptions.onError`.
- Not yet supported: cull `'front'`, procedural geometry, attributes and instance fields, display-space fog, and definitions in scene edits.

A masked definition that dissolves its mesh, and its shadow with it, as a parameter rises:

```ts
const dissolve = {
  name: 'dissolve', blend: 'mask', castShadows: true, maxDisplacement: 0, compat: 'omit',
  params: { cut: 'f32' }, varyings: { uv: 'vec2f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    return vec4f(shade(f, MaterialSurface(vec3f(0.8), f.normal, 0.5, 0.0, 1.0, vec3f(0.0))), 1.0);
  }
  fn coverage(f: MaterialFragmentIn) -> f32 {
    return fract(sin(dot(floor(f.varyings.uv * 32.0), vec2f(12.9898, 78.233))) * 43758.5453) - f.params.cut + 0.5;
  }`,
};
// scene.materials[material].params.cut = t dissolves it over time.
```

## Screen hooks

A screen hook distorts, grades or recolours the image in the existing output draw. A hook that reads depth runs as a draw of its own earlier in the frame instead (see [Depth in a screen hook](#depth-in-a-screen-hook)). Use the same [portable WGSL subset](#portable-shader-hooks) on WebGPU and WebGL 2. The engine translates it to GLSL ES on WebGL 2. Set `SceneOptions.screen` when creating the scene.

```ts
import type { ScreenHookDesc } from 'zorzajs';

const haze: ScreenHookDesc = {
  name: 'haze',
  params: { strength: 'f32' },
  wgsl: `fn distort(c: ScreenHookIn) -> vec2f {
    let wobble = sin(c.uv.y * 40.0 + c.time * 3.0) * c.params.strength;
    return c.uv + vec2f(wobble / c.size.x, 0.0);
  }`,
};
const scene = await engine.createScene(content, { screen: haze, screenParams: { strength: 2 } });
scene.screen!.params.strength = 4;
```

<!-- members: zorzajs ScreenHookDesc -->
| `ScreenHookDesc` field | Meaning |
| --- | --- |
| `name` | Unique among screen hooks in the engine for its life: a later scene may give it again only with the same source and parameters, and shares its pipeline |
| `wgsl` | Any of `fn distort(c: ScreenHookIn) -> vec2f`, `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f` and `fn display(c: ScreenHookIn, color: vec3f) -> vec3f`, with any helper functions, structs and constants |
| `depth` | Optional boolean, defaults to false. Enables [view depth and projection](#depth-in-a-screen-hook) and moves the hook before the temporal resolve, depth of field and bloom. A hook with depth cannot declare `display`. |
| `params` | Default none. Parameters the scene sets, by name and type (`'f32'`, `'vec2f'`, `'vec3f'` or `'vec4f'`), at most 16 floats with each parameter inside one `vec4f`. The hook reads them as `c.params.<name>` |
| `effect` | Set by the factories of [`zorzajs/screen-effects`](screen-effects.md), for a pass of a list only. From 0.9.0 |

The output pass runs the declared functions of a hook without depth in this order.

1. `distort` returns the UV for the scene sample, its sharpening neighbourhood, depth of field and bloom. Vignette, grain and dither stay in place. Later hook functions still receive the original `c.uv`.
2. `grade` receives HDR color after the bloom mix and returns it before vignette, exposure and tone mapping. With display-space fog (`fog.space: 'srgb'`), the forward pass already writes display color, so `createScene` rejects a hook that declares `grade`.
3. `display` receives sRGB color after tone mapping and the color LUT. Grain and dither follow it.

`engine.frame` applies the hook to the whole canvas. With `engine.frameViews`, each canvas view runs it in its own output rectangle, sharing the scene's parameter values. A texture view copies scene-linear color into the target after any requested temporal resolve. It skips lens effects, tone mapping and the screen hook. A pass of a [list](#screen-pass-lists) with `textureViews` runs there too.

`ScreenHookIn.uv` spans the current view from the top left. `size` is the view's output size in pixels. `pixel` is the pixel center measured from the top left of the **canvas**, including any view offset. The hook also receives `time` in seconds and `params` when declared.

`sceneColorAt(uv)` samples the current view's scene color with bilinear filtering, before the output pass mixes in depth of field and bloom. It returns straight color on a transparent canvas.

The engine compiles the hook's output pipeline or program while the scene loads. Names used by the output shader are reserved. On WebGPU, `createScene` reports shader compilation errors relative to the hook source.

### Depth in a screen hook

Set `screen.depth` to `true` for these three functions. A hook's depth flag, parameters and source form one pipeline identity. Canvas views read their own rectangle. Texture views skip this hook.

A hook with depth does not run in the output pass. It runs in a draw of its own at render size, after the forward pass and before the temporal resolve, depth of field and bloom. The draw writes the scene color that those stages and the output pass then read. The hook's functions therefore mean something different from the order above.

- `grade` receives the scene radiance at render size, before the temporal resolve, depth of field, bloom, vignette, exposure and tone mapping.
- `distort` returns the UV at which that draw reads the scene, before the same stages. Depth of field and bloom are applied to the result and do not follow the moved UV.
- `uv` and `size` keep their meaning. `pixel` stays a position in output pixels from the top left of the canvas: the view's offset plus the render pixel's center scaled to the output size.
- `createScene` rejects a hook with depth that declares `display`, because `display` runs on display color after all of those stages.

With temporal antialiasing on, the hook sees the frame's jittered matrices and depth, and the temporal resolve accumulates its result with the rest of the scene. The draw reads a copy of the scene color: one render target of the scene color's size and format, counted in `stats.targetBytes`. It is made with the scene targets the first time a scene with such a hook draws, and stays with them, through resizes, until the engine or view is destroyed. Scenes and engines without a hook that reads depth allocate no copy and run no extra draw.

| Function | Contract |
| --- | --- |
| `sceneDepthAt(uv: vec2f) -> f32` | Read the nearest depth texel within the rendered rectangle, clamped to its edge. UV starts at the top left. The near plane is 1. Clear is 0. |
| `sceneWorldAt(uv: vec2f, depth: f32) -> vec3f` | Unproject using the current view's inverse view-projection. Check for clear before treating the result as geometry. |
| `sceneProject(world: vec3f) -> vec4f` | Return homogeneous screen coordinates. Reject `w <= 0`, then divide XYZ by W for top-left UV and reverse Z. Reject coordinates outside the unit cube before tracing a hit. |

Depth comes from the forward pass after depth-writing surfaces. Everything the forward pass composites without writing depth is already in the color the hook reads: blended surfaces, particles and volumetric media. The hook takes that color as belonging to the depth behind it. WebGPU uses single-sample depth directly or takes the nearest MSAA sample in the shared resolve. WebGL 2 blits depth to a separate texture and the context chooses the MSAA sample. Expect differences at silhouettes. Hooks without depth keep their original bindings and run in the output pass as before.

### Water over an opaque bed

Projects using `createWater` in 0.8.2 should remove the `water` scene option and call [`await createWaters(scene, descriptions)`](water.md) after creating the scene. The experimental water entry supports several surfaces at different heights. The [water guide](../../guides/water-and-atmosphere.md#water-over-an-opaque-bed) shows how to place them and adjust them at runtime.

### Screen pass lists

From 0.9.0 `SceneOptions.screen` also takes a list of `ScreenPassDesc`. Use a list when one effect needs the result of another, a target of its own or the last frame. One hook given without a list draws as before.

```ts
import type { ScreenPassDesc } from 'zorzajs';

const passes: ScreenPassDesc[] = [
  { name: 'bright', output: { scale: 0.5 }, hook: {
    name: 'bright', params: { threshold: 'f32' },
    wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return max(hdr - vec3f(c.params.threshold), vec3f(0.0)); }`,
  }, params: { threshold: 1 } },
  { name: 'glow', inputs: { bright: 'bright' }, hook: {
    name: 'glow',
    wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + brightAt(c.uv).rgb; }`,
  } },
];
const scene = await engine.createScene(content, { screen: passes });
scene.screen!.pass('bright').params.threshold = 1.5;
```

| `ScreenPassDesc` field | Meaning |
| --- | --- |
| `name` | Required, unique in the list: a letter, then up to 63 letters, digits, `_` or `-`. Not `color`, `depth`, `history` or `beforeVolumes` |
| `hook` | Required `ScreenHookDesc`. Its parameters and functions are those of a single screen hook |
| `inputs` | What the hook reads, as `alias: source`: `'color'`, `'depth'`, `'history'`, `'beforeVolumes'`, a pass with an `output`, or `'<pass>@last'`. Each alias declares `fn <alias>At(uv: vec2f) -> vec4f` |
| `output` | The pass's own target: `scale` (up to 1) or `size: [width, height]`, a `format` (`'color'`, `'rgba8unorm'`, `'rgba16float'`, `'r8unorm'`) and `keep`. Without it the pass writes the scene color |
| `stage` | `'before-temporal'` (default), `'after-temporal'` or `'after-output'` |
| `compat` | `'refuse'` (default) makes `createScene` fail where the context cannot run the pass. `'skip'` leaves it out, along with the passes that read it, which need `'skip'` too |
| `history` | Keeps the output for the next frame, per view. Needs `output` |
| `textureViews` | Also runs in views that draw into textures. Not for `'after-output'` |
| `params` | Initial parameter values by name; 0 where unset |
| `textures` | Typed textures the hook samples, by name: each a [`texelTexture`](texels.md) description |

A pass's hook can sample typed textures from 0.9.0. The pass's `textures` names up to 8, such as `{ lut: grade }`, and the hook uses those names: a `texture_3d<f32>` or a `texture_2d_array<f32>`, as the description says. It samples them with `screenSampler`, linear and clamped to the edge. They count against the context's sampled textures. A single screen hook outside a list has none.

A description that `SceneContent.textures` also lists is one texture, which `writeTextureLayer` writes.

**Order.** Passes run by stage, and within a stage in the list's order. An input names a pass that has already run, or a last frame with `@last`. `createScene` checks the whole list and names the pass it refuses: an unknown input, a cycle, a pass that reads what it is drawing, more textures than the context takes, or a format it cannot draw into. It compiles every pass while the scene loads.

**Stages.** `before-temporal` and `after-temporal` passes work on scene-linear color at render size, before depth of field and bloom. In a texture view at a `temporalScale` below 1, `after-temporal` passes work at the view's full size, which the resolve has filled. They use `distort` and `grade`, and cannot declare `display`. `after-output` passes work on the finished picture at the view's output size. They use `distort` and `display`, and cannot declare `grade`.

In every stage `sceneColorAt` reads the color as the pass finds it, and a hook with `depth: true` or a `'depth'` input gets the [depth functions](#depth-in-a-screen-hook). A pass with an `output` stores the returned color with alpha 1; an `r8unorm` target keeps the red channel.

**Before the volumes.** From 0.9.0, an input `'beforeVolumes'` reads the scene color after the opaque surfaces and the sky. No volume and no blended surface is in it yet. A light meter reads it so that thick mist does not turn the picture down.

- Blended and additive surfaces, glass, particles and see-through lines are not in it.
- It means the same with and without a box, so `addVolume` does not move a meter.
- It is at render size. Under temporal antialiasing it is jittered and not resolved.
- Each view that runs the passes gets its own.
- The main pass splits to keep it, which glass does already and then shares. Otherwise it costs a copy of the scene color.
- It needs a tier with exact `opaqueColor` and an HDR target, and a stage before the output pass. Elsewhere `createScene` refuses the pass, or `compat: 'skip'` leaves it out.

**Four values.** From 0.9.0, a pass whose `output.format` is `'rgba8unorm'` or `'rgba16float'` may declare `fn grade` or `fn display` as returning `vec4f`. All four are stored, and a later pass reads them through its input.

```wgsl
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f { return vec4f(light, transparency); }
```

- A pass without an `output`, or with another format, is refused by name.
- With both functions, only `display` returns four.
- The pass's own `'history'` input still reads `.a` as 1 while there is a last frame and 0 while there is none.

**History.** An input `'history'` reads the pass's own output of the last frame. Its alpha is 0 while there is none: on the first frame, after a cut, after a resize, and when the view changes camera or misses a frame. `engine.cut()` cuts the single camera and `list.cut(i)` a camera view. With TAA, frames of a view list drawn between a single camera's own are not missed frames.

**Passes that feed each other.** From 0.9.0 an input `'<pass>@last'` reads what a pass left in the last frame. It names any pass with an `output`, itself too, before or after it in the list. So the first pass of a frame can go on from what the last one left, as a fluid solver does.

```ts
const size = { size: [256, 256], format: 'rgba16float', keep: true } as const;
const solver: ScreenPassDesc[] = [
  { name: 'move', hook: move, output: { size: [256, 256], format: 'rgba16float' }, inputs: { state: 'correct@last' } },
  { name: 'correct', hook: correct, output: size, inputs: { moved: 'move' } },
];
```

- The alias gives all four values as stored, and `vec4f(0.0)` while there are none. A value that is not a finite number reads as `vec4f(0.0)` too.
- A pass read this way draws into two textures by turns. Other passes have one, as before.
- Without `keep` it is empty where `'history'` is: on the first frame, after a cut, a resize, a change of camera or a missed frame.

**Keeping it.** `output.keep` keeps such an output, or a `history`, over `engine.cut()`, `list.cut(i)`, a missed frame and a new view list. It needs a fixed `output.size`. A simulation wants it, since a cut moves the camera and not the world.

A kept output has one copy for each view that runs the passes. It goes by the view's place among the canvas views, or among the views into textures. The single camera is the first canvas view. The copies live until `scene.destroy()`.

**Targets.** Passes whose outputs are not needed at the same time share targets. Each view has its own, counted in `stats.targetBytes`, and `scene.destroy()` releases them.

**Parameters.** `scene.screen.pass(name).params` sets one pass's values. `scene.screen.params` stands for the one pass that declares parameters, and throws when several do. `SceneOptions.screenParams` is refused beside a list.

**Resting a pass.** From 0.9.0 `scene.screen.pass(name).enabled = false` puts a pass of a list to rest, and `true` wakes it (default `true`). It may change between any two frames; camera views follow it. No shader is compiled, and the pass keeps its targets.

```ts
scene.screen!.pass('bright').enabled = fireInView;
```

- A resting pass costs no draw, and one that writes the scene color no copy of it either.
- Its readers get `vec4f(0.0)`. A target of its own is cleared once, a target shared with another pass in every frame it is read.
- With every `'after-output'` pass at rest, the output pass draws straight to the canvas.
- When no running pass reads depth or `'beforeVolumes'`, the frame neither resolves the depth nor splits the main pass for them. The first frame that needs one may make its target, which then stays.
- A `history` or an `@last` output starts empty when its pass wakes, `keep` or not.
- A list whose passes all rest is still a list: the scene keeps its HDR targets and draws an output pass.
- Effects inside the main pass (`ambientOcclusion`, `screenReflections`) and a single hook outside a list cannot rest; setting `false` throws.

[`zorzajs/pass-times`](pass-times.md) gives each pass of a list its GPU time, 0 for a resting one once its frames are read back.

Ready-made antialiasing and motion blur passes are in [screen effects](screen-effects.md).
