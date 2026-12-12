import { loop } from './timeline.ts';

type Playhead = Pick<HTMLAudioElement, 'currentTime' | 'play' | 'pause' | 'volume' | 'loop'>;

// One external playhead. While silent, advancing the monotonic anchor never depends on animation callbacks.
export function transport(media: Playhead, now: () => number, onError: (reason: unknown) => void) {
  let paused = false, hidden = false, muted = true, destroyed = false;
  let held = 0, anchor = now(), generation = 0;
  media.loop = true;
  media.volume = 0.6;
  const running = () => !paused && !hidden && !destroyed;
  const audible = () => running() && !muted && media.volume > 0;
  function position() {
    if (!running()) return held;
    return audible() ? loop(media.currentTime) : loop(held + (now() - anchor) / 1000);
  }
  function change(apply: () => void) {
    if (destroyed) return;
    const wasPlaying = audible();
    held = position();
    anchor = now();
    apply();
    if (wasPlaying === audible()) return;
    const ticket = ++generation;
    if (wasPlaying) { media.pause(); return; }
    // A user seek, mute or visibility change can supersede an unresolved play request.
    const rejected = (error: unknown) => {
      if (ticket !== generation) return;
      media.pause();
      muted = true;
      anchor = now();
      onError(error);
    };
    try {
      media.currentTime = held;
      void media.play().catch(rejected);
    } catch (error) { rejected(error); }
  }
  return {
    position,
    get paused() { return paused; },
    get muted() { return muted; },
    get gain() { return media.volume; },
    pause(value: boolean) { change(() => { paused = value; }); },
    hide(value: boolean) { change(() => { hidden = value; }); },
    mute(value: boolean) { change(() => { muted = value; }); },
    gainTo(value: number) {
      if (!Number.isFinite(value)) throw RangeError('Invalid gain');
      change(() => { media.volume = Math.max(0, Math.min(1, value)); });
    },
    seek(seconds: number) {
      if (destroyed) return;
      held = loop(seconds);
      anchor = now();
      if (audible()) media.currentTime = held;
    },
    destroy() { change(() => { destroyed = true; }); },
  };
}
