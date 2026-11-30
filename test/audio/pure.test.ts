// Pure modules: sprites and loop arithmetic, variants, formats, library
// naming, envelopes, spatial maths, reverb generator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advancePosition, clipFromRegion, endTimeFrom, groupVariants, parseSprite, startDuration, wholeClip, wrapLoop, type Clip } from '../../src/audio/sprite.ts';
import { Rng, VariantPicker } from '../../src/audio/variants.ts';
import { FormatSupport, formatFromUrl, normaliseFormat, rankSources, resolveSpec, sniffFormat, type ResolvedSource } from '../../src/audio/formats.ts';
import { FORMAT_PROBES, base64ToBytes, wavProbe } from '../../src/audio/format-probes.ts';
import { entryToDef, parseClipName, scanLibrary } from '../../src/audio/library.ts';
import { computeRms, envelopeFromData, mouthOpen, sampleEnvelope } from '../../src/audio/envelope.ts';
import { Listener, coneGain, distanceGain, MODEL_EXPONENTIAL, MODEL_INVERSE, MODEL_LINEAR } from '../../src/audio/spatial.ts';
import { generateImpulse, impulseLength, REVERB_PRESETS } from '../../src/audio/reverb.ts';
import { makeupCompensation } from '../../src/audio/mixer.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { MockContext } from './mock-context.ts';

const near = (a: number, b: number, eps = 1e-9, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const clip = (): Clip => ({ start: 0, end: 0, loopStart: 0, loopEnd: 0, loop: false });

// ---------------------------------------------------------------- sprites

test('sprite: Howler milliseconds and seconds formats parse to the same regions', () => {
  const a = parseSprite({ src: ['ui.webm', 'ui.mp3'], sprite: { click_01: [0, 120], click_02: [250.5, 99.5], hum: [1000, 2000, true] } });
  assert.equal(a.regions.length, 3);
  const c2 = a.regions[1];
  near(c2.offset, 0.2505); near(c2.duration, 0.0995);
  assert.equal(a.regions[2].loop, true);
  near(a.regions[2].loopEnd, 2);
  const b = parseSprite({ src: 'x.ogg', regions: { hum: { offset: 1, duration: 2, loop: true, loopStart: 0.5 } } });
  near(b.regions[0].loopStart, 0.5); near(b.regions[0].loopEnd, 2);
  assert.throws(() => parseSprite({ src: 'x', sprite: { bad: [0, 0] } }), /duration > 0/);
  assert.throws(() => parseSprite({ src: 'x', regions: { bad: { offset: 0, duration: 1, loopStart: 0.8, loopEnd: 0.5 } } }), /loop points/);
  assert.throws(() => parseSprite({ sprite: { a: [0, 1] } }), /no src/);
});

test('sprite: region → clip is absolute buffer time; start duration only when the clip ends early', () => {
  const r = parseSprite({ src: 'x', sprite: { a: [500, 250] } }).regions[0];
  const c = clipFromRegion(r, clip());
  near(c.start, 0.5); near(c.end, 0.75); near(c.loopStart, 0.5); near(c.loopEnd, 0.75);
  // Sprite in the middle of a 2 s buffer: duration from the current position.
  near(startDuration(0.6, false, c, 2), 0.15);
  assert.equal(startDuration(0.6, true, c, 2), -1);
  // A whole-file clip plays to the natural end (no duration).
  const w = wholeClip(2, undefined, undefined, false, clip());
  assert.equal(startDuration(0.3, false, w, 2), -1);
});

test('loop arithmetic: wrap, intro before the loop, advance and end times', () => {
  near(wrapLoop(0.3, 1, 2), 0.3);          // intro part, untouched
  near(wrapLoop(2.25, 1, 2), 1.25);
  near(wrapLoop(5.5, 1, 2), 1.5);
  const c = wholeClip(3, 1, 2, true, clip());
  near(advancePosition(0.5, 1.0, 1, true, c), 1.5);
  near(advancePosition(0.5, 2.0, 1, true, c), 1.5);   // 2.5 wraps to 1.5
  near(advancePosition(0.5, 2.0, 2, true, c), 1.5);   // 4.5 → 1.5
  const nl = wholeClip(3, undefined, undefined, false, clip());
  assert.equal(advancePosition(2.5, 1, 1, false, nl), -1);
  near(endTimeFrom(10, 1, 2, nl), 11);                 // 2 s left at rate 2
  // Inverted loop points fall back to looping the whole clip.
  const bad = wholeClip(3, 2.5, 1, true, clip());
  near(bad.loopStart, 0); near(bad.loopEnd, 3);
});

test('sprite: _NN regions group into variant lists in index order', () => {
  const g = groupVariants(['open_02', 'open_01', 'close_01', 'hum', 'open_10']);
  assert.deepEqual(g.get('open'), ['open_01', 'open_02', 'open_10']);
  assert.deepEqual(g.get('close'), ['close_01']);
  assert.deepEqual(g.get('hum'), ['hum']);
});

// ---------------------------------------------------------------- variants

test('variants: random never repeats the previous pick and covers all', () => {
  const rng = new Rng(42);
  const p = new VariantPicker(4, 'random');
  const counts = [0, 0, 0, 0];
  let last = -1;
  for (let i = 0; i < 20000; i++) {
    const v = p.pick(rng);
    assert.notEqual(v, last);
    counts[v]++; last = v;
  }
  for (const c of counts) near(c / 20000, 0.25, 0.02);
  // Two variants alternate strictly.
  const two = new VariantPicker(2, 'random');
  const seq = Array.from({ length: 10 }, () => two.pick(rng));
  for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1]);
  assert.equal(new VariantPicker(1, 'random').pick(rng), 0);
});

test('variants: round-robin cycles in order; shuffle plays each once per round, no repeat across rounds', () => {
  const rng = new Rng(7);
  const rr = new VariantPicker(3, 'round-robin');
  assert.deepEqual(Array.from({ length: 7 }, () => rr.pick(rng)), [0, 1, 2, 0, 1, 2, 0]);
  const sh = new VariantPicker(5, 'shuffle');
  let prev = -1;
  for (let round = 0; round < 200; round++) {
    const seen = new Set<number>();
    for (let i = 0; i < 5; i++) {
      const v = sh.pick(rng);
      assert.notEqual(v, prev);
      seen.add(v); prev = v;
    }
    assert.equal(seen.size, 5);
  }
});

test('rng: deterministic per seed, spread is bounded', () => {
  const a = new Rng(1), b = new Rng(1);
  for (let i = 0; i < 100; i++) assert.equal(a.next(), b.next());
  for (let i = 0; i < 1000; i++) { const s = a.spread(3); assert.ok(s >= -3 && s <= 3); }
});

// ---------------------------------------------------------------- formats

test('formats: from URL, aliases and magic bytes', () => {
  assert.equal(formatFromUrl('sfx/door/open_01.mp3'), 'mp3');
  assert.equal(formatFromUrl('a/b.OGG?v=2#x'), 'ogg');
  assert.equal(formatFromUrl('a.b/c'), null);
  assert.equal(normaliseFormat('weba'), 'webm');
  assert.equal(sniffFormat(wavProbe()), 'wav');
  for (const f of ['mp3', 'ogg', 'opus', 'webm', 'm4a', 'flac']) assert.equal(sniffFormat(base64ToBytes(FORMAT_PROBES[f])), f, f);
  const adts = new Uint8Array([0xff, 0xf1, 0x50, 0x80]);
  assert.equal(sniffFormat(adts), 'm4a');
  const id3 = new TextEncoder().encode('ID3\u0004');
  assert.equal(sniffFormat(id3), 'mp3');
  assert.equal(sniffFormat(new Uint8Array([1, 2, 3])), null);
});

test('formats: real decoding capability decides, by probing every format once', async () => {
  const ctx = new MockContext({ realFormats: ['mp3', 'wav', 'opus', 'webm'] }); // e.g. a browser without Vorbis or AAC
  const s = new FormatSupport();
  await s.probeDecoding(ctx as unknown as BaseAudioContext);
  assert.equal(s.decode.mp3, true);
  assert.equal(s.decode.ogg, false);
  assert.equal(s.decode.m4a, false);
  assert.equal(ctx.decodes, 7);
  await s.probeDecoding(ctx as unknown as BaseAudioContext);
  assert.equal(ctx.decodes, 7, 'probes run once');
  const src = ['m.ogg', 'm.m4a', 'm.mp3'].map(u => resolveSpec(u)!) as ResolvedSource[];
  assert.deepEqual(rankSources(src, s, 'decode').map(x => x.url), ['m.mp3']);
  // Extension says ogg but the declared format is opus: the declaration wins.
  const declared = [resolveSpec({ url: 'm.ogg', format: 'opus' })!, resolveSpec('m.mp3')!];
  assert.equal(rankSources(declared, s, 'decode')[0].url, 'm.ogg');
  // Nothing usable: everything is tried as a last resort.
  const none = ['m.ogg', 'm.m4a'].map(u => resolveSpec(u)!);
  assert.deepEqual(rankSources(none, s, 'decode').map(x => x.url), ['m.ogg', 'm.m4a']);
});

test('formats: streams rank probably before maybe and skip unplayable', () => {
  const s = new FormatSupport();
  s.queryElement({ canPlayType: (t: string) => (t.includes('webm') ? 'maybe' : t.includes('mpeg') ? 'probably' : '') });
  const src = ['a.webm', 'a.ogg', 'a.mp3'].map(u => resolveSpec(u)!);
  assert.deepEqual(rankSources(src, s, 'stream').map(x => x.url), ['a.mp3', 'a.webm']);
});

// ---------------------------------------------------------------- library naming

const LIBRARY = [
  'sfx/door/open_01.mp3', 'sfx/door/open_02.mp3', 'sfx/door/open_slow_01.mp3', 'sfx/door/open_slow_02.mp3',
  'vo/guide/talk_r1a.mp3', 'vo/guide/talk_r1a-pl.mp3', 'vo/guide/taunt_01.mp3', 'vo/guide/taunt_01-pl.mp3', 'vo/guide/taunt_02.mp3', 'vo/guide/taunt_02-pl.mp3',
  'vo/packs/B1_01.mp3', 'vo/packs/B1_02.mp3', 'vo/packs/B1-pl_01.mp3', 'vo/packs/B1-pl_02.mp3', 'vo/packs/B5_01.mp3', 'vo/packs/B5-pl_01.mp3',
  'vo/packs/N10-talk_01.mp3', 'vo/talk/R1.mp3', 'vo/talk/R1-pl.mp3', 'amb/room_base_01.mp3', 'amb/room_base_02.mp3', 'amb/room_base_01.ogg',
  'README.md',
];

test('library: file naming → variants, languages and alternatives', () => {
  assert.deepEqual(parseClipName('B1-pl_02', ['pl']), { name: 'B1', lang: 'pl', index: 2 });
  assert.deepEqual(parseClipName('taunt_01-pl', ['pl']), { name: 'taunt', lang: 'pl', index: 1 });
  assert.deepEqual(parseClipName('talk_r1a-pl', ['pl']), { name: 'talk_r1a', lang: 'pl', index: 0 });
  assert.deepEqual(parseClipName('N10-talk_01', ['pl']), { name: 'N10-talk', lang: '', index: 1 });
  const lib = scanLibrary(LIBRARY, { languages: ['pl'], formatOrder: ['ogg', 'mp3'] });
  const by = new Map(lib.map(e => [e.id, e]));
  assert.deepEqual(by.get('sfx/door/open')!.languages[''], [['sfx/door/open_01.mp3'], ['sfx/door/open_02.mp3']]);
  assert.ok(by.has('sfx/door/open_slow'));
  assert.deepEqual(Object.keys(by.get('vo/guide/talk_r1a')!.languages).sort(), ['', 'pl']);
  assert.equal(by.get('vo/guide/taunt')!.languages.pl.length, 2);
  assert.equal(by.get('vo/packs/B5')!.languages[''].length, 1);
  assert.ok(by.has('vo/packs/N10-talk'));
  assert.deepEqual(by.get('amb/room_base')!.languages[''][0], ['amb/room_base_01.ogg', 'amb/room_base_01.mp3']);
  assert.ok(!by.has('README'));
  const def = entryToDef(by.get('vo/packs/B1')!, 'en', [{ match: 'vo/', def: { bus: 'voice' } }]);
  assert.equal(def.bus, 'voice');
  assert.deepEqual(Object.keys(def.languages!).sort(), ['en', 'pl']);
  assert.deepEqual(def.languages!.pl, ['vo/packs/B1-pl_01.mp3', 'vo/packs/B1-pl_02.mp3']);
  const single = entryToDef(by.get('vo/packs/N10-talk')!, 'en');
  assert.equal(single.src, 'vo/packs/N10-talk_01.mp3');
});

// ---------------------------------------------------------------- envelopes

test('envelope: RMS per window, interpolation, shipped data, mouth gate', () => {
  const sr = 1000, rate = 10;
  const d = new Float32Array(1000);
  for (let i = 0; i < 1000; i++) d[i] = i < 500 ? 0.5 * Math.sin(2 * Math.PI * 50 * i / sr) : 0.25;
  const e = computeRms([d], d.length, sr, rate);
  assert.equal(e.values.length, 10);
  near(e.values[0], 0.5 / Math.SQRT2, 1e-3);
  near(e.values[9], 0.25, 1e-6);
  near(e.peak, 0.5 / Math.SQRT2, 1e-3);
  // Window centres: value 0 sits at t = 0.05 s.
  near(sampleEnvelope(e, 0.05), e.values[0], 1e-6);
  near(sampleEnvelope(e, 0.5), (e.values[4] + e.values[5]) / 2, 1e-6);
  assert.equal(sampleEnvelope(e, -1), 0);
  assert.equal(sampleEnvelope(e, 5), 0);
  const f32 = new Float32Array([0.1, 0.4, 0.2]);
  const b64 = Buffer.from(f32.buffer).toString('base64');
  const shipped = envelopeFromData({ rate: 100, values: b64 });
  near(shipped.values[1], 0.4, 1e-7); near(shipped.peak, 0.4, 1e-7);
  const u8 = envelopeFromData({ rate: 50, values: 'u8:00ff80' });
  near(u8.values[1], 1); near(u8.values[2], 128 / 255, 1e-6);
  const floor = Math.pow(10, -36 / 20);
  near(mouthOpen(shipped, 0.005), (0.25 - floor) / (1 - floor), 1e-6, 'window centre 0: 0.1 / peak 0.4');
  near(mouthOpen(shipped, 0.015), 1, 1e-6);
  assert.equal(mouthOpen({ rate: 10, values: new Float32Array([0.0001, 1]), peak: 1 }, 0.05), 0, 'below the gate');
});

// ---------------------------------------------------------------- spatial

test('spatial: distance models match the Web Audio formulas', () => {
  near(distanceGain(MODEL_INVERSE, 4, 1, 100, 1), 1 / (1 + 3));
  near(distanceGain(MODEL_INVERSE, 0.5, 1, 100, 1), 1, 1e-12, 'inside ref');
  near(distanceGain(MODEL_LINEAR, 5.5, 1, 10, 1), 0.5);
  near(distanceGain(MODEL_LINEAR, 50, 1, 10, 1), 0);
  near(distanceGain(MODEL_EXPONENTIAL, 4, 1, 100, 2), 1 / 16);
});

test('spatial: cone gain inside, outside and between the cones', () => {
  // Source at origin facing −Z; listener in front, beside, behind.
  const g = (lx: number, lz: number): number => coneGain(0, 0, 0, 0, 0, -1, lx, 0, lz, 90, 180, 0.25);
  near(g(0, -5), 1);
  near(g(5, 0), 0.25, 1e-12, 'at 90°: outer edge');
  near(g(0, 5), 0.25);
  near(g(Math.sin(Math.PI / 3), -Math.cos(Math.PI / 3)), 1 - 0.75 * ((60 - 45) / 45), 1e-9, '60° between the cones');
});

test('spatial: listener pan follows the equal-power azimuth (right +, behind folds to front)', () => {
  const l = new Listener();
  l.set(0, 0, 0, 0, 0, -1, 0, 1, 0);
  near(l.pan(1, 0, 0), 1); near(l.pan(-1, 0, 0), -1); near(l.pan(0, 0, -1), 0);
  near(l.pan(1, 0, -1), 0.5, 1e-9, '45° right');
  near(l.pan(1, 0, 1), 0.5, 1e-9, 'behind-right folds like the PannerNode');
  near(l.pan(0, 5, 0), 0, 1e-9, 'straight up');
  // Turned to face +X: a source at +X is in front, one at +Z on the right.
  l.set(0, 0, 0, 1, 0, 0, 0, 1, 0);
  near(l.pan(5, 0, 0), 0); near(l.pan(0, 0, 3), 1);
});

test('spatial: listener from a camera view matrix (+Y up, −Z forward)', () => {
  const view = mat4.create();
  const eye = new Float32Array([1, 2, 3]), target = new Float32Array([1, 2, -7]), up = new Float32Array([0, 1, 0]);
  mat4.lookAt(view, eye, target, up);
  const l = new Listener();
  l.setFromView(view);
  near(l.position[0], 1, 1e-5); near(l.position[1], 2, 1e-5); near(l.position[2], 3, 1e-5);
  near(l.forward[2], -1, 1e-6); near(l.up[1], 1, 1e-6); near(l.right[0], 1, 1e-6);
  const v0 = l.version;
  l.set(0, 0, 0, 0, 0, -1, 0, 1, 0);
  assert.equal(l.version, v0 + 1);
});

// ---------------------------------------------------------------- reverb & compressor

test('reverb: generated impulse decays at the requested RT60 for every preset', () => {
  const sr = 24000;
  for (const [name, p] of Object.entries(REVERB_PRESETS)) {
    const len = impulseLength(sr, p);
    const ch = [new Float32Array(len)];
    generateImpulse(ch, sr, p, 3);
    // Schroeder backward integration, T30 fit.
    const e = new Float64Array(len);
    let acc = 0;
    for (let i = len - 1; i >= 0; i--) { acc += ch[0][i] ** 2; e[i] = acc; }
    let sx = 0, sy = 0, sxx = 0, sxy = 0, k = 0;
    for (let i = 0; i < len; i++) {
      const l = 10 * Math.log10(e[i] / e[0]);
      if (l > -5) continue; if (l < -35) break;
      const t = i / sr; sx += t; sy += l; sxx += t * t; sxy += t * l; k++;
    }
    const rt = -60 / ((k * sxy - sx * sy) / (k * sxx - sx * sx));
    assert.ok(Math.abs(rt / p.decay - 1) < 0.12, `${name}: RT60 ${rt.toFixed(3)} vs ${p.decay}`);
  }
  const a = [new Float32Array(1000)], b = [new Float32Array(1000)];
  generateImpulse(a, sr, REVERB_PRESETS['medium-room'], 9); generateImpulse(b, sr, REVERB_PRESETS['medium-room'], 9);
  assert.deepEqual(a[0], b[0], 'seeded: identical');
});

test('compressor makeup compensation matches the spec formula', () => {
  // Limiter: threshold −1 dB, ratio 20 → curve(0 dBFS) = −0.95 dB → makeup = 10^(0.95·0.6/20).
  near(makeupCompensation(-1, 0, 20), 1 / Math.pow(10, (0.95 * 0.6) / 20), 1e-12);
  near(makeupCompensation(0, 0, 4), 1);
});
