// Run from the repository root after node tools/build.ts. This is separate from the default GPU manifest.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { height, radius, reflectionColour, validate, variants, width, type Sample, type Variant } from '../../examples/confluence-check/sequence.ts';
import { decodePng, encodePng } from '../../tools/bench/png.ts';

const backends = ['webgpu', 'webgl2'] as const;
const frameCount = 2 * radius + 1;
const frameName = (index: number) => String(index).padStart(2, '0') + '.png';

export function changedPixels(full: Uint8Array, control: Uint8Array, overlay?: Uint8Array): number {
  if (full.length !== width * height * 3 || full.length !== control.length) throw new Error('Wrong RGB image size');
  let changed = 0;
  for (let p = 0; p < full.length; p += 3) {
    const different = Math.abs(full[p] - control[p]) > 8 || Math.abs(full[p + 1] - control[p + 1]) > 8 ||
      Math.abs(full[p + 2] - control[p + 2]) > 8;
    if (different) changed++;
    if (overlay) {
      overlay[p] = different ? 255 : control[p] >> 2;
      overlay[p + 1] = different ? 172 : control[p + 1] >> 2;
      overlay[p + 2] = different ? 48 : control[p + 2] >> 2;
    }
  }
  if (!changed) throw new Error('Disabled feature made no visible difference');
  return changed;
}

// The orthographic camera spans eight world units. Its 0.05-unit step moves the portal two pixels left.
// Measure the footprint against the hidden-portal control, away from the water reflection and the flash.
export function checkPortal(full: Uint8Array, hidden: Uint8Array, frame: number): number {
  const centre = width / 2 - 2 * frame;
  let left = width, right = -1;
  for (let x = 0; x < width; x++) {
    const p = (24 * width + x) * 3;
    if (Math.max(Math.abs(full[p] - hidden[p]), Math.abs(full[p + 2] - hidden[p + 2])) > 8) {
      left = Math.min(left, x);
      right = x;
    }
  }
  const measured = (left + right + 1) / 2;
  if (Math.abs(measured - centre) > 1 || Math.abs(right + 1 - left - 80) > 4) {
    throw new Error(`Wrong portal motion at frame ${frame}, expected centre ${centre}, found edges ${left} and ${right}`);
  }
  const p = (24 * width + centre) * 3;
  const colour = full[p] - full[p + 2];
  if ((frame < 0 ? colour : -colour) <= 16) throw new Error(`Wrong portal colour at frame ${frame}`);
  return measured;
}

// Removing only the portal leaves the bed, flash and water in the same frame.
export function checkReflection(full: Uint8Array, hidden: Uint8Array, frame: number): number {
  const delta = reflectionColour(full, frame) - reflectionColour(hidden, frame);
  if ((frame < 0 ? delta : -delta) <= 12) throw new Error(`Wrong portal reflection at frame ${frame}: red minus blue changed by ${delta}`);
  return delta;
}

function readSequence(root: string, out: string, review: boolean, backend: string, variant: Variant, histories: string[]): Sample[] {
  const stem = join(out, backend + '-' + variant);
  if (!review) {
    const result = spawnSync(process.execPath, ['tools/shot.ts', '--root', root, '--page', 'examples/confluence-check/index.html',
      '--url-params', `backend=${backend}&sequence=${variant}`, '--frames', '3', '--out', stem + '.png'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    writeFileSync(stem + '.json', result.stdout ?? '');
    if (result.status !== 0) throw new Error(`${stem} failed: ${result.error ?? result.stderr} ${result.stdout?.slice(0, 500)}`);
  }
  const report = JSON.parse(readFileSync(stem + '.json', 'utf8'));
  if (!report.ok || report.gpuErrors?.count !== 0 || !report.stats?.checksDone || report.stats.failed !== 0 ||
      report.stats.backend !== backend || new URL(report.url).searchParams.get('sequence') !== variant) {
    throw new Error(`Invalid capture ${stem}`);
  }
  const samples = report.stats.sequence as Sample[];
  validate(samples);
  for (const [i, sample] of samples.entries()) {
    const { label, portal, canvas } = report.stats.frames[i];
    const state = JSON.stringify([label, portal, canvas]);
    histories[i] ??= state;
    if (state !== histories[i] || label !== 'motion ' + sample.frame ||
        portal.historyFrames !== sample.portalAge || canvas.historyFrames !== sample.canvasAge ||
        portal.renderWidth !== 120 || portal.renderHeight !== 72 || canvas.renderWidth !== width || canvas.renderHeight !== height) {
      throw new Error(`Mismatched view, history or jitter at ${stem} frame ${sample.frame}`);
    }
  }
  return samples;
}

function capture(): void {
  const { values } = parseArgs({ options: {
    root: { type: 'string', default: 'dist' }, out: { type: 'string', default: '.shots/confluence-motion' },
    review: { type: 'boolean', default: false },
  } });
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const results: Record<string, unknown> = {};
  const histories: string[] = [], centres: number[] = [];
  const overlay = new Uint8Array(width * height * 3);
  for (const backend of backends) {
    const reference: Uint8Array[] = [];
    for (const variant of variants) {
      const samples = readSequence(values.root, out, values.review, backend, variant, histories);
      const dir = join(out, backend, variant);
      mkdirSync(dir, { recursive: true });
      const frames = samples.map(({ png, ...step }, i) => {
        const bytes = Buffer.from(png.slice('data:image/png;base64,'.length), 'base64');
        const image = decodePng(bytes);
        if (image.width !== width || image.height !== height) throw new Error('Unexpected image dimensions');
        writeFileSync(join(dir, frameName(i)), bytes);
        if (variant === 'full') reference.push(image.rgb);
        const changed = variant === 'full' ? 0 : changedPixels(reference[i], image.rgb, overlay);
        if (changed) writeFileSync(join(dir, 'diff-' + frameName(i)), encodePng({ width, height, rgb: overlay }, 'up'));
        const centre = variant === 'portal' ? checkPortal(reference[i], image.rgb, step.frame) : undefined;
        const reflection = variant === 'portal' ? checkReflection(reference[i], image.rgb, step.frame) : undefined;
        if (centre !== undefined) {
          centres[i] ??= centre;
          if (Math.abs(centre - centres[i]) > 1) throw new Error(`Backends disagree on portal position at ${step.frame}`);
        }
        return { ...step, changed, centre, reflection };
      });
      const changes = frames.map(f => f.changed);
      results[backend + '-' + variant] = frames;
      console.log(`${backend} ${variant}: ${frames.length} frames, ${Math.min(...changes)}–${Math.max(...changes)} pixels changed`);
    }
  }
  writeFileSync(join(out, 'frames.json'), JSON.stringify(results, null, 2) + '\n');
  writeFileSync(join(out, 'index.html'), player());
  console.log(`${frameCount * backends.length * variants.length} frames checked. Open ${join(out, 'index.html')}`);
}

// Relative PNG paths work offline, including on file:// URLs.
function player(): string {
  const names: Record<Variant, string> = { full: 'Full scene', bed: 'Bed displacement', gi: 'Indirect light',
    water: 'Water', fronts: 'Weather fronts', flash: 'Flash', portal: 'Visible portal' };
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confluence · Portal cut</title>
<style>
*{box-sizing:border-box} body{margin:2rem auto;padding:0 1.25rem;background:#111720;color:#e8eef2;max-width:1180px;font:16px system-ui}
h1{font-size:1.55rem} p,figcaption{color:#c3d0db} figure{margin:0} figcaption{margin-bottom:.4rem} img{width:100%;height:auto}
main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem} section{display:flex;align-items:center;gap:.8rem;flex-wrap:wrap;margin:1.5rem 0}
input[type=range]{flex:1;accent-color:#74d7da} select,button{padding:.45rem .8rem;font:inherit;color:inherit;background:#20313e;border:1px solid #577089;border-radius:.3rem}
button{min-width:5rem} output{font-variant-numeric:tabular-nums;min-width:5rem;color:#74d7da}
</style>
<h1>Confluence · Portal cut</h1>
<p>Captured at 60 steps per second. Inspect frames −8 to +8 at reduced speed. Only the portal history resets at frame 0.</p>
<section><button id="play">Play</button><input id="frame" aria-label="Frame relative to cut" type="range" min="-${radius}" max="${radius}" value="0">
<output id="step"></output><label>Disable <select id="omit">${variants.slice(1).map(v => '<option value="' + v + '">' + names[v] + '</option>').join('')}</select></label>
<label><input id="mark" type="checkbox"> Highlight changes</label></section>
<main>${backends.map(b => ['full', 'control'].map(v => '<figure><figcaption></figcaption><img width="320" height="180" data-backend="' + b + '" data-mode="' + v + '"></figure>').join('')).join('')}</main>
<script>
const frame = document.querySelector('#frame'), omit = document.querySelector('#omit')
const play = document.querySelector('#play'), mark = document.querySelector('#mark')
omit.value = 'portal'
let timer
function draw() {
  const step = Number(frame.value)
  document.querySelector('#step').textContent = step === 0 ? '0 · Cut' : 'Frame ' + (step > 0 ? '+' : '') + step
  for (const img of document.querySelectorAll('img')) {
    const {backend, mode} = img.dataset
    const id = mode === 'full' ? 'full' : omit.value
    const prefix = mode === 'control' && mark.checked ? 'diff-' : ''
    img.src = backend + '/' + id + '/' + prefix + String(step + ${radius}).padStart(2, '0') + '.png'
    img.alt = (backend === 'webgpu' ? 'WebGPU' : 'WebGL 2') + (mode === 'full' ? ' · Full scene' : ' · Without ' + omit.selectedOptions[0].text.toLowerCase())
    img.previousElementSibling.textContent = img.alt + (prefix ? ' · Changes in amber' : '')
  }
}
function pause() { clearInterval(timer); timer = null; play.textContent = 'Play' }
play.onclick = () => {
  if (timer) return pause()
  play.textContent = 'Pause'
  timer = setInterval(() => { frame.value = +frame.value === ${radius} ? -${radius} : +frame.value + 1; draw() }, 125)
}
frame.oninput = () => { pause(); draw() }
omit.onchange = mark.onchange = draw
draw()
</script></html>`;
}

if (import.meta.main) capture();
