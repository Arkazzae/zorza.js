// tools/audio: sprite layout and definition, envelope encoding (read back by
// the runtime), loudness parsing and gain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutSprite, spriteJson, locate } from '../../tools/audio/sprite.ts';
import { encodeEnvelope } from '../../tools/audio/envelope.ts';
import { gainToTarget, median } from '../../tools/audio/loudness.ts';
import { parseEbur128, codecArgs } from '../../tools/audio/ffmpeg.ts';
import { parseSprite } from '../../src/audio/sprite.ts';
import { computeRms, envelopeFromData } from '../../src/audio/envelope.ts';

test('sprite tool: aligned starts with silent gaps; the JSON parses back to the same regions', () => {
  const { entries, total } = layoutSprite([
    { name: 'click_01', frames: 1000, loop: false },
    { name: 'click_02', frames: 333, loop: false },
    { name: 'hum', frames: 48000, loop: true },
  ], 2400, 128);
  assert.deepEqual(entries.map(e => e.start), [0, 3456, 6272]);
  for (let i = 1; i < entries.length; i++) assert.ok(entries[i].start >= entries[i - 1].start + entries[i - 1].frames + 2400);
  assert.equal(total, 6272 + 48000 + 2400);
  const json = spriteJson(entries, 48000, ['ui.webm', 'ui.mp3'], 0.05);
  const def = parseSprite(json as never);
  const hum = def.regions.find(r => r.name === 'hum')!;
  assert.equal(hum.loop, true);
  assert.ok(Math.abs(hum.offset * 48000 - 6272) < 0.5, 'milliseconds keep frame accuracy');
  assert.ok(Math.abs(hum.duration * 48000 - 48000) < 0.5);
});

test('sprite tool: locate finds a shifted clip by its loudest window', () => {
  const clip = new Float32Array(6000);
  for (let i = 3000; i < 6000; i++) clip[i] = Math.sin(i * 0.05) * Math.exp(-(i - 3000) / 2000);
  const whole = new Float32Array(20000);
  whole.set(clip, 5007);
  assert.equal(locate(whole, clip, 5000, 50), 7);
});

test('envelope tool: u8 and f32 encodings read back through envelopeFromData', () => {
  const pcm = new Float32Array(4800);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i * 0.2) * (i / pcm.length);
  const env = computeRms([pcm], pcm.length, 48000, 100);
  const f32 = envelopeFromData({ rate: 100, values: encodeEnvelope(env.values, env.peak, 'f32') });
  assert.deepEqual(Array.from(f32.values), Array.from(env.values));
  const u8 = envelopeFromData({ rate: 100, values: encodeEnvelope(env.values, env.peak, 'u8') });
  for (let i = 0; i < env.values.length; i++) assert.ok(Math.abs(u8.values[i] - env.values[i] / env.peak) <= 0.5 / 255 + 1e-6);
});

test('loudness tool: ebur128 summary parsing and the gain to a target with a peak ceiling', () => {
  const stderr = `[Parsed_ebur128_0 @ 0x1] t: 1.2 M: -20.1 S: -21.0 I: -19.0 LUFS LRA: 0.0 LU
[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -23.4 LUFS
    Threshold: -33.6 LUFS

  Loudness range:
    LRA:         5.2 LU

  True peak:
    Peak:       -3.1 dBFS`;
  const l = parseEbur128(stderr);
  assert.deepEqual(l, { integrated: -23.4, range: 5.2, truePeak: -3.1 });
  assert.equal(gainToTarget(l, -16), 2.1, 'limited by the −1 dBTP ceiling');
  assert.equal(gainToTarget({ integrated: -23.4, range: 0, truePeak: -12 }, -16), -16 + 23.4);
  assert.equal(median([3, 1, 2, NaN]), 2);
  assert.ok(codecArgs('webm', { rate: 48000, channels: 2 }).includes('libopus'));
  assert.throws(() => codecArgs('xyz', { rate: 48000, channels: 2 }), /unsupported/);
});
