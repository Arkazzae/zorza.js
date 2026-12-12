// Public entry of the audio module (ARCHITECTURE §13).
//
//   const audio = createAudio({ language: 'pl', fallbackLanguages: ['en'] });
//   audio.define('door/open', { variants: ['sfx/door/open_01.mp3', 'sfx/door/open_02.mp3'], pitchJitter: 40 });
//   await audio.load(['door/open']);
//   const h = audio.play('door/open', { volume: 0.8 });
//   …each frame: audio.setListenerFromView(camera.view); audio.update(dt);
//
// The module never fetches on its own initiative and needs nothing from the
// host page: the game passes URLs (or bytes) and the host volume.

import { AudioEngine } from './audio.ts';
import { DialogueSystem, type DialogueOptions } from './dialogue.ts';
import { MusicPlayer } from './music.ts';
import type { AudioOptions } from './types.ts';

export interface CreateAudioOptions extends AudioOptions {
  dialogue?: DialogueOptions;
  music?: { bus?: string; decks?: number; lead?: number };
}

export class ZorzaAudio extends AudioEngine {
  readonly music: MusicPlayer;
  readonly dialogue: DialogueSystem;
  constructor(options: CreateAudioOptions = {}) {
    super(options);
    this.music = new MusicPlayer(this, options.music);
    this.dialogue = new DialogueSystem(this, options.dialogue);
  }
}

export function createAudio(options: CreateAudioOptions = {}): ZorzaAudio {
  return new ZorzaAudio(options);
}

export { AudioEngine } from './audio.ts';
export { MusicPlayer, type MusicTrackDef, type MusicPlayOptions } from './music.ts';
export { DialogueSystem, type LineDef, type SayOptions, type SubtitleEvent, type DialogueOptions, type SubtitlePhase } from './dialogue.ts';
export {
  AudioEvents, EVENT_NAMES, EV_ENDED, EV_STOPPED, EV_STOLEN, EV_VIRTUAL, EV_REAL, EV_REFUSED, EV_EXPIRED, EV_STALLED, EV_ERROR, EV_UNLOCKED, EV_STATE,
} from './events.ts';
export { dbToGain, gainToDb, type Curve as AutomationCurve } from './automation.ts';
export { REVERB_PRESETS, generateImpulse } from './reverb.ts';
export { computeRms, envelopeFromData, sampleEnvelope, mouthOpen, type Envelope } from './envelope.ts';
export { scanLibrary, entryToDef, parseClipName, type LibraryEntry, type LibraryRule, type ParsedClipName, type ScanOptions } from './library.ts';
export { parseSprite, type SpriteDef, type SpriteJson } from './sprite.ts';
export { sniffFormat, formatFromUrl, FORMAT_MIME, type Format } from './formats.ts';
export type { AudioStats } from './stats.ts';
export type * from './types.ts';
