# 0.7.0 development handoff

Work stopped on 2026-12-11. The package version is `0.7.0-dev`. M5 is the release qualification machine. The h3 results below are supplementary.

## What passed

- On h3, integration revision `c6348fbb` passed 2,053 tests with zero skips, both TypeScript projects, architecture and generated error checks, the build and all 22 installed-package checks. The tarball SHA-256 was `07bdef6192b99ae045c0465cdd6f374f24ccd328fceeec3dc39137fae0cccf48`. The two subsequent changes through `c3e82ab2` record the M11 experiment and the Demo adoption review.
- On M5, the installed diffuse GI room passed 13/13 functional checks on WebGPU and 13/13 on WebGL 2. The formal GI comparison collected zero accepted pairs. [Room captures and package pin](../../bench/results/070-gi-room/m5-3b0c44ee-installed/) · [GI qualification](../../bench/gi/README.md)
- Automatic SDR fallback passed in an opaque iframe using the installed package. The camera and stepper profiles identify sampled numeric call sites, with object types unresolved. [SDR fallback](../../bench/results/070-2d-opaque-fallback.md) · [Allocation profiles](../../bench/results/070-m2-m8-allocations.md)

## Performance decisions to carry forward

| Area | Evidence and next decision |
| --- | --- |
| 2D shapes, surfaces and bloom | Keep the reference comparisons for shapes and readback. The latest h3 bloom run stopped after three groups. At 448×252 the first WebGPU difference was 0.64 µs against a 6.68 µs control spread. The bloom timing verdict remains open. [Shape comparisons](../../bench/results/070-m3-shapes/debug-h3/) · [Surfaces and capture](../../bench/results/070-m9-surfaces.md) · [Bloom groups and draw traces](../../bench/results/070-m7-bloom.md#follow-up-at-c6348fbb) |
| Diffuse GI | In two clean h3 WebGPU pairs, the worst first serviced frame took 8.5–8.8 ms for Zorza and 3.5–3.9 ms for the pinned DDGI reference. Profile the transport solve and repeat the installed-browser allocation checks before adopting either local optimization. [First-frame timings](../../bench/results/070-gi-first-frame/) · [Heap samples](../../bench/results/070-gi-allocations.md) |
| Volumes and glass | The M11 base cloud still loses to the matched slice stack. The occupancy trial added cost. M12 glass remains on hold pending refracted-depth and thin-geometry coverage, WebGL 2 lifecycle checks and complete cost comparisons. The isolated prepass is on local branch `codex/glass-prepass-review` at `bc6674e8`. [Cloud experiment](../../bench/results/070-m11-brick-skip/) · [Glass evidence](../../bench/results/070-glass-volume/report.md) |
| Demo | The packaged pilot reproduces the tested state and captures. The activity owner still needs the paired M5 paint, minimap and PNG costs by backend before choosing defaults. [Adoption by path](../../bench/results/070-demo-adoption.md) · [Demo replay](../../bench/demo/README.md) |

The planned design deliverables are available for [Zorza Prism](plan-0.7.0-cluster-lod.md), [volumetric simulation](plan-0.7.0-fluids.md) and [geospatial scenes](plan-0.7.0-geospatial.md).

## Where to resume

1. Select the candidate revision and reserve an idle M5 on AC power. The stopped queue `m5-070-a2d1a374` on revision `a2d1a374` finished **0/125 rows**. Background load prevented the first R1 repetition from completing. Logs and progress remain under `bench/.runs/m5-070-a2d1a374/qualification/` in that checkout.
2. To resume that exact pin, remove its `bench/.runs/m5-070-a2d1a374.pause` marker and repeat the original queue command with the same checkouts and name. For a newer candidate, start a new named queue. Review each row's controls, image quality and verdict. [Queue instructions](../../bench/qualification-070.md) · [Outstanding acceptance checks](../../bench/qualification-070-audit.md)
3. Give GI and the packaged Demo comparison separate M5 windows. Record decisions against the milestone criteria, including any features deferred, before tagging or publishing. [Release plan](plan-0.7.0.md)
