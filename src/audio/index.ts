// Public entry of the audio module (ARCHITECTURE §13).
//
//   const audio = createAudio({ language: 'pl', fallbackLanguages: ['en'] });
//   audio.define('door/open', { variants: ['sfx/door/open_01.mp3', 'sfx/door/open_02.mp3'], pitchJitter: 40 });
//   await audio.load(['door/open']);
//   const door = audio.play('door/open', { volume: 0.8 });   // door.volume = 0.5; door.stop({ fade: 0.2 })
//   …each frame: audio.setListenerFromView(camera.view); audio.update(dt);
//
// Music, dialogue, rooms and further listeners are asked for by name (createMusic, createDialogue, createRooms,
// createListeners), so a game that only plays sounds does not download them. The module never fetches on its own
// initiative and needs nothing from the host page: the game passes URLs (or bytes) and the host volume.

import { EngineError } from '../core/assert.ts';
import { AudioEngine } from './audio.ts';
import type { AudioOptions } from './types.ts';

/**
 * Creates the audio engine. The browser's audio context is made on first use and stays suspended until the first
 * click, tap or key press on the document. Call `update(dt)` once a frame.
 * @example
 * const audio = createAudio();
 * audio.define('door', { src: 'sfx/door.mp3' });
 * await audio.load(['door']);
 * audio.play('door').volume = 0.8;
 */
export function createAudio(options: AudioOptions = {}): AudioEngine {
  // development only {
  if ('music' in options) throw new EngineError("audio: createAudio() option 'music' moved: createMusic(audio, { bus, decks, lead })");
  if ('dialogue' in options) throw new EngineError("audio: createAudio() option 'dialogue' moved: createDialogue(audio, { duckMusicDb, gap })");
  // } development only
  return new AudioEngine(options);
}

export { AudioEngine, Sound, type SoundPosition } from './audio.ts';
export { MusicPlayer, createMusic, type MusicTrackDef, type MusicPlayOptions, type MusicOptions } from './music.ts';
export { DialogueSystem, createDialogue, type LineDef, type SayOptions, type SubtitleEvent, type DialogueOptions, type SubtitlePhase } from './dialogue.ts';
export { AudioListeners, createListeners } from './listeners.ts';
export { RoomAcoustics, createRooms, type SoundOcclusionPoint, type SoundOcclusionQuery, type SoundOcclusionOptions } from './rooms.ts';
export type { AudioEvents } from './events.ts';
export { dbToGain, gainToDb, type Curve as AutomationCurve } from './automation.ts';
export { REVERB_PRESETS, generateImpulse } from './reverb.ts';
export { computeRms, envelopeFromData, sampleEnvelope, mouthOpen, type Envelope } from './envelope.ts';
export { scanLibrary, entryToDef, parseClipName, type LibraryEntry, type LibraryRule, type ParsedClipName, type ScanOptions } from './library.ts';
export { parseSprite, type SpriteDef, type SpriteJson } from './sprite.ts';
export { sniffFormat, formatFromUrl, FORMAT_MIME, type Format } from './formats.ts';
export type { AudioStats } from './stats.ts';
export type * from './types.ts';
