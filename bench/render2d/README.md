# 2D renderer comparison

```sh
node bench/render2d/run.ts --reps 5 --timestamps --out /tmp/render2d.json
```

Each repeat launches Chrome with a fresh profile for Canvas2D and for two identical Zorza runs. The launch order rotates between repeats. The dirty-rectangle scene also runs Zorza with a region upload. Every launch draws 24 warm-up frames and 72 measured frames, then captures fixture frame 3. The runner compares a hash of the decoded RGB pixels across all launches and requires a hardware WebGPU adapter.

The fixtures use synthetic RGBA8 surfaces at 448 × 252 and 896 × 504, a moving patch in the larger surface, and two animated one-atlas sprite scenes at 896 × 504. Surface updates occur on two out of three frames. The patch draws its dirty rectangle with Canvas2D and with the Zorza region variant. Atlas cells are sampled at integer enlargement.

CPU paint timing covers the upload and browser-side draw calls on updated frames, plus the small test path on unchanged frames. It excludes pixel generation, which is completed before timing. First draw includes initialization after the fixture has been generated. Frame intervals come from requestAnimationFrame under Chrome's display cap. The optional GPU runs use separate launches to measure the WebGPU render pass. Those timestamps exclude texture uploads, compositor work and presentation. The A/A maximum is the largest absolute difference in mean CPU paint between the identical Zorza launches. See the [0.5.0 results](../results/050-native-2d.md).
