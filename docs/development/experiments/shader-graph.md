# A typed shader graph

Experiment for the 0.9.0 plan row [A typed shader graph](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can a typed node graph in TypeScript compile to the [portable hook subset](../../design/20-custom-shaders.md), for the
kind of effect Three.js users write in TSL? Does it draw what a handwritten hook draws, with the same pipelines, on
WebGPU and WebGL 2? What does it buy over a WGSL string, and what does it cost?

Base commit: `10c74d44`. Code: `examples/shader-graph-experiment/`. Nothing is in `src/` or in the package exports.

## What was built

| File | What it holds |
| --- | --- |
| `nodes.ts` | Nodes typed `f32`, `vec2f`, `vec3f`, `vec4f` and `bool`; operators, swizzles, builtins, inputs, params, textures, helper functions |
| `compile.ts` | A graph to a `HookDesc` (vertex, surface) or a `ScreenHookDesc` (distort, grade, display), plus the params' starting values |
| `evaluate.ts` | A CPU reading of a graph, used by the tests |
| `cases.ts` | Three effects, each as a graph and as a handwritten hook |
| `main.ts` | The page and GPU check |

Nothing in `src/` changed, so a page without the graph downloads and draws what it did. The result is an ordinary hook
description, so `createScene` checks and translates it as it does handwritten text.

```ts
const sway = sin(vertexIn.time.mul(param('speed', 'f32', 2.5))).mul(vertexIn.uv.swizzle('y'));
const { hook, values } = compileMaterialHook({ maxDisplacement: 1, vertex: { position: vertexIn.position.add(vec3(sway, 0, 0)) } });
```

- Adding a `vec3f` to a `vec2f`, reading `.z` of a `vec2f` or giving `base` a `vec2f` does not compile. Lines marked
  `@ts-expect-error` in the test hold this under `npm run typecheck`.
- Structurally equal sub-expressions are one value, once per function. A value used twice gets a `let`. A helper
  function is emitted once per hook.
- A param's value is not in the text. The hook's name is a hash of its description, so equal graphs share a name.
- There is no constant folding.
- Named at compile time: recursion through helpers (the only way to make a cycle, as nodes are immutable), a helper
  reading a stage input or a param, a helper argument used outside it, an input of another stage, derivative sampling
  from `vertex`, params past 12 or 16 floats and two `let`s of one name.

The three effects are a noise dissolve with a lit edge (surface, mask material, four params), wind (vertex, two params,
`user` values) and saturation, tint and vignette (screen grade and display, three params). TSL examples cover effects
of these kinds. No Three.js code was copied.

## Set-up

Linux 6.18, RTX 4070 SUPER, Chrome 158, Node 26. Other builds ran at the same time (load average about 24), so every
time below is preliminary.

```
node --test test/examples/shader-graph-experiment.test.ts
npm run typecheck && node tools/build.ts
node tools/shot.ts --page examples/shader-graph-experiment/index.html --url-params backend=webgl2 --frames 3 --timeout 240
```

The page draws each effect with no hook, the handwritten hook and the graph's hook, and both hooks again with one
value changed. Each picture comes from a fresh engine, 320 × 240, and is read back from the canvas. Pipelines are
`stats.pipelines`. The engine counts no shader modules, so the page wraps `createShaderModule` and the pipeline calls
(`createShader` and `createProgram` on WebGL 2) and counts calls during `createScene` and four frames.

The test compares 300 random surface graphs: the CPU reading against an interpreter of the engine's own parse of the
emitted text. It also compares each graph with its handwritten hook on 200 random inputs. Each hook passes the engine's
check and its GLSL translation.

## Results

Both backends passed every check of the page, with no late compile and no GPU error.

| | WebGPU | WebGL 2 |
| --- | --- | --- |
| Pixels differing, graph against handwritten, each effect | 0 | 0 |
| Largest channel difference | 0 | 0 |
| The same at the changed value | 0 | 0 |
| Late compiles | 0 | 0 |

Each effect also changes the picture against no hook, and by the changed value, in more than 500 pixels.

The cost of the graph's hook equals the handwritten one's. Each cell is `stats.pipelines`, then the pipelines and
shader modules created, then draw calls. The graph and handwritten columns are one.

| Effect | WebGPU, no hook | WebGPU, either hook | WebGL 2, no hook | WebGL 2, either hook |
| --- | --- | --- | --- | --- |
| Dissolve | 18 / 7 / 2 / 3 | 18 / 7 / 5 / 3 | 4 / 4 / 8 / 2 | 4 / 4 / 8 / 2 |
| Wind | 18 / 7 / 2 / 3 | 22 / 11 / 6 / 3 | 2 / 2 / 4 / 2 | 4 / 4 / 8 / 2 |
| Vignette | 18 / 7 / 2 / 3 | 19 / 8 / 4 / 3 | 2 / 2 / 4 / 2 | 3 / 3 / 6 / 2 |

One engine then loaded four dissolve scenes, each with two materials. These are the pipelines and modules each one
created:

| Scene | WebGPU | WebGL 2 |
| --- | --- | --- |
| The graph | 7 and 5 | 4 and 8 |
| The same graph again | 1 and 1 (`post.exposure`, not the hook's) | 0 and 0 |
| Other param values | 0 and 0 | 0 and 0 |
| A literal in place of the `amount` param | 2 and 3 | 1 and 2 |

Two graphs that differ only in param values share every pipeline. A literal makes another hook.

## Text, time and bytes

| Effect | Text, graph | Text, handwritten | First compile | Later compiles |
| --- | --- | --- | --- | --- |
| Dissolve | 687 characters | 661 | 2.1 ms | 0.07 ms |
| Wind | 259 | 295 | 0.3 ms | 0.04 ms |
| Vignette | 342 | 385 | 0.4 ms | 0.06 ms |

Times are from one run under Node on the loaded machine; the first of the three also warms the code. In Chrome, warm
compiles took 0.01 to 0.05 ms in the last run of the page.

Bytes are minified with esbuild 0.28.2 and gzipped. The handwritten figure is the hook description as JSON.

| What a page would carry | Minified | Gzip |
| --- | --- | --- |
| Dissolve as a graph, with the compiler | 11 560 B | 4565 B |
| Three effects as graphs, with the compiler | 12 976 B | 5069 B |
| `nodes.ts` and `compile.ts`, every export | 12 979 B | 4964 B |
| Dissolve handwritten | 804 B | 419 B |
| Three effects handwritten | 1713 B | 759 B |

A page that builds graphs at run time pays about 4 kB gzip once. The output is a plain object, so a build step could
run the compiler in Node and ship the text alone. That was not built.

## What the subset stops

The three effects fit the subset. These limits stop things a TSL user would expect:

- There is no `discard`. The dissolve sets `alpha` to 0 on a mask material.
- A surface hook does not reach the shadow pass, so the dissolved flag casts the shadow of a whole flag. The WebGL 2 picture
  shows it.
- Rung-1 hooks declare no varyings. A graph cannot compute in `vertex` and read in `surface`.
- A vertex hook sees the mesh's own space. It has no world position, so wind cannot vary across the world except
  through `user` values or instance fields.
- A screen hook has no textures, so no noise map or second look-up table.
- `maxDisplacement` is written by hand. A graph cannot bound it, as params and time are open.

The graph itself leaves out parts of the subset: loops, `if`, matrices, integers, the `light` function, the
`surfaceFrame` inputs, `adjustUv` and the input functions of a screen pass chain.

## Against a string

| A graph buys | A graph costs |
| --- | --- |
| A type error in the editor, not at `createScene` | 4 kB gzip and 1 to 2 ms, unless compiled at build time |
| TypeScript functions, loops and conditions that compose an effect | A second language over WGSL, with its own reference pages to keep in step |
| Params declared where they are used, with their starting values | Errors from the engine and the browser name lines of generated text under a name like `graph-1a2b3c4d` |
| One name per description, so equal effects share pipelines without care | Less than WGSL: every builtin and statement must be added to the graph |
| Stage, scope and budget mistakes named in graph terms | A later `adjustUv` or varying needs a change in the graph as well |

The handwritten hooks are as short as the generated ones or close to it. In these three effects the graph removed
none of the thinking: each needed the same inputs, the same budget and the same knowledge of the stages.

Debugging: the text has one `let` for each shared or labelled value, and `.as('n')` names one. Inline expressions can
be long. There is no map from a line of text back to the line of TypeScript that made it.

## Not checked

- No Apple, Safari, Firefox or phone run.
- Float equality was seen on this GPU and driver. Another compiler may round the two texts a last bit apart.
- A graph of constants only is left to WGSL, which refuses some at compile time, such as division by a literal 0.
- Attributes, instance fields, textures and depth reads pass the engine's check and translation in a test. They were
  not drawn.
- Frame time was not measured. Both hooks run the same pipelines.

## Decision

This is a proposal to the owner.

**Do not adopt in 0.9.0.** The graph draws what the handwritten hooks draw and costs no pipeline, so it can be done.
The case for it is weak today. The hook subset is small, its effects are short, and the text a graph saves is near
zero. The plan's comparison is TSL, whose reach comes from what the graph cannot add over hooks: varyings, shadow
stages, loops over buffers and compute. Adopting it would add a second API to document for the same reach as a string.

Revisit when a game needs effects assembled at run time, for example from user choices, or when an editor wants a
node view. Then adopt it as a separate entry, never in a runtime start, after adding loops, `if`, source names in
errors and a build-time compile.
