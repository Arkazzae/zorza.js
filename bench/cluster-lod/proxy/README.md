# GI and ray-tracing proxy (decision C10)

Decision C10 makes one more fixed-error cut of a mesh's cluster DAG its default GI and ray-tracing geometry, with the error set as a fraction of the mesh's radius. A caller-authored proxy stays an override. The GI probes of 0.7.2 trace it; the 0.8.0 path tracer is to reuse it. Cluster LOD stays in `bench/` for 0.7.2, so this directory holds the function, its proof and its numbers. `proxy.ts` imports only the DAG, `gpu/cuts.ts` and `quality/measure.ts`, so it can move into `src/` with them.

## What the proxy is

`proxyCut(dag, { fraction, maxTriangles })` takes the cut of `gpu/cuts.ts` at error `fraction × R`, where R is the source's bounding-sphere radius (`boundingSphere` of `quality/measure.ts`). A cut holds every cluster whose producing group's error is at most the request and whose parent group's error is above it, so it is crack-free and every point of it lies within its error of the source, and every source point within it of the cut. It comes back as one indexed mesh: f32 positions copied from the DAG, u32 indices in cluster order with the source's winding, and the DAG vertex behind each proxy vertex.

It reports what it returned: the triangles, the requested error, and the error reached, which is the largest error of the groups that produced its clusters. That is at most the request, since group errors are discrete. When the cut at the request holds more than `maxTriangles` (default 32,768, the solver's limit for a whole scene; pass what other meshes leave of it), it takes the finest coarser cut that fits and sets `coarsened`, with an error above the request. When even the root clusters do not fit, it throws. A DAG that fell back to its source (no clusters) gives the source if it fits.

## The gate, made measurable

C10's gate asked that the field traced against the proxy differ from the field traced against the full mesh by less than the solver's frame-to-frame noise. The solver is deterministic between updates, so its sampling error stands in for that noise (`gate.ts`):

- **S**: the full mesh's field with the solver's rays, against the same scene traced with another ray set of the same size. The solver has no control for its directions, so `field.ts` repeats its bake on `src/gi/trace` with a `turn`: one seeded uniform rotation per probe, applied to the solver's Fibonacci directions before the probe's own turn about y. S is the smallest over three turns.
- **X**: the proxy's field against the full mesh's, same rays and everything else.
- Each is measured as the relative RMS of the irradiance (all 18 values of every active probe) and as the worst probe (its difference over the RMS of a probe's irradiance, so a dark probe does not divide by its own light), over the whole field and over the "near" probes: those the mesh changes at all, found against the room without it.
- **Paired**: S's worst probe is usually a bright probe the mesh barely touches, so a large change at a dim probe beside the mesh can pass the four figures. Each near probe's difference is also compared with its own sampling error (RMS over the turns, floored at 1% of the typical probe).

The gate passes when all four X / S are at most 1 and no near probe differs by more than its own sampling error (paired figure at most 1). The default needs all five at most 0.5. The root cut of the 20,000-triangle sphere (160 triangles) shows why the paired figure is there: its four figures are at most 0.57 on the 1.5-cell sphere, its paired figure 1.28.

**The reference path.** The meshes measured are above the solver's 32,768 triangles for a whole scene, so splitting them into parts under the limit is not possible either. `bakeField` repeats `createDiffuseGi(...).bake()` without bounce generations line for line, on the same `DiffuseMesh`, `ProbeScene` and `ProbeRayQuery`. With the solver's rays it gives the solver's irradiance, visibility and offsets bit for bit on the 20,000-triangle sphere at 1.5 and 4 cells (the latter with probes moved out of the sphere) and the ring pressed into the wall (`test/cluster-lod/proxy-gate.test.ts`). Every field in the tables comes from it.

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
| sealed torus | the ring on the wall with a 5 cm plate pressed 1 cm into its front and a light inside the hole | expected to fail, since a proxy more than 1 cm inside the surface would open the seal; it did not (Limits) |

## Results at 64 rays

At the solver's default of 64 rays per probe, on all eight scenes. One sweep process per mesh (`run.ts sweep`), each at load averages 35 to 60 on the shared machine; the figures are fields, not timings, so load does not change them.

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

`DEFAULT_PROXY_FRACTION` is 1/128: the largest fraction on the ladder 2^(−k/2), from 1/8 to 1/4096, at which it and every finer one pass with all five figures at most 0.5 on all eight scenes (`run.ts default`). At 1/128 the worst is the 1.5-cell torus, paired 0.41, and the ring on the wall, X / S 0.19. The proxy is 2,556, 3,120 and 782 triangles, 0.8 to 3.1 % of the source.

- 1/90.5 passes the gate too, but the 4-cell sphere's paired figure is 0.92 there, with no margin.
- Above it the gate itself fails: the tube at 1/45.3 and 1/64 (391 triangles, paired 1.73), the ring on the wall at 1/32 (780 triangles, paired 1.85), and the 4-cell torus and 1.5-cell sphere at 1/16. Each time the four figures stay below 1 and one or two near probes change by more than their own sampling error. The four figures alone would have allowed 1/45.3.

**It holds at 64 rays, not at 256.** The gate is relative to the solver's sampling error, which falls as rays rise. At 256 rays, swept on the sphere scenes only, 1/128 fails on the 4-cell sphere: four figures at most 0.37, paired 1.86 with two probes over. Holding at 256 rays takes 1/724 on the spheres, 12,020 triangles for the sphere and, at that fraction, 18,626 for the torus: more than half of a scene's 32,768 for one mesh. A caller that raises `raysPerProbe` should pass a smaller fraction. 1024 rays was not swept.

At 256 rays on the sphere scenes:

| fraction | sphere 1.5 | sphere 0.25 | sphere 4 |
| --- | --- | --- | --- |
| 1/64 | 0.13 / 0.39 | 0.03 / 0.08 | **0.53 / 2.92** |
| 1/128 | 0.09 / 0.39 | 0.02 / 0.09 | **0.37 / 1.86** |
| 1/256 | 0.07 / 0.26 | 0.02 / 0.07 | 0.08 / 0.24 |
| 1/512 | 0.05 / 0.21 | 0.01 / 0.04 | **0.16 / 1.29** |
| 1/724 | 0.05 / 0.21 | 0.01 / 0.01 | 0.07 / 0.22 |
| 1/1024 | 0.05 / 0.21 | 0.01 / 0.01 | 0.08 / 0.14 |

## Limits

- **Probes inside a mesh.** The solver moves a probe that sees mostly back faces past the nearest back face its rays find. Which face is nearest is a discrete choice, so a proxy within 1.8 mm of the surface can send the probe elsewhere. On the 4-cell sphere at 256 rays and 1/512, one probe moved 8 cm from where the full mesh put it, and its irradiance changed by 6 % of a typical probe's against its own sampling error of 4.7 %. That is the failure at 1/512 above; the paired figure catches it, the four figures do not.
- **Thin open shells.** The double-sided tube fails the gate itself closest to the default: its 391-triangle cut (1/45.3 and 1/64) fails with paired 1.73, its 782-triangle cut passes with 0.18. A shell thinner than the error reached, or a gap narrower than it, can close or open in the proxy; no scene here has one.
- **Seals and contacts: expected to fail, did not.** The sealed torus was built to fail: a light inside a ring pressed 1 cm into the wall and into a plate, so that a proxy more than 1 cm off the surface would leak it. It passes at every cut, down to 194 triangles with an error of 7.8 cm. Sampled every quarter degree around the ring's axis, no cut lifts the ring off the wall or the plate; the coarsest stays 0.14 cm into the plate. The bound is two-sided, so another mesh can open a contact pressed in less than the error reached; this one does not show it.
- **One radius per mesh.** The error is a fraction of the whole mesh's radius, so a large mesh with small parts (a rail, a thin leg) gets an error that is large against those parts.
- **The scene limit.** 32,768 triangles for all meshes of a scene together; `maxTriangles` takes what is left, and a cut that does not fit is coarsened past the default, which `coarsened` reports.
- **No bounce generations.** The reference path runs without them, so the probes gather light that the surfaces they see reflect once. Light carried further through the probe field was not measured.

## For the 0.8.0 path tracer (not built)

- **Sides.** The proxy keeps the source's winding and is as one-sided as the source; double-sidedness comes from the material, as `doubleSided` does for the GI meshes (the tube needs it).
- **Normals, UVs, materials.** `vertices` gives the DAG vertex behind each proxy vertex, so the DAG's `normals` and `uvs` follow without a search. A DAG is one primitive with one `material`, so a mesh of several materials gets one proxy per primitive, sharing the scene's budget through `maxTriangles`.
- **Self-hits.** The proxy lies within `error` of the full surface on either side. A secondary ray that starts on the full surface and is traced against the proxy must start at least `error` off the surface, or ignore proxy hits nearer than that, or it hits the proxy it starts inside.
- **Scale.** `error` is in the mesh's object space; under a non-uniform scale it grows by the largest axis scale.
- **Samples.** The gate scales with noise: a tracer that accumulates many samples per pixel has less noise than 64 rays per probe, so its fraction must fall as it accumulates, as from 64 to 256 rays here.

## Reproduce

```sh
node --test "test/cluster-lod/proxy-*.test.ts"
npx tsc -p bench/cluster-lod
node bench/cluster-lod/proxy/run.ts sweep --meshes sphere --rays 64,256 --out sphere.json
node bench/cluster-lod/proxy/run.ts sweep --meshes torus --rays 64 --out torus.json
node bench/cluster-lod/proxy/run.ts sweep --meshes tube --rays 64 --out tube.json
node bench/cluster-lod/proxy/run.ts default sphere.json torus.json tube.json
```
