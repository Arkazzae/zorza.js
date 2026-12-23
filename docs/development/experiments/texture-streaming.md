# Texture streaming and asynchronous decoding

Experiment for the 0.9.0 trial [Texture streaming and asynchronous decoding](../plan-0.9.0-performance.md#optimisation-trials).

## Question

Does loading coarse mip levels first, then raising textures in the background, beat loading every texture in full?
The trial measures the first usable frame, main-thread stalls, upload bursts and peak bytes. It also exercises
cancellation, eviction and missing data.

## Decision

**Adopt later, not in 0.9.0.** `src/` is unchanged. The gain is large, but it needs a change to the pack format that
this trial worked around.

- A first frame on a 100 Mbit/s link took 0.60 s instead of 1.69 s with BC7 textures.
- A static view that loads only the levels it can show took 2.8 MB instead of 19.0 MB and gave the same picture.
- Raising every texture to full size took 6.1 s instead of 1.74 s, because the streamed pack cannot be compressed.

## What exists today

| Part | Behaviour |
| --- | --- |
| Pack | A texture is its image, or block variants with every level in one section, largest first. A section is deflated whole when that saves bytes, and has one CRC-32. |
| Decoding | `texture-decode.ts` decodes every image at once with `createImageBitmap`. There is no bound on jobs. Images past the tier's size are shrunk. |
| Upload | Every texture of a scene uploads before its first frame, with no budget. Block textures bring all their levels. |
| `openPackStream` | Hands out sections as they arrive, but `content()` waits for every texture. |
| Streamed worlds | A region's textures upload in full, in the scene edit that adds them. |
| Scene edits | `replaceTexture` makes a new texture at the same index, remakes the material bind groups and frees the old one. `writeTextureRegion` writes level 0 only. |
| Counters | `stats.textureBytes` counts every allocated level. An edit reports `uploadBytes`. |

### What a resident level can cost

Neither backend can grow or shrink a texture's storage.

| Way | Effect | Cost |
| --- | --- | --- |
| WebGPU view with a later base level | Spreads uploads | Full memory from the start. A new view and bind group at each raise. |
| WebGL 2 `TEXTURE_BASE_LEVEL` | Spreads uploads | Full memory from the start. No bind group or compile. |
| A new texture, both backends | Spreads uploads and frees memory | A new bind group, and both copies held until the swap. |

The trial uses the last one through `replaceTexture`, so it needs no engine change. All work happens at the swap. A
settled frame calls `tick()`, which returns at once. No late compile or extra pipeline appeared. Frame allocations were
not measured.

## Set-up

Base commit `8e75a5a9`. Code: `examples/texture-streaming-experiment/`.

| File | Contents |
| --- | --- |
| `residency.ts` | Which level each texture holds, by size on screen, under a byte cap |
| `streamer.ts` | At most four loads at once, a byte budget per edit, one edit at a time, cancellation |
| `pack-ranges.ts` | A pack read by HTTP range: tails first, a CRC-32 for each level |
| `main.ts`, `instrument.ts` | The page, and counters of texture uploads and held bytes |

The generator writes 48 textures of 1024 × 1024 pixels on panels along a corridor. Nothing is downloaded from outside.
The server shares one link between all requests, adds a latency, and can corrupt or cut a range. A tail is every level
of 128 pixels or less.

Host: RTX 4070 SUPER, Linux 6.18, Chrome stable under gamescope, 960 × 540, tier `high`. The load average was 26 to 30
from other builds, so **every time below is preliminary**.

```sh
node test/examples/texture-streaming-generate.ts --out <dir>
node tools/build.ts
node test/examples/texture-streaming-measure.ts --data <dir> --set checks --backend webgpu
node test/examples/texture-streaming-measure.ts --data <dir> --set times --runs 3 --out times.jsonl
node test/examples/texture-streaming-measure.ts --data <dir> --set diff
# The browser set-up (CHROME, CHROME_BIN, CHROME_FLAGS) is as for tools/shot.ts.
node --test test/examples/texture-streaming-experiment.test.ts
```

## Numbers

Medians of three runs on WebGPU. The full arms ran in one session and the stream arms in the next, after the cache fix. "Slow" is 100 Mbit/s with 30 ms latency. "Fast" is the local server with neither.
"Full" is the present load, without `editable`. All times are from the start of loading.

### BC7 textures

| Arm | First frame, slow | All levels resident, slow | First frame, fast | Downloaded | Peak texture bytes |
| --- | --- | --- | --- | --- | --- |
| Full, deflated pack | 1.69 s | 1.74 s | 0.56 s and 0.42 s (A/A) | 19.0 MB | 67.1 MB |
| Full, raw pack | 5.56 s | 5.61 s | 0.35 s | 67.2 MB | 67.1 MB |
| Stream, 4 MiB an edit | 0.60 s | 6.14 s | 0.30 s | 67.2 MB | 67.2 MB |
| Stream, 2 MiB an edit | 0.56 s | 6.04 s | 0.27 s | 67.2 MB | 67.1 MB |
| Stream, only what the view shows | 0.61 s | 1.03 s | 0.33 s | 2.8 MB | 2.8 MB |

- The A/A pair on the slow link gave 1.69 s and 1.74 s. On the fast link noise is about 30%, so no fast-link
  difference here is a finding.
- An `editable` full load took 1.71 s on the slow link: editing by itself costs nothing measurable.
- Before the first frame the full load uploads 67.1 MB at once. The stream uploads 1.0 MB.
- After the first frame the stream uploaded at most 2.8 MB between two frames at 4 MiB an edit, and 1.4 MB at 2 MiB.
- On each backend, the full and streamed final pictures of one format are identical.

### PNG images

| Arm | First frame, slow | Full size, slow | Longest frame gap after the first frame | Peak texture bytes |
| --- | --- | --- | --- | --- |
| Full | 3.76 s | 4.10 s | 334 ms | 268 MB |
| Stream | 0.28 s | 3.75 s | 17 ms | 268 MB |

The stream's first frame here shows flat grey panels, because an image has no coarse level to fetch. It is not the
same picture as a BC7 tail. The shorter frame gap and the spread uploads are real.

### Stalls and picture over time

- The longest main-thread task was 70 to 200 ms in every arm, before the first frame. Streaming did not change it.
- The longest edit slice in these runs was 7 ms.
- On the slow link, 3% of pixels of the first streamed frame at 0.63 s differed from the final picture by more than 8
  of 255. From 1.37 s the picture was the final one. The full load showed nothing until 1.75 s.

### Behaviour

`--set checks` passed on WebGPU and WebGL 2.

| Case | Result |
| --- | --- |
| Scene destroyed mid-load, BC7 and images | No panel texture left, nothing uploaded afterwards, no failure reported |
| Camera to the far end and back, cap 24 MiB | Some textures lowered and others raised, peak 21.0 MB, identical picture on return, 60.7 MB downloaded |
| One level corrupt, another cut short | Both textures stay coarse, each reported once, the rest load |

## What failed

- **Loads repeated while an edit was publishing.** The first run downloaded every level twice. A texture now stays
  pending until its edit publishes. A test covers it.
- **Range requests ran one after another.** Chrome holds a request while another for the same URL may fill its cache.
  With `cache: 'no-store'` the slow first frame fell from 1.88 s to 0.60 s. The ranges are then never cached.
- **A request a section cost a round trip each.** Neighbouring sections are now joined.
- **Deflate and ranges exclude each other.** The streamed pack is 67.2 MB against 19.0 MB. The synthetic pictures
  compress unusually well. Real block data would compress less, which was not measured.
- **The pack has no checksum for a level.** The trial keeps them in a file beside the pack.
- **Lowering downloads again.** Nothing keeps the bytes of a level that was dropped.
- **No memory saving without a cap or a view rule.** A scene that asks for everything peaks at the same bytes.

## What adoption would need

1. A pack layout that puts every texture's tail in sections of its own, before the finer levels. One sequential stream
   then gives the first frame, with no range support from the host (ARCHITECTURE §8).
2. Each finer level as its own section, so that it is deflated and checked like any section. This changes the pack
   version.
3. A small preview level for image textures, made by the packer.
4. An entry of its own, for example `zorzajs/texture-streaming`, that swaps a texture without `editable`.
5. A rule for the wanted level that reads UV density and camera motion. The trial knows its panels' sizes, which a
   game does not.

## Not verified

- WebGL 2 was not timed. Its checks ran while the card was shared.
- No compressed format other than BC7, no real game assets, no phone, Safari or Metal.
- A moving camera: the plan was recomputed only at two poses.
- Frame allocations, and the CPU cost of replanning many textures.
