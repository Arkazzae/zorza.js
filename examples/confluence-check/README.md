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

At texel centres, the bed's vertex height must match the sloping plane plus the vertical component of the displacement to within 0.00001 world units. The `bed` control expects the original slope.

The dry and wet frames each repeat with the same scene and a fresh history. The volume sampling pattern advances even on a cut. Neither repeat may contribute a single pixel to the eight-step difference mask used for GI and water. A separate weather pair without water or jitter must agree to within one output step before testing the individual fronts and flash.

The second row shows the meeting fronts and local flash, then the frames immediately before and after the portal cut with weather reset and the indirect light moved. Only the portal camera cuts. Its 160 × 96 target receives a 120 × 72 temporal input. The main canvas retains its own history. The sky colours and their reflections make the transition visible.

The direct portal lies around row 31. Its mirror across the horizontal water plane lies around row 91. In the central 40 × 22 pixels of that reflection, the mean red minus blue must fall by more than 32 steps at the cut. In a separate dry pair without jitter, switching the portal must change that same measure by at most one.

The harness checks image differences above eight output steps, GI range counts, weather upload, portal colour and history ages, pipeline errors and final resource counters. The JSON includes per-frame CPU counters in `stats.frames`. Synchronous canvas readbacks, isolated history resets and synthetic colours make this a correctness check. Use a separate workload for performance or artistic comparisons.

## Review a moving portal cut

The default page keeps its six stills. To capture motion on both backends, run these commands from the repository root with [hardware Chrome configured](../../docs/development/gpu-testing.md).

```sh
node tools/build.ts --out .shots/confluence-dist
node test/render/capture-confluence.ts --root .shots/confluence-dist --out .shots/confluence-motion
```

Open `.shots/confluence-motion/index.html` locally. Play at eight frames per second or scrub from −8 to +8. The left column shows the full scene. The right column omits one effect. Use **Highlight changes** to locate differences above eight codes in any RGB channel. Compare the amber sky at −1, the blue sky at 0 and the following frames for stale colour, then inspect the reflection and the bed. The loop jumps from +8 back to −8.

Each page renders 17 consecutive steps at 1/60 s and reads each frame back immediately. The weather clock crosses two seconds at the cut. The flash is left of the portal so the centre remains readable. The main camera pans 0.05 world units per step. Only the portal changes camera position discontinuously. Its history starts again at 0 while the canvas history reaches 8. Moving the portal two pixels left per step gives a position check independent of the history counters.

| Query value | Difference from `sequence=full` |
| --- | --- |
| `sequence=bed` | Zero displacement on the same sloping bed |
| `sequence=gi` | Zero irradiance with the same visibility |
| `sequence=water` | Shore bounds outside the image |
| `sequence=fronts` | No fronts, with wind and growth unchanged |
| `sequence=flash` | Zero flash intensity with the same density field |
| `sequence=portal` | Hide the portal surface while still rendering its view |

The runner checks all 238 images, matching the clock, history, jitter and view dimensions across controls and backends. It checks the visible portal against the hidden control and rejects an effect with no visible contribution on any matched frame. The standalone page takes one query value per run, for example `?backend=webgl2&sequence=portal`.

The reflection sample follows the portal horizontally. In `frames.json`, `reflection` for the hidden-portal control records the full frame's mean red minus blue less the control's in that sample. It must exceed 12 before the cut and fall below −12 from the cut onwards.

Keep the output directory together. Each backend and control has a raw shot report and a six-frame contact sheet. The original PNGs are under `<backend>/<control>/00.png` through `16.png`, with the cut at `08.png`. The `diff-` images are derived highlights. `frames.json` contains the frame measurements. Recheck saved reports or run the negative unit tests without launching Chrome.

```sh
node test/render/capture-confluence.ts --review --out .shots/confluence-motion
node --test test/render/confluence-sequence.test.ts
```
