# Combined renderer check

Build and capture the generated scene from the repository root.

```sh
node tools/build.ts --out .shots/confluence-dist
for backend in webgpu webgl2; do
  node tools/shot.ts --root .shots/confluence-dist --page examples/confluence-check/index.html \
    --url-params "backend=$backend" --frames 3 --out ".shots/confluence-$backend.png" \
    > ".shots/confluence-$backend.json"
done
```

The first row isolates injected diffuse bounce and then water over a displaced bed. The dry control moves the bounds outside the image. The direct-light control sends zero irradiance with the same visibility moments. Both views restart their histories for each comparison. The camera projection selects the bed mesh once before scene creation and a second identical request must reuse it.

The second row shows the meeting fronts and local flash, then the frames immediately before and after the portal cut with weather reset and the indirect light moved. Only the portal camera cuts. Its 160 × 96 target receives a 120 × 72 temporal input. The main canvas retains its own history. The sky colours and their reflections make the transition visible.

The harness checks image differences above eight output steps, GI range counts, weather upload, portal colour and history ages, pipeline errors and final resource counters. The JSON includes per-frame CPU counters in `stats.frames`. Synchronous canvas readbacks, isolated history resets and synthetic colours make this a correctness check. Use a separate workload for performance or artistic comparisons.
