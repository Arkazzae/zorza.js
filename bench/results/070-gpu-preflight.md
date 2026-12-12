# Hardware checks before the 0.7.0 timing run

On 12 December 2026 Chrome 158.0.8127.107 ran on h3 with Xvfb, a Ryzen 9 9900X, Radeon AI PRO R9700 and RADV Mesa 25.2.8. The [Linux setup](../qualification-070.md) selects one card for Vulkan and ANGLE. The first pass on the tree at `e06f34ca` passed 111 of 114 runs. We repeated the three failed cases on the clean `v0.6.0` tag (`ec9611e1`). The error strings agreed byte for byte, including the reported pixel coordinates and values.

| Case | Finding on both builds | Test change |
| --- | --- | --- |
| Hook derivatives | The two languages differed on 256 pixels. All WebGPU results met the WGSL rule. | Check both backends against analytic gradients, including the explicit fine derivative. See `809f7529`. |
| Displaced material | One green channel differed by one at (155, 101). The CPU and GPU rounded vertex positions differently. | Give the two paths matching inputs and keep the exact image comparison. See `7fe36ec9`. |
| Direct output | The medium case counted nine pixels as interior with a maximum channel difference of two. Those pixels lay on projected box edges. | Intersect projected creases with each pixel footprint. The interior threshold stays at one. A negative test rejects a difference of two on an interior pixel. See `74c54c8f`. |

At `7fe36ec9` seven targeted runs passed with zero GPU errors and no skips. They covered shapes on both backends (21 checks each), hook translation, material shaders (16 WebGPU and 4 WebGL 2 checks), direct output (21 checks) and the post-processing comparison. The following commands replay that selection after the Linux environment is set.

```sh
node tools/build.ts
node tools/gpu-pass.ts --only hook-check,material-shader-check,direct-check,2d-shape-check,post-check
```

Separately, `examples/volume-check` passed nine checks on each backend. These include the [CPU light transport comparison](../../examples/volume-check/reference.ts) through the full box and up to an occluder at its midpoint. This verifies the fixture on the R9700. The volume features remain unqualified for 0.7.0.

The installed package at `6ed8917d` passed twelve runs, one per backend for the sandbox, artillery, tiled surfaces, shapes, bloom and weather examples. The package check forces each backend and the scripted examples exercise their controls.

## Full hardware rerun

The full Chrome matrix at `38e18926` passed 114 of 114 runs on the same host with no skips. It requested WebGPU in 54 runs, WebGL 2 in 53 and automatic selection in seven. The reports recorded zero GPU errors, console errors and uncaught exceptions. These include the three cases above. The renderer and shaders are identical at `5bcba056`.

```sh
node tools/build.ts
node tools/gpu-pass.ts --out .shots/gpu-070
```

## Installed lighting and Firefox

The package built at `38e18926` had SHA-256 `1c411951640a9abc55809dbb5ce0fc807138174126bd70d5bdcb8ac1bdc784ef`. All twelve installed example runs passed again with zero GPU errors and no exceptions. The [installed diffuse GI room](../gi/README.md#installed-candidate) in Chrome passed all 13 checks on each backend, with no GPU errors or late compiles. The two independent reference tests passed in Node. This measures correctness. GI remains experimental.

Firefox 161.0.1 ran the same source revision on h3. All eight launches passed without skips. The WebGPU runs covered the base 2D checks, shapes, data textures, hooks, safe-area framing, volumes and the GI receiver. WebGL 2 ran the base 2D checks.
