// Audio engine verification page.
//
// Offline part (always): renders short scenes through OfflineAudioContext,
// which is deterministic and needs no speakers or gesture, and measures the
// result. update() runs at fixed steps through ctx.suspend(t), so queues,
// ducking, virtualisation and dialogue advance as in a game frame loop.
//
// Live part (after a click in the frame): unlock, queued plays, streaming
// through a media element, auto-suspend. tools/shot.ts sends no input, so
// there these report "skipped" unless a harness sends the click.
//
// Results go to globalThis.__zorza.stats (ARCHITECTURE §7). URL parameters:
//   stream=<url>   also stream this file in the live part (cross-origin in opaque mode)

import { createAudio, createDialogue, createMusic, generateImpulse, scanLibrary, type AudioEngine, type SubtitleEvent, type Sound } from '../../src/audio/index.ts';
import { SR, correlate, db, firstAbove, maxStep, peak, schroederRt60, toneAmp, toneDb, wav16, wavFloat } from './measure.ts';

interface CheckResult { name: string; pass: boolean | null; measured: Record<string, number | string | boolean>; error?: string }

const results: CheckResult[] = [];
const harness = {
  ready: false, error: null as string | null, frame: 0,
  stats: { passed: 0, failed: 0, skipped: 0, checks: results as CheckResult[], live: 'waiting for a gesture' as string, liveDone: false, audio: null as unknown },
};
(globalThis as unknown as { __zorza: typeof harness }).__zorza = harness;

const params = new URLSearchParams(location.search);
const round = (x: number, d = 3): number => Math.round(x * 10 ** d) / 10 ** d;

function offline(seconds: number, channels = 2): OfflineAudioContext {
  return new OfflineAudioContext(channels, Math.ceil(seconds * SR), SR);
}

function engineFor(ctx: BaseAudioContext, extra: Record<string, unknown> = {}): AudioEngine {
  return createAudio({ context: ctx, limiter: false, reverb: null, document: null, seed: 7, idleSuspend: 0, ...extra });
}

function makeBuffer(ctx: BaseAudioContext, channels: number, seconds: number, fn: (i: number, c: number) => number): AudioBuffer {
  const len = Math.round(seconds * SR);
  const b = ctx.createBuffer(channels, len, SR);
  for (let c = 0; c < channels; c++) { const d = b.getChannelData(c); for (let i = 0; i < len; i++) d[i] = fn(i, c); }
  return b;
}

const sine = (f: number, a: number) => (i: number): number => a * Math.sin((2 * Math.PI * f * i) / SR);

/**
 * Renders with update() every `step` frames and actions at given times
 * (rounded to render quanta). Actions at 0 run before rendering starts.
 */
async function run(ctx: OfflineAudioContext, audio: AudioEngine, actions: [number, () => void][] = [], step = 512): Promise<AudioBuffer> {
  const dt = step / SR;
  const acts = actions.map(([t, fn]) => [Math.round((t * SR) / 128) * 128, fn] as const);
  const frames = new Set<number>();
  for (let f = step; f < ctx.length; f += step) frames.add(f);
  for (const [f] of acts) if (f > 0 && f < ctx.length) frames.add(f);
  const order = [...frames].sort((a, b) => a - b);
  for (const [f, fn] of acts) if (f === 0) fn();
  audio.update(0);
  let k = 0;
  const next = (): void => {
    if (k >= order.length) return;
    const f = order[k++];
    void ctx.suspend(f / SR).then(() => {
      for (const [af, fn] of acts) if (af === f) fn();
      if (f % step === 0) audio.update(dt);
      next();
      void ctx.resume();
    });
  };
  next();
  return ctx.startRendering();
}

async function check(name: string, fn: () => Promise<{ pass: boolean; measured: Record<string, number | string | boolean> }>): Promise<void> {
  try {
    const r = await fn();
    results.push({ name, pass: r.pass, measured: r.measured });
  } catch (e) {
    results.push({ name, pass: false, measured: {}, error: String((e as Error).stack ?? e) });
  }
}

const near = (x: number, y: number, eps: number): boolean => Math.abs(x - y) <= eps;

/** Magnitude (dB) of an RBJ-cookbook biquad at f, as BiquadFilterNode computes it (Q as linear resonance). */
function biquadDb(type: 'lowpass' | 'highpass', f0: number, f: number, q = Math.SQRT1_2): number {
  const w0 = (2 * Math.PI * f0) / SR, cw = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  const b0 = type === 'lowpass' ? (1 - cw) / 2 : (1 + cw) / 2, b1 = type === 'lowpass' ? 1 - cw : -(1 + cw), b2 = b0;
  const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
  const w = (2 * Math.PI * f) / SR;
  const re = (c0: number, c1: number, c2: number): number => c0 + c1 * Math.cos(-w) + c2 * Math.cos(-2 * w);
  const im = (c1: number, c2: number): number => c1 * Math.sin(-w) + c2 * Math.sin(-2 * w);
  const num = Math.hypot(re(b0, b1, b2), im(b1, b2)), den = Math.hypot(re(a0, a1, a2), im(a1, a2));
  return 20 * Math.log10(num / den);
}
const F = (t: number): number => Math.round(t * SR);

// ------------------------------------------------------------------ offline checks

async function allOffline(): Promise<void> {
  await check('tone level: stereo clip at unity, at volume 0.5, through a bus at 0.5', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('t1', makeBuffer(ctx, 2, 1, sine(1000, 0.5)));
    a.registerBuffer('t2', makeBuffer(ctx, 2, 1, sine(1500, 0.5)));
    a.registerBuffer('t3', makeBuffer(ctx, 2, 1, sine(2500, 0.5)), { bus: 'interface' });
    a.setBusVolume('interface', 0.5, 0);
    const out = await run(ctx, a, [[0, () => { a.play('t1'); a.play('t2', { volume: 0.5 }); a.play('t3'); }]]);
    const L = out.getChannelData(0), R = out.getChannelData(1);
    const w0 = F(0.2), w1 = F(0.8);
    const unity = db(toneAmp(L, w0, w1, 1000)), half = db(toneAmp(R, w0, w1, 1500)), bus = db(toneAmp(L, w0, w1, 2500));
    return { pass: near(unity, -6.0206, 0.02) && near(half, -12.0412, 0.02) && near(bus, -12.0412, 0.02), measured: { unityDb: round(unity), volumeHalfDb: round(half), busHalfDb: round(bus), expected: '-6.021 / -12.041 / -12.041' } };
  });

  await check('pan law: mono clip centred is −3.01 dB per channel', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('m', makeBuffer(ctx, 1, 1, sine(1000, 0.5)));
    const out = await run(ctx, a, [[0, () => { a.play('m'); }]]);
    const l = toneDb(out.getChannelData(0), F(0.2), F(0.8)), r = toneDb(out.getChannelData(1), F(0.2), F(0.8));
    return { pass: near(l, -9.0309, 0.02) && near(r, -9.0309, 0.02), measured: { leftDb: round(l), rightDb: round(r), expected: -9.031 } };
  });

  await check('pan: +1 puts all energy right; −0.5 follows the equal-power law', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('m1', makeBuffer(ctx, 1, 1, sine(1000, 0.5)));
    a.registerBuffer('m2', makeBuffer(ctx, 1, 1, sine(3000, 0.5)));
    const out = await run(ctx, a, [[0, () => { a.play('m1', { pan: 1 }); a.play('m2', { pan: -0.5 }); }]]);
    const L = out.getChannelData(0), R = out.getChannelData(1), w0 = F(0.2), w1 = F(0.8);
    const r1 = db(toneAmp(R, w0, w1, 1000)), l1 = db(toneAmp(L, w0, w1, 1000));
    const l2 = db(toneAmp(L, w0, w1, 3000)), r2 = db(toneAmp(R, w0, w1, 3000));
    const el2 = -6.0206 + db(Math.cos(0.25 * Math.PI / 2)), er2 = -6.0206 + db(Math.sin(0.25 * Math.PI / 2));
    return {
      pass: near(r1, -6.0206, 0.02) && l1 < -100 && near(l2, el2, 0.02) && near(r2, er2, 0.02),
      measured: { rightDb: round(r1), leftDb: round(l1, 1), halfLeftL: round(l2), halfLeftR: round(r2), expectedHalfLeft: `${round(el2)} / ${round(er2)}` },
    };
  });

  for (const curve of ['linear', 'exponential', 'equal-power'] as const) {
    await check(`fade (${curve}): reaches the target at the right sample`, async () => {
      const ctx = offline(1.2);
      const a = engineFor(ctx);
      a.registerBuffer('dc', makeBuffer(ctx, 2, 1.2, () => 1));
      let h!: Sound;
      const t0 = 12288 / SR; // render-quantum aligned
      const from = 0.8, to = curve === 'exponential' ? 0.05 : 0.2, dur = 0.5;
      const out = await run(ctx, a, [[0, () => { h = a.play('dc', { volume: from }); }], [t0, () => { h.fade(to, dur, curve); }]]);
      const d = out.getChannelData(0);
      const end = 12288 + F(dur), mid = 12288 + F(dur / 2);
      const expectMid = curve === 'linear' ? (from + to) / 2 : curve === 'exponential' ? Math.sqrt(from * to) : to + (from - to) * Math.cos(Math.PI / 4);
      const vEnd = d[end], vBefore = d[end - 1], vMid = d[mid], vStart = d[12288 - 1];
      return {
        pass: near(vStart, from, 1e-6) && near(vEnd, to, 1e-4) && vBefore > to + 1e-6 && near(vMid, expectMid, 2e-3) && near(d[end + 2000], to, 1e-5),
        measured: { atStart: round(vStart, 5), atMid: round(vMid, 5), expectedMid: round(expectMid, 5), atEndSample: round(vEnd, 6), oneSampleBefore: round(vBefore, 6), target: to, endSample: end },
      };
    });
  }

  await check('scheduled start: when = 0.5 s starts on sample 24000', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('dc', makeBuffer(ctx, 2, 0.2, () => 1));
    const out = await run(ctx, a, [[0, () => { a.play('dc', { when: 0.5 }); }]]);
    const first = firstAbove(out.getChannelData(0));
    return { pass: first === 24000, measured: { firstSample: first, expected: 24000 } };
  });

  await check('dialogue ducks music by the configured −12 dB while a line plays; subtitles start/end', async () => {
    const ctx = offline(3.6);
    const a = createAudio({ context: ctx, limiter: false, reverb: null, document: null, seed: 3, idleSuspend: 0 });
    const dialogue = createDialogue(a, { duckMusicDb: -12, duckAmbienceDb: 0, duckAttack: 0.05, duckRelease: 0.2, gap: 0.1 });
    a.registerBuffer('music', makeBuffer(ctx, 2, 1, sine(1000, 0.5)), { bus: 'music', loop: true });
    a.registerBuffer('line', makeBuffer(ctx, 2, 1, sine(3000, 0.25)), { bus: 'voice', envelope: true });
    dialogue.define('hello', { speaker: 'guide', sound: 'line', text: { en: 'Welcome.', pl: 'Witajcie.' } });
    const subs: string[] = [];
    dialogue.onSubtitle = (e: SubtitleEvent) => subs.push(`${e.phase}:${e.line}:${e.reason}@${e.time.toFixed(3)}:${e.text}`);
    const out = await run(ctx, a, [[0, () => { a.play('music'); }], [1.0, () => { dialogue.say('hello'); }]], 256);
    const L = out.getChannelData(0);
    const before = db(toneAmp(L, F(0.5), F(0.9), 1000)), during = db(toneAmp(L, F(1.3), F(1.9), 1000)), after = db(toneAmp(L, F(2.8), F(3.4), 1000));
    const duck = during - before;
    return {
      pass: near(duck, -12, 0.1) && near(after, before, 0.05) && subs.length === 2 && subs[0].startsWith('start:hello') && subs[1].startsWith('end:hello:ended'),
      measured: { beforeDb: round(before), duringDb: round(during), afterDb: round(after), duckDb: round(duck), subtitles: subs.join(' | ') },
    };
  });

  await check('mouth envelope follows the line loudness', async () => {
    const ctx = offline(2.2);
    const a = createAudio({ context: ctx, limiter: false, reverb: null, document: null, seed: 3, idleSuspend: 0 });
    const dialogue = createDialogue(a, { duckMusicDb: 0, duckAmbienceDb: 0 });
    // 2 Hz amplitude modulation of a 3 kHz carrier, from 0.1 to 1.
    const m = (t: number): number => 0.55 + 0.45 * Math.sin(2 * Math.PI * 2 * t);
    a.registerBuffer('line', makeBuffer(ctx, 1, 1, i => m(i / SR) * Math.sin((2 * Math.PI * 3000 * i) / SR)), { bus: 'voice', envelope: true });
    dialogue.define('mod', { speaker: 'mira', sound: 'line' });
    const got: number[] = [], want: number[] = [];
    const actions: [number, () => void][] = [[0.5, () => { dialogue.say('mod'); }]];
    for (let t = 0.6; t < 1.45; t += 0.02) actions.push([t, () => {
      const at = ctx.currentTime - 0.5 - 256 / SR; // the line starts at the first update after say()
      got.push(dialogue.mouth('mira')); want.push(m(at) / 1.0);
    }]);
    await run(ctx, a, actions, 256);
    let xy = 0, xx = 0, yy = 0, mx = 0, my = 0;
    for (let i = 0; i < got.length; i++) { mx += got[i]; my += want[i]; }
    mx /= got.length; my /= want.length;
    for (let i = 0; i < got.length; i++) { const x = got[i] - mx, y = want[i] - my; xy += x * y; xx += x * x; yy += y * y; }
    const r = xy / Math.sqrt(xx * yy);
    return { pass: r > 0.97 && Math.max(...got) > 0.9, measured: { correlation: round(r, 4), samples: got.length, maxMouth: round(Math.max(...got)), minMouth: round(Math.min(...got)) } };
  });

  await check('looped sprite region: no click at the seam, no bleed from neighbours', async () => {
    const ctx = offline(2);
    const a = engineFor(ctx);
    // [0, 0.25) noise | [0.25, 0.75) 1 kHz sine, exactly 500 periods | [0.75, 1) noise
    const len = SR;
    const ch = new Float32Array(len);
    let seed = 1;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const noise = (seed / 4294967296 - 0.5) * 0.8;
      ch[i] = i >= 12000 && i < 36000 ? 0.5 * Math.sin((2 * Math.PI * 1000 * (i - 12000)) / SR) : noise;
    }
    a.defineSprite('fx', { sprite: { hum: [250, 500, true], hiss: [0, 250] } }, {}, { bytes: wavFloat([ch]), key: 'fx.wav' });
    await a.load(['fx/hum']);
    const out = await run(ctx, a, [[0, () => { a.play('fx/hum'); }]]);
    const L = out.getChannelData(0);
    const amp = 0.5 * Math.SQRT1_2; // mono centred
    const expected = amp * 2 * Math.sin(Math.PI * 1000 / SR); // largest sample-to-sample change of the sine
    const step = maxStep(L, 2, F(1.9));
    const p = peak(L, 0, F(1.9));
    return { pass: step <= expected * 1.001 && p <= amp * 1.001, measured: { maxStep: round(step, 5), sineMaxStep: round(expected, 5), peak: round(p, 4), seams: 3 } };
  });

  await check('one-shot sprite region: plays exactly its frames, then silence', async () => {
    const ctx = offline(0.6);
    const a = engineFor(ctx);
    const ch = new Float32Array(SR);
    for (let i = 0; i < SR; i++) ch[i] = i < 12000 ? 0.25 + 0.1 * Math.sin(i * 0.01) : 0.5; // region [0, 250 ms), then a different level
    a.defineSprite('os', { sprite: { head: [0, 250], tail: [250, 750] } }, {}, { bytes: wavFloat([ch]), key: 'os.wav' });
    await a.load(['os/head']);
    const out = await run(ctx, a, [[0, () => { a.play('os/head'); }]]);
    const L = out.getChannelData(0);
    let last = -1;
    for (let i = 0; i < L.length; i++) if (Math.abs(L[i]) > 1e-9) last = i;
    return { pass: last === 11999 && peak(L, 12000, L.length) === 0, measured: { lastNonZeroSample: last, expected: 11999, peakAfter: peak(L, 12000, L.length) } };
  });

  await check('bus filters: high-pass and low-pass follow the Butterworth response', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.createBus('rumble', { parent: 'effects', highpass: 400 });
    a.createBus('muffled', { parent: 'effects', lowpass: 1000 });
    a.registerBuffer('lo', makeBuffer(ctx, 2, 1, sine(100, 0.5)), { bus: 'rumble' });
    a.registerBuffer('hi', makeBuffer(ctx, 2, 1, sine(4000, 0.5)), { bus: 'muffled' });
    const out = await run(ctx, a, [[0, () => { a.play('lo'); a.play('hi'); }]]);
    const L = out.getChannelData(0);
    const hp = db(toneAmp(L, F(0.3), F(0.9), 100)) + 6.0206, lp = db(toneAmp(L, F(0.3), F(0.9), 4000)) + 6.0206;
    // Expected: the digital (bilinear, RBJ) biquad Web Audio implements, Q = −3.01 dB → 1/√2.
    const ehp = biquadDb('highpass', 400, 100), elp = biquadDb('lowpass', 1000, 4000);
    return { pass: near(hp, ehp, 0.05) && near(lp, elp, 0.05), measured: { highpass100HzDb: round(hp, 2), expectedHp: round(ehp, 2), lowpass4kHzDb: round(lp, 2), expectedLp: round(elp, 2) } };
  });

  await check('reverb tail: measured RT60 within 10 % of the requested decay', async () => {
    const ctx = offline(4);
    const decay = 1.6;
    const a = engineFor(ctx, { reverb: { decay, preDelay: 0.02, damping: 0.3, size: 0.5 } });
    a.registerBuffer('click', makeBuffer(ctx, 1, 0.01, i => (i === 0 ? 1 : 0)), { bus: 'effects' });
    a.setBusReverbSend('effects', 1, 0);
    const out = await run(ctx, a, [[0, () => { a.play('click'); }]]);
    const rtSignal = schroederRt60(out.getChannelData(0), F(0.03), out.length);
    // The generator alone, same parameters.
    const ir = [new Float32Array(F(decay * 1.2)), new Float32Array(F(decay * 1.2))];
    generateImpulse(ir, SR, { decay, preDelay: 0, damping: 0.3, size: 0.5 }, 1);
    const rtIr = schroederRt60(ir[0], 0, ir[0].length);
    const tail = peak(out.getChannelData(0), F(0.03), out.length), first = firstAbove(out.getChannelData(0));
    return { pass: Math.abs(rtSignal / decay - 1) < 0.1 && Math.abs(rtIr / decay - 1) < 0.1, measured: { requested: decay, measuredThroughEngine: round(rtSignal), measuredImpulse: round(rtIr), tailPeak: round(tail, 5), firstSample: first } };
  });

  await check('spatial: source to the right is louder right (equal-power exact, HRTF, stereo fallback matches)', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('ep', makeBuffer(ctx, 1, 1, sine(1000, 0.5)), { spatial: 'equalpower', distance: { model: 'inverse', ref: 1, rolloff: 1 } });
    a.registerBuffer('hr', makeBuffer(ctx, 1, 1, sine(2000, 0.5)), { spatial: 'hrtf', distance: { model: 'inverse', ref: 1, rolloff: 1 } });
    a.registerBuffer('ep2', makeBuffer(ctx, 1, 1, sine(3000, 0.5)), { spatial: 'equalpower', distance: { model: 'inverse', ref: 1, rolloff: 1 } });
    a.registerBuffer('st2', makeBuffer(ctx, 1, 1, sine(4000, 0.5)), { spatial: 'stereo', distance: { model: 'inverse', ref: 1, rolloff: 1 } });
    a.setListener(0, 0, 0, 0, 0, -1, 0, 1, 0);
    const out = await run(ctx, a, [[0, () => {
      a.play('ep', { x: 2, y: 0, z: 0 });
      a.play('hr', { x: 2, y: 0, z: 0 });
      a.play('ep2', { x: 1, y: 0, z: -1 });
      a.play('st2', { x: 1, y: 0, z: -1 });
    }]]);
    const L = out.getChannelData(0), R = out.getChannelData(1), w0 = F(0.2), w1 = F(0.8);
    const epR = db(toneAmp(R, w0, w1, 1000)), epL = db(toneAmp(L, w0, w1, 1000));
    const hrR = db(toneAmp(R, w0, w1, 2000)), hrL = db(toneAmp(L, w0, w1, 2000));
    const e2L = db(toneAmp(L, w0, w1, 3000)), e2R = db(toneAmp(R, w0, w1, 3000));
    const s2L = db(toneAmp(L, w0, w1, 4000)), s2R = db(toneAmp(R, w0, w1, 4000));
    return {
      // HRTF is checked loosely (right clearly louder); equal-power and the stereo fallback exactly.
      pass: near(epR, -12.0412, 0.05) && epL < -100 && hrR > hrL + 3 && near(s2L, e2L, 0.1) && near(s2R, e2R, 0.1),
      measured: { equalpowerR: round(epR), equalpowerL: round(epL, 1), expectedR: -12.041, hrtfR: round(hrR), hrtfL: round(hrL), pannerFrontRight: `${round(e2L)} / ${round(e2R)}`, stereoFallback: `${round(s2L)} / ${round(s2R)}` },
    };
  });

  await check('limiter: +6 dBFS tone held under 0 dBFS; quiet tone unchanged (makeup cancelled)', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx, { limiter: true });
    a.registerBuffer('hot', makeBuffer(ctx, 2, 1, sine(1000, 2)));
    const out = await run(ctx, a, [[0, () => { a.play('hot'); }]]);
    const p = peak(out.getChannelData(0), F(0.1), F(0.9));
    const ctx2 = offline(1);
    const b = engineFor(ctx2, { limiter: true });
    b.registerBuffer('quiet', makeBuffer(ctx2, 2, 1, sine(1000, 0.25)));
    const out2 = await run(ctx2, b, [[0, () => { b.play('quiet'); }]]);
    const q = db(toneAmp(out2.getChannelData(0), F(0.2), F(0.8), 1000));
    return { pass: p < 1 && near(q, -12.0412, 0.1), measured: { hotPeak: round(p, 4), quietDb: round(q), expectedQuiet: -12.041 } };
  });

  await check('snapshot "paused": −12 dB and low-pass on everything but interface', async () => {
    const ctx = offline(1.6);
    const a = engineFor(ctx);
    a.registerBuffer('fx', makeBuffer(ctx, 2, 1.6, sine(200, 0.5)), { bus: 'effects' });
    a.registerBuffer('ui', makeBuffer(ctx, 2, 1.6, sine(300, 0.5)), { bus: 'interface' });
    a.registerBuffer('hi', makeBuffer(ctx, 2, 1.6, sine(5000, 0.5)), { bus: 'music' });
    a.defineSnapshot('paused', { '*': { volumeDb: -12, lowpass: 800 }, interface: {} });
    const out = await run(ctx, a, [[0, () => { a.play('fx'); a.play('ui'); a.play('hi'); }], [0.4, () => a.applySnapshot('paused', 0.2)]]);
    const L = out.getChannelData(0);
    const fx0 = db(toneAmp(L, F(0.1), F(0.35), 200)), fx1 = db(toneAmp(L, F(0.9), F(1.5), 200));
    const ui0 = db(toneAmp(L, F(0.1), F(0.35), 300)), ui1 = db(toneAmp(L, F(0.9), F(1.5), 300));
    const hi0 = db(toneAmp(L, F(0.1), F(0.35), 5000)), hi1 = db(toneAmp(L, F(0.9), F(1.5), 5000));
    // Butterworth low-pass at 800 Hz: |H(200 Hz)|² = 1 / (1 + (200/800)⁴) → −0.017 dB.
    const lp200 = 10 * Math.log10(1 / (1 + Math.pow(200 / 800, 4)));
    return {
      pass: near(fx1 - fx0, -12 + lp200, 0.03) && near(ui1, ui0, 0.02) && hi1 - hi0 < -12 - 30,
      measured: { effectsChangeDb: round(fx1 - fx0), expectedEffectsDb: round(-12 + lp200), interfaceChangeDb: round(ui1 - ui0), music5kChangeDb: round(hi1 - hi0) },
    };
  });

  await check('virtual voice resumes at the right position', async () => {
    const ctx = offline(1.6, 1);
    const a = engineFor(ctx);
    const f = 997; // not an integer number of periods per second: a wrong position shows as a phase error
    const buf = makeBuffer(ctx, 1, 1, sine(f, 0.5));
    a.registerBuffer('hum', buf, { bus: 'ambience', loop: true });
    let h!: Sound;
    let stateMid = '';
    const out = await run(ctx, a, [
      [0, () => { h = a.play('hum'); }],
      [0.5, () => a.setBusVolume('ambience', 0, 0.02)],
      [0.8, () => { stateMid = h.state; }],
      [1.0107, () => a.setBusVolume('ambience', 1, 0.02)],
    ], 256);
    const d = out.getChannelData(0);
    const src = buf.getChannelData(0);
    const c = correlate(d, F(1.15), F(1.5), i => src[i % src.length]);
    const before = correlate(d, F(0.1), F(0.45), i => src[i % src.length]);
    return { pass: stateMid === 'virtual' && c > 0.9999 && before > 0.9999 && a.stats.virtualisations >= 1, measured: { stateWhileSilent: stateMid, correlationAfterResume: round(c, 6), correlationBefore: round(before, 6), virtualisations: a.stats.virtualisations } };
  });

  await check('music stems are sample-aligned (a stem and its inverse cancel)', async () => {
    const ctx = offline(1.2);
    const a = engineFor(ctx);
    const music = createMusic(a);
    a.registerBuffer('s1', makeBuffer(ctx, 2, 1, sine(1000, 0.5)), { bus: 'music' });
    a.registerBuffer('s2', makeBuffer(ctx, 2, 1, sine(1000, -0.5)), { bus: 'music' });
    a.registerBuffer('s3', makeBuffer(ctx, 2, 1, sine(500, 0.25)), { bus: 'music' });
    music.define('layers', { stems: ['s1', 's2', 's3'] });
    const out = await run(ctx, a, [[0, () => { music.play('layers', { fadeIn: 0 }); }]]);
    const L = out.getChannelData(0);
    const cancel = db(toneAmp(L, F(0.2), F(1.0), 1000)), third = db(toneAmp(L, F(0.2), F(1.0), 500));
    return { pass: cancel < -100 && near(third, -12.0412, 0.05), measured: { residual1kDb: round(cancel, 1), thirdStemDb: round(third) } };
  });

  await check('intro then loop: the loop starts on the intro\'s last sample (no gap, no click)', async () => {
    const ctx = offline(1.2);
    const a = engineFor(ctx);
    const music = createMusic(a);
    a.registerBuffer('intro', makeBuffer(ctx, 2, 0.3, sine(1000, 0.5)), { bus: 'music' });
    a.registerBuffer('loop', makeBuffer(ctx, 2, 0.2, sine(1000, 0.5)), { bus: 'music' });
    music.define('song', { intro: 'intro', loop: 'loop' });
    const out = await run(ctx, a, [[0, () => { music.play('song', { fadeIn: 0 }); }]]);
    const L = out.getChannelData(0);
    const lead = 0.05;
    const start = firstAbove(L);
    const step = maxStep(L, start + 2, F(1.15));
    const expected = 0.5 * 2 * Math.sin(Math.PI * 1000 / SR);
    // Correlation with a continuous sine from the first sample on.
    const c = correlate(L, start, F(1.15), i => Math.sin((2 * Math.PI * 1000 * (i - F(lead))) / SR));
    return { pass: step <= expected * 1.001 && c > 0.99999, measured: { firstSample: start, maxStep: round(step, 5), sineMaxStep: round(expected, 5), correlation: round(c, 7) } };
  });

  await check('music crossfade keeps power constant (equal-power)', async () => {
    const ctx = offline(2.6);
    const a = engineFor(ctx);
    const music = createMusic(a);
    a.registerBuffer('A', makeBuffer(ctx, 2, 1, sine(1000, 0.5)), { bus: 'music' });
    a.registerBuffer('B', makeBuffer(ctx, 2, 1, sine(1500, 0.5)), { bus: 'music' });
    music.define('a', { sound: 'A' });
    music.define('b', { sound: 'B' });
    const out = await run(ctx, a, [[0, () => music.play('a', { fadeIn: 0 })], [0.5, () => music.play('b', { crossfade: 1 })]], 256);
    const L = out.getChannelData(0);
    // Around the middle of the crossfade (0.5 + lead + 0.5 = 1.05 s): short window.
    const ga = toneAmp(L, F(1.04), F(1.06), 1000) / 0.5, gb = toneAmp(L, F(1.04), F(1.06), 1500) / 0.5;
    const end = toneAmp(L, F(2.0), F(2.5), 1000);
    return { pass: near(ga * ga + gb * gb, 1, 0.03) && near(ga, Math.SQRT1_2, 0.03) && end < 1e-4, measured: { gainA: round(ga), gainB: round(gb), power: round(ga * ga + gb * gb), oldTrackAfter: round(end, 6) } };
  });

  await check('voice cap: low-priority loop yields its channel and returns', async () => {
    const ctx = offline(1.5);
    const a = engineFor(ctx, { maxVoices: 1 });
    a.registerBuffer('bed', makeBuffer(ctx, 2, 1, sine(500, 0.25)), { loop: true, priority: 10, bus: 'ambience' });
    a.registerBuffer('hit', makeBuffer(ctx, 2, 0.3, sine(2000, 0.25)), { priority: 200 });
    let bed!: Sound;
    const states: string[] = [];
    const out = await run(ctx, a, [
      [0, () => { bed = a.play('bed'); }],
      [0.5, () => { a.play('hit'); states.push(bed.state); }],
      [1.1, () => { states.push(bed.state); }],
    ], 256);
    const L = out.getChannelData(0);
    const bedDuring = db(toneAmp(L, F(0.6), F(0.75), 500)), hitDuring = db(toneAmp(L, F(0.6), F(0.75), 2000)), bedAfter = db(toneAmp(L, F(1.15), F(1.45), 500));
    return { pass: states[0] === 'virtual' && states[1] === 'playing' && bedDuring < -80 && hitDuring > -13 && bedAfter > -13, measured: { states: states.join(' → '), bedDuringDb: round(bedDuring, 1), hitDb: round(hitDuring), bedAfterDb: round(bedAfter) } };
  });

  for (const curve of ['linear', 'exponential', 'equal-power'] as const) {
    await check(`fade (${curve}) interrupted mid-ramp: no jump, continues from the exact value`, async () => {
      const ctx = offline(1.4);
      const a = engineFor(ctx);
      a.registerBuffer('dc', makeBuffer(ctx, 2, 1.4, () => 1));
      let h!: Sound;
      const t0 = 6144 / SR, t1 = 18432 / SR; // quantum-aligned: 0.128 s, 0.384 s
      const out = await run(ctx, a, [
        [0, () => { h = a.play('dc', { volume: 0.9 }); }],
        [t0, () => { h.fade(0.1, 0.6, curve); }],
        [t1, () => { h.fade(0.7, 0.4, 'linear'); }],
      ]);
      const d = out.getChannelData(0);
      const i1 = 18432;
      // Value the first fade has at the interruption (Web Audio ramp formulas).
      const x = (t1 - t0) / 0.6;
      const expect = curve === 'linear' ? 0.9 + (0.1 - 0.9) * x : curve === 'exponential' ? 0.9 * Math.pow(0.1 / 0.9, x) : 0.1 + 0.8 * Math.cos(x * Math.PI / 2);
      const jump = Math.abs(d[i1] - d[i1 - 1]);
      const slope = Math.max(Math.abs(d[i1 - 1] - d[i1 - 2]), Math.abs(d[i1 + 1] - d[i1]));
      const end = d[i1 + F(0.4)];
      return {
        pass: near(d[i1], expect, curve === 'equal-power' ? 4e-3 : 1e-4) && jump <= slope * 1.5 + 1e-6 && near(end, 0.7, 1e-4),
        measured: { atInterrupt: round(d[i1], 5), expected: round(expect, 5), stepAtInterrupt: round(jump, 7), neighbourStep: round(slope, 7), afterSecondFade: round(end, 5) },
      };
    });
  }

  await check('steal with declick: maxInstances 1 retrigger has no click', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.registerBuffer('s', makeBuffer(ctx, 2, 1, sine(500, 0.5)), { maxInstances: 1, steal: 'oldest' });
    const out = await run(ctx, a, [[0, () => { a.play('s'); }], [0.3013, () => { a.play('s'); }], [0.6007, () => { a.play('s'); }]]);
    const L = out.getChannelData(0);
    const sineStep = 0.5 * 2 * Math.sin(Math.PI * 500 / SR);
    const ramp = 0.5 / (0.005 * SR); // declick slope
    const step = maxStep(L, 1, F(0.95));
    return { pass: step <= sineStep + ramp + 1e-4 && a.stats.stolenVoices === 2, measured: { maxStep: round(step, 5), limit: round(sineStep + ramp, 5), hardCutWouldBe: 0.5, stolen: a.stats.stolenVoices } };
  });

  await check('bus compressor: signals below threshold keep their level (automatic makeup cancelled)', async () => {
    const ctx = offline(1);
    const a = engineFor(ctx);
    a.createBus('comp-default', { parent: 'effects' });
    a.createBus('comp-hard', { parent: 'effects' });
    a.registerBuffer('q1', makeBuffer(ctx, 2, 1, sine(1000, 0.01)), { bus: 'comp-default' }); // −40 dBFS
    a.registerBuffer('q2', makeBuffer(ctx, 2, 1, sine(1500, 0.01)), { bus: 'comp-hard' });
    a.setBusCompressor('comp-default', {});                      // threshold −24, knee 30, ratio 12
    a.setBusCompressor('comp-hard', { threshold: -20, knee: 0, ratio: 4 });
    const out = await run(ctx, a, [[0, () => { a.play('q1'); a.play('q2'); }]]);
    const L = out.getChannelData(0);
    const d1 = db(toneAmp(L, F(0.3), F(0.9), 1000)), d2 = db(toneAmp(L, F(0.3), F(0.9), 1500));
    return { pass: near(d1, -40, 0.1) && near(d2, -40, 0.1), measured: { defaultKneeDb: round(d1), hardKneeDb: round(d2), expected: -40, uncompensatedDefaultWouldBe: round(-40 + 3.661) } };
  });

  await check('format probes: decodeAudioData capability per format', async () => {
    const ctx = offline(0.1);
    const a = engineFor(ctx);
    await a.support.probeDecoding(a.context);
    const d = a.support.decode;
    const m: Record<string, boolean> = {};
    for (const k of Object.keys(d)) m[k] = !!d[k as keyof typeof d];
    // Chrome decodes all seven; other browsers differ (Safari: no Vorbis before 17).
    const all = ['mp3', 'wav', 'ogg', 'opus', 'webm', 'm4a', 'flac'].every(k => m[k] === true);
    return { pass: /Chrome/.test(navigator.userAgent) ? all : m.mp3 === true && m.wav === true, measured: m };
  });

  await check('cache: the same bytes key decodes once; unload frees it', async () => {
    const ctx = offline(0.1);
    const a = engineFor(ctx);
    const bytes = wav16([new Float32Array(4800).fill(0.25)]);
    a.define('x1', { src: { bytes, key: 'pack:x' } });
    a.define('x2', { src: { bytes, key: 'pack:x' } });
    await a.load(['x1', 'x2']);
    const fetches = a.cache.fetches, buffers = a.cache.entries.size;
    a.unload(['x1']);
    const afterOne = a.cache.entries.size;
    a.unload(['x2']);
    return { pass: fetches === 1 && buffers === 1 && afterOne === 1 && a.cache.entries.size === 0, measured: { decodes: fetches, entries: buffers, afterFirstUnload: afterOne, afterSecond: a.cache.entries.size } };
  });
}

// ------------------------------------------------------------------ live checks

const live = createAudio({ seed: 11, idleSuspend: 0, reverb: 'medium-room' });
let liveLoop: Sound | null = null;

/**
 * Loads real files by URL on the live engine while it is still locked, as a
 * game's loading screen does: ?library=a.mp3,b.mp3&libraryBase=../../sounds/
 */
async function liveLoading(): Promise<void> {
  const list = params.get('library');
  if (!list) { results.push({ name: 'live loading by URL (library parameter)', pass: null, measured: { skipped: 'no ?library= parameter' } }); return; }
  await check('loading by URL on the locked live engine: library naming, one request per file, decoded', async (): Promise<{ pass: boolean; measured: Record<string, number | string | boolean> }> => {
    const base = params.get('libraryBase') ?? '';
    const paths = list.split(',').map(p => base + p);
    const entries = scanLibrary(paths, { root: base, languages: ['pl'] });
    const ids = live.defineLibrary(entries, [{ match: 'vo/', def: { bus: 'voice', envelope: true } }, { match: 'amb/', def: { bus: 'ambience', loop: true } }], { prefix: 'lib/', defaultLanguage: 'en' });
    // A second sound on the same file must not fetch it again.
    live.define('lib/alias', { src: paths[0] });
    let last = { done: 0, total: 0, bytesLoaded: 0, bytesTotal: 0, failed: 0 };
    const p = await live.load([...ids, 'lib/alias'], q => { last = { ...q }; }, ['en', 'pl']);
    const loaded = ids.every(id => live.isLoaded(id));
    const files = new Set(paths).size;
    let minDuration = Infinity;
    for (const e of live.cache.entries.values()) if (e.buffer && e.key.startsWith(base)) minDuration = Math.min(minDuration, e.buffer.duration);
    return {
      pass: loaded && p.failed === 0 && p.total === files && live.cache.fetches === files && last.bytesTotal > 0 && last.bytesLoaded === last.bytesTotal && minDuration > 0.05 && live.context.state !== 'running',
      measured: { sounds: ids.join(' '), files, fetches: live.cache.fetches, bytesLoaded: last.bytesLoaded, bytesTotal: last.bytesTotal, minDecodedSeconds: round(minDuration), contextState: live.context.state, decodedMB: round(live.cache.totalBytes() / 1e6) },
    };
  });
}

/**
 * A sprite built by tools/audio/sprite.ts and decoded by this browser: each
 * region of a lossy file (MP3 priming delay, Opus pre-skip) must sit on the
 * same frames as in the lossless WAV of the same sprite. ?sprite=<url of the .json>
 * (the tool must have written a .wav alongside).
 */
async function spriteCheck(): Promise<void> {
  const url = params.get('sprite');
  if (!url) { results.push({ name: 'built sprite decoded by the browser (sprite parameter)', pass: null, measured: { skipped: 'no ?sprite= parameter' } }); return; }
  const json = await (await fetch(url)).json() as { src: string[]; sprite: Record<string, [number, number, boolean?]> };
  const dir = url.slice(0, url.lastIndexOf('/') + 1);
  const decodeOne = async (file: string): Promise<AudioBuffer | null> => {
    const fmt = file.slice(file.lastIndexOf('.') + 1);
    const name = `sprite-${fmt}`;
    live.defineSprite(name, json as never, {}, [{ url: dir + file, format: fmt }]);
    await live.load(Object.keys(json.sprite).map(r => `${name}/${r}`));
    return live.cache.entries.get(dir + file)?.buffer ?? null;
  };
  const wavFile = json.src.find(f => f.endsWith('.wav'));
  const ref = wavFile ? await decodeOne(wavFile) : null;
  if (!ref) { results.push({ name: 'built sprite: lossless reference', pass: false, measured: { error: 'the sprite has no .wav to compare against' } }); return; }
  const r0 = ref.getChannelData(0), sr = ref.sampleRate;
  const regions = Object.values(json.sprite).map(([o, l]) => [Math.round((o / 1000) * sr), Math.round(((o + l) / 1000) * sr)] as const);
  for (const file of json.src) {
    if (file === wavFile) continue;
    const fmt = file.slice(file.lastIndexOf('.') + 1);
    await check(`built sprite (${fmt}) decoded here: every region on the same frames as the WAV`, async (): Promise<{ pass: boolean; measured: Record<string, number | string | boolean> }> => {
      const buf = await decodeOne(file);
      if (!buf) return { pass: false, measured: { error: 'not decoded' } };
      const d = buf.getChannelData(0);
      const lags: number[] = [];
      let worstGap = 0;
      for (let k = 0; k < regions.length; k++) {
        const [a0, a1] = regions[k];
        // Loudest 2048-frame window of the reference region.
        const n = Math.min(2048, a1 - a0);
        let from = a0, best = -1;
        for (let o = a0; o + n <= a1; o += 256) { let e = 0; for (let i = 0; i < n; i++) e += r0[o + i] ** 2; if (e > best) { best = e; from = o; } }
        let lag = 0, score = -Infinity;
        for (let dl = -256; dl <= 256; dl++) {
          let xy = 0, yy = 0, xx = 0;
          for (let i = 0; i < n; i++) { const x = r0[from + i], y = d[from + dl + i] ?? 0; xy += x * y; yy += y * y; xx += x * x; }
          const c = xy / Math.sqrt(xx * yy || 1);
          if (c > score) { score = c; lag = dl; }
        }
        lags.push(lag);
        // Gap level beyond 30 ms of codec smear after the region.
        const g0 = a1 + Math.round(0.03 * sr), g1 = k + 1 < regions.length ? regions[k + 1][0] - Math.round(0.005 * sr) : d.length;
        if (g1 > g0) worstGap = Math.max(worstGap, peak(d, g0, g1));
      }
      const maxLag = Math.max(...lags.map(Math.abs));
      const constant = lags.every(l => l === lags[0]);
      // MP3 (LAME gapless header) and WAV must be exact. Chrome trims Opus
      // differently from ffmpeg by a constant few frames (measured: 24 at
      // 48 kHz); a constant offset cannot bleed across the gaps, so it passes
      // and is reported, but looped regions belong in WAV/MP3 sprites.
      const exact = fmt === 'mp3' || fmt === 'wav' || fmt === 'flac';
      return { pass: exact ? maxLag <= 1 : constant && maxLag <= 32, measured: { regions: regions.length, maxLagFrames: maxLag, constantOffset: constant, offsetFrames: lags[0], gapPeakDbAfter30ms: round(db(worstGap), 1) } };
    });
  }
}

function setupLive(): void {
  const ctx = live.context;
  // A queued loop requested before any gesture: it must start on unlock.
  live.registerBuffer('live-bed', makeBuffer(ctx, 2, 1, sine(440, 0.05)), { bus: 'ambience', loop: true });
  liveLoop = live.play('live-bed');
  live.enableMeter('master');
  live.enableMeter('music');
  harness.stats.audio = live.stats;
}

async function liveChecks(): Promise<void> {
  harness.stats.live = 'running';
  const placeholder = results.findIndex(r => r.name.startsWith('live checks ('));
  if (placeholder >= 0) results.splice(placeholder, 1);
  const out: CheckResult[] = [];
  const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const meter = new Float32Array(2);
  const t0 = performance.now();
  while (!live.unlocked && performance.now() - t0 < 3000) await wait(20);
  out.push({ name: 'live: gesture unlocks the context; the queued loop starts', pass: live.unlocked && live.context.state === 'running' && liveLoop!.state === 'playing', measured: { unlocked: live.unlocked, state: live.context.state, queuedLoop: liveLoop!.state, unlockMs: Math.round(performance.now() - t0) } });

  // Stream a generated WAV through a media element (blob URL).
  const tone = new Float32Array(SR * 2);
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 660 * i) / SR);
  const blobUrl = URL.createObjectURL(new Blob([wav16([tone, tone])], { type: 'audio/wav' }));
  live.define('stream-blob', { src: { url: blobUrl, format: 'wav' }, stream: true, bus: 'music', loop: true });
  const hs = live.play('stream-blob');
  await wait(700);
  live.readMeter('music', meter);
  out.push({ name: 'live: streamed media element (blob URL) reaches the music bus', pass: meter[1] > 0.05, measured: { handleState: hs.state, musicRms: round(meter[1], 4), musicPeak: round(meter[0], 4), position: round(hs.time) } });
  hs.stop({ fade: 0.05 });

  // The file's URL comes from the page's own URL, so only http(s) is taken: nothing a crafted
  // link names (javascript:, data:, blob:) reaches a media element.
  const streamParam = params.get('stream');
  const fileUrl = httpUrl(streamParam);
  if (streamParam && !fileUrl) out.push({ name: 'live: the stream parameter is an http(s) URL', pass: false, measured: { stream: streamParam } });
  if (fileUrl) {
    live.define('stream-file', { src: fileUrl, stream: true, bus: 'music', loop: true });
    const hf = live.play('stream-file');
    await wait(1200);
    live.readMeter('music', meter);
    // The fixture for this check is a 550 Hz sine at amplitude 0.5 (RMS 0.354); a
    // tainted (non-CORS) element would output silence.
    const expectRms = Number(params.get('streamRms') ?? 0);
    const okLevel = expectRms > 0 ? Math.abs(db(meter[1] / expectRms)) < 1 : meter[1] > 0.01;
    out.push({ name: 'live: streamed file (cross-origin in the opaque frame, crossOrigin=anonymous)', pass: okLevel, measured: { url: fileUrl, handleState: hf.state, musicRms: round(meter[1], 4), expectedRms: expectRms || 'any', underruns: live.stats.underruns, position: round(hf.time) } });
    // Does suspending the context pause the element? (Informational.)
    const v = hf.voice;
    const el = v?.media?.el;
    if (el) {
      const before = el.currentTime;
      await (live.context as AudioContext).suspend();
      await wait(400);
      const during = el.currentTime;
      await (live.context as AudioContext).resume();
      out.push({ name: 'live: info: media element clock while the context is suspended', pass: null, measured: { advancedSeconds: round(during - before), note: 'engine pauses elements itself on hide/suspend' } });
    }
    hf.stop({ fade: 0.05 });

    // Control for the design: the same file through an element without CORS
    // mode is tainted in the opaque frame and a MediaElementAudioSourceNode
    // must output silence.
    const ctx = live.context as AudioContext;
    const raw = document.createElement('audio');
    raw.src = fileUrl; raw.loop = true;
    const node = ctx.createMediaElementSource(raw);
    const an = ctx.createAnalyser(); an.fftSize = 2048;
    node.connect(an);
    await raw.play().catch(() => {});
    await wait(900);
    const buf = new Float32Array(2048); an.getFloatTimeDomainData(buf);
    let sum = 0; for (const x of buf) sum += x * x;
    const rawRms = Math.sqrt(sum / buf.length);
    raw.pause(); node.disconnect();
    out.push({ name: 'live: info: the same file without crossOrigin (control)', pass: null, measured: { rms: round(rawRms, 5), playing: !raw.paused || raw.currentTime > 0, origin: String(self.origin) } });
  }

  // Auto-suspend on a second engine with a 0.6 s idle timer.
  const idle = createAudio({ seed: 5, idleSuspend: 0.6, reverb: null, document: null });
  idle.registerBuffer('blip', makeBuffer(idle.context, 1, 0.05, sine(1000, 0.1)));
  idle.unlock();
  const t1 = performance.now();
  while (idle.context.state !== 'running' && performance.now() - t1 < 2000) await wait(20);
  idle.play('blip');
  let last = performance.now();
  const until = performance.now() + 1500;
  while (performance.now() < until) { const n = performance.now(); idle.update((n - last) / 1000); last = n; await wait(16); }
  const suspended = idle.context.state, by = idle.stats.suspendedBy;
  idle.play('blip');
  const t2 = performance.now();
  while (idle.context.state !== 'running' && performance.now() - t2 < 2000) await wait(20);
  out.push({ name: 'live: idle auto-suspend after 0.6 s of silence; a play resumes it', pass: suspended === 'suspended' && by === 'idle' && idle.context.state === 'running', measured: { stateWhenIdle: suspended, suspendedBy: by, stateAfterPlay: idle.context.state, resumeMs: Math.round(performance.now() - t2) } });
  idle.dispose();

  results.push(...out);
  harness.stats.live = 'done';
  harness.stats.liveDone = true;
  summarise();
}

// ------------------------------------------------------------------ busy engine
// Driven every frame so the heap figure of a tools/shot.ts run measures a
// working update(): loops, a duck held by a long line, a 'stereo' voice and an
// HRTF voice moving, the listener turning, bus fades. Its OfflineAudioContext
// is never rendered, so it needs no gesture (context time stays at 0).

const busyCtx = new OfflineAudioContext(2, SR * 10, SR);
const busy = createAudio({ context: busyCtx, document: null, seed: 9, idleSuspend: 0, reverb: 'medium-room', limiter: true, maxVoices: 8 });
let busyMover: Sound | null = null, busyHrtf: Sound | null = null, busyFrame = 0;
function setupBusy(): void {
  busy.registerBuffer('bed', makeBuffer(busyCtx, 2, 1, sine(220, 0.1)), { bus: 'ambience', loop: true });
  busy.registerBuffer('music', makeBuffer(busyCtx, 2, 1, sine(330, 0.1)), { bus: 'music', loop: true });
  busy.registerBuffer('line', makeBuffer(busyCtx, 1, 2, sine(440, 0.1)), { bus: 'voice', envelope: true });
  busy.registerBuffer('mover', makeBuffer(busyCtx, 1, 1, sine(550, 0.1)), { loop: true, spatial: 'stereo' });
  busy.registerBuffer('hrtf', makeBuffer(busyCtx, 1, 1, sine(660, 0.1)), { loop: true, spatial: 'hrtf' });
  for (let i = 0; i < 10; i++) busy.registerBuffer(`amb${i}`, makeBuffer(busyCtx, 1, 0.5, sine(700 + i * 30, 0.02)), { bus: 'ambience', loop: true, priority: 5 });
  busy.addDucking({ source: 'voice', target: 'music', amountDb: -9 });
  busy.play('bed'); busy.play('music'); busy.play('line');
  busyMover = busy.play('mover', { x: 2, y: 0, z: -1 });
  busyHrtf = busy.play('hrtf', { x: -2, y: 0, z: -1 });
  for (let i = 0; i < 10; i++) busy.play(`amb${i}`); // more loops than channels: some are virtual
  busy.enableMeter('master');
}
function tickBusy(dt: number): void {
  const t = busyFrame++ / 60;
  busy.setListener(0, 1.2, 0, Math.sin(t * 0.7), 0, -Math.cos(t * 0.7), 0, 1, 0);
  busyMover!.position.set(2 * Math.cos(t), 0, 2 * Math.sin(t));
  busyHrtf!.position.set(-2 * Math.cos(t * 1.3), 0.5, 2 * Math.sin(t * 1.3));
  if (busyFrame % 90 === 0) busy.setBusVolume('ambience', busyFrame % 180 === 0 ? 1 : 0.4, 0.5);
  busy.update(dt);
}

// ------------------------------------------------------------------ page

function summarise(): void {
  let p = 0, f = 0, s = 0;
  for (const r of results) { if (r.pass === true) p++; else if (r.pass === false) f++; else s++; }
  harness.stats.passed = p; harness.stats.failed = f; harness.stats.skipped = s;
  // A failed check fails the tools/shot.ts run.
  if (f > 0) harness.error = `${f} check(s) failed: ${results.filter(r => r.pass === false).map(r => r.name).join('; ')}`;
  const rows = document.getElementById('rows')!;
  rows.textContent = '';
  for (const r of results) {
    const tr = document.createElement('tr');
    const cls = r.pass === true ? 'pass' : r.pass === false ? 'fail' : 'skip';
    tr.innerHTML = `<td>${r.name}</td><td class="${cls}">${r.pass === true ? 'pass' : r.pass === false ? 'FAIL' : 'info'}</td><td>${escape(JSON.stringify(r.measured))}${r.error ? '<br>' + escape(r.error) : ''}</td>`;
    rows.appendChild(tr);
  }
  document.getElementById('status')!.textContent = `${p} passed, ${f} failed, ${s} info`;
}

function escape(s: string): string { return s.replace(/[&<>]/g, c => `&#${c.charCodeAt(0)};`); }

/** `value` as an absolute http(s) URL (relative ones resolve against the page), or null for anything else. */
function httpUrl(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value, location.href); } catch { return null; }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
}

const canvas = document.getElementById('meter') as HTMLCanvasElement;
const g2 = canvas.getContext('2d')!;
const meterOut = new Float32Array(2);
// Per-frame parts can be switched off to attribute heap growth: ?frameParts=live,busy,canvas
const parts = (params.get('frameParts') ?? 'live,busy,canvas').split(',');
const runLive = parts.includes('live'), runBusy = parts.includes('busy'), runCanvas = parts.includes('canvas');
let last = performance.now();
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (runLive) live.update(dt);
  if (runBusy) tickBusy(dt);
  if (runCanvas) {
    if (live.unlocked) live.readMeter('master', meterOut); else { meterOut[0] = 0; meterOut[1] = 0; }
    g2.fillStyle = '#0d0b0a'; g2.fillRect(0, 0, 320, 48);
    g2.fillStyle = '#d9a441'; g2.fillRect(0, 8, Math.max(0, Math.min(320, (db(meterOut[1]) + 60) / 60 * 320)), 14);
    g2.fillStyle = '#e0675a'; g2.fillRect(Math.max(0, Math.min(318, (db(meterOut[0]) + 60) / 60 * 320)), 26, 2, 14);
  }
  harness.frame++;
  requestAnimationFrame(frame);
}

async function main(): Promise<void> {
  setupLive();
  setupBusy();
  (harness.stats as unknown as { busy: unknown }).busy = busy.stats;
  requestAnimationFrame(frame);
  await liveLoading();
  await spriteCheck();
  document.addEventListener('pointerdown', () => { if (harness.stats.live === 'waiting for a gesture') void liveChecks(); }, { once: false });
  await allOffline();
  summarise();
  // Warm-up: run the per-frame paths until V8 has tiered them up, so the heap
  // figure of a tools/shot.ts run measures steady state, not JIT compilation.
  const warm = Number(params.get('warmup') ?? 6000);
  for (let i = 0; i < warm; i++) { if (runLive) live.update(1 / 60); if (runBusy) tickBusy(1 / 60); }
  if (!live.unlocked) results.push({ name: 'live checks (unlock, streaming, auto-suspend)', pass: null, measured: { skipped: 'no user gesture in this run (tools/shot.ts sends none)', contextState: live.context.state, queuedLoop: liveLoop?.state ?? 'none' } });
  summarise();
  harness.ready = true;
}

main().catch(e => { harness.error = String((e as Error).stack ?? e); });
