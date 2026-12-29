# GPU meshlet selection and a visibility buffer

Experiment for the 0.9.0 plan row [GPU meshlets and a hybrid visibility buffer](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can a compute pass pick the same clusters as [Cluster LOD](../../reference/api/cluster-lod.md) does on the CPU, at the same error? Does a visibility buffer then draw the same picture and motion? And what happens when its list is full?

## Set-up

Base commit `bc1f65d2`. The code is [examples/meshlet-experiment/](../../../examples/meshlet-experiment/main.ts), with nothing in `src/` or in the package exports. It is its own WebGPU renderer and does not use the engine's indirect path.

| File | Contents |
| --- | --- |
| `meshlets.ts` | Cluster records for the GPU, and the per-cluster cut on the CPU as a reference |
| `shaders.ts` | Selection, the two forward paths, the id pass and the resolve |
| `renderer.ts` | Buffers, passes, pass timestamps |
| `cpu-cut.ts` | The engine's own `ClusterDraws` selection, for the comparison |
| `shapes.ts` | Two lumpy tori, one cut out by its texture, in rows |
| `main.ts` | The checks and the timing run |

Chrome 158 on Linux 6.18, RTX 4070 SUPER, inside a headless gamescope session. The computer ran other jobs, so times are preliminary.

```
node --test test/examples/meshlet-experiment.test.ts
node tools/build.ts && node tools/shot.ts --page examples/meshlet-experiment/index.html --url-params "check=1"
node tools/shot.ts --page examples/meshlet-experiment/index.html --url-params "bench=1" --size 1920x1080 --timeout 220
```

The last command is the timing run.

## The three paths

| Name | Selection | Drawing |
| --- | --- | --- |
| lod | The engine's traversal on the CPU | One indexed draw per range, forward shading |
| forward | Compute | Two indirect draws (solid, cut-out), forward shading |
| visibility | Compute | Two indirect draws of ids, then one full-screen shading pass |

A cluster is drawn when its own group is fine enough and the coarser group is not. Each test needs only that cluster's record, so every cluster can be tested at once. The error is projected as the engine projects it.

The hybrid case draws a box outside the cluster path into the same depth, and shades it after the resolve.

## Results

The page's checks ran at 640 × 400 over 40 instances, with a pixel error of 1. All 11 passed, with no GPU error.

| Case | Result |
| --- | --- |
| The cut, compute against the engine | No triangle differs: 497,130 (field), 451,684 (close), 164,582 (far) |
| Picture, lod against forward against visibility | No pixel differs by more than 8 of 255, on two views |
| Cut-out materials, seen close | 245 masked clusters; none of 145,214 covered pixels differs |
| Motion vectors, instances and camera moving | 254,774 pixels, motion up to 10.5 px: worst difference 0.39 px, 2 pixels over 0.25 px |
| Box among the clusters | Hides and is hidden as on the CPU path; no pixel differs |
| List of a third of the need, no guard | 2,735 of 4,102 clusters dropped, 35,537 pixels of holes |
| The same list, with the guard | Nothing dropped; 1,290 clusters at 4× the error; 553 pixels differ at the edges |
| WebGL 2 | No compute passes and no storage buffers: the page says it is unsupported |

The guard first counts the cut at 8 error levels, each twice the last. It takes the finest level that fits, then writes the list. That costs a second selection pass.

## Times

The timing run draws at 1920 × 1080: 384 instances, 54.5 million source triangles. A figure is the sum of the pass times, a median of 32 frames. The card is warmed up first and every row is measured twice; the table gives both rounds.

| View (triangles of the cut) | lod | forward | visibility | visibility with the guard |
| --- | --- | --- | --- | --- |
| field (7.2 million) | 1.50, 1.45 ms | 3.15, 3.31 ms | 1.35, 1.31 ms | 1.40, 1.37 ms |
| close (4.8 million) | 0.75, 0.77 ms | 1.57, 1.53 ms | 0.86, 0.85 ms | 0.90, 0.88 ms |
| far (4.6 million) | 0.84, 0.76 ms | 1.96, 1.79 ms | 1.12, 1.08 ms | 1.21, 1.19 ms |

| Part | Result |
| --- | --- |
| Compute selection | 0.03 to 0.05 ms; with the guard 0.07 to 0.13 ms |
| Full-screen shading pass of the visibility path | 0.06 to 0.09 ms |
| The engine's selection on the CPU | 1.0 to 2.0 ms a frame, for 1,616 to 2,925 draws |
| Every cluster of every instance on one CPU thread | 17.5 ms |
| Culling instances only, not clusters, in compute | Within 0.05 ms of culling both |

A first run without the warm-up gave 6.0 ms for its first row (field, lod), about four times the figure above. It is not used.

- On the card alone the engine's indexed path is as fast as the visibility path or faster, except on the field view.
- The compute paths pull vertices without an index buffer, so a corner shared by several triangles is shaded again for each. This is the likely reason, not isolated here.
- The gain is on the CPU: the selection leaves it. The time to record the CPU path's draw calls was not measured.

## Not done

- No occlusion culling and no test of a cluster's back-facing cone.
- No walk of the hierarchy: every cluster of every instance is tested.
- No software rasteriser for small triangles.
- Rigid instances only: no skinning and no morph targets.
- No shadows, no engine materials, no anti-aliasing.
- One GPU and one browser; no phone and no integrated GPU.

## Cost

The experiment's selection, renderer and shaders are about 890 lines. No current page downloads any of it.

| Memory | Size here |
| --- | --- |
| Visible list, 8 bytes an entry | 2 MB for 262,144 entries |
| Cluster records, 64 bytes a cluster | 279 KB for the two meshes |
| Id target, 4 bytes a pixel | 8.3 MB at 1920 × 1080 |

In the engine a visibility path would also need every material shaded in the resolve, skinned and morphed positions rebuilt there, and another answer for multisampling. None of that was tried.

## Decision (proposal to the owner)

**Do not adopt in 0.9.0.** At the same error the pictures match, but the card's time does not fall enough to pay for a second geometry path.

**Adopt GPU selection later**, if CPU selection or draw calls are what limit a real scene with cluster meshes. It should then walk the hierarchy, test occlusion and keep vertex reuse, and be measured again beside the engine's indirect path.

**Do not adopt the visibility buffer for now.** It beats the forward meshlet path by 1.7 to 2.5 times, but not the engine's own path on two views of three. Its material cost in the engine is large.
