# Cluster motion under reconstruction

Run `node tools/build.ts`, then `node tools/gpu-pass.ts --only cluster-motion-check`. Add `backend=webgl2` to the URL for WebGL 2. The page records each comparison in `__zorza.stats.checks`.

- A pan closes in and backs away from two cluster placements at half render scale, one of them moving and turning. Cuts change level on the way.
- A frame whose cut changes level differs from the ordinary mesh no more than a frame whose cut holds.
- Every frame's motion target is compared with the ordinary mesh's, and the resolved picture too. A frame's lag and a cut of 24 pixels of error must both be told apart.
- Cluster cuts and one fixed cut per instance are held to the same projected error of one pixel. Their silhouettes may differ from the mesh's by that and one pixel of rasterisation.

WebGPU resolves with `zorzajs/upscale`, WebGL 2 with its temporal antialiasing.
