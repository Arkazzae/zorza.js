# District proxies (HLOD)

Experiment for the 0.9.0 plan row [V3, HLOD](../plan-0.9.0.md#v3-conditional-work-for-large-scenes).

## Question

Seen from far, does one proxy mesh a district beat each building's own resident coarse cut? The plan asks for a lower
whole-frame cost **and** fewer resident bytes, at the same silhouette error.

Base commit: `8a1e3ac9`. Code: [`examples/hlod-experiment/`](../../../examples/hlod-experiment/town.ts). Nothing is in
`src/` or in the package exports.

## What was built

A town of 576 unique buildings in 16 districts, 691,200 source triangles. Both ways cut the same cluster hierarchy
builder at the same object-space error, one pixel at the nearest building:

- **Individual:** each building's coarse cut, with only the vertices it uses.
- **Proxy:** the buildings of a district merged in world space, then cut the same way.

The page checks both silhouettes against the source meshes, with two pixels of tolerance.

## Set-up

Linux 6.18, RTX 4070 SUPER, Chrome 158 under gamescope, 1920 × 1080, one directional light, no shadows, 240 frames, the
card to itself and other builds on the processor. **Times are preliminary.**

```sh
node tools/build.ts
node tools/shot.ts --page examples/hlod-experiment/index.html --size 1920x1080 --frames 2 --timeout 130 \
  --url-params "backend=webgpu&mode=proxy&distance=500"
```

`mode=individual` is the control. `distance` moves the camera and with it the error. The GPU flags are those of
[GPU testing](../gpu-testing.md).

## Results

At 500 m, an error of 0.51 m:

| Measure | Individual | Proxy |
| --- | ---: | ---: |
| Triangles of the cuts | 341,100 | 345,534 |
| Vertex and index bytes | 6,167,448 | 6,247,260 (+1%) |
| Meshes, draw calls | 576, 464 | 16, 16 |
| CPU frame, ms (WebGPU, WebGPU, WebGL 2) | 0.3, 0.3, 0.4 | 0.2, 0.2, 0.2 |
| GPU frame, ms (same runs) | 0.26, 0.17, 1.17 | 0.21, 0.06, 0.99 |
| Silhouette pixels beyond tolerance | 0 | 0 |

At 1,500 m, an error of 1.52 m, one WebGPU run:

| Measure | Individual | Proxy |
| --- | ---: | ---: |
| Triangles of the cuts | 152,400 | 172,726 (+13%) |
| Vertex and index bytes | 2,770,848 | 3,136,716 (+13%) |
| Silhouette pixels beyond tolerance | 2 | 0 |

The GPU times of such a light frame varied three-fold between runs, so they are a direction at most.

## Why

A proxy cannot remove a building: the simplifier keeps every closed part, so merging saves no triangles here. What it
saves is draw calls, about 0.1 ms of processor time in this town. It costs a copy of the geometry. A town of repeated,
instanced buildings would pay far more bytes for that copy than these unique ones do.

## Decision

**Do not adopt.** The proxy lowers the draw count and a little frame time, but it does not reduce resident bytes, which
the plan requires. An application with thousands of unique small meshes can merge a district itself with
[`buildClusterMesh`](../../reference/api/cluster-lod.md).

A proxy that replaces distant parts with new geometry or impostors is a different technique, and was not tried.
