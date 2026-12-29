# Compute passes

A compute pass runs your WGSL over buffers you declare, before the scene is drawn. Use one to move many points on the GPU, and draw them from the buffer it wrote.

Compute passes come from their own entry, `zorzajs/compute`, so a page without them downloads none of it.

```ts
import { createEngine } from 'zorzajs';
import { createCompute } from 'zorzajs/compute';

const canvas = document.querySelector('canvas')!;
const engine = await createEngine(canvas);
const count = 10_000;

const scene = await engine.createScene({ meshes: [], materials: [{ unlit: true }] }, { lines: true });
const compute = await createCompute(scene, {
  buffers: [{ name: 'sparks', fields: { position: 'vec3f', color: 'vec4f' }, count }],
  passes: [{
    name: 'swirl',
    buffers: { sparks: 'read-write' },
    params: { time: 'f32' },
    wgsl: `fn compute(c: ComputeIn) {
      let k = f32(c.index) / f32(c.count);
      let a = k * 200.0 + c.params.time;
      sparks[c.index].position = vec3f(cos(a) * k * 3.0, k * 2.0, sin(a) * k * 3.0);
      sparks[c.index].color = vec4f(1.0, k, 0.1, 1.0);
    }`,
    compat: 'skip',
  }],
});
compute.lines('sparks', { size: 2 });
const camera = engine.createCamera();
engine.start(scene, camera, (_dt, time) => { compute.pass('swirl').params.time = time; });
```

Call `createCompute` while the game loads, as it compiles the passes. `scene.destroy()` releases them, and `compute.remove()` releases them before that.

## Order several passes

Each pass says which buffers it reads and which it writes. A pass that reads a buffer runs after the passes that write it.

```ts
const passes = [
  { name: 'draw', buffers: { state: 'read', dots: 'read-write' }, wgsl: drawWgsl },
  { name: 'move', buffers: { state: 'read-write' }, wgsl: moveWgsl },
  { name: 'wrap', buffers: { state: 'read-write' }, wgsl: wrapWgsl, after: ['move'] },
] as const;
```

The frame runs `move`, then `wrap`, then `draw`. Two passes that write one buffer need `after`, or `createCompute` refuses them. A cycle is refused too.

## Fill a 3D texture

A pass can write a 3D texture that the scene samples: smoke, fire or a distance field. Declare it with `storageTexture`, hand it to a screen pass or a material's hook, and bind it in a pass as `'write'`. For a solver, two textures swap in two passes that `repeats` runs several times. See [Write 3D textures](../reference/api/compute.md#write-3d-textures).

## Run a pass yourself

A pass with `when: 'manual'` runs only when you call it. `read` copies a buffer back, so keep it out of frame code.

```ts
compute.run('settle');
const words = new Float32Array(await compute.read('state'));
const layout = compute.layout('state');
```

`layout.stride` and `layout.fields.position.offset` are in bytes.

## Reset a buffer

`write` replaces elements from an index on. Give it values by field path, as `data` takes them, or raw bytes of whole elements.

```ts
compute.write('state', { position: new Float32Array(count * 3), velocity: startVelocities });
compute.write('state', oneElement, 42);
```

A write lands before the next frame's passes.

## Measure the GPU time

```ts
const gpu = compute.gpu; // null on WebGL 2 and with timestamps off
if (gpu !== null && gpu.samples > 0) console.log(gpu.spanMs, gpu.passMs.swirl);
```

The values are live and arrive a frame or two late. Each frame pass is a compute pass of its own, labelled `compute <name>`, so a [frame capture](../reference/api/devtools.md) lists it.

## Support WebGL 2

WebGL 2 has no compute shaders. Choose what each pass does there with `compat`:

| `compat` | On WebGL 2 |
| --- | --- |
| `'refuse'` (default) | `createCompute` fails and names the pass |
| `'skip'` | The pass never runs, and its buffers keep their initial data |
| a function | The engine calls it once per dispatch, over the same bytes |

```ts
const compat = (c: ComputeCpuIn) => {
  const sparks = c.buffers.sparks;
  for (let i = 0; i < c.count; i++) sparks.f32[i * sparks.stride + 1] += c.params.speed[0];
};
```

Offsets and strides in a function are in 32-bit words.

> [!NOTE]
> A GPU may fuse a multiplication and the addition after it into one rounding. A CPU function that rounds each step with `Math.fround` then differs in the last bits, and the difference can add up over many steps.

See the [compute reference](../reference/api/compute.md) for every field and limit.
