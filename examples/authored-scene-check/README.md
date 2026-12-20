# Authored scenes in a browser worker

Build the examples and run the check on both backends in Chrome with a real adapter.

```sh
node tools/build.ts
node tools/gpu-pass.ts --only authored-scene-check --frames 300
```

The page builds a two-scene GLB from JSON and a single vertex buffer in memory. For each scene, a dedicated module worker must reply and return exactly the bytes produced on the main thread. The renderer uses the worker's pack. The check covers scene selection, projected camera settings, a shared camera definition, the spotlight cone and the selected metadata keys.

The four panels show the first frame, the right triangle revealed, the original view restored and both triangles hidden. Each frame checks the visible item count, picking and the light under the hidden parent. The two picked points must project onto the orange surface. An unlit material keeps the left triangle independent of the light.

The blank frame provides a reference for the first image. Each visible triangle must change over 100 pixels on its side and none on the other side. RGB differences up to two byte values are ignored.

## Check the download path

The default test runs in the dedicated origin sandbox for module workers. To also exercise `loadGlb` with the same worker pool, run in plain mode so the browser can fetch a temporary blob URL.

```sh
node tools/shot.ts --root dist --mode plain --page examples/authored-scene-check/index.html --url-params 'backend=webgpu&loadGlb=1'
node tools/shot.ts --root dist --mode plain --page examples/authored-scene-check/index.html --url-params 'backend=webgl2&loadGlb=1'
```

The extra check compares the authored metadata for both loads against the direct worker build. It renders the pack returned by `loadGlb`. The page records each comparison in `__zorza.stats.checks` and the total reply count in `__zorza.stats.workerReplies`.
