# 2D renderer comparison

```sh
npm run bench -- render2d --reps 5 --timestamps --name sprites
```

The command writes `bench/.runs/sprites/render2d/report.json` and prints the JSON to stdout. Use `--out <file.json>` to choose a file directly.

On Linux with the Gamescope wrapper, use the GL ANGLE backend for this comparison so Chrome captures both the Canvas2D and WebGPU fixture colours.

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=gl --ignore-gpu-blocklist"
```

Each repeat launches Chrome with a fresh profile for Canvas2D and for two identical Zorza runs. The launch order rotates between repeats. The dirty-rectangle scene also runs Zorza with a region upload. Every launch draws 24 warm-up frames and 72 measured frames, then captures fixture frame 3. The runner compares a hash of the decoded RGB pixels across all launches and requires a hardware WebGPU adapter.

The fixtures use synthetic RGBA8 surfaces at 448 × 252 and 896 × 504, a moving patch in the larger surface, and two animated one-atlas sprite scenes at 896 × 504. Surface updates occur on two out of three frames. The patch draws its dirty rectangle with Canvas2D and with the Zorza region variant. Atlas cells are sampled at integer enlargement.

CPU paint timing covers the upload and browser-side draw calls on updated frames, plus the small test path on unchanged frames. It excludes pixel generation, which is completed before timing. First draw includes initialization after the fixture has been generated. Frame intervals come from requestAnimationFrame under Chrome's display cap. The optional GPU runs use separate launches to measure the WebGPU render pass. Those timestamps exclude texture uploads, compositor work and presentation. The A/A maximum is the largest absolute difference in mean CPU paint between the identical Zorza launches. See the [0.5.0 results](../results/050-native-2d.md).
