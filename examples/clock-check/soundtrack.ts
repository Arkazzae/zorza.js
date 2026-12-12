import { light, rain, sampleFrames, sampleRate } from './timeline.ts';

// Synthetic calibration track. The same interleaved stereo PCM feeds the interactive player and the export.
export function soundtrack() {
  const wav = new Uint8Array(44 + 4 * sampleFrames), view = new DataView(wav.buffer);
  const tag = (i: number, id: string) => wav.set(new TextEncoder().encode(id), i);
  tag(0, 'RIFF'); view.setUint32(4, wav.length - 8, true);
  tag(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, wav.length - 44, true);
  const notes = [220, 330, 247, 294, 196, 262, 247, 220];
  let seed = 193, rumble = 0;
  function noise() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  }
  for (let i = 0; i < sampleFrames; i++) {
    const t = i / sampleRate, beat = t % 4;
    const phase = 2 * Math.PI * notes[Math.floor(t / 4) % notes.length] * beat;
    const env = 3600 * Math.min(1, beat * 30) * (1 - 0.25 * beat) ** 3;
    const wet = rain(t) * 950;
    rumble += (noise() - rumble) * 0.01;
    const thunder = light(t - 0.35) * rumble * 29000;
    const offset = 44 + 4 * i;
    view.setInt16(offset, env * Math.sin(phase) + wet * noise() + thunder, true);
    view.setInt16(offset + 2, env * Math.sin(phase * 1.5) + wet * noise() + thunder, true);
  }
  return wav;
}
