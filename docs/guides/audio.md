# Audio

Web Audio API engine with buses, voice pooling, spatial audio, ducking, snapshots, procedural reverb, music stems, and dialogue queues (`zorzajs/audio`).

Standalone with zero renderer dependency. The module never fetches files on its own; it creates its `AudioContext` lazily, unlocks on the first user gesture, and suspends automatically when the page hides.

## Basic setup

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio({ language: 'en', fallbackLanguages: ['en'] });

audio.define('door/open', {
  variants: ['sfx/door/open_01.mp3', 'sfx/door/open_02.mp3'],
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

audio.play('door/open', { volume: 0.8 });
const hum = audio.play('lamp/hum', { x: 2, y: 1, z: 0 });

// Per frame, after camera update:
audio.setListenerFromView(camera.view);
audio.update(dt);
```

- Call `audio.update(dt)` every frame to advance fades, queues, ducking, voice virtualization, music, and dialogue.
- Call `audio.unlock()` inside your own input handler if needed (the module also listens for user gestures). Before unlock, one-shots drop and loops/streams queue (configurable via `whenLocked` and `queueTimeout`).

## Defining and loading sounds

`audio.define(name, def)` registers a sound at load time. Sources can be URL strings, `{ url, format }`, `{ bytes, key?, format? }`, `{ sprite, region }`, or ordered format-fallback lists (first browser-supported format wins).

| `SoundDef` field | Default | Meaning |
| --- | --- | --- |
| `src`, `variants`, `languages` | one required | Single source, multiple takes, or per-language map |
| `stream` | `false` | Stream via `<audio>` element (for long music/ambience; URL sources only) |
| `bus` | `'effects'` | Target bus name |
| `volume`, `rate` | `1`, `1` | Linear gain and playback rate |
| `loop`, `loopStart`, `loopEnd` | `false` | Looping and optional loop region (seconds) |
| `select` | `'random'` | Variant selection: `'random'`, `'round-robin'`, or `'shuffle'` |
| `pitchJitter`, `volumeJitter` | `0` | Per-play random variation (± cents, ± dB) |
| `maxInstances`, `steal`, `cooldown` | `32`, `'oldest'`, `0` | Per-sound voice cap, steal policy (`'oldest' \| 'quietest' \| 'refuse'`), re-trigger delay (s) |
| `priority`, `virtualize` | `128`, `true` (loops) | Global channel priority (`0–255`); virtualize inaudible loops |
| `spatial`, `distance`, `cone` | `'none'`, inverse (`ref: 1, max: 10000, rolloff: 1`), none | Spatial mode (`'none' \| 'stereo' \| 'equalpower' \| 'hrtf'`), distance model (`'linear' \| 'inverse' \| 'exponential'`), directional cone |
| `fadeOut`, `envelope`, `preload` | `0`, `false`, `false` | Default stop fade, loudness envelope, eager load |

- **Sprites & libraries:** Use `audio.defineSprite(name, howlerJson, def?, src?)` or `audio.defineLibrary(entries, rules, options)` with `scanLibrary()` (see [`tools/audio/`](../reference/tools.md#audio-tools) to generate sprites, manifests, envelopes, and loudness reports).
- **Procedural buffers:** Register an `AudioBuffer` directly with `audio.registerBuffer(name, buffer, def)`.
- **Loading:** `load(names, onProgress?)`, `loadAll()`, `isLoaded(name)`, and `unload(names)`.

## Voices and events

`audio.play(name, options)` returns a generation-checked voice handle (`0` if refused).

- **Playback control:** `isPlaying`, `state`, `position`, `duration`, `stop`, `stopSound`, `stopAll`, `pause`, `resume`, `seek`, `setLoop`.
- **Modulation:** `setVolume(h, v, time?, curve?)`, `fade(h, to, time, curve?, from?)`, `setRate`, `setDetune`, `setPan`.
- **Spatial:** `setPosition(h, x, y, z)`, `setOrientation(h, x, y, z)`, `setDistance(h, ref, max, rolloff)`.
- **Voice limits:** Default `maxVoices: 48` real channels, `maxVirtualVoices: 128` records.
- **Events:** Read the preallocated `audio.events` queue right after `audio.update(dt)` (`EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE`).

## Buses, ducking, snapshots, and reverb

Default bus hierarchy under `master`: `music`, `ambience`, `effects`, `voice`, `interface`, plus `reverb` return. A `-1 dBFS` master limiter is enabled by default (`limiter: false` disables).

```ts
audio.createBus('weapons', { parent: 'effects', volume: 0.9, reverbSend: 0.2 });
audio.setBusVolume('music', 0.6, 0.5);
audio.setBusLowpass('effects', 800);
audio.addDucking({ source: 'voice', target: 'music', amountDb: -9, attack: 0.12, release: 0.6 });
audio.defineSnapshot('underwater', { '*': { lowpass: 600 }, music: { volumeDb: -6 } });
audio.applySnapshot('underwater', 0.5); // later: audio.clearSnapshot(0.5)
audio.setReverb('hall');                // small-room, medium-room, large-room, stone-room, hall, outdoors
audio.setMasterVolume(0.8);
audio.setHostVolume(0.5);               // separate platform/embed volume multiplier
```

## Music and dialogue

### Music (`audio.music`)

```ts
audio.music.define('town', { sound: 'music/town' });
audio.music.define('battle', { intro: 'music/b-intro', loop: 'music/b-loop' }); // decoded sources only
audio.music.define('layers', { stems: ['music/l1', 'music/l2', 'music/l3'] });
audio.music.play('town', { crossfade: 2 });
audio.music.setStemVolume(1, 0.8, 1);
audio.music.stop(2);
```

For gapless intro-to-loop playback, a single decoded sound with `loopStart`/`loopEnd` avoids any seam.

### Dialogue (`audio.dialogue`)

Prioritized single-floor queue with subtitles, automatic music (`-9 dB`) and ambience (`-6 dB`) ducking, localization, and real-time mouth-open loudness envelopes:

```ts
audio.dialogue.define('hello', {
  speaker: 'guide',
  src: { en: 'vo/guide/hello.mp3', pl: 'vo/guide/hello-pl.mp3' },
  text: { en: 'Welcome.', pl: 'Witajcie.' },
});
await audio.load(audio.dialogue.soundsOf(['hello']));
audio.dialogue.onSubtitle = (e) => showSubtitle(e.phase, e.text); // record is reused: copy fields you keep
audio.dialogue.say('hello', { priority: 60 });

// Per frame for lip-sync:
const mouth = audio.dialogue.mouth('guide');
```

Switch languages at runtime with `audio.setLanguage(lang, fallback?, keep?)`.

See `examples/audio/index.html` (offline `OfflineAudioContext` verification suite).
