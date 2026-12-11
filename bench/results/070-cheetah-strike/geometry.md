# Cheetah Strike geometry inventory

The source is `@stellar/activity-cheetah-strike@0.7.2`, pinned at `7202f094672aeeb0b223ecc6405eb9d6b1bc5094` on `main`. Both world GLBs and both skyboxes were read from the local checkout. The report records their file hashes because independently unpacked assets may differ at the same source revision. [Machine-readable evidence](geometry.json)

| Export | Opaque primitives | Opaque triangles | Opaque triangles in the 10 largest primitives | Mask triangles | Blend triangles |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mirage world | 272 | 1,027,282 | 416,860 (40.6%) | 189,266 | 7,151 |
| Nuke world | 530 | 3,512,810 | 1,191,302 (33.9%) | 14,682 | 28,364 |
| Mirage skybox | 217 | 148,609 | 111,456 (75.0%) | 31,392 | 507 |
| Nuke skybox | 309 | 89,010 | 25,152 (28.3%) | 20,688 | 85 |

Counts cover the default glTF scene. An opaque primitive is a potential draw unit before visibility culling, application material changes and additional render passes. The baked world inventory includes props authored into that world. The separate `interactive.glb` exports were absent locally, so the inventory leaves runtime prop counts open.

The inspected default scenes contain no declared glTF LOD chain or GPU-instancing extension. Both worlds use meshopt compression and quantized attributes. The game freezes immutable map world matrices in `src/cs2/static-matrices.js`. Separate prop templates use shared geometry with individual clones and optional material variants. Those paths address different costs from triangle reduction.

The primitive distribution identifies where to start a later render profile. The inventory leaves the actual draw count, culled triangle count, frame cost and need for cluster LOD open. The 0.7.0 scope for Zorza Prism is the implementation plan. [Zorza Prism plan](../../../docs/development/plan-0.7.0-cluster-lod.md)

Run the read-only inventory against an unpacked local checkout.

```sh
node bench/cheetah-strike/geometry.mjs /path/to/stellar-activities-registry/cheetah-strike
```
