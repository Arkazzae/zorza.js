# Audio

`zorzajs/audio` plays the sounds of a game: short effects, loops placed in the world, music and spoken lines. It runs on the browser's Web Audio API, needs nothing from the renderer, and downloads only the files you name.

This page plays a sound on each click of a button with the id `play`:

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
audio.define('door', { src: 'sfx/door.mp3', whenLocked: 'queue' });
await audio.load(['door']);

const button = document.getElementById('play') as HTMLButtonElement;
button.addEventListener('click', () => {
  audio.play('door');
});

let last = performance.now();
function frame(now: number): void {
  audio.update((now - last) / 1000);
  last = now;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

- `createAudio()` makes the engine. The browser's audio context is made later, on first use.
- `audio.define('door', …)` names a sound and its file. `audio.load(['door'])` downloads and decodes the file.
- `audio.play('door')` plays the sound.
- `audio.update(dt)` runs once a frame with the seconds since the last frame. It ends finished sounds, runs fades and queues, and moves music and dialogue on.

A browser makes no sound until the player clicks, taps or presses a key on the page. The engine listens for that first gesture on the document. Before it, a short sound is dropped and a loop waits. `whenLocked: 'queue'` makes this short sound wait too, so the click that unlocks the audio is also heard. If your game stops input events before they reach the document, call `audio.unlock()` in your own handler.

> [!NOTE]
> If `audio.update(dt)` has not run 2 seconds after the first `play()`, the engine writes one warning to the console. Without it, ended sounds keep their voices and fades never finish.

## Change a sound while it plays

`audio.play()` returns a `Sound`, the one play it started. Keep it to change the sound later.

```ts
import { createAudio, type Sound } from 'zorzajs/audio';

const audio = createAudio();
audio.define('engine', { src: 'sfx/engine.ogg', loop: true });
await audio.load(['engine']);

const engine: Sound = audio.play('engine', { volume: 0.6 });
engine.volume = 0.9;          // linear gain; the change ramps over 5 ms so it does not click
engine.pitch = 1.2;           // playback rate: 1 as recorded, 2 an octave up
engine.pan = -0.5;            // -1 left to 1 right
engine.fade(0, 2);            // to silence over 2 seconds
console.log(engine.playing, engine.state, engine.time, engine.duration);
engine.stop({ fade: 0.3 });   // stops after a 0.3 s fade
```

Frame code may call `update()`, write `volume`, `pitch` and `position`, and read a playing sound every frame: the engine's own code allocates nothing for them. What the browser does inside its Web Audio calls is not counted. `play()` makes a new `Sound` on each call, and `position` is made on its first read and reused after that. The [reference](../reference/api/modules.md#sound) lists every member with its unit and default.

## Know when a sound has ended

A sound ends by itself. A short sound ends when its clip is over. Any sound ends when it is stopped, when `stopSound()`, `stopAll()` or `dispose()` stops it, or when a newer play takes its voice (see `maxInstances` and `steal` in [Load and define sounds](#load-and-define-sounds)).

Once a sound has ended, `playing` is `false` and `state` is `'ended'`. Reads give 0, `stop()` and `fade()` return `false`, and writes do nothing without throwing. The `Sound` never comes back: the next `play()` returns a new one.

A refused play also returns a `Sound` that has already ended. `play()` refuses a name you never defined, and a sound that was never loaded or is in its `cooldown`. Before the first gesture it refuses a short sound, unless the sound has `whenLocked: 'queue'`. It also refuses a sound whose voices are all busy when its `steal` is `'refuse'`.

To act when a sound ends, pass `onEnd`:

```ts
import { createAudio, type Sound, type SoundEndReason } from 'zorzajs/audio';

const audio = createAudio();
audio.define('alarm', { src: 'sfx/alarm.mp3' });
await audio.load(['alarm']);

audio.play('alarm', {
  onEnd: (sound: Sound, reason: SoundEndReason) => console.log('alarm over:', reason, sound.state),
});
```

`onEnd` runs inside `audio.update(dt)`, in the first update after the end, never inside `play()` or `stop()`. It gets the `Sound` and one reason: `'ended'` (the clip finished), `'stopped'`, `'stolen'` (a newer play took the voice), `'expired'` (it waited longer than `queueTimeout` to start) or `'error'` (its file failed to load). A refused play calls no `onEnd`.

## Set volumes with buses

Every sound plays into a bus, and the buses mix into `master`. The engine makes the buses `music`, `ambience`, `effects`, `voice`, `interface` and `reverb`; a sound plays on `effects` unless its `bus` says otherwise.

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
audio.define('click', { src: 'ui/click.wav', bus: 'interface' });

audio.setBusVolume('effects', 0.7);       // linear gain
audio.setBusVolume('music', 0.3, 1);      // ramps over 1 s
audio.setBusMuted('ambience', true);
audio.setMasterVolume(0.8);
audio.createBus('weapons', { parent: 'effects', volume: 0.9 });

// Music goes 9 dB down while anything plays on the voice bus.
audio.addDucking({ source: 'voice', target: 'music', amountDb: -9, attack: 0.12, release: 0.6 });

// Every bus muffled, music 6 dB down, for a scene under water; then back.
audio.defineSnapshot('underwater', { '*': { lowpass: 600 }, music: { volumeDb: -6 } });
audio.applySnapshot('underwater', 0.5);
audio.clearSnapshot(0.5);

audio.setReverb('hall');
```

A bus name that does not exist throws an `EngineError` that lists the names that do. `setHostVolume(v)` is a second volume from 0 to 1, kept apart from the master, for a launcher or platform that sets the volume of your game.

## Make a sound in code

`registerBuffer` names an `AudioBuffer` that your code filled, so a sound needs no file. This footstep is 80 ms of fading noise.

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
const rate = audio.context.sampleRate;
const buffer = audio.context.createBuffer(1, Math.round(rate * 0.08), rate);
const samples = buffer.getChannelData(0);
for (let i = 0; i < samples.length; i++) {
  samples[i] = (Math.random() * 2 - 1) * (1 - i / samples.length) ** 3;
}
audio.registerBuffer('step', buffer);

addEventListener('keydown', () => { audio.play('step', { volume: 0.4 }); });
let last = performance.now();
requestAnimationFrame(function frame(now) {
  audio.update((now - last) / 1000);
  last = now;
  requestAnimationFrame(frame);
});
```

The sound is ready at once. Press a key to hear it. The first press also unlocks the audio, so its own sound may be lost. Register the sound with `{ whenLocked: 'queue' }` to hear that one too.

## Place a loop in the world

A sound with `spatial` set comes from a point in the world. Each frame, set where the listener is and where the sound is.

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
audio.define('engine', {
  src: 'sfx/engine.ogg',
  loop: true,
  spatial: 'hrtf',
  distance: { ref: 2, max: 60, rolloff: 1 },
});
await audio.load(['engine']);

const car = { x: 0, y: 0, z: -10, speed: 0 };
const engine = audio.play('engine');

let last = performance.now();
function frame(now: number): void {
  const dt = (now - last) / 1000;
  last = now;
  car.speed = Math.min(30, car.speed + dt * 5);
  car.x += car.speed * dt;
  // Listener at the origin, facing -z, with +y up.
  audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  engine.position.set(car.x, car.y, car.z);
  engine.pitch = 0.8 + car.speed * 0.02;
  audio.update(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

Positions are in world units, the same as the scene's. With the renderer, `audio.setListenerFromView(camera.view)` takes the listener from the camera. A loop that cannot be heard, because it is too far or too quiet, turns `'virtual'`: it keeps its place in the clip without a channel and is heard again when it comes back in range.

## Sound in rooms

Each playing sound has a `gain`, a `lowpass` and a `reverbSend` of its own, beside its volume. Change them as the sound or the listener moves; each change ramps over 20 ms.

A spatial sound can fall with distance along a curve of your own, and `air` takes its high tones far away:

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
audio.define('siren', {
  src: 'sfx/siren.ogg',
  loop: true,
  spatial: 'equalpower',
  distance: { curve: [[2, 1], [20, 0.4], [80, 0]], air: 1 },
});
await audio.load(['siren']);
const siren = audio.play('siren', { x: 30, z: -10 });
siren.gain = 0.5;
siren.lowpass = 1200;
siren.reverbSend = 0.3;
```

`createRooms(audio)` adds more reverbs and walls. Each reverb is a bus, so its volume is how much of that room the listener hears. A sound sends to each on its own. In a doorway, give both rooms a part.

```ts
import { createAudio, createRooms } from 'zorzajs/audio';

const audio = createAudio({ reverb: null });
const rooms = createRooms(audio);
rooms.add('cell', 'small-room');
rooms.add('stairs', { decay: 3.9, preDelay: 0.03, damping: 0.3, size: 0.8 });
audio.define('drip', { src: 'sfx/drip.ogg', loop: true, spatial: 'equalpower' });
await audio.load(['drip']);

const drip = audio.play('drip', { x: 4, z: -2 });
rooms.send(drip, 'cell', 0.6);
rooms.send(drip, 'stairs', 0.2);

// The listener stands in the doorway, mostly in the cell.
audio.setBusVolume('cell', 0.7, 0.3);
audio.setBusVolume('stairs', 0.3, 0.3);

// Your game knows its walls: here, one along x = 2.
rooms.setOcclusion((from, to) => (from.x - 2) * (to.x - 2) < 0 ? 1 : 0, { gain: 0.3, lowpass: 800 });
```

`setOcclusion` takes your answer to one question: how much stands between the listener and a sound, from 0 to 1. A raycast of your physics fits. The engine asks a few sounds each frame, in turn, so the cost stays small with many sounds.

## Sound for several players

The players of a split screen share one pair of speakers, so they hear one mix. `createListeners(audio)` gives the engine a listener for each, up to four. A game that never calls it does not download the code.

```ts
import { createAudio, createListeners } from 'zorzajs/audio';

const audio = createAudio();
audio.define('fire', { src: 'sfx/fire.ogg', loop: true, spatial: 'equalpower' });
audio.define('breath', { src: 'sfx/breath.ogg', loop: true, spatial: 'stereo' });
await audio.load(['fire', 'breath']);
const listeners = createListeners(audio);

// The listener's index, 0 to 3, then position, forward and up of that player.
listeners.set(0, 0, 1.7, 0, 0, 0, -1, 0, 1, 0);
listeners.set(1, 12, 1.7, 0, 0, 0, -1, 0, 1, 0);

const fire = audio.play('fire', { x: 10, z: -2 });
audio.play('breath', { x: 12, y: 1.6, listener: 1 });   // only player 1 hears it
audio.update(1 / 60);
console.log(fire.listener);                             // 1: the nearer player

listeners.remove(1);                                    // player 1 leaves
```

Listener 0 is the one `audio.setListener()` moves, so the code of a game for one player stays. `play({ listener })`, `sound.listener` and `rooms.setListenerLevel()` need `createListeners()` and throw without it.

A sound in the world plays once, heard by the listener for whom it is loudest: by distance, cone and walls. So four players at one fire hear it as loud as one player does. Its side and its low-pass are those of that listener.

Another listener takes the sound over when it is louder by 1.5 dB. The change glides over 0.12 s. A listener that moves more than 3 m from one `update()` to the next takes over at once, as after a respawn.

A play with `listener` is for that player alone: breath, own hands, a message on one part of the screen. While that listener is away, the sound is silent and keeps its place in time. It takes no channel, unless it is a stream. A sound without a place stays as it is.

`listeners.setSide(index, side)` is for players who sit side by side. A side of −0.5 moves what the left player hears to the left, so each can tell whose sounds are whose. It is off by default.

With [rooms](#sound-in-rooms), each player stands in a room of its own. `rooms.setListenerLevel(1, 'cell', 0.8)` sets how much of that echo the sounds of listener 1 get. The bus volume of a reverb still counts for everyone. The occlusion query gets the listener's index as its third argument.

## Play music

`createMusic(audio)` returns the music player of `audio`. A game that never imports it does not download its code.

```ts
import { createAudio, createMusic, type MusicPlayer } from 'zorzajs/audio';

const audio = createAudio();
audio.define('town', { src: 'music/town.ogg', bus: 'music' });
audio.define('battle-intro', { src: 'music/battle-intro.ogg', bus: 'music' });
audio.define('battle-loop', { src: 'music/battle-loop.ogg', bus: 'music' });
await audio.load(['town', 'battle-intro', 'battle-loop']);

const music: MusicPlayer = createMusic(audio);
music.define('town', { sound: 'town' });
music.define('battle', { intro: 'battle-intro', loop: 'battle-loop' });

music.play('town');                       // fades in over 2 s
music.play('battle', { crossfade: 2 });   // crossfades from town over 2 s
music.setVolume(0.5);                     // the track at half gain, over 0.5 s
music.stop(2);                            // fades out over 2 s
```

A second `createMusic(audio)` returns the same player, so two parts of a game can both ask for it. `audio.update(dt)` runs the player: a track played before the first gesture starts in the first update after it. After `audio.dispose()`, `play()` returns `false` and plays nothing. The loop of an intro-and-loop track starts on the last sample of the intro. Both need decoded sounds, not `stream: true`; `define()` throws otherwise.

## Play spoken lines

`createDialogue(audio)` returns the dialogue system of `audio`. It plays one line at a time, queues the rest by priority, shows subtitles, and turns music and ambience down while someone speaks.

```ts
import { createAudio, createDialogue, type DialogueSystem, type SubtitleEvent } from 'zorzajs/audio';

const audio = createAudio({ language: 'pl', fallbackLanguages: ['en'] });
const dialogue: DialogueSystem = createDialogue(audio);

dialogue.define('hello', {
  speaker: 'guide',
  src: { en: 'vo/guide/hello.mp3', pl: 'vo/guide/hello-pl.mp3' },
  text: { en: 'Welcome.', pl: 'Witajcie.' },
});
await audio.load(dialogue.soundsOf(['hello']));

const subtitle = document.createElement('p');
document.body.append(subtitle);
dialogue.onSubtitle = (e: SubtitleEvent) => { subtitle.textContent = e.phase === 'start' ? e.text : ''; };
const ticket = dialogue.say('hello');   // 0 when the line was dropped at once

// Each frame, for the guide's jaw:
const open = dialogue.mouth('guide');   // 0 closed to 1 open
console.log(ticket, open);
```

`say()` follows three rules. The same speaker talking again cuts their own line. A line with a higher `priority` cuts the line playing. Any other line waits in the queue, at most `maxWait` seconds (6 by default).

`onSubtitle` runs inside `audio.update(dt)`. It gets `'start'` when a line becomes audible, `'end'` when it ends, and `'drop'` for a line that never played; `reason` says why. The engine reuses one event object for every call, so copy the fields you keep.

While a line plays, music goes 9 dB down and ambience 6 dB down. The options of `createDialogue()` change that: `createDialogue(audio, { duckMusicDb: -12, duckAmbienceDb: 0 })` takes music 12 dB down and leaves ambience alone. Options count on the first call only, the one that makes the system.

`mouth()` reads the line's loudness envelope, made when the line loads or shipped with it from `npx zorzajs audio envelope`. The envelope code comes with `createDialogue()`. A sound you define yourself with `envelope: true` gets its envelope once `createDialogue(audio)` has run, whether that is before or after the sound was defined.

## Load and define sounds

Define sounds while the game loads. `src` is one file, `variants` are takes of one sound with one picked at each play, and `languages` holds a file for each language.

```ts
import { createAudio, type LoadProgress } from 'zorzajs/audio';

const audio = createAudio();
audio.define('step', {
  variants: ['sfx/step_01.ogg', 'sfx/step_02.ogg', 'sfx/step_03.ogg'],
  pitchJitter: 40,      // each play up to 40 cents higher or lower
  maxInstances: 4,      // at most 4 at once; a fifth takes the oldest one's voice
  cooldown: 0.05,       // seconds before the next play is accepted
});
audio.define('rain', { src: [{ url: 'amb/rain.webm', format: 'webm' }, 'amb/rain.mp3'], loop: true, bus: 'ambience' });
audio.define('theme', { src: 'music/theme.mp3', stream: true, bus: 'music', loop: true });

const result: LoadProgress = await audio.load(['step', 'rain'], p => console.log(`${p.done} of ${p.total} files`));
if (result.failed > 0) console.warn(`${result.failed} files failed to load`);
audio.unload(['rain']);
```

A list of files is a list of choices: the engine plays the first one the browser can decode, so put the smallest format first. `stream: true` plays a long file while it downloads instead of decoding it first; use it for music and long ambience. Each file is downloaded and decoded once, however many sounds use it.

`load()` never rejects for a bad file: the promise resolves, `failed` counts the files that could not be fetched or decoded, and a play of that sound ends with `'error'` or is refused. `define()` throws an `EngineError` for a name already defined or a definition without a source. `load()` throws for a name that was never defined. The [reference](../reference/api/modules.md#sound-definition) has every field of `define()` with its default.

Audio sprites, many short sounds in one file, are defined with `audio.defineSprite(name, json)`. `scanLibrary()` and `audio.defineLibrary()` turn a folder of clips into sounds. `npx zorzajs audio --help` lists the tools that make sprites, manifests, envelopes and loudness reports.

## Play in a sandboxed frame

On a game portal the page often runs in a sandboxed iframe with an opaque origin. The engine needs no storage, no workers and no `eval` there. Files you load with `load()` are fetched with the page's `fetch`, so a file on another origin needs CORS headers. A streamed file plays through an `<audio>` element with `crossOrigin = 'anonymous'`; without CORS the browser gives the engine silence.

## End the audio

`audio.dispose()` stops every sound, closes the audio context it made, and ends the music player and the dialogue system. Sounds you still hold read as ended, `play()` returns an ended `Sound`, `music.play()` returns `false` and `dialogue.say()` returns 0. Nothing throws, and a second `dispose()` does nothing.

## Read the event queue

Most games need only `Sound` and `onEnd`. A log, a replay or a debugging tool can read `audio.events`, which lists what happened to every play since the last update; its codes are in `zorzajs/audio/raw`. See [the raw entry in the reference](../reference/api/modules.md#zorzajsaudioraw).

## Reference

- [`createAudio` and the engine](../reference/api/modules.md#audio-zorzajsaudio-srcaudioindexts)
- [`Sound`](../reference/api/modules.md#sound)
- [`createMusic` and `MusicPlayer`](../reference/api/modules.md#music)
- [`createDialogue` and `DialogueSystem`](../reference/api/modules.md#dialogue)
- [Sound definitions and play options](../reference/api/modules.md#sound-definition)
- [Migrating to 0.8.0](migrating-to-0.8.0.md#zorzajsaudio)
