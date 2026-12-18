# Corridor smoke upload parity

This probe uses the timing fixture's 32³ corridor field and eight blended slices. The resident control selects among four atlases with material changes. The live slice path keeps one editable atlas and writes a full rectangle through `scene.edit().writeTextureRegion()` for each phase. A native scene writes the matching R8 density with `scene.volumes[0].write()`. The probe draws phases 0, 1, 2, 3 and 0, compares each published live-atlas frame with the corresponding resident frame, and records the native copy size, source span and public edit upload counter. The separate frame upload counter also includes other scene resources. It also checks that consecutive phases change the displayed image.

The probe uses four prepared CPU source images so both slice paths start with identical atlas texels. It checks the texture upload bytes and the image at publication. Timing density generation, atlas conversion, uploading and drawing is outside this probe.

## Run

From the repository root with dependencies installed, build the probe and capture its results with hardware Chrome.

```sh
stage=$(mktemp -d)
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({ root: process.cwd(), outDir: process.argv[1],
    dirs: ["src", "shaders", "bench/volume", "examples/lifecycle"] });
' "$stage/site"
for backend in webgpu webgl2; do
  node tools/shot.ts --root "$stage/site" --mode plain --size 480x270 \
    --page bench/volume/live-smoke/index.html --url-params "backend=$backend" \
    --frames 1 --out "$stage/$backend.png" > "$stage/$backend.json"
done
```

The h3 capture used headful Chrome with Vulkan ANGLE on both backends. Results are in `stats.liveSmoke`. Use the separate [volume runner](../README.md) for the matched-error release comparison.
