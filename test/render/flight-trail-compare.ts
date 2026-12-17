// Compares matched native portal persistence captures from tools/shot.ts (examples/flight-trail-check): each sequence
// draws `change` frames of neutral history, eight of stimulus and eight after the change. Each case is also reported over
// the pixels the stimulus reached on its last frame, the image border left out, and by band of rows (the wall's fine
// stripes, wide stripes and flat colour, top to bottom).
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { taaJitter } from '../../src/render/taa-math.ts';

const change = 72, length = change + 8;
const frameIds = [change - 9, ...Array.from({ length: 9 }, (_, i) => change - 1 + i)];
const width = 320, height = 180, byteCount = width * height * 4;
const modes = ['source', 'dual'] as const;
const stimuli = ['shutter', 'light'] as const;
const trialNames = ['neutral', ...stimuli, 'delayed', 'repeat'] as const;
const pages = ['examples/flight-trail-check/index.html', 'examples/trail-review/index.html'];
const nativePhases = Array.from({ length }, (_, age) => {
  const offset = new Float32Array(2);
  taaJitter(age, offset);
  return [age, offset[0], offset[1], width, height];
});

type JsonRecord = Record<string, unknown>;

function object(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function requireInput(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function decodeTrial(value: unknown, label: string, dual: boolean) {
  const { frames, history, stats } = object(value);
  requireInput(Array.isArray(history) && history.length === nativePhases.length, `${label}: expected ${length} history samples`);
  requireInput(history.every((sample, index) => {
    const expected = nativePhases[index];
    const valid = (row: unknown) => Array.isArray(row) && row.length === expected.length
      && expected.every((value, i) => row[i] === value);
    return Array.isArray(sample) && sample.length === 2 && valid(sample[0])
      && (dual ? valid(sample[1]) : sample[1] === null);
  }), `${label}: unexpected history reset, jitter phase or raster`);
  requireInput(Array.isArray(stats) && stats.length === nativePhases.length
    && stats.every(row => Array.isArray(row) && row.length === 2 && row.every(code => code === 0)),
  `${label}: missing GPU counters or nonzero errors`);
  requireInput(Array.isArray(frames) && frames.length === frameIds.length, `${label}: missing pixels`);
  return frames.map(encoded => {
    requireInput(typeof encoded === 'string', `${label}: invalid pixel encoding`);
    const data = gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: byteCount });
    requireInput(data.length === byteCount, `${label}: wrong frame size`);
    return data;
  });
}

const inner = (i: number): boolean => {
  const x = i % width, y = Math.floor(i / width);
  return x > 0 && y > 0 && x < width - 1 && y < height - 1;
};

/**
 * Over the inner pixels `mask` holds: the largest channel residual of each band of rows at the last frame, and the
 * eight frames' sum.
 */
function masked(neutral: Buffer[], shot: Buffer[], mask: Uint8Array) {
  const bands = [0, 0, 0];
  let total = 0;
  for (let f = 2; f < shot.length; f++) {
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(neutral[f][i * 4 + k] - shot[f][i * 4 + k]);
        total += d;
        if (f === shot.length - 1) { const b = Math.min(2, Math.floor(Math.floor(i / width) * 3 / height)); bands[b] = Math.max(bands[b], d); }
      }
    }
  }
  return { bands, total };
}

function difference(before: Buffer, after: Buffer) {
  let total = 0, peak = 0;
  for (let i = 0; i < before.length; i++) {
    if (i % 4 === 3) continue;
    const value = Math.abs(before[i] - after[i]);
    total += value;
    peak = Math.max(peak, value);
  }
  return { total, peak };
}

function validateChecks(stats: JsonRecord, label: string): void {
  const names = modes.flatMap(mode => [...trialNames.map(trial => `${mode} ${trial} error counters`),
    `${mode} backend and late errors`]);
  requireInput(Array.isArray(stats.checks) && stats.checks.length === names.length && stats.passed === names.length,
    `${label}: missing or incomplete probe checks`);
  const checks = stats.checks.map(object);
  for (const name of names) {
    const matches = checks.filter(check => check.name === name);
    requireInput(matches.length === 1 && matches[0].pass === true, `${label}: expected one passing "${name}" check`);
    const measured = object(matches[0].measured);
    requireInput((measured.errors === undefined || measured.errors === 0) && (measured.late === undefined || measured.late === 0),
      `${label}: nonzero errors in "${name}"`);
    if (name.endsWith(' backend and late errors')) {
      requireInput(measured.backend === stats.backend && measured.errors === 0 && measured.late === 0,
        `${label}: inconsistent backend or missing counters in "${name}"`);
    }
  }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function readCapture(value: unknown, label: string) {
  const report = object(value), stats = object(report.stats);
  const chrome = object(report.chrome), adapter = object(report.adapter);
  const gpuErrors = object(report.gpuErrors), console = object(report.console), size = object(report.size);
  requireInput(report.ok === true && report.error === null && Array.isArray(report.exceptions) && report.exceptions.length === 0
    && Array.isArray(console.errors) && console.errors.length === 0
    && gpuErrors.count === 0 && Array.isArray(gpuErrors.messages) && gpuErrors.messages.length === 0,
  `${label}: expected a clean shot report with no error, exceptions or GPU errors`);
  requireInput(report.mode === 'plain' && report.frames === 3 && stats.checksDone === true && stats.failed === 0,
    `${label}: expected a completed plain capture with no failed checks`);
  requireInput(stats.backend === 'webgpu' || stats.backend === 'webgl2', `${label}: invalid backend`);
  validateChecks(stats, label);
  requireInput(stats.width === width && stats.height === height && JSON.stringify(stats.frameIds) === JSON.stringify(frameIds),
    `${label}: wrong dimensions or frame sequence`);
  requireInput(typeof report.page === 'string' && pages.includes(report.page) && typeof report.url === 'string',
    `${label}: wrong probe page or missing shot URL`);
  const url = new URL(report.url);
  requireInput(url.pathname === `/${report.page}`, `${label}: shot URL disagrees with reported probe page`);
  requireInput(url.searchParams.get('backend') === stats.backend, `${label}: requested backend disagrees with reported backend`);
  requireInput(typeof chrome.version === 'string' && chrome.version.length > 0 && Array.isArray(chrome.flags)
    && chrome.flags.every(flag => typeof flag === 'string') && positive(size.width) && positive(size.height)
    && positive(report.dpr) && positive(report.devicePixelRatio), `${label}: missing browser configuration or DPR`);
  requireInput(typeof adapter.vendor === 'string' && adapter.vendor.length > 0 && typeof adapter.architecture === 'string'
    && adapter.architecture.length > 0 && typeof adapter.description === 'string' && adapter.fallback === false,
  `${label}: missing hardware adapter details or using fallback`);
  const environment = { page: report.page, backend: stats.backend, version: chrome.version, flags: chrome.flags, width: size.width, height: size.height,
    dpr: report.dpr, devicePixelRatio: report.devicePixelRatio, vendor: adapter.vendor, architecture: adapter.architecture,
    description: adapter.description };

  const rows = modes.flatMap(mode => {
    const trials = object(stats[mode]);
    const decode = (trial: typeof trialNames[number]) => decodeTrial(trials[trial], `${label} ${mode} ${trial}`, mode === 'dual');
    const neutral = decode('neutral');
    requireInput(decode('repeat').every((frame, i) => frame.equals(neutral[i])),
      `${label} ${mode}: repeated neutral capture differs`);
    const shutter = decode('shutter'), delayed = decode('delayed');
    requireInput(delayed[0].equals(shutter[0]) && delayed[1].equals(shutter[1]),
      `${label} ${mode}: delayed shutter differs before its extra active frame`);
    requireInput(difference(neutral[2], delayed[2]).total > difference(neutral[2], shutter[2]).total,
      `${label} ${mode}: delayed shutter is no stronger at frame ${change}`);
    return stimuli.map(stimulus => {
      const shot = stimulus === 'shutter' ? shutter : decode('light');
      requireInput(shot[0].equals(neutral[0]) && difference(neutral[1], shot[1]).total > 0,
        `${label} ${mode} ${stimulus}: unmatched neutral frame or stimulus did not reach RGB`);
      const frames = shot.slice(2).map((frame, i) => difference(neutral[i + 2], frame));
      // The pixels the stimulus reached on its last frame, inside the border.
      const mask = new Uint8Array(width * height);
      for (let i = 0; i < mask.length; i++) {
        if (inner(i) && [0, 1, 2].some(k => shot[1][i * 4 + k] !== neutral[1][i * 4 + k])) mask[i] = 1;
      }
      return { mode, stimulus, frames, total: frames.reduce((sum, frame) => sum + frame.total, 0),
        peak: Math.max(...frames.map(frame => frame.peak)), last: frames.at(-1)!.total, lastPeak: frames.at(-1)!.peak,
        inner: masked(neutral, shot, mask) };
    });
  });
  return { environment, rows };
}

/** Measures the candidate and baseline against their own phase-matched neutral images. */
export function compareFlightTrails(baseline: unknown, candidate: unknown) {
  const before = readCapture(baseline, 'baseline'), after = readCapture(candidate, 'candidate');
  requireInput(JSON.stringify(before.environment) === JSON.stringify(after.environment), 'capture configurations differ');
  const rows = before.rows.map((row, i) => {
    const candidate = after.rows[i];
    return { mode: row.mode, stimulus: row.stimulus, baseline: row, candidate,
      pass: candidate.total <= row.total && candidate.last <= row.last && candidate.peak <= row.peak };
  });
  return { ok: rows.every(row => row.pass), rows };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { baseline: { type: 'string' }, candidate: { type: 'string' } } });
    requireInput(values.baseline && values.candidate,
      'usage: node test/render/flight-trail-compare.ts --baseline <shot.json> --candidate <shot.json>');
    const result = compareFlightTrails(JSON.parse(readFileSync(values.baseline, 'utf8')), JSON.parse(readFileSync(values.candidate, 'utf8')));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 2;
  }
}
