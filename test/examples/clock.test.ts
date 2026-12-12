import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transport } from '../../examples/clock-check/clock.ts';
import { soundtrack } from '../../examples/clock-check/soundtrack.ts';
import { duration, fps, frameCount, frameTime, loop, sampleFrames, sampleRate, viewAt } from '../../examples/clock-check/timeline.ts';

function controls() {
  let ms = 0, calls = 0, active = false;
  const pending: ((error: Error) => void)[] = [], errors: unknown[] = [];
  const media = {
    volume: 0, currentTime: 0, loop: false,
    play() {
      assert.equal(active, false, 'a previous voice is still playing');
      active = true;
      calls++;
      return new Promise<void>((_, reject) => pending.push(reject));
    },
    pause() { active = false; },
  };
  const clock = transport(media, () => ms, e => errors.push(e));
  return { media, clock, advance: (seconds: number) => { ms += seconds * 1000; }, errors, pending,
    get calls() { return calls; }, get active() { return active; } };
}

test('show clock: media leads while audible, monotonic time bridges mute, zero gain and missed frames', () => {
  const c = controls(), { media, clock, advance } = c;
  assert.ok(media.loop);
  advance(3.125);
  clock.mute(false);
  assert.equal(media.currentTime, 3.125);
  advance(27);
  media.currentTime = 3.25;
  assert.equal(clock.position(), 3.25);
  clock.gainTo(0.25);
  clock.mute(false);
  assert.equal(media.volume, 0.25);
  assert.equal(c.calls, 1);
  clock.seek(87);
  assert.equal(media.currentTime, 87);
  assert.equal(c.calls, 1);
  media.currentTime = 0.125;
  assert.equal(clock.position(), 0.125);
  clock.gainTo(0);
  assert.equal(c.active, false);
  advance(3.75);
  clock.gainTo(1);
  assert.equal(media.currentTime, 3.875);
  clock.mute(true);
  advance(2 * duration + 2.5);
  assert.equal(clock.position(), 6.375);
  clock.mute(false);
  assert.equal(media.currentTime, 6.375);
  assert.equal(c.calls, 3);
  assert.throws(() => clock.gainTo(NaN), RangeError);
  assert.throws(() => clock.seek(Infinity), RangeError);
});

test('show clock: user pause survives backgrounding, a hidden seek resumes once and stale rejections lose', async () => {
  const c = controls(), { media, clock, advance } = c;
  clock.mute(false);
  media.currentTime = 4;
  clock.hide(true);
  clock.hide(true);
  advance(100);
  assert.equal(clock.position(), 4);
  clock.pause(true);
  clock.hide(false);
  assert.equal(c.active, false);
  clock.seek(42);
  clock.pause(false);
  clock.pause(false);
  assert.equal(media.currentTime, 42);
  assert.equal(c.calls, 2);
  clock.hide(true);
  clock.seek(24);
  clock.hide(false);
  assert.equal(media.currentTime, 24);
  assert.equal(c.calls, 3);
  c.pending[0](new Error('stale'));
  await Promise.resolve();
  assert.equal(c.active, true);
  assert.equal(c.errors.length, 0);
  c.pending[2](new Error('blocked'));
  await Promise.resolve();
  assert.equal(c.active, false);
  assert.equal(clock.muted, true);
  assert.equal(c.errors.length, 1);
  advance(5);
  clock.mute(false);
  assert.equal(media.currentTime, 29);
  clock.destroy();
  c.pending[3](new Error('destroyed'));
  await Promise.resolve();
  clock.mute(false);
  advance(10);
  assert.equal(c.active, false);
  assert.equal(clock.position(), 29);
  assert.equal(c.errors.length, 1);
});

test('replay: camera retiming leaves all audio, rain and light cues on their original samples', () => {
  assert.equal(frameCount, 2112);
  assert.equal(frameCount / fps, 88);
  assert.throws(() => frameTime(frameCount), RangeError);
  assert.throws(() => frameTime(-1), RangeError);
  assert.equal(loop(-1), 87);
  assert.deepEqual(viewAt(88), viewAt(0));
  let different = 0;
  const c = controls();
  c.clock.mute(false);
  for (let i = 0; i < frameCount; i++) {
    const t = frameTime(i), direct = viewAt(t, false), eased = viewAt(t);
    c.advance(i % 7 === 0 ? 0.22 : 0.012);
    c.media.currentTime = t;
    assert.deepEqual(viewAt(c.clock.position()), eased);
    assert.equal(direct.flash, eased.flash);
    assert.equal(direct.music, eased.music);
    assert.equal(direct.rain, eased.rain);
    if (Math.abs(direct.x - eased.x) > 0.1) different++;
    assert.equal(Math.round(t * sampleRate), i * 2000);
  }
  assert.ok(different > 1000);
  assert.equal(viewAt(frameTime(876)).flash, 1);
  assert.equal(viewAt(frameTime(1062)).flash, 1);
});

test('capture soundtrack: stereo PCM, 2000 sample frames per picture and a seamless endpoint', () => {
  const wav = soundtrack(), header = new DataView(wav.buffer);
  assert.equal(sampleFrames, 4224000);
  assert.equal(header.getUint16(20, true), 1);
  assert.equal(header.getUint16(22, true), 2);
  assert.equal(header.getUint32(24, true), 48000);
  assert.equal(header.getUint16(34, true), 16);
  assert.equal(header.getUint32(40, true), frameCount * 2000 * 4);
  assert.equal(wav.length, 44 + 4 * sampleFrames);
  assert.equal(header.getInt32(44, true), 0);
  assert.equal(header.getInt32(wav.length - 4, true), 0);
  const mid = 44 + 4 * (sampleRate * 38 + 100);
  assert.notEqual(header.getInt16(mid, true), header.getInt16(mid + 2, true));
});
