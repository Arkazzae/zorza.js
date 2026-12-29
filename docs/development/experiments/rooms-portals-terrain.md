# Rooms, portals and terrain horizons

Experiment for the 0.9.0 plan row [V3, rooms, portals and terrain](../plan-0.9.0.md#v3-conditional-work-for-large-scenes).

## Question

Do cells and portals indoors, and horizon rejection on ridges, gain over the chunk tree (V1) and occlusion culling
(V2) on their intended scenes?

Base commit: `6c9e88f9`. Code: [`examples/rooms-experiment/`](../../../examples/rooms-experiment/portals.ts).
Nothing is in `src/` or in the package exports.

## What was built

- **Rooms.** A room is a box and a doorway a rectangle between two. The camera's room is drawn whole, and every other
  room only through the screen rectangle that open doorways leave. Items are tested against that rectangle, cut to the
  part inside the room.
- **Horizon.** The ground is cut into 16 m squares, each with its lowest height. Front to back, each of 1,024 azimuths
  keeps the steepest slope under which the ground already passed hides everything.
- Both run after the frustum test, on static chunks under WebGPU and on static instances under WebGL 2.
- A light's caster set is the rooms that open doorways join to it within its range. A mirror view starts in the
  mirror's room with the mirror's rectangle. Both are tested on the CPU only and are not wired into the engine.

Both methods rest on a premise the game must keep: what separates two rooms is opaque but for the doorways, and the
ground is a height field with no holes, seen from above.

## Set-up

Linux 6.18, RTX 4070 SUPER, Chrome under gamescope, 960 × 540, MSAA 4, temporal antialiasing. The tracks are
`interior` (24 rooms, 5,000 instances, one door) and `mountains` (256 tiles of 64 m, 20,000 instances).

```sh
node bench/tracks/rooms-run.ts                    # the CPU table
node bench/tracks/rooms-run.ts build .shots/rooms # the page
node tools/shot.ts --root .shots/rooms --page bench/tracks/rooms.html --url-params "backend=webgpu"
node tools/shot.ts --root .shots/rooms --page bench/tracks/rooms.html \
  --url-params "backend=webgpu&mode=timed&loops=2" --timeout 280
```

The GPU flags are those of [GPU testing](../gpu-testing.md). Use `backend=webgl2` for the other backend.

## Results without a browser

Means over the 120 frames. "Lost" counts placements that have a pixel and were left out, against a CPU rasteriser at
480 × 270 on 32 to 35 frames. It takes one sample at each pixel centre.

| Track, chunk size | Chunks: frustum → method | Triangles | Instances | Lost | Method, ms |
| --- | --- | --- | --- | ---: | --- |
| interior, 16 m | 7.8 → 3.5 | 175k → 123k | 3,074 → 189 | 0 | 0.006 chunks, 0.06 instances |
| interior, 6 m | 24 → 9.3 | 140k → 64k | 3,074 → 189 | 0 | 0.005 chunks, 0.06 instances |
| mountains, 16 m | 1,830 → 405 | 363k → 106k | 7,252 → 1,300 | 0 | 0.8 chunks, 1.5 instances |
| mountains, 64 m | 116 → 47 | 382k → 144k | 7,252 → 1,300 | 0 | 0.5 chunks, 1.5 instances |

Chunk size decides what rooms can save on WebGPU. A 16 m chunk spans several 6 m rooms and stays whole.

With 8 m squares instead of 16 m the horizon keeps about a tenth less and takes three times as long.

## Pictures in the browser

Every frame of a track was compared with the picture of the flat frustum cull. The chunk tree matched in every pixel
on both backends.

The rooms matched in every pixel on both backends, with chunk sizes 6 and 16. The horizon did not at first:

| Mountains, 16 m, 120 frames | Pixels that differ | By more than 8 of 255 |
| --- | ---: | ---: |
| WebGPU | 583 | 8 |
| WebGL 2 | 2,801 | 41 |
| WebGPU without temporal antialiasing | 30 | 30 |
| Either backend, tiles quantised over one height range (`seams=shared`) | 0 | 0 |

The cause is in the flat picture. Each tile's mesh is quantised over its own bounds, so two tiles can round one border
height differently. A multisample that falls in the crack sees a rock or pine far behind the ridge. For 8 of the 30
pixels, putting back one culled chunk of rocks or pines restored the flat colour. With one height range for all tiles
the pictures are equal.

With the rooms or the horizon behind occlusion culling, the picture equalled that of occlusion culling alone
(mountains with `seams=shared`; interior at both chunk sizes showed the same differences from flat with and without the
rooms, or fewer).

Occlusion culling alone differed from the flat cull on the interior by up to 1,025 pixels a frame, and by 246 pixels
over the mountains track. Its own contract allows the other of two surfaces at one depth; this experiment did not check
that this is what happened.

## Times

**Preliminary, and the GPU column is not reliable.** The card was shared with a desktop, and each variant ran once,
in the order listed. The flat cull and the tree draw the same work, yet their GPU times differ by up to two times.

| Median ms, CPU / GPU | interior, 6 m | mountains, 16 m |
| --- | --- | --- |
| WebGPU, flat | 0.3 / 0.15 | 0.6 / 0.33 |
| WebGPU, tree | 0.2 / 0.15 | 0.4 / 0.16 |
| WebGPU, occlusion | 0.3 / 0.20 | 0.4 / 0.17 |
| WebGPU, rooms or horizon | 0.3 / 0.14 | 1.6 / 0.11 |
| WebGPU, both | 0.3 / 0.19 | 1.6 / 0.47 |
| WebGL 2, flat | 0.3 / 0.97 | 0.7 / 1.89 |
| WebGL 2, tree | 0.3 / 1.97 | 0.7 / 2.02 |
| WebGL 2, rooms or horizon | 0.4 / 1.83 | 5.6 / 1.54 |

The CPU column is clear on one point: the horizon costs about 1 ms under WebGPU and 5 ms under WebGL 2, where it
tests 20,000 instances. Repeat on a quiet machine with the `mode=timed` command, several times and in both orders.

## Decision

**Rooms and portals: adopt later, as an optional entry.** They remove work that neither the tree nor, on WebGL 2,
anything else removes. On the interior, WebGL 2 draws 6k triangles for 117k, and WebGPU 64k for 140k in 67 draws for
154. The pictures are identical and the test costs under 0.1 ms.

A gain in frame time is **not** shown: the track is too light. Before adoption it needs a heavier indoor scene, rooms
and doors given by the game, and the light and mirror sets wired into the shadow and camera views. This is a proposal
to the owner, not part of 0.9.0.

**Terrain horizon: do not adopt.** It keeps under a third of the triangles, but on the CPU it costs more than the GPU
work it saves can repay at this size. Revisit if it runs on the GPU, or over far fewer and larger items.

Not measured: other hardware, shadow views and mirrors in the engine, moving occluders other than the one door.
