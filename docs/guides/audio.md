# Audio

Sounds, voices, buses, spatial audio, music and dialogue, on the Web Audio API. It is a separate module (`src/audio/index.ts`) that needs nothing from the renderer or the host page: you can use it without the rest of the engine. For someone adding sound to a game.

The module never fetches a file on its own initiative. You pass URLs (or bytes you have already read, for example from a pack) and the host volume; which clips ship is your decision. The Web Audio context is created lazily, stays suspended until the player's first gesture, suspends again when the page is hidden or silent, and resumes when needed.

## A first sound

```ts
import { createAudio } from '../../src/audio/index.ts';

const audio = createAudio({ language: 'en' });

audio.define('door/open', {
  variants: ['sfx/door/open_01.mp3', 'sfx/door/open_02.mp3'],   // one is picked at random per play
  pitchJitter: 40,                                              // ± cents per play
  maxInstances: 4,
  cooldown: 0.05,                                               // seconds before it may start again
});
audio.define('lamp/hum', {
  src: 'sfx/lamp.ogg', loop: true, bus: 'ambience',
  spatial: 'equalpower', distance: { ref: 1, max: 20, rolloff: 1 },
});
await audio.load(['door/open', 'lamp/hum'], (p) => console.log(`${p.done}/${p.total}`));

audio.play('door/open', { volume: 0.8 });
const hum = audio.play('lamp/hum', { x: 2, y: 1, z: 0 });   // returns a numeric handle

// every frame, after the camera is final:
audio.setListenerFromView(camera.view);                      // or setListener(...) / setListenerLookAt(...)
audio.update(dt);
```

Call `audio.update(dt)` once per frame: it advances fades, queues, ducking, virtualisation, music and dialogue, and raises events. `audio.unlock()` is for a game that handles input itself (the module also listens for the first gesture). Until the context is unlocked, a one-shot `play()` is dropped and a loop or stream is queued; set `whenLocked` and `queueTimeout` on a sound to change that.

## Defining sounds

`audio.define(name, def)` at load time; it throws on an invalid definition. A source is a URL, `{ url, format }`, `{ bytes, key?, format? }` (bytes you already have), or `{ sprite, region }`. A list of alternatives of the same take in several formats goes best first, and the engine plays the first the browser can decode.

| `SoundDef` field | Default | Meaning |
| --- | --- | --- |
| `src`, `variants`, `languages` | one required | A single clip; several takes; or a map from language code to a clip or takes (it overrides the other two). |
| `stream` | `false` | Play through a media element instead of decoding: for long music and ambience. Needs URL sources. |
| `bus` | `'effects'` | The bus it plays on. |
| `volume`, `rate` | 1, 1 | Linear gain and playback rate. |
| `loop`, `loopStart`, `loopEnd` | `false` | Looping, with an optional loop region in seconds. |
| `select` | `'random'` | How a take is chosen: `'random'`, `'round-robin'` or `'shuffle'`. |
| `pitchJitter`, `volumeJitter` | 0 | Random variation per play, in ± cents and ± dB. |
| `maxInstances` | 32 | Simultaneous voices of this sound. |
| `steal` | `'oldest'` | What happens at the limit: `'oldest'`, `'quietest'` or `'refuse'`. |
| `cooldown` | 0 | Seconds before the same sound may start again. |
| `priority` | 128 | 0 to 255; higher wins a channel. |
| `whenLocked`, `queueTimeout` | `'drop'` for one-shots, `'queue'` for loops and streams; 1 s, or no limit for loops and streams | What `play()` does before the context is unlocked. |
| `virtualize` | `true` for loops | Inaudible voices give up their channel and resume in place later. |
| `spatial` | `'none'` | `'none'`, `'stereo'`, `'equalpower'` or `'hrtf'`. |
| `distance` | model `'inverse'`, `ref` 1, `max` 10 000, `rolloff` 1 | Distance attenuation; `model` is `'linear'`, `'inverse'` or `'exponential'`. |
| `cone` | none | Directional emission: `inner` and `outer` angles in degrees and `outerGain`. |
| `envelope` | `false` | Attach or compute a loudness envelope (dialogue lines default to computing one). |
| `fadeOut` | 0 | Default fade for `stop()` without a time. |
| `preload` | `false` | Load when defined. |

Many clips from one file: a **sprite** (`audio.defineSprite(name, json, def?, src?)` with Howler's sprite format; names `open_01`, `open_02` group into a variant sound). Many files from a folder: `audio.defineLibrary(entries, rules, options)`, where `entries` come from `scanLibrary(paths, { languages })`, which reads `open_01.mp3` (variants), `talk_r1a-pl.mp3` (languages) and `open_01.ogg` plus `open_01.mp3` (formats) from file names. `tools/audio/sprite.ts` and `tools/audio/manifest.ts` produce the inputs ([tools](../reference/tools.md#audio-tools)). Sounds made in code can be registered with `audio.registerBuffer(name, buffer, def)`.

Loading: `load(names, onProgress?)` returns a promise of `{ done, total, bytesLoaded, bytesTotal, failed }`; `loadAll`, `isLoaded(name)` and `unload(names)` (buffers go when nothing references them) round it out. Decoded buffers serve short sounds; streams serve long ones. Files are cached by URL.

## Playing and controlling

`play(name | index, options)` returns a handle, or 0 when the play was refused. `PlayOptions`: `volume`, `rate`, `detune` (cents), `pan` (-1 to 1, for `'none'` spatial mode), `loop`, `when` (context time, sample-accurate for decoded sounds), `offset`, `fadeIn` and `fadeCurve`, `bus`, `priority`, `x`, `y`, `z`, `variant`, `language`, and `onEnd(handle, reason)`.

| Control | Methods |
| --- | --- |
| State | `isPlaying(h)`, `state(h)`, `position(h)`, `duration(h)` |
| Stop and pause | `stop(h, fade?)`, `stopSound(name, fade?)`, `stopAll(bus?, fade?)`, `pause(h)`, `resume(h)`, `seek(h, seconds)` |
| Level and pitch | `setVolume(h, v, time?, curve?)`, `fade(h, to, time, curve?, from?)`, `setRate(h, r)`, `setDetune(h, cents)`, `setPan(h, pan, time?)`, `setLoop(h, loop)` |
| Space | `setPosition(h, x, y, z)`, `setOrientation(h, x, y, z)`, `setDistance(h, ref, max, rolloff)` |

A handle is a small integer that stops resolving when the voice ends. Voices are pooled (`maxVoices`, default 48 real channels; `maxVirtualVoices`, 128 records including virtual and queued voices). Events (`ended`, `stopped`, `stolen`, `virtual`, `real`, `refused`, `expired`, `stalled`, `error`, `unlocked`, `state`) fill a preallocated queue during `update`:

```ts
audio.update(dt);
const ev = audio.events;
for (let i = 0; i < ev.length; i++) if (ev.kind[i] === EV_ENDED) onEnded(ev.handle[i]);   // EV_* from the module
```

`audio.stats` is one preallocated record: `contextState`, `activeVoices`, `virtualVoices`, `pendingVoices`, `plays`, `stolenVoices`, `refusedPlays`, `buffers`, `bufferBytes`, `loadErrors`, `decodeErrors` and `updateMs`, among others.

## Buses, ducking, snapshots and reverb

Buses form a tree under `master`. The standard ones are `master`, `music`, `ambience`, `effects`, `voice`, `interface`, and `reverb` (the send return).

```ts
audio.createBus('weapons', { parent: 'effects', volume: 0.9, reverbSend: 0.2 });
audio.setBusVolume('music', 0.6, 0.5);          // name, linear gain, ramp seconds
audio.setBusLowpass('effects', 800);            // Hz
audio.addDucking({ source: 'voice', target: 'music', amountDb: -9, attack: 0.12, release: 0.6 });
audio.defineSnapshot('underwater', { '*': { lowpass: 600 }, music: { volumeDb: -6 } });
audio.applySnapshot('underwater', 0.5);          // later: audio.clearSnapshot(0.5)
audio.setReverb('hall');                          // presets: small-room, medium-room, large-room, stone-room, hall, outdoors
audio.setMasterVolume(0.8);
audio.setMuted(false);
audio.setHostVolume(0.5);                         // 0 to 1, separate from master volume: the embedding page's per-user game volume
```

`BusOptions`: `parent`, `volume`, `lowpass`, `highpass`, `compressor` (`threshold`, `knee`, `ratio`, `attack`, `release`), `reverbSend`, `meter`. A master limiter (a compressor at -1 dBFS, 20:1) is on by default: `limiter: false` in `createAudio` removes it. Reverb is a convolution with an impulse response generated in code (`generateImpulse` is exported); `reverb: null` in `createAudio` turns it off (the default preset is `'medium-room'`).

## Music

`audio.music` plays on the `music` bus with crossfades.

```ts
audio.define('music/town', { src: 'music/town.ogg', stream: true });
await audio.load(['music/town']);
audio.music.define('town', { sound: 'music/town' });                       // a single looped sound
audio.music.define('battle', { intro: 'music/b-intro', loop: 'music/b-loop' });   // plays once, then loops, sample-aligned
audio.music.define('layers', { stems: ['music/l1', 'music/l2', 'music/l3'] });
audio.music.play('town', { crossfade: 2 });
audio.music.setStemVolume(1, 0.8, 1);                                      // stem index, volume, seconds
audio.music.stop(2);
```

Intros and stems need decoded sounds (not `stream`) so they can be scheduled to the sample. A single sound with `loopStart` and `loopEnd` set is the most robust intro-then-loop form: one source, no seam.

## Dialogue

`audio.dialogue` is a line queue where one line holds the floor at a time.

```ts
audio.dialogue.define('hello', {
  speaker: 'guide',
  src: { en: 'vo/guide/hello.mp3', pl: 'vo/guide/hello-pl.mp3' },
  text: { en: 'Welcome.', pl: 'Witajcie.' },
});
await audio.load(audio.dialogue.soundsOf(['hello']));                      // the line's sounds, in the current language
audio.dialogue.onSubtitle = (e) => showSubtitle(e.phase, e.text);          // one record is reused: copy what you keep
audio.dialogue.say('hello', { priority: 60 });
// per frame, for jaw animation:
const open = audio.dialogue.mouth('guide');
```

The same speaker talking again cuts their current line and replaces their queued lines of lower or equal priority; a line of higher priority pre-empts the current one; anything else waits (up to `maxWait`, 6 s by default). While a line plays on the `voice` bus, music is ducked by 9 dB and ambience by 6 dB (`duckMusicDb`, `duckAmbienceDb` in the `dialogue` option of `createAudio`, 0 disables). `mouth(speaker)` samples the line's loudness envelope at the time the listener hears it. Compute envelopes at build time with `tools/audio/envelope.ts` and pass them in a line's `envelope`, or let the engine compute them at load. `setSpeakerPosition(name, x, y, z)` places a speaker.

## Languages

A sound with `languages` carries one clip or set of takes per language. `createAudio({ language, fallbackLanguages })` picks them; `audio.setLanguage(language, fallback?, keep?)` switches, loading the new language for loaded sounds and releasing the others except those in `keep`.

## The audio test page

`examples/audio/index.html` renders short scenes through an `OfflineAudioContext`, which needs no speakers or gesture, and measures the result (queues, ducking, virtualisation, dialogue, reverb and more). A live part waits for a click. Run it with `tools/shot.ts` ([GPU testing](../development/gpu-testing.md)); the page does not use the GPU, but `shot.ts` is the harness that runs it and fails on any failed check.

Logic that needs no audio device (sprite maths, voice allocation and stealing, fade and ducking curves, queue rules, format choice) is tested under `node --test` against a mocked context (`test/audio/`).
