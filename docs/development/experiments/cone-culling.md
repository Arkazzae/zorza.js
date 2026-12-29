# Cone culling of clusters

Experiment for the 0.9.0 plan row [V3, cone culling](../plan-0.9.0.md#v3-conditional-work-for-large-scenes).

## Question

Do normal cones, which drop whole clusters that face away, beat indexed cluster draws without them on the
[dense field](../cluster-gi-0.8.0.md#dense-geometry)?

Base commit: `8a1e3ac9`. Code: [`examples/cone-culling-experiment/`](../../../examples/cone-culling-experiment/cones.ts).
Nothing is in `src/` or in the package exports.

## What was built

Each cluster gets a bounding sphere and a cone of its triangles' normals, from the quantised positions. A cluster is
dropped when the cone proves that every triangle faces away. The test runs in the instance's object space, so it holds
under stretched and mirrored instances. Draws of double-sided materials are left alone.

The [tests](../../../test/examples/cone-culling-experiment.test.ts) check every dropped cluster against the facing of
each triangle in world space. They cover perspective and orthographic cameras, stretched and mirrored instances, and
none of the dropped clusters had a front face.

## Set-up

Linux 6.18, RTX 4070 SUPER, Chrome 158 under gamescope, WebGPU at 1920 × 1080, 100 instances of a million-triangle
mesh, occlusion off, 60 frames. Three alternating pairs, with the card to itself and other builds on the processor.
**Times are preliminary.**

```sh
node bench/cluster-lod/gpu/prepare-production.ts .shots/production
CHROME_FLAGS="$CHROME_FLAGS --enable-webgpu-developer-features" node tools/shot.ts --root .shots/production \
  --page bench/cluster-lod/gpu/production.html --size 1920x1080 --frames 2 --timeout 90 \
  --url-params "backend=webgpu&fixture=field&mode=cones&frames=60"
```

`mode=cluster` is the control. The GPU flags are those of [GPU testing](../gpu-testing.md).

## Results

Medians of three runs each.

| Field, WebGPU | Cluster | With cones |
| --- | ---: | ---: |
| Triangles | 1,586,266 | 1,317,524 (−17%) |
| Draws | 1,239 | 1,996 (+61%) |
| GPU frame, ms | 0.297 | 0.289 (−3%) |
| CPU frame, ms (runs) | 1.0, 1.1, 0.8 | 1.7, 1.5, 1.3 |

The pictures of the last pose are identical in every pixel.

On the terrain, which the camera sees from above, only 1 to 2% of triangles faced away in four poses. That count comes
from the CPU cut; no frame of the terrain was timed. In the field, 109 of 17,314 clusters have normals too wide to
ever be dropped.

## Why it loses

Faces pointing away are already rejected before shading, so a dropped cluster saves only its vertex work, which is
small here. Dropping a cluster splits the joined index ranges, so the draw count grows. The CPU pays for both the test
and the extra draws.

## Decision

**Do not adopt.** It does not beat indexed clusters without cones: the GPU gains 3% and the CPU loses about half a
millisecond. Revisit only with a path that submits clusters without per-range draw calls, such as GPU-driven indirect
draws.

Not measured: WebGL 2 timing, other scenes, other hardware.
