# Occlusion culling

`zorzajs/occlusion` makes the GPU leave out static instances that are hidden behind others. From 0.9.0, on WebGPU. The engine never imports it.

```ts
import { createOcclusionCulling } from 'zorzajs/occlusion';

const scene = await engine.createScene(content);
const culling = await createOcclusionCulling(scene, { counters: true });
// later: culling.stats.hidden, culling.remove()
```

It tests against the depth of the frame it is drawing. It does not change the picture, except which of two surfaces at exactly equal depth wins. On the interior track, every depth sample equalled the one drawn without culling. Colour differed where faces of two instances tie and, slightly, at a few other pixels for a reason not found.

## `createOcclusionCulling`

`createOcclusionCulling(scene: Scene, options?: OcclusionOptions): Promise<OcclusionCulling>` is a load step. Await it before the first frame that should use it.

<!-- members: zorzajs/occlusion OcclusionOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `counters` | `boolean` | `false` | Reads the culling counters back into `stats`, a few frames late. Costs a buffer copy a frame |

It throws for a destroyed scene, a second call on one scene and an unknown option. With [`zorzajs/upscale`](upscale.md), create the upscaler first.

<!-- members: zorzajs/occlusion OcclusionCulling -->
| Member | Type | Effect |
| --- | --- | --- |
| `stats` | `OcclusionStats` | What the culling does and counted. One object for its life |
| `readHidden` | `() => Promise<HiddenStatic[]>` | The static instances found hidden in the view drawn last. Waits for the GPU: for diagnostics |
| `remove` | `() => void` | Draws the scene without the culling again and frees its memory |

Destroying the scene also frees the memory.

## What is culled

Each view first draws the solid static instances it saw last frame. It builds a depth pyramid from them, then draws every other instance the pyramid does not hide. The ordinary main pass follows. A cut, an opened door or a new instance changes only how much the first step draws.

| Case | What happens |
| --- | --- |
| Alpha-masked materials | Tested, but they hide nothing |
| Materials with a surface or light hook | Culled like any other; the opaque ones hide others |
| Glass, volume-faded and impostor materials, hooks with `fn vertex`, custom material shaders, morphed meshes | Drawn as without the culling |
| Camera views into the canvas (`prepareViews`, split screen) | Culled, each against its own depth, with its own history; a view's mask filters as without the culling |
| Camera views into a texture (mirrors, screens in the world) | Drawn whole |
| Statics that scene edits add, replace or remove | The statics an edit adds or records again are drawn from the commit's first frame, without a test until the culling has taken them in, at about 1 ms a frame |
| Blended draws and dynamic instances | Drawn as without the culling. Dynamic instances hide nothing |
| Shadows and picking | Not affected: the shadow maps are the same texel for texel |
| WebGL 2 | Draws as without the culling. `stats.reason` is `'webgl2'` |

The culling pays when the GPU spends much of the frame on static geometry that is hidden. Otherwise its passes cost more than they save. Compare `engine.stats.gpuMsMean` with and without it in your scene.

These are our [test scenes](../../development/measurement-tracks.md#what-the-culling-costs) at 1920 × 1080 on an RTX 4070 SUPER:

| Scene | GPU time of a frame without and with it | Change |
| --- | --- | --- |
| A dense city, 100,000 placements | 0.434, 0.389 ms | −10.6% |
| A building of 24 small rooms, 5,000 placements | 0.474, 0.527 ms | +11.4% |
| An open field, 20,000 placements | 0.405, 0.405 ms | None: [the culling rests](#when-it-hides-little) |

## Editable scenes

A commit needs no call. A removed chunk leaves the culling at once. A chunk that is new or changed is drawn whole, without a test, until the culling has taken it in. No frame misses an instance or draws one twice.

Taking chunks in stops after about 1 ms of a frame and goes on in the next, so a big commit does not stall one frame. `stats.waiting` counts the chunks still drawn without a test. Creation takes every chunk in at once. So does the first culled frame of a culling made before the scene was drawn, so make it behind the loading screen. Each edited chunk keeps its own ranges, bundles and history.

A culling made during play, and a view that comes later, records its bundles at about 1 ms a frame too, the chunks nearest the camera first. What is not recorded yet is drawn without a test, so no frame misses an instance. A step is at most 32 groups, and the statics of `createScene` are culled once all their groups are recorded.

A chunk that goes leaves ranges that later chunks take. When none fits, or most of the instance buffer is left unused, everything is laid out again at once, past the 1 ms. `stats.layouts` counts these. It costs about as much as switching the culling on, about 30 ms with 100,000 instances on a desktop.

Each edited chunk has its own indirect draw for each pipeline, material and mesh. The buffers of an editable scene are given room to spare, under 1 MB a view.

## When it hides little

A view whose culling has hidden under 1 in 32 of the instances it sees for about 30 frames draws without it. Every 30th frame it counts again, with the compute passes alone, and takes the culling up when 1 in 16 are hidden. Neither turn changes the picture, except which of two surfaces at exactly equal depth wins.

A view that comes to hide a lot, after a door shuts, say, can draw it all for up to half a second. After an edit it takes the change in first, at about 1 ms a frame. `stats.suspended` says which state the view drawn last is in.

`engine.stats` draw and triangle counts stay those of the chunks the CPU chose. The figures of the GPU are in `culling.stats`.

## Why an object is missing

`freezeCulling` of [`zorzajs/devtools`](devtools.md) lists the hidden instances with the reason `occluded`:

```ts
const occluded = await culling.readHidden();
freezeCulling(scene, camera, { occluded }).draw();
```

<!-- members: zorzajs/occlusion HiddenStatic -->
| Field | Type | Meaning |
| --- | --- | --- |
| `record` | `number` | Its place in the culling's list of instances, which a commit can change |
| `geometry` | `number` | The geometry it draws |
| `min` | `[number, number, number]` | Lower corner of its world box |
| `max` | `[number, number, number]` | Upper corner |

## `OcclusionStats`

<!-- members: zorzajs/occlusion OcclusionStats -->
| Field | Type | Meaning |
| --- | --- | --- |
| `active` | `boolean` | Whether the scene culls by depth |
| `reason` | `string` | Why it does not: `'webgl2'` or `'removed'`; `''` while active |
| `suspended` | `boolean` | Whether the view drawn last draws without the culling because it hid next to nothing |
| `waiting` | `number` | Chunks the view drawn last still draws without a test, because they wait to be taken in |
| `layouts` | `number` | Times the whole of the culling's buffers was laid out, the first at creation |
| `candidates` | `number` | Static instance records the culling can draw or leave out |
| `groups` | `number` | Indirect draws the records share |
| `admitted` | `number` | With `counters`: records in the chunks the CPU chose |
| `outside` | `number` | With `counters`: records outside the view |
| `hidden` | `number` | With `counters`: records hidden by depth |
| `drawnEarly` | `number` | With `counters`: instances the first step drew |
| `drawnLate` | `number` | With `counters`: instances the second step drew |
| `keptNear` | `number` | With `counters`: depth tests given up because a box crosses the near plane |
| `triangles` | `number` | With `counters`: triangles of the indirect draws |
| `pyramidWidth` | `number` | Width of the first level of the depth pyramid of the view drawn last |
| `pyramidHeight` | `number` | Height of that level |
| `pyramidLevels` | `number` | Levels of the pyramid |
| `frame` | `number` | With `counters`: culled main passes up to the one counted |
