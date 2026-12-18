import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { comparisonOutput, writeComparisonJson } from '../../tools/bench/paths.ts';
import { build } from '../../tools/build.ts';
import type { comparePhysics2D } from './compare.ts';
import { judgePileGate } from './gate.ts';

type Report = Awaited<ReturnType<typeof comparePhysics2D>>;
type BrowserReport = { chrome: { version: string }; stats: Report };
const root = fileURLToPath(new URL('../..', import.meta.url));

function setting(value: string | undefined, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`expected an integer in [1, ${max}], received ${value}`);
  return n;
}

function positive(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`expected a positive finite number, received ${value}`);
  return n;
}

const { values } = parseArgs({
  options: {
    reps: { type: 'string' },
    scene: { type: 'string' },
    'pile-gate': { type: 'boolean', default: false },
    'rapier-iterations': { type: 'string' },
    'rapier-stack-frequency': { type: 'string' },
    'zorza-iterations': { type: 'string' },
    'rapier-length-unit': { type: 'string' },
    'rapier-ccd-length-unit': { type: 'string' },
    'rapier-dir': { type: 'string', default: join(root, 'bench/.vendor/node_modules/@dimforge/rapier2d-compat') },
    'no-browser': { type: 'boolean', default: false },
    name: { type: 'string' }, out: { type: 'string' },
  },
});
const output = comparisonOutput(join(root, 'bench'), 'physics2d', values);
const pileGate = values['pile-gate']!;
const reps = setting(values.reps ?? (pileGate ? '9' : '5'), 31)!, zorza = setting(values['zorza-iterations'], 128);
if (pileGate && (reps !== 9 || values['no-browser'] || (values.scene !== undefined && values.scene !== 'pile'))) {
  throw new Error('The pile gate requires the pile scene, nine repetitions, and Chrome.');
}
const scene = pileGate ? 'pile' : values.scene;
const rapier = {
  iterations: setting(values['rapier-iterations'], 128),
  stackFrequency: positive(values['rapier-stack-frequency']),
  lengthUnit: positive(values['rapier-length-unit']),
  ccdLengthUnit: positive(values['rapier-ccd-length-unit']),
};
const vendor = resolve(values['rapier-dir']);
const manifest = JSON.parse(await readFile(join(vendor, 'package.json'), 'utf8').catch(() => {
  throw new Error('Rapier 2D is missing. Run sh bench/fetch-vendors.sh or pass --rapier-dir <package>.');
})) as { name?: string; version?: string };
if (manifest.name !== '@dimforge/rapier2d-compat' || manifest.version !== '0.21.0') {
  throw new Error('The benchmark requires @dimforge/rapier2d-compat 0.21.0.');
}

const stage = await mkdtemp(join(tmpdir(), 'zorza-physics2d-'));
try {
  await build({ root, outDir: stage, dirs: ['src', 'shaders', 'bench/physics2d', 'examples/physics2d'] });
  await writeFile(join(stage, 'package.json'), '{ "type": "module" }\n');
  await copyFile(join(vendor, 'dist/rapier.mjs'), join(stage, 'bench/physics2d/rapier2d.js'));

  const moduleUrl = pathToFileURL(join(stage, 'bench/physics2d/compare.js')).href;
  const compare = await import(moduleUrl) as { comparePhysics2D: typeof comparePhysics2D };
  const node = await compare.comparePhysics2D(reps, rapier, zorza, { scene, pileGate });
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim();
  const dirty = Boolean(spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout?.trim());
  const host = { revision, dirty, platform: platform(), architecture: arch(), cpu: cpus()[0]?.model, nodeVersion: process.version };
  // The Node half is written before Chrome starts, so a browser that fails to start loses none of it.
  await writeComparisonJson(output, JSON.stringify({
    ...host, node, chrome: values['no-browser'] ? undefined : 'pending',
    gate: pileGate ? { node: judgePileGate(node.scenes[0]), chrome: 'pending' } : undefined,
  }, null, 2) + '\n');
  let browser: BrowserReport | null = null, browserError: string | null = null;
  if (!values['no-browser']) {
    const params = new URLSearchParams({ reps: String(reps) });
    if (scene !== undefined) params.set('scene', scene);
    if (pileGate) params.set('pileGate', '1');
    if (rapier.iterations !== undefined) params.set('rapier', String(rapier.iterations));
    if (rapier.stackFrequency !== undefined) params.set('stackFrequency', String(rapier.stackFrequency));
    if (zorza !== undefined) params.set('zorza', String(zorza));
    if (rapier.lengthUnit !== undefined) params.set('length', String(rapier.lengthUnit));
    if (rapier.ccdLengthUnit !== undefined) params.set('ccdLength', String(rapier.ccdLengthUnit));
    const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', stage,
      '--page', 'bench/physics2d/index.html', '--mode', 'plain', '--url-params', params.toString(),
      '--size', '480x240', '--frames', '2', '--out', join(stage, 'run.png')], { encoding: 'utf8', timeout: 120_000 });
    let shot: { error?: string | null } | null = null;
    try { shot = JSON.parse(result.stdout) as { error?: string | null }; } catch { shot = null; }
    if (result.status === 0 && shot) browser = shot as BrowserReport;
    else browserError = shot?.error || result.stderr || result.stdout || result.error?.message || 'Chrome benchmark failed.';
  }
  if (browserError) process.stderr.write(`physics2d: Chrome did not run, so the report holds Node alone: ${browserError}\n`);
  const chromeGate = browser ? judgePileGate(browser.stats.scenes[0]) : { verdict: 'browser-failed' as const, error: browserError };
  const gate = pileGate ? { node: judgePileGate(node.scenes[0]), chrome: chromeGate } : undefined;
  const report = {
    ...host, chromeVersion: browser?.chrome.version, node,
    chrome: browser ? browser.stats : browserError ? { error: browserError } : undefined, gate,
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeComparisonJson(output, json);
  process.stdout.write(json);
  if (browserError) process.exitCode = 1;
  if ([node, browser?.stats].some(result => result?.scenes.some(scene => scene.rows.some(row => !row.quality.ok || row.timedQuality?.ok === false)))) {
    process.exitCode = 1;
  }
  if (gate && (gate.node.verdict !== 'win' || gate.chrome.verdict !== 'win')) process.exitCode = 1;
} finally {
  await rm(stage, { recursive: true, force: true });
}
