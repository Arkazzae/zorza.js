// Sound in rooms, rendered through an OfflineAudioContext (no speakers, no gesture) and measured in bands: a sound's
// own low-pass and gain, air, a distance curve, sends to two reverbs, and occlusion. Expected levels come from the
// second-order Butterworth response and from the numbers the page itself sets.
// node tools/build.ts && node tools/shot.ts --page examples/sound-rooms-check/index.html
import { createAudio, createRooms, type AudioEngine, type RoomAcoustics, type Sound, type SoundDef } from '../../src/audio/index.ts';
import { SR, db, maxStep, rms, toneAmp } from '../audio/measure.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const F = (seconds: number): number => Math.round(seconds * SR);
const round = (x: number): number => Math.round(x * 100) / 100;

interface Scene {
  audio: AudioEngine;
  rooms: RoomAcoustics;
  /** Registers a buffer whose sample i is `at(i)`. */
  clip(name: string, seconds: number, at: (i: number) => number, def?: Omit<SoundDef, 'src'>): void;
}

/** Renders `seconds` with update() every 512 frames; `frame(t)` runs before each update, `start` before the first. */
async function render(seconds: number, start: (s: Scene) => void, frame: (s: Scene, t: number) => void = () => {}): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, F(seconds), SR);
  const audio = createAudio({ context: ctx, limiter: false, reverb: null, document: null, seed: 7, idleSuspend: 0 });
  const scene: Scene = {
    audio, rooms: createRooms(audio),
    clip: (name, length, at, def = {}) => {
      const b = ctx.createBuffer(1, F(length), SR), d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = at(i);
      audio.registerBuffer(name, b, def);
    },
  };
  audio.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
  start(scene);
  audio.update(0);
  const step = 512;
  let f = step;
  const next = (): void => {
    if (f >= ctx.length) return;
    const at = f;
    f += step;
    void ctx.suspend(at / SR).then(() => {
      frame(scene, at / SR);
      audio.update(step / SR);
      next();
      void ctx.resume();
    });
  };
  next();
  return ctx.startRendering();
}

const tones = (freqs: readonly number[]) => (i: number): number => freqs.reduce((sum, f) => sum + 0.25 * Math.sin(2 * Math.PI * f * i / SR), 0);
/** Level of the tone at `f` Hz in the left channel between two times, in dB. */
const level = (out: AudioBuffer, f: number, from: number, to: number): number => db(toneAmp(out.getChannelData(0), F(from), F(to), f));
/** A second-order Butterworth low-pass at `fc`, bilinear transform, in dB. */
const butterworth = (fc: number, f: number): number => -10 * Math.log10(1 + (Math.tan(Math.PI * f / SR) / Math.tan(Math.PI * fc / SR)) ** 4);
const near = (a: number, b: number, eps: number): boolean => Math.abs(a - b) <= eps;

const BANDS = [200, 2000, 8000] as const;

async function filterAndGain(): Promise<void> {
  let sound!: Sound;
  const out = await render(1.5, (s) => {
    s.clip('t', 1, tones(BANDS), { loop: true });
    sound = s.audio.play('t');
  }, (_, t) => {
    if (t >= 0.5 && sound.lowpass === Infinity) sound.lowpass = 1000;
    if (t >= 1 && sound.gain === 1) sound.gain = 0.5;
  });
  const before = BANDS.map((f) => level(out, f, 0.2, 0.4));
  const low = BANDS.map((f, i) => level(out, f, 0.7, 0.9) - before[i]!);
  const half = BANDS.map((f, i) => level(out, f, 1.2, 1.4) - before[i]!);
  check('a low-pass of one sound at 1000 Hz, by band', BANDS.every((f, i) => near(low[i]!, butterworth(1000, f), 0.15)),
    { db200: round(low[0]!), db2000: round(low[1]!), db8000: round(low[2]!), expected: BANDS.map((f) => round(butterworth(1000, f))).join(' / ') });
  check('gain 0.5 on top of it takes 6.02 dB from every band', BANDS.every((f, i) => near(half[i]!, butterworth(1000, f) - 6.02, 0.15)),
    { db200: round(half[0]!), db2000: round(half[1]!), db8000: round(half[2]!) });
  // Three sines of amplitude 0.25 step at most by this from one sample to the next; a click would step past it.
  const steepest = BANDS.reduce((sum, f) => sum + 0.25 * 2 * Math.sin(Math.PI * f / SR), 0);
  const step = maxStep(out.getChannelData(0), F(0.4), F(1.4));
  check('neither change clicks', step <= steepest, { step: round(step), steepest: round(steepest) });
}

async function airAndCurve(): Promise<void> {
  let sound!: Sound;
  const out = await render(1, (s) => {
    s.clip('a', 1, tones(BANDS), { loop: true, spatial: 'stereo', distance: { curve: [[0, 1], [100, 0.5]], air: 4 } });
    sound = s.audio.play('a');
  }, (_, t) => { if (t >= 0.5) sound.position.set(0, 0, -100); });
  const got = BANDS.map((f) => level(out, f, 0.7, 0.9) - level(out, f, 0.2, 0.4));
  // 50000 / sqrt(4 * 100) = 2500 Hz, and the curve halves the level at 100 m.
  const want = BANDS.map((f) => butterworth(2500, f) - 6.02);
  check('100 m away: the curve halves it and air takes the high band', got.every((g, i) => near(g, want[i]!, 0.2)),
    { db200: round(got[0]!), db2000: round(got[1]!), db8000: round(got[2]!), expected: want.map(round).join(' / ') });
}

async function reverbs(): Promise<void> {
  const burst = (i: number): number => i < F(0.05) ? 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR) : 0;
  /** Energy of the tail after a 50 ms burst, early and late, for the sends and return levels given. */
  const tail = async (cell: number, stairs: number, stairsVolume = 1): Promise<[number, number]> => {
    const out = await render(2.5, (s) => {
      s.rooms.add('cell', { decay: 0.3, preDelay: 0.005, damping: 0.3, size: 0.2 });
      s.rooms.add('stairs', { decay: 2, preDelay: 0.02, damping: 0.3, size: 0.8 });
      s.audio.setBusVolume('stairs', stairsVolume, 0);
      s.clip('b', 0.05, burst);
      const sound = s.audio.play('b');
      if (cell > 0) s.rooms.send(sound, 'cell', cell);
      if (stairs > 0) s.rooms.send(sound, 'stairs', stairs);
    });
    const d = out.getChannelData(0);
    return [db(rms(d, F(0.1), F(0.25))), db(rms(d, F(0.8), F(1.6)))];
  };
  const dry = await tail(0, 0), cell = await tail(1, 0), stairs = await tail(0, 1), quiet = await tail(0, 1, 0.5), both = await tail(1, 1);
  check('a sound with no send leaves no tail', dry[0] < -120 && dry[1] < -120, { earlyDb: round(dry[0]), lateDb: round(dry[1]) });
  check('the cell is over by 0.8 s and the stair well is not', cell[0] > -70 && cell[1] < -100 && stairs[1] > -70,
    { cellEarly: round(cell[0]), cellLate: round(cell[1]), stairsLate: round(stairs[1]) });
  check('a reverb bus at 0.5 is 6 dB down', near(quiet[1] - stairs[1], -6.02, 0.1), { difference: round(quiet[1] - stairs[1]) });
  check('two sends are heard at once', near(both[1], stairs[1], 0.5) && both[0] > Math.max(cell[0], stairs[0]) - 1,
    { bothEarly: round(both[0]), bothLate: round(both[1]) });
}

async function occlusion(): Promise<void> {
  let wall = 0;
  const out = await render(2.4, (s) => {
    s.rooms.setOcclusion(() => wall, { gain: 0.5, lowpass: 900, time: 0.1 });
    s.clip('a', 1, tones(BANDS), { loop: true, spatial: 'stereo' });
    s.audio.play('a');
  }, (_, t) => { wall = t >= 0.5 && t < 1.5 ? 1 : 0; });
  const free = BANDS.map((f) => level(out, f, 0.2, 0.4));
  const behind = BANDS.map((f, i) => level(out, f, 1.2, 1.4) - free[i]!);
  const again = BANDS.map((f, i) => level(out, f, 2.1, 2.3) - free[i]!);
  const want = BANDS.map((f) => butterworth(900, f) - 6.02);
  check('behind a wall: gain 0.5 and a low-pass at 900 Hz', behind.every((g, i) => near(g, want[i]!, 0.3)),
    { db200: round(behind[0]!), db2000: round(behind[1]!), db8000: round(behind[2]!), expected: want.map(round).join(' / ') });
  check('free again, it opens again', again.every((g) => near(g, 0, 0.3)), { db200: round(again[0]!), db2000: round(again[1]!), db8000: round(again[2]!) });
}

const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

async function main(): Promise<void> {
  await filterAndGain();
  await airAndCurve();
  await reverbs();
  await occlusion();
  document.getElementById('report')!.textContent = checks.map((c) => `${c.pass ? 'pass' : 'FAIL'}  ${c.name}  ${JSON.stringify(c.measured)}`).join('\n');
  (harness.stats as unknown as { checks: unknown }).checks = checks;
  finishChecks();
}

main().catch((e) => fail(String((e as Error).stack ?? e)));
