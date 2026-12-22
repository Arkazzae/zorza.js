# GI and ray-tracing proxy (decision C10)

This benchmark tests a fixed-error cut of a mesh's cluster DAG as a proxy for tracing GI rays. The caller passes the selected geometry to the GI producer. Cluster LOD stays in `bench/` for 0.7.2. The renderer does not choose a proxy automatically.

## What the proxy is

`proxyCut(dag, { fraction, maxTriangles })` takes the cut of `gpu/cuts.ts` at error `fraction × R`, where R is the source's bounding-sphere radius (`boundingSphere` of `quality/measure.ts`). A cut holds every cluster whose producing group's error is at most the request and whose parent group's error is above it, so it is crack-free and every point of it lies within its error of the source, and every source point within it of the cut. It comes back as one indexed mesh: f32 positions copied from the DAG, u32 indices in cluster order with the source's winding, and the DAG vertex behind each proxy vertex.

It reports what it returned: the triangles, the requested error, and the error reached, which is the largest error of the groups that produced its clusters. That is at most the request, since group errors are discrete. When the cut at the request holds more than `maxTriangles` (default 32,768, the sweep's budget for a whole scene and the solver's limit when it was measured; the solver takes 262,144 now; pass what other meshes leave of it), it takes the finest coarser cut that fits and sets `coarsened`, with an error above the request. When even the root clusters do not fit, it throws. A DAG that fell back to its source (no clusters) gives the source if it fits.

## The gate, made measurable

C10's gate asked that the field traced against the proxy differ from the field traced against the full mesh by less than the solver's frame-to-frame noise. The solver is deterministic between updates, so its sampling error stands in for that noise (`gate.ts`):

- **S**: the full mesh's field with the solver's rays, against the same scene traced with another ray set of the same size. The solver has no control for its directions, so `field.ts` repeats its bake on `src/gi/trace` with a `turn`: one seeded uniform rotation per probe, applied to the solver's Fibonacci directions before the probe's own turn about y. S is the smallest over three turns.
- **X**: the proxy's field against the full mesh's, same rays and everything else.
- Each is measured as the relative RMS of the irradiance (all 18 values of every active probe) and as the worst probe (its difference over the RMS of a probe's irradiance, so a dark probe does not divide by its own light), over the whole field and over the "near" probes: those the mesh changes at all, found against the room without it.
- **Paired**: S's worst probe is usually a bright probe the mesh barely touches, so a large change at a dim probe beside the mesh can pass the four figures. Each near probe's difference is also compared with its own sampling error (RMS over the turns, floored at 1% of the typical probe).

The gate passes when all four X / S are at most 1 and no near probe differs by more than its own sampling error (paired figure at most 1). The default needs all five at most 0.5. The root cut of the 20,000-triangle sphere (160 triangles) shows why the paired figure is there: its four figures are at most 0.57 on the 1.5-cell sphere, its paired figure 1.28.

**The reference path.** When the tables were measured the meshes were above the solver's limit of 32,768 triangles for a whole scene (it takes 262,144 now), so splitting them into parts under the limit was not possible either. `bakeField` repeats `createDiffuseGi(...).bake()` without bounce generations line for line, on the same `DiffuseMesh`, `ProbeScene` and `ProbeRayQuery`. With the solver's rays it gives the solver's irradiance, visibility and offsets bit for bit on the 20,000-triangle sphere at 1.5 and 4 cells (the latter with probes moved out of the sphere) and the ring pressed into the wall (`test/cluster-lod/proxy-gate.test.ts`). Every field in the tables comes from it.

**Scenes** (`scenes.ts`) are the GI room of `bench/gi` in its open red state (13 × 6 × 9 probes, a cell of 0.6 m, one point light), with one dense mesh placed where the light reaches it, single-sided unless stated:

| scene | mesh, size, place | what it tests |
| --- | --- | --- |
| sphere 1.5 cells | `gpu/fixtures.ts` sphere, 81,920 triangles, 0.9 m across at (−3.0, 1.0, 1.4), green | an occluder lit from above: it shadows probes and the receiver below it and bounces green |
| sphere 0.25 cells | the same, 0.15 m across | a small mesh few rays reach |
| sphere 4 cells | the same, 2.4 m across at (−2.4, 0.6, 1.2) | probes inside the mesh, which the solver moves out past the nearest back face |
| torus 1.5 cells | `gpu/fixtures.ts` torus, 100,000 triangles, 0.9 m across at (−3.0, 1.0, 1.4), orange | a ring seen through its hole |
| torus 4 cells | the same, 2.4 m across at (−2.4, 0.6, 1.2) | probes in the hole and inside the tube |
| torus on the wall | the same, 1.8 m across, hole facing the room, its back 1 cm into the receiver wall | a concave pocket closed where it meets the wall |
| tube on the wall | `quality/fixtures.ts` tube, 100,352 triangles, double-sided, about 1 m wide and 2.1 m long, its back end 1 cm into the wall | a thin open shell with probes inside it |
| sealed torus | the ring on the wall with a 5 cm plate pressed 1 cm into its front and a light inside the hole | a proxy more than 1 cm inside the surface could open the seal (see Limits) |

## Results at 64 rays

These results compare fields on all eight dense scenes using the default 64 rays per probe.

**S**, the solver's sampling error, smallest over three turns (relative RMS and worst probe, field and near):

| scene | near probes | field RMS | field worst | near RMS | near worst |
| --- | --- | --- | --- | --- | --- |
| sphere 1.5 cells | 294 | 0.285 | 0.917 | 0.241 | 0.634 |
| sphere 0.25 cells | 26 | 0.272 | 0.857 | 0.181 | 0.390 |
| sphere 4 cells | 468 | 0.267 | 0.919 | 0.248 | 0.759 |
| torus 1.5 cells | 234 | 0.279 | 0.922 | 0.226 | 0.626 |
| torus 4 cells | 382 | 0.275 | 0.868 | 0.241 | 0.654 |
| torus on the wall | 313 | 0.280 | 0.878 | 0.236 | 0.608 |
| sealed torus | 602 | 0.148 | 0.491 | 0.146 | 0.458 |
| tube on the wall | 404 | 0.269 | 0.872 | 0.240 | 0.675 |

**Triangles of each cut** (sources 81,920, 100,000 and 100,352), with the error reached over R. Neighbouring fractions often reach the same cut, since group errors are discrete:

| fraction | sphere | torus | tube |
| --- | --- | --- | --- |
| 1/16 | 318 (3.5e-2) | 390 (4.4e-2) | 195 (2.9e-2) |
| 1/32 | 638 (1.9e-2) | 780 (2.6e-2) | 195 (2.9e-2) |
| 1/45.3 | 638 (1.9e-2) | 1,560 (1.6e-2) | 391 (1.5e-2) |
| 1/64 | 1,278 (1.1e-2) | 2,392 (1.3e-2) | 391 (1.5e-2) |
| 1/90.5 | 1,278 (1.1e-2) | 3,120 (7.7e-3) | 782 (7.7e-3) |
| **1/128** | **2,556 (6.5e-3)** | **3,120 (7.7e-3)** | **782 (7.7e-3)** |
| 1/256 | 5,112 (3.2e-3) | 6,244 (3.5e-3) | 2,388 (3.7e-3) |
| 1/512 | 10,228 (1.5e-3) | 12,492 (1.8e-3) | 5,418 (1.7e-3) |
| 1/724 | 12,020 (1.4e-3) | 18,626 (1.3e-3) | 6,266 (1.1e-3) |
| 1/1024 | 20,468 (6.4e-4) | 24,988 (7.7e-4) | 10,697 (9.4e-4) |
| 1/2048 | 31,768 at the limit (5.2e-4) | 32,294 at the limit (5.7e-4) | 13,487 (4.6e-4) |

**The gate**: the largest of the four X / S, then the paired figure. Bold fails the gate (above 1):

| fraction | sphere 1.5 | sphere 0.25 | sphere 4 | torus 1.5 | torus 4 | torus on wall | sealed torus | tube on wall |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1/16 | **0.27 / 1.21** | 0.05 / 0.09 | 0.30 / 0.73 | 0.25 / 0.52 | **0.39 / 1.93** | 0.26 / 0.48 | 0.53 / 0.81 | **0.95 / 1.67** |
| 1/32 | 0.07 / 0.24 | 0.03 / 0.03 | 0.29 / 0.92 | 0.17 / 0.30 | 0.18 / 0.58 | **0.53 / 1.85** | 0.10 / 0.16 | **0.95 / 1.67** |
| 1/45.3 | 0.07 / 0.24 | 0.03 / 0.03 | 0.29 / 0.92 | 0.09 / 0.41 | 0.08 / 0.42 | 0.42 / 0.87 | 0.10 / 0.15 | **0.48 / 1.73** |
| 1/64 | 0.03 / 0.33 | 0.03 / 0.04 | 0.18 / 0.92 | 0.15 / 0.41 | 0.06 / 0.20 | 0.19 / 0.39 | 0.18 / 0.27 | **0.48 / 1.73** |
| 1/90.5 | 0.03 / 0.33 | 0.03 / 0.04 | 0.18 / 0.92 | 0.09 / 0.41 | 0.06 / 0.20 | 0.19 / 0.39 | 0.18 / 0.27 | 0.04 / 0.18 |
| **1/128** | **0.05 / 0.15** | **0.01 / 0.02** | **0.07 / 0.14** | **0.09 / 0.41** | **0.06 / 0.20** | **0.19 / 0.39** | **0.18 / 0.27** | **0.04 / 0.18** |
| 1/256 | 0.02 / 0.09 | 0.01 / 0.01 | 0.03 / 0.06 | 0.09 / 0.41 | 0.05 / 0.25 | 0.06 / 0.13 | 0.09 / 0.14 | 0.02 / 0.16 |
| 1/512 | 0.05 / 0.15 | 0.01 / 0.02 | 0.05 / 0.10 | 0.03 / 0.13 | 0.04 / 0.22 | 0.05 / 0.12 | 0.03 / 0.05 | 0.02 / 0.05 |
| 1/1024 | 0.01 / 0.04 | 0.00 / 0.01 | 0.02 / 0.05 | 0.03 / 0.07 | 0.03 / 0.08 | 0.02 / 0.07 | 0.05 / 0.08 | 0.01 / 0.05 |
| 1/2048 | 0.01 / 0.03 | 0.01 / 0.01 | 0.02 / 0.06 | 0.03 / 0.08 | 0.03 / 0.08 | 0.02 / 0.07 | 0.06 / 0.09 | 0.01 / 0.05 |

The full four figures, probes moved and activity changes for every cut are in the output of `run.ts sweep`.

## The default: 1/128

`DEFAULT_PROXY_FRACTION` is 1/128: the largest fraction on the ladder 2^(−k/2), from 1/8 to 1/4096, at which it and every finer one pass with all five figures at most 0.5 on all eight scenes at 64 rays per probe (`run.ts default`). At 1/128 the worst is the 1.5-cell torus, paired 0.41, and the ring on the wall, X / S 0.19. The proxy is 2,556, 3,120 and 782 triangles, 0.8 to 3.1 % of the source.

- 1/90.5 passes the gate too, but the 4-cell sphere's paired figure is 0.92 there, with no margin.
- Above it the gate itself fails: the tube at 1/45.3 and 1/64 (391 triangles, paired 1.73), the ring on the wall at 1/32 (780 triangles, paired 1.85), and the 4-cell torus and 1.5-cell sphere at 1/16. Each time the four figures stay below 1 and one or two near probes change by more than their own sampling error. The four figures alone would have allowed 1/45.3.

## Choosing a fraction at 256 rays

At 256 rays per probe the sampling error is smaller. A change in irradiance that passed at 64 rays can now exceed a probe's own sampling error. For these eight dense scenes use `fraction: 2 ** -9.5` (about 1/724 of the radius) at 256 rays. This is the coarsest tested request at which all eight scenes and every finer request pass the 0.5 margin. The literal `1 / 724` gives the same positions and indices on these three DAGs.

Each cell shows the largest of the four X / S ratios and the paired figure at 256 rays. Bold cells exceed 0.5. At 1/128 the four ratios alone would have accepted all eight scenes. The paired figure catches four failures.

| Scene | 1/128 | 1/512 | 1/724 |
| --- | ---: | ---: | ---: |
| Sphere 1.5 cells | 0.094 / 0.390 | 0.049 / 0.211 | 0.049 / 0.211 |
| Sphere 0.25 cells | 0.018 / 0.094 | 0.008 / 0.044 | 0.008 / 0.014 |
| Sphere 4 cells | **0.366 / 1.865** | **0.157 / 1.285** | 0.069 / 0.222 |
| Torus 1.5 cells | 0.057 / 0.304 | **0.268 / 0.638** | 0.036 / 0.132 |
| Torus 4 cells | **0.407 / 1.221** | **0.425 / 1.204** | 0.048 / 0.166 |
| Torus on the wall | **0.400 / 1.246** | **0.103 / 1.246** | 0.027 / 0.067 |
| Sealed torus | 0.187 / 0.448 | 0.111 / 0.267 | 0.121 / 0.290 |
| Tube on the wall | **0.305 / 4.280** | 0.044 / 0.189 | 0.044 / 0.189 |

Use the same `raysPerProbe` when baking the grid. Set `reservedTriangles` to the triangles in other geometry, including the budgets for any remaining objects.

```ts
if (raysPerProbe !== 64 && raysPerProbe !== 256) throw new RangeError('Sweep this ray count first');
const fraction = raysPerProbe === 64 ? DEFAULT_PROXY_FRACTION : 2 ** -9.5;
const cut = proxyCut(dag, { fraction, maxTriangles: GI_MAX_TRIANGLES - reservedTriangles });
if (cut.coarsened) throw new RangeError('Rebalance the scene budget or validate the coarser cut');
```

The sweep's budget is **32,768 triangles across the entire scene**, the solver's limit when it was measured; the solver takes 262,144 now. At 256 rays the sphere, torus and tube use 12,020, 18,626 and 6,266 triangles respectively. Each fits on its own with the room (84 triangles) and an optional plate (12). All three together would need 36,912 before the room. When `coarsened` is true the returned cut exceeds the requested error. The earlier quality result no longer covers it. Rebalance, supply a custom proxy or run the gate on the actual cut and scene before using it. If even the root cut cannot fit, `proxyCut` throws.

The sweep reserves 96 triangles on every scene. Requests from 1/2048 through 1/4096 hit the budget on the sphere and torus, returning 31,768 and 32,294 triangles respectively. Those rows measure the returned geometry. The tube fits throughout.

These fractions are starting points for other scenes. Even reducing the source's triangle count can change the DAG enough to miss the margin. For example, substituting `fixtures.sphere()` from `gpu/fixtures.ts` (20,480 triangles) in the four-cell scene gave a paired figure of 1.995 at 256 rays and the same fraction. Repeat the sweep for new geometry and ray counts. We have no results at 1,024 rays.

## Limits

- **Probes inside a mesh.** The solver moves a probe that sees mostly back faces past the nearest back face its rays find. Which face is nearest is a discrete choice, so a proxy within 1.8 mm of the surface can send the probe elsewhere. On the 4-cell sphere at 256 rays and 1/512, one probe moved 8 cm from where the full mesh put it, and its irradiance changed by 6 % of a typical probe's against its own sampling error of 4.7 %. This raises the paired figure from 0.242 at 1/256 to 1.285 at 1/512. The sweep checks every finer request because a finer cut can increase the error at a probe.
- **Thin open shells.** At 64 rays the double-sided tube fails the gate itself closest to the default: its 391-triangle cut (1/45.3 and 1/64) fails with paired 1.73, its 782-triangle cut passes with 0.18. A shell thinner than the error reached, or a gap narrower than it, can close or open in the proxy; no scene here has one.
- **Seals and contacts.** The sealed torus passes every cut at 64 rays. At 256 rays the 194-triangle cut fails with a paired figure of 2.336. That measures a change in irradiance. Sampling every quarter degree around the ring's axis found no cut that lifts the ring off the wall or plate. Even the coarsest cut stays 0.14 cm into the plate. A different mesh can open a contact pressed in less than the error reached.
- **One radius per mesh.** The error is a fraction of the whole mesh's radius, so a large mesh with small parts (a rail, a thin leg) gets an error that is large against those parts.
- **No bounce generations.** The reference path runs without them, so the probes gather light that the surfaces they see reflect once. Light carried further through the probe field was not measured.

## For the 0.9.0 path tracer

**Decision: the path tracer, the lightmap bake and the GPU probes of `zorzajs/gi/gpu` trace the meshes they are given. None of them selects a proxy.** A caller may pass a cut in place of a mesh, as for the CPU producer. A cut's bias stays while the noise of an accumulating image falls, so every cut is eventually rejected.

`path.ts` renders each gate scene, and one with its torus scaled 1 × 1.8 × 1, at 256 × 144 with three bounces. It compares the image of a cut with the image of the full mesh:

- **bias**: cut against full mesh, both at 16,384 samples with one seed;
- **noise at N**: the full mesh at N samples of another seed against the same 16,384-sample image.

Both are the RMS of the luminance difference over the mean luminance of the pixels. A cut passes at N when its bias is at most the noise. Two sets of pixels are measured: every pixel the mesh changes (**image**), and those of them that see no part of the mesh (**lighting**).

The tracer finds what the camera sees with the same meshes, so a cut given to it changes silhouettes and flat shading too. **Image** is the figure that applies. The largest bias over the nine scenes, and the coarsest tested cut that passed in all of them:

| fraction | largest image bias | largest lighting bias | cut error in world units, largest |
| --- | ---: | ---: | ---: |
| 1/32 | 0.110 | 0.026 | 3.4 cm |
| 1/128 | 0.046 | 0.0061 | 9.3 mm |
| 1/724 | 0.017 | 0.0011 | 1.7 mm |
| 1/2048 | 0.0036 | 0.0004 | 0.6 mm |

| samples in the image | noise over the scenes and pixel sets (image) | coarsest passing fraction |
| --- | --- | --- |
| 16 | 0.088 to 0.121 | 1/128 |
| 64 | 0.044 to 0.059 | 1/128 |
| 256 | 0.022 to 0.030 | 1/724 |
| 1,024 | 0.011 to 0.015 | 1/2048 |
| 4,096 | 0.006 to 0.008 | 1/2048 |

No cut was tested above 4,096 samples.

- 1/32 fails at every count on the four-cell sphere, whose silhouette fills much of the picture.
- At 1/2048 the sphere and torus keep 36,432 and 42,210 triangles, about 40% of their sources.
- **Lighting** alone, the bias of a cut that only secondary rays met, passed to 4,096 samples at 1/128 in all nine scenes. The engine has no route that traces primary rays against one mesh and secondary rays against another, so this figure has no user yet. It applies to a bake's occluders that are not receivers.
- **Sides.** The material's `doubleSided` carries over unchanged. The double-sided tube passed like the others.
- **UVs.** The tracer reads one albedo and emission per mesh and no texture, so a cut's UVs have nothing to preserve. `ProxyMesh.vertices` still leads to them.
- **Scale.** The reported world error is the cut's error times the placement's scale and the largest axis scale. The scaled torus passed at the same fractions as the unscaled one.
- **Self-hits.** No measurement mixes a full receiver with a cut traced beneath it. A lightmap receiver or a probe's own surroundings must not be replaced for their own rays without an origin offset of at least the cut's error.
- **Probes.** The GPU probe field equals the CPU producer's, so the fractions of the gate above stand for both: 1/128 at 64 rays and 1/724 at 256.

```sh
# With the browser variables of docs/development/gpu-testing.md
node bench/cluster-lod/proxy/path.ts --out <folder>
```

## Reproduce

```sh
node --test "test/cluster-lod/proxy-*.test.ts"
npx tsc -p bench/cluster-lod
node bench/cluster-lod/proxy/run.ts sweep --meshes sphere,torus,tube --rays 64,256 --out proxy.json
node bench/cluster-lod/proxy/run.ts default proxy.json
```

Check the lines labelled `with the paired figure`. Both should list eight scenes. The expected fractions are 1/128 for 64 rays and 1/724.1 for 256. The runner reports only the scenes present in the input files.
