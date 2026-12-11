# M12 glass and volume composition

## What the existing comparison measures

The timing fixture places panes at world Z +3.15, 0 and −3.1 in a volume with
Z bounds ±2.4. The orthographic camera looks from Z +9. Each pane has a clear
line of sight at its centre. The glasshouse front panel sits inside the mist
bounds. The combined and panes-only lanes use the same pane dimensions,
placements and glass material (IOR 1.48, roughness 0.1, transmission 1). The
combined and fog-only lanes use the same initial grid, medium and volume
bounds. Their difference in the volume descriptor is the glass transport
flag, used when a glass material reads the volume. All three share the same
opaque stage, tier, camera, fixed timestep, render scale, output and TAA
settings. Smoke density stays fixed in every timed glass case.
[Glass scene factory](../../volume/extensions.ts) · [Benchmark page](../../volume/page.ts) · [Volume grid and stage](../../volume/field.ts)

The separate browser check used clear and rough glass (roughness 0.01 and 0.5)
at Z +1.3, 0 and −1.3 in a homogeneous smoke box. The centre red probes from
the Mac fixture were 95/172/200 on WebGPU and 96/173/201 on WebGL 2 for both
materials. The test checked ordering with minimum gaps, so it established
visible response at all six placements. The packaged weather exercise also
established visible glasshouse placement and successful picking on both Mac
backends. [Original browser probe](../../../examples/volume-check/main.ts#L124) · [Recorded results](../070-m11-volumes.md)

## Accounting for shared work

Write C for combined frame GPU busy time, F for fog only, G for panes only, and
B for the opaque backdrop without either effect. The release plan budgets two
separate **full frames**. The runner compares C with F + G in each independent
group, passing the ratio (F + G) / C to the paired judge. No subtraction
occurs in either operand. F and G each include a copy of the opaque backdrop.
A missing component time yields a non-finite input and an incomplete paired
comparison. The combined median ratio must reach 1 / (1 + validated margin)
for the release gate, in addition to the machine and control checks.

A separate estimate of the effect interaction compares C with F + G − B,
which is equivalent to comparing C − B with (F − B) + (G − B). Use one of
these equivalent forms. Subtracting B from F and G while leaving C as a full
frame would charge one backdrop to the combined frame alone. F + G − B also
keeps one copy of shared work below the boundary represented by B. Any shared
effect-only resolve or split-pass work appears in the measured interaction
C − F − G + B, along with extra glass transport cost. The dedicated baseline
for this estimate must match the scene and be interleaved with the other
launches. [Plan](../../../docs/development/plan-0.7.0.md#performance-gates) · [Runner](../../volume/run.ts) · [Ratio definition](../../../tools/bench/gate.ts#L437)

The earlier revision `a98af30` M5 medium WebGPU diagnostic at 1920 × 1080
measured F + G as 10.289 ms for the panes and 11.174 ms for the glasshouse.
Every native repeat stayed below those sums. A smoke diagnostic at the same
revision, browser and settings recorded B = 0.983 ms in a separate launch
group, yielding an illustrative 9.306 ms single-backdrop budget for the
panes case. No corresponding same-revision cloud backdrop is archived for
the glasshouse. These are one-group historical diagnostics. The current
release cost decision still requires the nine paired M5 groups and successful
controls. [Panes timings](../070-volume-diagnostics/glass-mac-webgpu.json) · [Glasshouse timings](../070-volume-diagnostics/glasshouse-mac-webgpu.json) · [Smoke backdrop](../070-volume-diagnostics/smoke-mac-webgpu.json)

## Installed-package image reference

In h3 Chrome 158.0.8127.107 on the Radeon AI Pro R9700, the
`zorzajs@0.7.0-dev` tarball from `4010dfaf` passed all nine checks on both WebGPU
and WebGL 2 HDR. Each run was forced to medium tier and had no GPU errors or
late compiles. The packaged engine sources, shaders, package manifest and
package build scripts match the checked candidate `b1b98caa`.

The fixture compares measured RGB in each 21 × 21 region with the analytic
emission and absorption solution at normal incidence. The limits chosen for
this simplified fixture are 3 display codes RGB RMSE and 5 codes maximum
channel error. They apply only to this fixture.

| Region | WebGPU RGB RMSE | WebGL 2 HDR RGB RMSE |
| --- | ---: | ---: |
| Clear pane, in front / inside / behind | 0.485 / 0.699 / 0.473 | 0.485 / 0.260 / 0.473 |
| Rough pane, in front / inside / behind | 0.485 / 0.699 / 0.473 | 0.485 / 0.260 / 0.473 |
| Glasshouse front panel | 0.526 | 0.403 |

The maximum channel error across all seven probes was 1.131 on WebGPU and
0.671 on WebGL 2 HDR. The fog and opaque backdrop are uniform in each sampled
region, so the clear and rough references coincide. The full-frame
glasshouse image in textured, spatially varying mist, pane edge behaviour
and the rough mip's treatment of nonuniform smoke remain unqualified.
[Build and launch steps](../../volume/glass-quality/README.md) · [Raw probes and package digest](h3.json) · [WebGPU](webgpu.png) · [WebGL 2 HDR](webgl2.png)
