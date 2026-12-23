# Compute passes API

`zorzajs/compute` adds WebGPU compute passes over declared buffers to a scene, from 0.9.0. The engine never imports it. The [compute guide](../../guides/compute.md) shows the common cases.

```ts
import { createCompute } from 'zorzajs/compute';

const compute = await createCompute(scene, {
  buffers: [{ name: 'heat', fields: { value: 'f32' }, count: 256 }],
  passes: [{ name: 'cool', buffers: { heat: 'read-write' }, wgsl: 'fn compute(c: ComputeIn) { heat[c.index].value *= 0.99; }' }],
});
```

`createCompute(scene, desc)` is a load step, like `prepareViews`: it compiles every pass and makes the buffers, and nothing it compiles counts in `stats.lateCompiles`. A scene holds one set of passes at a time. It rejects with an `EngineError` for a destroyed scene, a second set, a description it refuses, and a scene or engine destroyed before it resolves.

## `ComputeDesc`

<!-- members: zorzajs/compute ComputeDesc -->
| Field | Meaning |
| --- | --- |
| `buffers` | The buffers, one at least |
| `passes` | The passes, in any order |

## `ComputeBufferDesc`

<!-- members: zorzajs/compute ComputeBufferDesc -->
| Field | Meaning |
| --- | --- |
| `name` | A WGSL identifier of up to 64 characters. The pass body reads and writes the buffer by it, as `array<name_element>`. A name that is also an element struct's, such as `x_element` beside `x`, is refused |
| `fields` | The fields of one element, in order: a type name, `[type, length]` for an array, or an object for a struct |
| `count` | Elements, 1 or more |
| `data` | Initial values by field path, such as `position` or `body.velocity`: every element, array entry and component in turn. Fields left out start at 0 |

The types are `f32`, `u32`, `i32`, the `vec2`, `vec3` and `vec4` of each (`vec3f`, `vec2u`, `vec4i`), and `mat4x4f`. Offsets follow the WGSL storage layout: a `vec3` aligns to 16 bytes and takes 12, and an array's stride is its element's size rounded up to its alignment. `compute.layout(name)` returns the offsets in bytes.

## `ComputePassDesc`

<!-- members: zorzajs/compute ComputePassDesc -->
| Field | Meaning |
| --- | --- |
| `name` | A letter followed by up to 63 letters, digits, `_` or `-` |
| `buffers` | The buffers it binds, each `'read'` or `'read-write'`, 8 at most |
| `wgsl` | Declares `fn compute(c: ComputeIn)`, with helpers. `c.index` is the invocation, `c.count` the dispatch size and `c.params` the parameters. `@group`, `@binding` and entry point attributes are refused |
| `params` | Parameters by name and type (`'f32'` to `'vec4f'`), 16 floats at most, each inside one `vec4f` |
| `values` | Their first values; the rest are 0 |
| `dispatch` | Invocations. Without it, the element count of the first `'read-write'` buffer, else of the first buffer |
| `workgroupSize` | Invocations per workgroup, 64 without it |
| `when` | `'frame'` runs it once a frame before the scene is drawn, and is the default. `'manual'` runs it only through `run` |
| `after` | Frame passes it runs after |
| `compat` | What WebGL 2 does: `'refuse'` (the default), `'skip'`, or a function `(c: ComputeCpuIn) => void` |

A pass that reads a buffer runs after every frame pass that writes it. Frame passes that write one buffer must be ordered through `after`, directly or through other passes. A manual pass takes no part in the order.

## `ComputeCpuIn`

What a `compat` function receives, once per dispatch. The engine allocates nothing for the call.

<!-- members: zorzajs/compute ComputeCpuIn -->
| Field | Meaning |
| --- | --- |
| `count` | The dispatch size: loop over it |
| `params` | A live `Float32Array` per parameter; an `f32` is element 0 |
| `buffers` | A `ComputeView` per bound buffer |

<!-- members: zorzajs/compute ComputeView -->
| `ComputeView` field | Meaning |
| --- | --- |
| `count` | Elements |
| `stride` | 32-bit words from one element to the next |
| `f32` | The buffer's bytes as floats |
| `u32` | The same bytes as unsigned integers |
| `i32` | The same bytes as signed integers |
| `offsets` | Words from an element's start to each leaf field |

A `'read'` buffer is not write-protected on the CPU.

## `Compute`

What `createCompute` resolves to. Every method throws an `EngineError` for a name nothing declares, after `remove()`, and on a destroyed scene.

<!-- members: zorzajs/compute Compute -->
| Member | Meaning |
| --- | --- |
| `pass(name)` | The pass's `ComputePass`: live `params` and a writable `dispatch`. Writing a parameter allocates a little; reading a vector allocates an array |
| `run(name)` | Runs one pass at once, in its own submission. It is not timed. On WebGL 2 it calls the pass's function, and does nothing for a skipped pass |
| `write(buffer, data, first)` | Replaces elements from `first` (0) on, before the next frame's passes and before a later `run`. See [Write a buffer](#write-a-buffer) |
| `read(buffer)` | Resolves to a copy of the buffer's bytes. It allocates: use it in tools and checks |
| `layout(buffer)` | `{ stride, count, fields }`, offsets and strides in bytes |
| `lines(buffer, options)` | A line set that draws the buffer. Needs `SceneOptions.lines` |
| `gpu` | The frame passes' GPU time, or `null` on WebGL 2 and where timestamps are off |
| `remove()` | Releases the passes, their buffers and the line sets drawn from them. A second call does nothing |

### Write a buffer

`data` is bytes of whole elements (an `ArrayBuffer` or a typed array), or values by field path. In the second form every list covers the same number of elements, and fields not named become 0.

The buffers and timestamp queries belong to the scene, so [`inspectMemory`](devtools.md) lists them under it, the buffers with labels that start `compute `.

## `ComputeGpuSample`

`compute.gpu` is one live object. A sample arrives a frame or two after its frame.

<!-- members: zorzajs/compute ComputeGpuSample -->
| Member | Meaning |
| --- | --- |
| `spanMs` | From the first frame pass's start to the last one's end |
| `passMs` | Milliseconds of each frame pass by name, 0 for one that did not run |
| `samples` | Samples that arrived |
| `sampleFrame` | The engine frame of the newest sample |
| `beginNs`, `endNs` | The span's raw GPU timestamps |
| `dropped`, `expired` | Frames not measured, and measurements thrown away |
| `view` | Always 0 |

## Draw a buffer as points or segments

`compute.lines(name, options)` returns a [line set](scene.md#points-and-lines) whose records are the buffer. On WebGPU the GPU draws what the pass wrote, and nothing passes through the CPU. On WebGL 2 the engine uploads the buffer after a function writes it.

| `kind` | Element layout | Bytes |
| --- | --- | --- |
| `'points'` (default) | `position` (`vec3f` or `vec4f`) at 0, `color` (`vec4f`) at 16 | 32 |
| `'segments'` | two ends at 0 and 16, two `vec4f` colours at 32 and 48 | 64 |

`ComputeLinesOptions` takes `kind`, `size` (output pixels, 1), `round` (points, `true`), `blend` (`false`; `true` blends by alpha and writes no depth), `count` (the buffer's) and the line set options except `pickable`. Positions are in the set's model space, and colours are linear RGBA. `update()` throws on such a set.

## Limits

`createCompute` checks each of these and names the pass or buffer and the limit.

| Limit | Value |
| --- | --- |
| Storage buffers per pass | 8, or `maxStorageBuffersPerShaderStage` where lower |
| Buffer bytes | `maxStorageBufferBindingSize` and `maxBufferSize` |
| `workgroupSize` | `maxComputeWorkgroupSizeX` and `maxComputeInvocationsPerWorkgroup` |
| `dispatch` | `maxComputeWorkgroupsPerDimension` × `workgroupSize` |
| Parameters | 16 floats |
| Frame passes | 32 |

The WebGL 2 path checks the buffer count and the parameters, and has no device limits to check. WGSL that the device refuses fails `createCompute` with its line in your `wgsl`.
