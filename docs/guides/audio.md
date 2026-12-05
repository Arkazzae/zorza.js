# Audio

`zorzajs/audio` wraps the Web Audio API in a standalone game audio engine with buses, voice pooling, spatial audio, ducking, snapshots, procedural reverb, music stems, and dialogue queues. It doesn't depend on the renderer and never fetches files on its own.

> [!NOTE]
> The `AudioContext` initializes lazily, stays suspended until the player's first user gesture, and suspends automatically when the tab hides. Before unlock, one-shots drop and loops or streams queue (configurable via `whenLocked` and `queueTimeout`).

## Playing a first sound

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio({ language: 'en', fallbackLanguages: ['en'] });

audio.define('door/open', {
  variants: ['sfx/door/open_01.mp3', 'sfx/door/open_02.mp3'],
  whenLocked: 'queue', // keep the first click while the audio context resumes
  pitchJitter: 40, // +/- cents
  maxInstances: 4,
  cooldown: 0.05,
});

audio.define('lamp/hum', {
  src: 'sfx/lamp.ogg',
  loop: true,
  bus: 'ambience',
  spatial: 'equalpower',
  distance: { ref: 1, max: 20, rolloff: 1 },
});

await audio.load(['door/open', 'lamp/hum'], (p) => console.log(`${p.done}/${p.total}`));

canvas.addEventListener('click', () => {
  audio.unlock();
  audio.play('door/open', { volume: 0.8 });
});
audio.play('lamp/hum', { x: 2, y: 1, z: 0 });

// Per frame, after updating the camera:
audio.setListenerFromView(camera.view);
audio.update(dt);
```

Call `audio.update(dt)` once per frame to run fades, queues, ducking, virtualization, music, and dialogue. If your game intercepts input itself, call `audio.unlock()` inside a user gesture. Before unlock, one-shots drop and loops or streams queue (configurable via `whenLocked` and `queueTimeout`).

## Defining and loading sounds

Register sounds at load time with `audio.define(name, def)`. Sources accept URL strings, `{ url, format }`, `{ bytes, key?, format? }`, `{ sprite, region }`, or ordered format-fallback lists where the first browser-supported codec wins.

| `SoundDef` field | Default | Meaning |
| --- | --- | --- |
| `src`, `variants`, `languages` | one required | Single clip, multiple takes, or per-language map |
| `stream` | `false` | Stream via `<audio>` instead of decoding (for long music or ambience; URLs only) |
| `bus` | `'effects'` | Target bus name |
| `volume`, `rate` | `1`, `1` | Linear gain and playback rate |
| `loop`, `loopStart`, `loopEnd` | `false` | Looping and optional loop region in seconds |
| `select` | `'random'` | Variant selection: `'random'`, `'round-robin'`, or `'shuffle'` |
| `pitchJitter`, `volumeJitter` | `0` | Per-play randomization (± cents, ± dB) |
| `maxInstances`, `steal`, `cooldown` | `32`, `'oldest'`, `0` | Per-sound voice cap, steal rule (`'oldest' \| 'quietest' \| 'refuse'`), re-trigger delay (s) |
| `priority`, `virtualize` | `128`, `true` (loops) | Channel priority (`0–255`); virtualize inaudible loops |
| `spatial`, `distance`, `cone` | `'none'`, inverse (`ref: 1, max: 10000, rolloff: 1`), none | Spatial mode (`'none' \| 'stereo' \| 'equalpower' \| 'hrtf'`), distance model (`'linear' \| 'inverse' \| 'exponential'`), directional cone |
| `fadeOut`, `envelope`, `preload` | `0`, `false`, `false` | Default stop fade, loudness envelope, eager load |

For packed audio sprites, call `audio.defineSprite(name, howlerJson, def?, src?)`. For folders of clips, pass `scanLibrary()` output to `audio.defineLibrary(entries, rules, options)` (run `npx zorzajs audio --help` or the scripts under [`tools/audio/`](../reference/tools.md#audio-tools) to generate sprites, manifests, envelopes, and loudness reports). You can also register procedural `AudioBuffer`s with `audio.registerBuffer(name, buffer, def)`. Manage memory with `load(names, onProgress?)`, `loadAll()`, `isLoaded(name)`, and `unload(names)`.

## Voices and events

`audio.play(name, options)` returns a generation-checked voice handle (`0` if refused). Voices pool up to `maxVoices` (`48` real channels) and `maxVirtualVoices` (`128` records). Control live voices with `isPlaying`, `state`, `position`, `duration`, `stop`, `stopSound`, `stopAll`, `pause`, `resume`, `seek`, `setLoop`, `setVolume`, `fade`, `setRate`, `setDetune`, `setPan`, `setPosition`, `setOrientation`, and `setDistance`.

Read voice lifecycle events from the preallocated `audio.events` queue right after `audio.update(dt)` (`EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE`).

## Buses, ducking, snapshots, and reverb

Default buses sit under `master`: `music`, `ambience`, `effects`, `voice`, `interface`, and the `reverb` return. A `-1 dBFS` master limiter is active by default (`limiter: false` removes it).

```ts
audio.createBus('weapons', { parent: 'effects', volume: 0.9, reverbSend: 0.2 });
audio.setBusVolume('music', 0.6, 0.5);
audio.setBusLowpass('effects', 800);
audio.addDucking({ source: 'voice', target: 'music', amountDb: -9, attack: 0.12, release: 0.6 });
audio.defineSnapshot('underwater', { '*': { lowpass: 600 }, music: { volumeDb: -6 } });
audio.applySnapshot('underwater', 0.5); // later: audio.clearSnapshot(0.5)
audio.setReverb('hall');                // small-room, medium-room, large-room, stone-room, hall, outdoors
audio.setMasterVolume(0.8);
audio.setHostVolume(0.5);               // separate platform volume multiplier
```

## Music and dialogue

`audio.music` handles crossfades, sample-aligned intros, and synchronized stem layers on the `music` bus:

```ts
audio.music.define('town', { sound: 'music/town' });
audio.music.define('battle', { intro: 'music/b-intro', loop: 'music/b-loop' }); // decoded sources only
audio.music.define('layers', { stems: ['music/l1', 'music/l2', 'music/l3'] });
audio.music.play('town', { crossfade: 2 });
audio.music.setStemVolume(1, 0.8, 1);
audio.music.stop(2);
```

For gapless intro-to-loop playback, a single decoded sound with `loopStart` and `loopEnd` avoids any seam between files.

`audio.dialogue` manages a prioritized single-speaker queue with subtitles, automatic music (`-9 dB`) and ambience (`-6 dB`) ducking, localization, and real-time loudness envelopes for lip-sync:

```ts
audio.dialogue.define('hello', {
  speaker: 'guide',
  src: { en: 'vo/guide/hello.mp3', pl: 'vo/guide/hello-pl.mp3' },
  text: { en: 'Welcome.', pl: 'Witajcie.' },
});
await audio.load(audio.dialogue.soundsOf(['hello']));
audio.dialogue.onSubtitle = (e) => showSubtitle(e.phase, e.text); // record is reused; copy what you keep
audio.dialogue.say('hello', { priority: 60 });

// Per frame for jaw animation:
const mouth = audio.dialogue.mouth('guide');
```

Switch languages at runtime via `audio.setLanguage(lang, fallback?, keep?)`. See `examples/audio/index.html` for the `OfflineAudioContext` verification suite.
