// Several listeners, rendered through an OfflineAudioContext (no speakers, no gesture) with the browser's own panners.
// A fire beside four players sounds as loud as beside one, the side is that of the player who hears it, and a change of
// listener does not click.
// node tools/build.ts && node tools/shot.ts --page examples/listeners-check/index.html
import { createAudio, createListeners, type AudioEngine, type Sound, type SpatialMode } from '../../src/audio/index.ts';
import { SR, db, maxStep, rms } from '../audio/measure.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const F = (seconds: number): number => Math.round(seconds * SR);
const round = (x: number): number => Math.round(x * 1000) / 1000;
const HZ = 440, AMP = 0.25;

/** Renders one looping tone with update() every 512 frames; `frame(t)` runs before each update, `start` before the first. */
async function render(
  seconds: number, spatial: SpatialMode, start: (audio: AudioEngine) => Sound, frame: (audio: AudioEngine, t: number) => void = () => {},
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, F(seconds), SR);
  const audio = createAudio({ context: ctx, limiter: false, reverb: null, document: null, seed: 7, idleSuspend: 0 });
  const tone = ctx.createBuffer(1, F(1), SR), d = tone.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = AMP * Math.sin(2 * Math.PI * HZ * i / SR);
  audio.registerBuffer('fire', tone, { loop: true, spatial });
  start(audio);
  audio.update(0);
  const step = 512;
  let f = step;
  const next = (): void => {
    if (f >= ctx.length) return;
    const at = f;
    f += step;
    void ctx.suspend(at / SR).then(() => {
      frame(audio, at / SR);
      audio.update(step / SR);
      next();
      void ctx.resume();
    });
  };
  next();
  return ctx.startRendering();
}

/** A player at (x, z) who looks along −z. */
const stand = (audio: AudioEngine, index: number, x: number, z: number): void => createListeners(audio).set(index, x, 0, z, 0, 0, -1, 0, 1, 0);
/** Level of a channel between two times, in dB. */
const level = (out: AudioBuffer, channel: number, from = 0.3, to = 0.9): number => db(rms(out.getChannelData(channel), F(from), F(to)));
const power = (out: AudioBuffer): number => 10 * Math.log10(10 ** (level(out, 0) / 10) + 10 ** (level(out, 1) / 10));

async function oneAndFour(spatial: SpatialMode): Promise<void> {
  const fire = (players: number) => render(1, spatial, (audio) => {
    stand(audio, 0, 0, 3);
    if (players === 4) { stand(audio, 1, 3.5, 0); stand(audio, 2, -4, 0); stand(audio, 3, 0, -5); }
    return audio.play('fire');
  });
  const one = await fire(1), four = await fire(4);
  const difference = power(four) - power(one);
  check(`${spatial}: a fire beside four players is as loud as beside one`, Math.abs(difference) < 0.1, { differenceDb: round(difference) });
}

async function sideOfTheHearer(spatial: SpatialMode): Promise<void> {
  // Player 0 has the fire far to the left, player 2, who is near it, to the right.
  const out = await render(1, spatial, (audio) => {
    stand(audio, 0, 30, 0);
    stand(audio, 2, -2, 0);
    return audio.play('fire');
  });
  const lead = level(out, 1) - level(out, 0);
  check(`${spatial}: the fire is heard to the right, where the near player has it`, lead > 3, { rightOverLeftDb: round(lead) });
}

async function takeover(spatial: SpatialMode): Promise<void> {
  let sound!: Sound;
  const heard: number[] = [];
  // Player 0 walks away to the left of the fire, player 1 comes up on its other side, each 0.2 m a frame.
  const out = await render(2, spatial, (audio) => {
    stand(audio, 0, -2, 1);
    stand(audio, 1, 14, 1);
    return sound = audio.play('fire');
  }, (audio, t) => {
    const k = Math.max(0, t - 0.3) * SR / 512;
    stand(audio, 0, Math.max(-14, -2 - 0.2 * k), 1);
    stand(audio, 1, Math.max(2, 14 - 0.2 * k), 1);
    heard.push(sound.listener);
  });
  // A sine of this amplitude steps at most by 2 sin(πf/SR) of it; a click steps far past that.
  const steepest = AMP * 2 * Math.sin(Math.PI * HZ / SR) * 1.5;
  const step = Math.max(maxStep(out.getChannelData(0), F(0.1), F(1.9)), maxStep(out.getChannelData(1), F(0.1), F(1.9)));
  check(`${spatial}: the fire changes player once, without a click`,
    heard[0] === 0 && heard[heard.length - 1] === 1 && heard.filter((h, i) => i > 0 && h !== heard[i - 1]).length === 1 && step <= steepest,
    { step: round(step), steepest: round(steepest) });
}

async function anchorLeaves(spatial: SpatialMode): Promise<void> {
  const out = await render(1, spatial, (audio) => {
    stand(audio, 0, 40, 40);
    createListeners(audio).set(1, 0, 0, 0, 1, 0, 0, 0, 1, 0);
    return audio.play('fire', { x: 1, z: 2 });
  }, (audio, t) => { if (t >= 0.5 && t < 0.52) createListeners(audio).remove(0); });
  const left = level(out, 0, 0.7, 0.9) - level(out, 0, 0.2, 0.4), right = level(out, 1, 0.7, 0.9) - level(out, 1, 0.2, 0.4);
  check(`${spatial}: when the first player leaves, the second hears the fire where it was`,
    Math.abs(left) < 0.1 && Math.abs(right) < 0.1, { leftDb: round(left), rightDb: round(right) });
}

const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

async function main(): Promise<void> {
  for (const spatial of ['stereo', 'equalpower', 'hrtf'] as const) {
    await oneAndFour(spatial);
    await sideOfTheHearer(spatial);
    await takeover(spatial);
    await anchorLeaves(spatial);
  }
  document.getElementById('report')!.textContent = checks.map((c) => `${c.pass ? 'pass' : 'FAIL'}  ${c.name}  ${JSON.stringify(c.measured)}`).join('\n');
  (harness.stats as unknown as { checks: unknown }).checks = checks;
  finishChecks();
}

main().catch((e) => fail(String((e as Error).stack ?? e)));
