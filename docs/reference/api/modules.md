# Standalone Modules API

Entry points, signatures, and primary exports for the standalone modules that run independently of the renderer.

## Animation (`zorzajs/anim`, `src/anim/index.ts`)

Guide: [Animation](../../guides/animation.md).

```ts
import { compileGraph, createAnimWorld, loadModelAnimations } from 'zorzajs/anim';

const { skeleton, clips, nodes } = await loadModelAnimations(pack, 'hero');
const graph = compileGraph(graphDesc, skeleton, clips);
const anim = createAnimWorld();
const hero = anim.add(skeleton, { graph, sink: scene });
scene.add(meshHandle, { jointOffset: hero.jointOffset });
anim.update(dt); // once a frame, before the scene draws
```

### Setup & world

| Export / Member | Signature | Meaning |
| --- | --- | --- |
| `loadModelAnimations` | `(pack: Pack, name: string) => Promise<{ skeleton, clips, nodes }>` | Loads a model's skeleton, clips, and selected `ModelNodes` ready for `compileGraph` |
| `modelNodes`, `nodeJoint` | `(pack, modelName) => ModelNodes`, `(nodes, name \| id) => number` | Reads `TocModel.nodes` and resolves a selected node's joint index ([selected model nodes](../../guides/attachments-and-anchors.md#selected-model-nodes)) |
| `createSkeleton`, `createClip` | `(data) => Skeleton`, `(skeleton, data, options?) => AnimClip` | Builds skeletons and clips from parsed or procedural data; `{ additive: true }` for keys that are differences |
| `createMask`, `clipMask` | `(skeleton, joints) => JointMask` | Builds bone masks for layered animation blending |
| `compileGraph` | `(desc: GraphDesc, skel: Skeleton, clips: ClipSet) => AnimGraph` | Compiles a layered state-machine / blend-tree graph |
| `createAnimWorld` | `(options?: AnimWorldOptions) => AnimWorld` | Creates a world managing animated instances, pose evaluation, and GPU joint uploads |
| `world.add`, `world.remove`, `world.get` | `(skeleton, { graph?, sink?, jointOffset?, visible? }?) => AnimInstance` | Registers, removes, or retrieves an animated instance |
| `world.update(dt)` | `(dt: number) => void` | Advances all active graphs, evaluates poses, runs IK/springs, and writes joints to the scene |
| `world.setParam`, `world.trigger`, `world.crossfade` | graph control | Drives float/bool/trigger graph parameters and manual state crossfades |
| `world.setVisible`, `world.setWorldTransform`, `world.rootMotionWorld`, `world.bindMorph` | instance state | Culling, root-motion extraction, and morph-target binding |
| `world.setInterval` | `(inst: AnimInstance, frames: number) => void` | From 0.9.0: a new pose every `frames` updates, held between them; graph time, events and root motion advance every update. `dirty`, a return to view and IK, look-at or spring chains pose at once |
| `createAnimThrottle` | `(options?: { steps?: { height, interval }[] }) => AnimThrottle` | From 0.9.0: sets intervals from the height on screen ([guide](../../guides/animation.md#fewer-poses-for-distant-characters)). `add(target)`, `remove(target)`, `update(views)`, `reset()`, `count` |
| `world.events`, `world.stats` | readonly state | Per-frame `AnimEventQueue` and evaluation stats |

### Graph motions

A state's motion (`MotionDesc`) is a clip name or one of these objects. Each nests in the blends.

| Type | Shape | Meaning |
| --- | --- | --- |
| `ClipMotionDesc` | `{ clip, reference? }` | One clip; `reference` is the base pose of an additive layer, `'none'` for an additive clip |
| `Blend1dDesc` | `{ blend1d, points: [{ at, motion }] }` | Interpolates the two points around one parameter's value |
| `Blend2dDesc` | `{ blend2d: [x, y], points: [{ at: [x, y], motion }] }` | [Directional blend](../../guides/animation.md#blend-movement-from-two-axes) by the angle and radius of two `'float'` parameters |
| `BlendDesc` | `{ blend: [{ weight, motion }] }` | Normalised constant or parameter weights |

For `Blend2dDesc`, `at` is in the parameters' own unit. `compileGraph` throws `EngineError` on an unknown or non-float parameter, a non-finite position, two points at one position, two points at the origin, or fewer than two directions from the origin. A NaN parameter reads as `[0, 0]`. Evaluating it does not allocate.

### Procedural rigs, material tracks, and low-level pose helpers

| Area | Exports |
| --- | --- |
| Procedural rigs | `addTwoBoneIK`, `addLookAt`, `addSpringChain`, `shortestArc`, `rotateJointModel`, `refreshJoint`, `chainPath`, `worldToModel`, `modelToWorld` |
| Material tracks | `createMaterialTracks(clip, materials, offset?)` and `sampleMaterialTracks(tracks, time, scene)`: samples glTF `KHR_animation_pointer` texture-transform tracks into `Material.setTextureTransform` without allocating ([animating a material](../../guides/materials.md#animating-a-material)) |
| Property tracks | `loadAnimModel(pack, name, key, events)`, `createAnimPlayers()` and `bindProperties(world, instance, model, targets)`: plays `KHR_animation_pointer` property tracks like any clip ([property tracks](../../guides/animation.md#property-tracks)) |
| Low-level events | `AnimEventQueue`, `createEventQueue`, `clearEvents`, `pushAnimEvent`, `EVENT_CLIP`, `EVENT_STATE_ENTER`, `EVENT_STATE_EXIT` |
| Low-level pose & constants | `accumulatePose`, `blendPose`, `applyAdditive`, `computeModel`, `EASE_*`, `INTERP_*`, `PARAM_*`, `PATH_*`, `POSE_FLOATS_PER_JOINT` |

## Audio (`zorzajs/audio`, `src/audio/index.ts`)

`zorzajs/audio` plays sound effects, loops placed in the world, music and spoken lines on the Web Audio API. Guide: [Audio](../../guides/audio.md).

```ts
import { createAudio, createMusic } from 'zorzajs/audio';

const audio = createAudio();
audio.define('step', { src: '/audio/step.ogg', spatial: 'equalpower' });
audio.define('theme', { src: '/audio/theme.ogg', bus: 'music' });
await audio.load(['step', 'theme']);
const step = audio.play('step', { x: 2, y: 0, z: -4 });
step.volume = 0.8;
const music = createMusic(audio);
music.define('theme', { sound: 'theme' });
music.play('theme');
// Each frame:
audio.setListener(0, 1.7, 0, 0, 0, -1, 0, 1, 0);
audio.update(1 / 60);
```

Volumes are linear gains (1 is unchanged, 0 is silent) unless a name ends in `Db`. Times are seconds. Positions are world units.

### Engine

| Export | Signature | What it does |
| --- | --- | --- |
| `createAudio` | `(options?: AudioOptions) => AudioEngine` | Creates the engine. The audio context is made on first use and stays suspended until the first gesture on the document. |
| `AudioEngine` | class | The engine `createAudio()` returns; its methods are below. |
| `createMusic` | `(audio: AudioEngine, options?: MusicOptions) => MusicPlayer` | The music player of `audio`, made on the first call with its options. Later calls return the same player; their options do not count. |
| `createDialogue` | `(audio: AudioEngine, options?: DialogueOptions) => DialogueSystem` | The dialogue system of `audio`, made on the first call with its options. Later calls return the same system; their options do not count. |
| `createRooms` | `(audio: AudioEngine) => RoomAcoustics` | Several reverbs and occlusion for `audio`, from 0.9.0. Later calls return the same object. See [Rooms](#rooms). |
| `createListeners` | `(audio: AudioEngine) => AudioListeners` | Up to four listeners for a split screen, from 0.9.0. Later calls return the same object. See [Listeners](#listeners). |

After `dispose()`, the music player plays nothing and the dialogue system says nothing. `createDialogue()` also gives the engine the code that makes loudness envelopes, so `Sound.envelope` reads 0 until it has run.

<!-- members: zorzajs/audio AudioOptions -->
| `AudioOptions` field | Default | Meaning |
| --- | --- | --- |
| `maxVoices` | `48` | Channels that can sound at once. |
| `maxVirtualVoices` | `128` | Plays that can exist at once, sounding, virtual or waiting. |
| `maxStreams` | `4` | Streamed sounds at once. |
| `language` | `'en'` | Language of sounds with `languages`. |
| `fallbackLanguages` | `['en']` | Languages tried, in order, when a sound lacks `language`. |
| `seed` | random | Seed of variant picks and jitter. |
| `idleSuspend` | `20` | Seconds without sound before the context suspends. Use `0` to disable. Starting or resuming a sound wakes an idle context. |
| `suspendWhenHidden` | `true` | Suspend while the page is hidden. |
| `limiter` | `true` | A limiter at −1 dBFS on `master`. |
| `declick` | `0.005` | Seconds of fade on hard cuts and volume writes. |
| `virtualThreshold` | `0.001` | Gain under which a loop turns virtual (−60 dB). |
| `reverb` | `'medium-room'` | A preset name, `ReverbParams`, or `null` for no reverb bus. |
| `loadConcurrency` | `6` | Files fetched at once. |
| `context` | none | The engine creates a context on first use. Supply an `AudioContext` or `OfflineAudioContext` to use instead. |
| `createContext` | `AudioContext` | Override the context factory for tests. |
| `document` | `document` | Where the first gesture is listened for, for tests. |
| `fetch` | `fetch` | Downloads files. An override receives `(url, { signal })` so it can abort when the last user releases a file. |
| `createMediaElement` | none | Override the browser’s `<audio>` element factory for tests. |

| `AudioEngine` member | What it does |
| --- | --- |
| `define(name, def: SoundDef): number` | Defines a sound and returns its index. Throws an `EngineError` for a name already defined or a definition with no source. |
| `defineSprite(name, json, def?, src?): string[]` | Defines one sound per region of an audio sprite (Howler JSON); returns their names. |
| `defineLibrary(entries, rules?, options?): string[]` | Defines sounds from `scanLibrary()` output; returns their names. |
| `registerBuffer(name, buffer, def?): number` | Defines a sound from an `AudioBuffer` you made; it is loaded at once. |
| `load(names, onProgress?, languages?): Promise<LoadProgress>` | Downloads and decodes the files of `names`. Resolves when all are done, also when some failed (`failed` counts them). An unknown name throws before any sound in the list is reserved. |
| `loadAll(onProgress?): Promise<LoadProgress>` | Loads every sound defined. |
| `unload(names): void` | Drops the files of `names` when nothing else holds them. |
| `isLoaded(name): boolean` | Whether a sound is ready to play. Streams are ready until disposal. |
| `setLanguage(language, fallback?, keep?): Promise<LoadProgress>` | Switches language and loads the files it needs. |
| `play(name, options?: PlayOptions): Sound` | Starts a play and returns its `Sound`. A refused play returns a `Sound` that has already ended. Allocates one source node and the `Sound`. |
| `stopSound(name, fade?): number` | Stops every play of a sound; returns how many. `fade` defaults to the sound's `fadeOut`. |
| `stopAll(bus?, fade?): number` | Stops every play, or every play on `bus` and its children; returns how many. |
| `update(dt: number): void` | Runs one frame: `dt` in seconds. Ends finished plays, runs fades, queues, ducking, virtual loops, `onEnd`, music and dialogue. Allocates nothing when nothing changes. |
| `unlock(): void` | Starts the audio from inside your own gesture handler. |
| `unlocked: boolean` | Whether sound is allowed yet. |
| `context: BaseAudioContext` | The audio context, made on first read. |
| `now: number` | The context clock in seconds; 0 before the context exists. |
| `setListener(px, py, pz, fx, fy, fz, ux, uy, uz)` | Places the listener: position, forward and up. With several listeners, it is listener 0. |
| `setListenerFromView(view)` | Places the listener from a 4×4 view matrix. |
| `setListenerLookAt(eye, target, up)` | Places the listener at `eye`, facing `target`. |
| `setMasterVolume(v, time?)` | Master gain, 0 and up, ramped over `time` (0.02 s). |
| `setMuted(muted, time?)` | Mutes everything, ramped over `time` (0.02 s). |
| `muted: boolean` | Whether everything is muted. |
| `setHostVolume(v, time?)` | A second master gain, 0 to 1, for the host platform, over `time` (0.05 s). |
| `createBus(name, options?)` | Adds a bus. |
| `setBusVolume(name, v, time?, curve?)` | A bus's gain over `time` (0.02 s). |
| `getBusVolume(name): number` | A bus's gain as last set. |
| `setBusMuted(name, muted, time?)` | Mutes a bus over `time` (0.02 s). |
| `setBusSolo(name, solo, time?)` | Solos a bus over `time` (0.02 s). |
| `setBusLowpass(name, hz, time?)` | A bus's low-pass cutoff in Hz. |
| `setBusHighpass(name, hz, time?)` | A bus's high-pass cutoff in Hz. |
| `setBusCompressor(name, params)` | A bus's compressor, or `null` for none. |
| `setBusReverbSend(name, level, time?)` | How much of a bus goes to the reverb, 0 and up. |
| `addDucking(rule: DuckingRule)` | Lowers `target` by `amountDb` while anything plays on `source`. |
| `defineSnapshot(name, def)` | Names a set of bus settings. |
| `applySnapshot(name, time?)` | Blends to a snapshot over `time` (0.3 s). |
| `clearSnapshot(time?)` | Blends back from the snapshot over `time` (0.3 s). |
| `setReverb(preset)` | A preset (`'small-room'`, `'medium-room'`, `'large-room'`, `'stone-room'`, `'hall'`, `'outdoors'`) or `ReverbParams`. Throws when `reverb: null`. |
| `enableMeter(bus)` | Starts measuring a bus. |
| `readMeter(bus, out: Float32Array): boolean` | Peak and RMS of a bus into `out[0]` and `out[1]`. |
| `suspendContext()` | Pauses the context and streams until the game calls `resumeContext()`, even if the page becomes visible in the meantime. |
| `resumeContext()` | Releases the game pause. The hidden-page and idle pauses remain independent. |
| `events: AudioEvents` | Raw events since the last update, up to 256. `events.dropped` counts the overflow. Codes are in `zorzajs/audio/raw`. |
| `stats: AudioStats` | Counters, rewritten by `update()`. |
| `dispose(): void` | Stops every play, cancels downloads, closes the context the engine made and ends music and dialogue. Held sounds read as ended and new plays are refused. A second call does nothing. |

Bus methods throw an `EngineError` for an unknown bus name.

Identical source lists share one load. Different lists can share a download and decode. If that file fails, each list tries its own remaining choices in order. With `unload()` the last reference releases the file. Pending loads resolve on disposal, with unfinished entries counted as failed. A load still waiting for format detection has no entries yet. Disposal stops progress callbacks and discards late results.

### Sound

`play()` returns a `Sound`: one play. It holds that play only. The `Sound` is over for good once the play has ended, been stopped or had its voice taken by a newer play. Then `playing` is `false`, `state` is `'ended'`, numeric reads give 0, methods return `false`, and writes do nothing without throwing. `update()`, writes to `volume`, `pitch` and `position`, and reads allocate nothing in the engine's own code. `play()` makes a new `Sound`.

| Member | Type | Meaning |
| --- | --- | --- |
| `volume` | `number` | Linear gain. A write ramps over `declick` (0.005 s); negative values give 0. |
| `pitch` | `number` | Playback rate, 1 as recorded. A value that is not above 0 is ignored. |
| `detune` | `number` | Cents on top of `pitch`. |
| `pan` | `number` | −1 left to 1 right, for sounds with `spatial: 'none'`; clamped. |
| `position` | `SoundPosition` | `x`, `y`, `z` and `set(x, y, z)` in world units, for spatial sounds. The view is made on first read. |
| `playing` | `boolean` | Whether the sound plays, is virtual, or waits to start. |
| `state` | `SoundState` | `'pending'`, `'playing'`, `'virtual'`, `'paused'`, `'stopping'` or `'ended'`. |
| `time` | `number` | Seconds into the clip; a write jumps there. |
| `duration` | `number` | Length of the clip in seconds (a stream: `NaN` until known). |
| `loop` | `boolean` | Whether this play loops. |
| `muted` | `boolean` | Silences this play without stopping it. |
| `gain` | `number` | A second linear gain, 0 and up, that volume and fades do not touch. A write ramps over 20 ms. From 0.9.0. |
| `lowpass` | `number` | Cutoff in Hz of this sound's low-pass; `Infinity` is none. A write ramps over 20 ms. From 0.9.0. |
| `reverbSend` | `number` | How much goes to the shared reverb, 0 and up. Throws with `reverb: null`. From 0.9.0. |
| `endTime` | `number` | Context time at which a short decoded sound ends; `Infinity` for loops and streams. |
| `envelope` | `number` | Loudness (RMS, linear) heard now, for sounds with an envelope after `createDialogue()`; else 0. |
| `id` | `number` | The number `audio.events` reports for this play; 0 for a refused play. |
| `listener` | `number` | The listener that hears it, 0 to 3. −1 when nobody does, when it is over, or without a place and no named listener. Needs `createListeners()`; reading it without throws. From 0.9.0. |
| `stop(options?: { fade?: number }): boolean` | method | Stops after `fade` seconds (default: the sound's `fadeOut`). `false` when already over. |
| `fade(to, time, curve?, from?): boolean` | method | Volume to `to` over `time` seconds; `curve` is `'linear'` (default), `'exponential'`, `'equal-power'`; `from` jumps first. |
| `pause(): boolean` | method | Holds the play where it is. |
| `resume(): boolean` | method | Resumes the play from its paused position. A game or page pause can still hold the context. If the browser blocks a wake, the next gesture retries it. |
| `setOrientation(x, y, z): boolean` | method | Facing of a sound with a `cone`. |
| `setDistance(ref, max, rolloff): boolean` | method | Distance settings for this play only. |

`onEnd` in `PlayOptions` is `(sound: Sound, reason: SoundEndReason) => void`. It runs inside `update()`, once, after the play is over, even if the raw event queue filled up. If an `onEnd` handler ends another play, its callback waits for the next update. `SoundEndReason` is `'ended'`, `'stopped'`, `'stolen'`, `'expired'` (it waited longer than `queueTimeout`) or `'error'` (its file failed). A refused play calls no `onEnd`. Disposal clears pending callbacks.

### Sound definition

Supply at least one of `src`, `variants` and `languages`.

<!-- members: zorzajs/audio SoundDef -->
| `SoundDef` field | Default | Meaning |
| --- | --- | --- |
| `src` | none | One clip: a URL, `{ url, format }`, `{ bytes, key?, format? }`, `{ sprite, region }`, or a list of these in order of preference. |
| `variants` | none | Takes of the sound; one is picked at each play. |
| `languages` | none | `{ en: …, pl: … }`: a clip or takes per language. |
| `stream` | `false` | Play through an `<audio>` element while downloading. URLs only; no intros or stems. |
| `bus` | `'effects'` | The bus it plays into. |
| `volume` | `1` | Linear gain. |
| `pitch` | `1` | Playback rate: 1 as recorded, 2 an octave up and twice as fast. |
| `loop` | `false` | Whether plays loop. |
| `loopStart` | `0` | Start of the looped part, in seconds from the clip start. |
| `loopEnd` | `duration` | End of the looped part, in seconds from the clip start. |
| `select` | `'random'` | Pick of takes: `'random'`, `'round-robin'`, `'shuffle'`. |
| `pitchJitter` | `0` | Change of pitch per play, up to ± cents. |
| `volumeJitter` | `0` | Change of volume per play, up to ± dB. |
| `maxInstances` | `32` | Plays of this sound at once. |
| `steal` | `'oldest'` | At `maxInstances`, which play gives way: `'oldest'`, `'quietest'`, or `'refuse'` the new one. |
| `cooldown` | `0` | Seconds after a play before the next is accepted. |
| `priority` | `128` | 0 to 255; when channels run out, a higher priority takes one from a lower. |
| `whenLocked` | `'drop'` (`'queue'` for loops and streams) | What a play does before the first gesture, and while its file still loads. |
| `queueTimeout` | `1` (`Infinity` for loops and streams) | Seconds a queued play may wait; then it ends with `'expired'`. |
| `virtualize` | `loop` | A loop that cannot be heard gives up its channel and keeps time. |
| `spatial` | `'none'` | `'none'`, `'stereo'`, `'equalpower'` or `'hrtf'`. |
| `distance` | none | Override the `DistanceParams` defaults below for a spatial sound. |
| `cone` | none | `{ inner, outer, outerGain }`: angles in degrees and the gain outside. |
| `fadeOut` | `0` | Seconds of fade when stopped without a `fade`. |
| `envelope` | `false` | `true` makes a loudness envelope at load; data ships one. Made once `createDialogue()` has run. |
| `preload` | `false` | Load when defined. |

<!-- members: zorzajs/audio DistanceParams -->
| `DistanceParams` field | Default | Meaning |
| --- | --- | --- |
| `model` | `'inverse'` | How gain falls with distance. Also accepts `'linear'` and `'exponential'`. |
| `ref` | `1` | Distance in world units where gain starts to fall. |
| `max` | `10000` | Distance where the linear model stops reducing gain. |
| `rolloff` | `1` | How quickly gain falls. Zero keeps the volume constant. |
| `curve` | none | `[metres, gain]` points from near to far, in place of the four fields above. Straight lines between them, the end values beyond. From 0.9.0. |
| `air` | `0` | Air takes high tones with distance: a low-pass at 50000 / √(`air` × metres) Hz. 1 is still air. From 0.9.0. |

<!-- members: zorzajs/audio PlayOptions -->
| `PlayOptions` field | Default | Meaning |
| --- | --- | --- |
| `volume` | `1` | Linear gain, multiplied with the sound's `volume`. |
| `pitch` | `SoundDef.pitch` | Playback rate. |
| `detune` | `0` | Cents on top of `pitch`. |
| `pan` | `0` | −1 left to 1 right, for sounds with `spatial: 'none'`. |
| `gain` | `1` | A second gain beside `volume`; see `Sound.gain`. |
| `lowpass` | `Infinity` | Cutoff in Hz of this play's low-pass. |
| `reverbSend` | `0` | How much goes to the shared reverb, 0 and up. |
| `listener` | none | The only listener that hears the play, 0 to 3; silent while it is away. No effect on the volume of a sound without a place. Needs `createListeners()`. From 0.9.0. |
| `loop` | `SoundDef.loop` | Loop this play. |
| `when` | now | Context time to start, sample-accurate for decoded sounds. |
| `offset` | `0` | Seconds into the clip. |
| `fadeIn` | `0` | Seconds of fade from silence. |
| `fadeCurve` | `'linear'` | Shape of the fade-in. |
| `bus` | `SoundDef.bus` | Another bus for this play; an unknown name throws. |
| `priority` | `SoundDef.priority` | 0 to 255. |
| `x` | `0` | Start position of a spatial sound. |
| `y` | `0` | Start position of a spatial sound. |
| `z` | `0` | Start position of a spatial sound. |
| `variant` | automatic | Which take to play, from 0. By default the sound's selection rule picks the take. |
| `language` | `audio.language` | The language for this play. |
| `onEnd` | none | See above. |

`LoadProgress` has `done` and `total` (files), `failed`, `bytesLoaded` and `bytesTotal` (0 when the server sends no length).

### Rooms

From 0.9.0. `createRooms(audio)` returns a `RoomAcoustics`. A game that never imports it does not download its code. Guide: [Sound in rooms](../../guides/audio.md#sound-in-rooms).

| Member | What it does |
| --- | --- |
| `add(name, reverb)` | Adds a reverb, a preset name or `ReverbParams`, with a bus `name` under `reverb`. At most 7. Makes its impulse response now. |
| `send(sound, name, level): boolean` | How much of a `Sound` goes to the reverb `name`, 0 and up. `false` once it is over. Throws for an unknown reverb. |
| `setOcclusion(query, options?)` | `query(from, to, listener)` answers 0 (free) to 1 (blocked), from a listener to a sound. `null` takes it away. |
| `setListenerLevel(listener, name, level, time?)` | How much of the reverb `name` a listener hears, 0 and up, default 1. Ramps over `time` seconds, or 20 ms. Needs `createListeners()`; throws without it and for bad input. |

A `SoundOcclusionQuery` gets two `SoundOcclusionPoint`s with `x`, `y` and `z`, which the engine reuses, and the listener's index. Each spatial sound is asked when it starts. After that `update()` asks `perFrame` questions, the sounds in turn, and the answers are smoothed.

With several listeners, the one that hears a sound is asked. So is one that would hear it louder if nothing stood between them.

<!-- members: zorzajs/audio SoundOcclusionOptions -->
| `SoundOcclusionOptions` field | Default | Meaning |
| --- | --- | --- |
| `perFrame` | `4` | Questions in one `update()`. A sound that starts or changes listener asks at once besides. |
| `gain` | `0.35` | Gain of a wholly blocked sound, 0 to 1. |
| `lowpass` | `900` | Cutoff in Hz of a wholly blocked sound, 10 to 20000. |
| `time` | `0.15` | Time constant of the smoothing in seconds; 0 is at once. |

A send leaves a sound after its own gain and low-pass and before its panning. It carries the distance gain and the bus volumes, but not a bus's filters or compressor.

### Listeners

From 0.9.0. `createListeners(audio)` returns an `AudioListeners`. A game that never imports it does not download its code. Guide: [Sound for several players](../../guides/audio.md#sound-for-several-players).

Listener 0 is the one `audio.setListener()` moves. After `audio.dispose()` the methods change nothing.

| `AudioListeners` member | What it does |
| --- | --- |
| `set(index, px, py, pz, fx, fy, fz, ux, uy, uz)` | Places listener `index`, 0 to 3; one that is not there yet comes. Throws for another index. |
| `setFromView(index, view)` | Places a listener from a 4×4 view matrix. |
| `setLookAt(index, eye, target, up)` | Places a listener at `eye`, facing `target`. |
| `remove(index): boolean` | Takes a listener away; `false` when there was none. Throws for the only one. |
| `setSide(index, side)` | Moves what that listener hears to the left (−1) or the right (1); 0, the default, moves nothing. |
| `has(index): boolean` | Whether there is a listener at `index`. |
| `count: number` | How many listeners there are, 1 to 4. |

### Music

`MusicPlayer`, as `createMusic()` returns it. It plays on the `music` bus by default.

| Member | What it does |
| --- | --- |
| `define(name, def: MusicTrackDef)` | Defines a track. Throws for an unknown sound, an intro without a loop, a streamed intro or stem, or more than 10 parts. |
| `play(name, options?: MusicPlayOptions): boolean` | Starts a track, fading from the one playing. Before the first gesture it waits. Throws for an unknown track; returns `false` after `dispose()`. |
| `stop(fade?, curve?)` | Fades the track out (2 s, equal-power). |
| `setVolume(volume, time?, curve?)` | The track's gain, over `time` (0.5 s). |
| `setStemVolume(stem, volume, time?, curve?): boolean` | One stem's gain over `time` (1 s); `false` for a stem that does not exist. |
| `playing: string` | The track playing or waiting, `''` when none. |
| `sounds: readonly Sound[]` | The `Sound`s of the track playing (intro, loop, stems); a new array on each read. |

<!-- members: zorzajs/audio MusicOptions -->
| `MusicOptions` field | Default | Meaning |
| --- | --- | --- |
| `bus` | `'music'` | The bus the music plays into. |
| `decks` | `3` | Decks, one track each: two crossfade, and a third lets a fade end while the next crossfade starts. |
| `lead` | `0.05` | Seconds from `play()` to the start of a track, so its parts and stems start on the same sample. |

A track has one sound, an intro and a loop, or stems.

<!-- members: zorzajs/audio MusicTrackDef -->
| `MusicTrackDef` field | Default | Meaning |
| --- | --- | --- |
| `sound` | none | One sound, looped unless `repeat` is `false`. |
| `repeat` | `true` | Whether `sound` loops. |
| `intro` | none | A sound played once before `loop`, which starts at its last sample. |
| `loop` | none | The sound that loops after `intro`. |
| `stems` | none | Sounds started together as layers. |
| `stemVolumes` | `1` (each) | Starting gain of each stem. |
| `volume` | `1` | Gain of the whole track. |

<!-- members: zorzajs/audio MusicPlayOptions -->
| `MusicPlayOptions` field | Default | Meaning |
| --- | --- | --- |
| `crossfade` | `2` | Seconds of crossfade from the track playing. |
| `fadeIn` | `crossfade` | Seconds of fade-in when nothing is playing. |
| `curve` | `'equal-power'` | Shape of the crossfade and the fade-in. |
| `offset` | `0` | Seconds into the track to start from. |

### Dialogue

`DialogueSystem`, as `createDialogue()` returns it. One line plays at a time.

| Member | What it does |
| --- | --- |
| `define(id, def: LineDef)` | Defines a line. Throws for an id already defined, an unknown sound, or neither `src` nor `sound`. |
| `say(id, options?: SayOptions): number` | Plays or queues a line; returns a ticket above 0. Returns 0 when the line was dropped at once: refused, the queue full, or after `dispose()`. Throws for an unknown id. |
| `stop(clearQueue?)` | Cuts the line playing, and empties the queue unless `clearQueue` is `false`. |
| `clearQueue()` | Empties the queue. |
| `isSpeaking(speaker?): boolean` | Whether anyone, or `speaker`, holds the floor. |
| `queued: number` | Lines waiting. |
| `sound: Sound \| null` | The `Sound` of the line playing, `null` when none. |
| `mouth(speaker): number` | 0 closed to 1 open, for the speaker's line at the time the listener hears it. |
| `setSpeakerPosition(name, x, y, z)` | Places a speaker; a speaker never placed is at the lowest listener, centred. |
| `soundsOf(ids?): string[]` | The sound names of lines, for `audio.load()`. |
| `onSubtitle: ((e: SubtitleEvent) => void) \| null` | Runs inside `update()` for each `'start'`, `'end'` and `'drop'`. One object is reused for every call. |

`SubtitleEvent` has `phase`, `line`, `speaker`, `text`, `language`, `reason`, `ticket`, `sound` and `time`.

Supply `src` or `sound` for each line.

<!-- members: zorzajs/audio LineDef -->
| `LineDef` field | Default | Meaning |
| --- | --- | --- |
| `speaker` | required | Who speaks. A new line of a speaker cuts that speaker's line. |
| `src` | none | The file per language, as `{ en: 'vo/hi.mp3' }`. |
| `sound` | none | Or the name of a sound already defined. |
| `text` | none | The subtitle per language. |
| `priority` | `50` | Higher plays first and may cut a lower line. |
| `volume` | `1` | Gain of the line. |
| `envelope` | none | Supply mouth envelope data for all languages or per language. With `src`, the engine computes missing data from the file. A line with `sound` uses that sound's `envelope`. |

<!-- members: zorzajs/audio SayOptions -->
| `SayOptions` field | Default | Meaning |
| --- | --- | --- |
| `priority` | `LineDef.priority` | Priority for this call. |
| `language` | `audio.language` | The language to play. |
| `maxWait` | `6` | Seconds the line may wait in the queue. |
| `volume` | `1` | Gain for this call, multiplied with the line's. |

<!-- members: zorzajs/audio DialogueOptions -->
| `DialogueOptions` field | Default | Meaning |
| --- | --- | --- |
| `bus` | `'voice'` | Bus of lines defined with `src`. |
| `duckMusicDb` | `-9` | dB on `music` while a line plays; 0 turns it off. |
| `duckAmbienceDb` | `-6` | dB on `ambience` while a line plays; 0 turns it off. |
| `duckAttack` | `0.12` | Seconds for the ducking to go down. |
| `duckRelease` | `0.6` | Seconds for it to come back. |
| `gap` | `0.15` | Seconds of silence between lines. |
| `maxQueue` | `16` | Lines that can wait. |
| `spatial` | `'stereo'` | Panning of placed speakers. |
| `cutFade` | `0.08` | Seconds of fade when a line is cut. |

### Audio utilities

| Export | Meaning |
| --- | --- |
| `dbToGain(db)` | Decibels to linear gain. |
| `gainToDb(gain)` | Linear gain to decibels. |
| `REVERB_PRESETS` | The reverb presets by name. |
| `generateImpulse(channels, sampleRate, params, seed?)` | Writes the impulse response of reverb settings into `channels`. |
| `computeRms` | A loudness envelope from channel samples, for tools. |
| `envelopeFromData` | An envelope from shipped data. |
| `sampleEnvelope` | An envelope's value at a time. |
| `mouthOpen` | Mouth opening from an envelope, for custom lip sync. |
| `scanLibrary` | Sound entries from a list of file paths. |
| `entryToDef` | A `SoundDef` from one entry. |
| `parseClipName` | Name, language and take of a file name. |
| `parseSprite` | Regions of an audio sprite (Howler JSON). |
| `sniffFormat` | A file's format from its first bytes. |
| `formatFromUrl` | A file's format from its extension. |
| `FORMAT_MIME` | The MIME type of each format. |
| `SoundPosition` | Type of `Sound.position`. |
| `SoundState` | Type of `Sound.state`. |
| `SoundEndReason` | Type of the reason `onEnd` gets. |
| `AutomationCurve` | `'linear'`, `'exponential'` or `'equal-power'`. |
| `AudioDocumentLike` | The part of `document` the engine uses. |

### `zorzajs/audio/raw`

The event queue's codes, for code that reads `audio.events` itself: a log, a replay or a tool. Read the queue right after `update()`; the next `update()` drops the events you saw.

```ts
import { createAudio } from 'zorzajs/audio';
import { EV_ENDED, EVENT_NAMES } from 'zorzajs/audio/raw';

const audio = createAudio();
audio.update(1 / 60);
const e = audio.events;
for (let i = 0; i < e.length; i++) {
  if (e.kind[i] === EV_ENDED) console.log('play', e.handle[i], 'ended');
  else console.log(EVENT_NAMES[e.kind[i]!]);
}
```

| Export | Meaning |
| --- | --- |
| `AudioEvents` | The queue: `length`, `dropped`, and the arrays `kind`, `handle` (a `Sound`'s `id`), `sound` (the sound's index) and `time` (context seconds). |
| `EV_ENDED` | A play reached its end. |
| `EV_STOPPED` | A play was stopped. |
| `EV_STOLEN` | A play lost its voice to another. |
| `EV_EXPIRED` | A play waited too long. |
| `EV_ERROR` | A play's file failed to load. |
| `EV_VIRTUAL` | A loop went virtual. |
| `EV_REAL` | A virtual loop came back. |
| `EV_REFUSED` | A play was refused. |
| `EV_STALLED` | A stream ran dry. |
| `EV_UNLOCKED` | Sound became allowed. |
| `EV_STATE` | The context changed state. |
| `EVENT_NAMES` | The name of each code. |

## Input (`zorzajs/input`, `src/input/index.ts`)

Guide: [Input](../../guides/input.md).

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: canvas });
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space', 'PadA'] });

// Each frame:
input.beginFrame();
if (jump.pressed) playerJump();
```

### Devices, actions, and camera helpers

| Export / Member | Signature | Meaning |
| --- | --- | --- |
| `createInput` | `(options?: InputOptions) => Input` | Captures keyboard, mouse/pointer, touch, and gamepads into one per-frame snapshot (`input.beginFrame(nowMs?)`) |
| `input.keyboard`, `input.mouse`, `input.pads` | `held('KeyW')`, `pressed('left')`, `held('A', 1)`, `stickX('left')` | Devices by name. The gamepad number comes last; without it, all gamepads answer together. An unknown name throws |
| `input.claim`, `input.release`, `input.claimed` | `(what: 'keyboard' \| 'pointer' \| 'gamepad' \| 'all') => …` | The page's own text field or overlay takes a device from the game (reference-counted). A game menu uses a context |
| `createActionMap` | `(input: Input) => ActionMap` | Makes a map of actions and contexts |
| `map.action` | `(name, { kind?, context?, bindings?, interaction? }) => Action` | Makes an action. Without `context` it goes to the context `'default'`, made with priority 0 when first needed |
| `map.context` | `(name, { priority?, exclusive?, block?, consume? }) => ActionContext` | Makes a context: enabled, priority 0, not exclusive, unless the options say otherwise |
| `map.save`, `map.load` | `() => SavedBindings`, `(saved: unknown) => string[]` | `save` returns the bindings that differ from the defaults. `load` applies them, never throws, and returns a message for each entry it skipped |
| `map.get`, `map.getContext`, `map.resetBindings` | `(name) => Action`, `(name) => ActionContext`, `() => void` | Find by name (throws when there is none); restore every default binding |
| `Action` | `pressed`, `released`, `held`, `value`, `x`, `y`, `tapped`, `doubleTapped`, `longPressed`, `heldTime` | This frame's state, read without allocating; `bind`, `bindings`, `setBinding`, `removeBinding`, `resetBindings`, `conflicts`, `capture` for settings screens |
| `ActionContext` | `enabled`, `priority` | A layer of actions. A new value reads back at once and changes the input in the next `beginFrame` |
| `createLook` | `(input: Input, options?: LookOptions) => Look` | First/third-person look helper supporting pointer lock, drag, touch, and stick; `look.source` is `'mouse'`, `'drag'`, `'stick'`, `'touch'` or `''` |
| `createTouchControls`, `createTouchOverlay`, `readSafeArea`, `createGestures` | touch & mobile | Virtual sticks/buttons, safe-area insets, and tap/pinch/pan gesture recognizers |
| `DEFAULT_UI_SELECTOR`, `isUiTarget` | focus & UI | DOM UI-element filtering |

### Binding names

A binding is a string that names one control, or a pattern of them. Keys are `KeyboardEvent.code` values, as in `input.keyboard`.

| Binding | What it reads |
| --- | --- |
| `PadA`, `PadB`, `PadX`, `PadY` | The face buttons: bottom, right, left, top. `PadA` is the cross on a PlayStation gamepad |
| `PadLB`, `PadRB`, `PadLT`, `PadRT` | The shoulder buttons and the triggers. Triggers give 0 to 1 |
| `PadSelect`, `PadStart`, `PadHome`, `PadTouchpad` | The middle buttons |
| `PadLS`, `PadRS` | The sticks pressed down |
| `PadUp`, `PadDown`, `PadLeft`, `PadRight` | The d-pad |
| `PadLX`, `PadLY`, `PadRX`, `PadRY` | One stick axis, -1 to 1, with x right and y up |
| `PadLX+`, `PadLX-`, `PadLY+`, … | One half of an axis, 0 to 1. `PadLY+` is the left stick pushed up |
| `PadLStick`, `PadRStick` | A whole stick, for an `'axis2'` action |
| `PadButton12`, `PadAxis5` | A button or axis by its index, for a gamepad without the standard layout |
| `…@1` | The same control on one gamepad, 0 to 3. Without it, every gamepad |
| `MouseLeft`, `MouseMiddle`, `MouseRight`, `MouseBack`, `MouseForward` | A mouse button |
| `Pointer` | The first mouse button, pen tip or finger on the element |
| `WheelUp`, `WheelDown`, `WheelLeft`, `WheelRight`, `WheelX`, `WheelY` | The wheel: a pulse in a frame it turned, or the notches as a number |
| `MouseX`, `MouseY`, `MouseDelta` | Mouse movement this frame in CSS pixels, x right and y up. `MouseDelta` is 2D |
| `Touch:name`, `Touch:name.x`, `Touch:name.y` | A button or stick of `createTouchControls` |
| `Control+KeyS`, `PadLB+PadA` | The last control, while every control before it is held |
| `2d(up,down,left,right)`, `1d(negative,positive)` | An axis made of buttons. `None` leaves a part empty |

The rule for gamepads: `Pad` and a name that `input.pads` takes. A binding of the wrong size fails: an `'axis2'` action refuses `PadLX` with an error. When several bindings of one action move at once, the one pushed furthest wins.

`capture` takes the first key, mouse button or wheel turn that goes down after it starts, or a stick axis that moves past 0.6. A key held when it starts is not taken. Its `onDone` runs inside `beginFrame`, with `null` after a cancel.

### Ray & primitive picking, replay

| Export | What it does |
| --- | --- |
| `screenToPlane(camera, canvas, x, y, plane, out?)` | Returns a world point under a CSS pixel or `null` for an empty viewport, parallel ray or hit behind the near plane. |
| `rayFromCss` | `(out, cssX, cssY, cssW, cssH, invViewProj)`: writes the ray through a point on the canvas, in CSS pixels |
| `rayFromNdc` | The same from normalised device coordinates, -1 to 1 |
| `rayFromPointer` | The ray through a pointer of the input; returns `false` when the pointer is not there |
| `rayFromCamera` | As `rayFromPointer`, with the inverse view-projection taken from the camera |
| `createPickList` | `(capacity) => PickList`: a list of up to `capacity` spheres, boxes, oriented boxes and planes |
| `addSphere` | `(list, id, cx, cy, cz, radius, mask?)`: adds a sphere and returns its shape index |
| `setSphere` | `(list, index, cx, cy, cz, radius)`: moves a sphere |
| `addBox` | `(list, id, minX, minY, minZ, maxX, maxY, maxZ, mask?)`: adds a box and returns its shape index |
| `setBox` | `(list, index, minX, minY, minZ, maxX, maxY, maxZ)`: moves a box |
| `addObb` | Adds an oriented box: centre, half sizes and a rotation. Returns its shape index |
| `setObb` | Moves an oriented box |
| `addPlane` | `(list, id, nx, ny, nz, d, mask?)`: an endless plane |
| `pick` | `(list, ray, hit, mask?)`: the nearest shape whose mask meets `mask`. Returns its index, or -1 |
| `createHit` | Makes the `Hit` that `pick` fills: `index`, `id`, the distance `t`, `point`, `normal` and `kind` |
| `resetHit` | Clears a `Hit`: `kind` becomes `''`, `index` and `id` -1, `t` Infinity |
| `createHover` | `(input, list) => Hover`: the id under the pointer and whether it changed this frame |
| `createDrag` | `(input, list, options?) => Drag`: press, drag and drop of a shape; `drag.state` is `'idle'`, `'pressed'` or `'dragging'` |
| `raycastSpheres` | `(ray, data, count, hit, stride?)`: a ray against packed spheres, without a list. Returns the nearest index, or -1 |
| `raycastBoxes` | The same for packed boxes |
| `raycastObbs` | The same for packed oriented boxes |
| `raycastPlanes` | The same for packed planes |
| `createRecorder` | Makes a recorder for `input.record` |
| `clearRecorder` | Empties a recorder |
| `recordingBytes` | The bytes recorded so far, for `input.replay` |
| `InputScript` | Writes a recording from code, for tests |
| `InputDocumentLike` | The part of `document` that `createInput` uses |

### Integer ids and the event queue (`zorzajs/input/raw`)

For code that reads `input.controls` and `input.controlEdges` by id, writes records into `input.queue` itself, or decodes a recording. A game that reads actions and keys by name does not import it.

| Area | Exports |
| --- | --- |
| Control ids | `Key`, `KEY_CODES`, `keyIndex`, `keyName`, `CTRL_*`, `MOUSE_*`, `PAD_*`, `padButtonControl`, `padAxisControl`, `controlClass`, `CLASS_*`, `CONTROL_*` |
| Pointers | `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH`, `MASK_*`, `OWNER_*`, `buttonsToMask` |
| Event queue | `pushInputEvent`, `InputEventQueue`, `EV_*`, `P_*`, `POINTER_FIELDS`, `PAYLOAD`, `MOD_*`, `LOCK_ERR_*`, `WHEEL_LINE_PX`, `WHEEL_NOTCH_PX` |
| Bindings and shapes | `parseBinding`, `parseControl`, `TOUCH_BUTTON`, `TOUCH_STICK`, `PICK_SHAPE_*`, `SHAPE_STRIDE` |

## Core and math (`zorzajs/core`, `src/core/index.ts`)

Allocation-free math namespaces in gl-matrix style (`fn(out, a, b?) => out`; only `create()` and `color.rgbaFromHex()` allocate). Pure TypeScript that runs in browsers, workers, and Node.

```ts
import { color, quat, Stepper, vec3 } from 'zorzajs/core';

const dir = vec3.create();
vec3.normalize(dir, vec3.set(dir, 1, 2, -3));
const linearOrange = color.rgbaFromHex(0xff8800);
```

### Math namespaces

| Namespace | Key functions |
| --- | --- |
| `vec2` | `create`, `set`, `copy`, `add`, `sub`, `scale`, `dot`, `length`, `normalize`, `lerp` |
| `vec3` | `create`, `set`, `copy`, `add`, `sub`, `mul`, `scale`, `scaleAndAdd`, `negate`, `min`, `max`, `lerp`, `dot`, `cross`, `length`, `lengthSq`, `distance`, `normalize`, `transformMat4`, `transformMat4Dir`, `transformQuat`, `equalsApprox` |
| `vec4` | `create`, `set`, `copy`, `scale`, `dot`, `lerp`, `transformMat4` |
| `quat` | `create`, `identity`, `set`, `copy`, `fromAxisAngle`, `mul`, `rotateX`, `rotateY`, `rotateZ`, `conjugate`, `length`, `normalize`, `dot`, `slerp`, `fromEuler(out, x, y, z, order?)`, `fromYawPitchRoll`, `fromMat4` |
| `mat4` | `create`, `identity`, `copy`, `mul`, `transpose`, `invert`, `fromTRS`, `fromTranslation`, `lookAt`, `perspectiveReverseZ`, `orthographicReverseZ`, `frustumPlanes` |
| `mat34` | `create`, `identity`, `fromMat4`, `toMat4`, `writeTRS`, `writeTRS3`, `writeTRSFrom`, `mul`, `write`, `transformPoint`, `transformDir`, `uniformScale` |
| `aabb` | `create`, `empty`, `isEmpty`, `set`, `expandPoint`, `union`, `center`, `extents`, `boundingRadius`, `transformMat34`, `containsPoint`, `intersects` |
| `ray` | `create`, `set`, `fromNdc`, `intersectAabb`, `intersectSphere`, `intersectPlane`, `at` |
| `color` | `srgbToLinear`, `linearToSrgb`, `fromSrgb`, `fromHex(out, 0xRRGGBB)`, `rgbaFromHex(hex, alpha?)`, `luminance`, `pbrNeutral` |
| `scalar` | `clamp`, `saturate`, `lerp`, `smoothstep`, `damp`, `hash01`, `createRng` |

### Errors, clock, and stepping

- `EngineError` — error class thrown on invalid load-time inputs or unsupported backend features.
- `Clock` — monotonic millisecond clock interface (`() => number`).
- `Stepper`, `StepperOptions` — fixed-rate simulation loop helper (below).

### Fixed-rate stepping

Construct a `Stepper` with `StepperOptions` and a callback that accepts one step's duration in seconds. Use `rate` for steps per second and `maxSteps` for the per-call limit. If another simulation supplies a fixed timestep in seconds, pass `1 / timestep` as `rate`. `tempo` defaults to `1`.

Pass elapsed real seconds to `advance(dt)`. It returns the number of steps performed. Read `steps`, `droppedTime` (in simulation seconds), and `fraction` (`[0, 1)`) for render interpolation. With a frame-time cap, pass `budgetMs` and a monotonic `now` function returning milliseconds (a running callback may finish after the deadline).

Set `paused = true` to freeze simulation time without discarding pending backlog. Call `singleStep()` while paused to advance one tick on demand. See [Sharing a fixed step with another simulation](../../guides/physics2d.md#sharing-a-fixed-step-with-another-simulation).
