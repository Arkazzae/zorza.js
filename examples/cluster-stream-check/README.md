# Cluster pages by group

Run `node tools/build.ts`, then `node tools/gpu-pass.ts --only cluster-stream-check --frames 300`. Use Chrome with a real adapter. The page records each comparison in `__zorza.stats.checks`. Add `backend=webgl2` to the URL for WebGL 2.

The rock is a closed bumpy sphere drawn through [`ClusterGroupStream`](../../docs/reference/api/cluster-lod.md#page-by-group).

- At zero error with every page resident, the lit picture equals the ordinary mesh.
- A reader then delays each page by up to five frames, rejects one read in eight and shortens one in eight. A second stream, with every page resident, is held to the same eligible groups each frame. Both pictures must match byte for byte. Unlit surfaces under dense fog make a pixel's colour its depth, so this compares coverage and depth.
- The second run pans at 50% temporal scale with a moving instance while levels switch. Its budget holds a quarter of the pages, so slots are reused. Its frames include the temporal history, so the velocity pass must agree with the fully resident mesh.
