// Run the public renderer examples in a throwaway npm consumer, against the installed package's exports.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from './build.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  tarball: { type: 'string' }, out: { type: 'string' },
  backends: { type: 'string', default: 'webgpu,webgl2' },
  'opaque-fallback': { type: 'boolean' },
} });
if (!values.tarball || !values.out) throw new Error('Use --tarball <file.tgz> --out <directory>.');
const tarball = resolve(values.tarball), output = resolve(values.out);
const backends = values.backends.split(',');
if (backends.some(backend => backend !== 'webgpu' && backend !== 'webgl2')) throw new Error('--backends takes webgpu or webgl2.');

const fallback = values['opaque-fallback'] === true;
const demos = fallback ? [{ id: 'opaque-fallback', page: '2d-opaque-fallback', params: { webgpu: 'absent' }, size: '224x112' }] : [
  { id: 'sandbox', page: '2d-worlds', params: { world: 'sandbox', exercise: '1' }, size: '640x360' },
  { id: 'artillery', page: '2d-worlds', params: { world: 'artillery', exercise: '1' }, size: '640x360' },
  { id: 'surfaces', page: '2d-worlds', params: { fixture: '1' }, size: '640x360' },
  { id: 'shapes', page: '2d-shape-check', params: {}, size: '448x224' },
  { id: 'bloom', page: '2d-bloom-check', params: {}, size: '448x224' },
  { id: 'weather', page: 'weather-map', params: { exercise: '1' }, size: '960x600' },
] as const;
const publicImports = {
  '../../src/engine.js': 'zorzajs',
  '../../src/index.js': 'zorzajs',
  '../../src/scene/orbit.js': 'zorzajs',
  '../../src/ui/labels-3d.js': 'zorzajs',
  '../../src/asset/pack-reader.js': 'zorzajs/asset',
  '../../src/asset/primitives.js': 'zorzajs/geometry',
  '../../src/asset/mesh-builder.js': 'zorzajs/geometry',
  '../../src/2d/index.js': 'zorzajs/2d',
  '../../src/core/index.js': 'zorzajs/core',
  '../../src/input/picking.js': 'zorzajs/input',
  '../../src/physics2d/index.js': 'zorzajs/physics2d',
};
const temp = await mkdtemp(join(tmpdir(), 'zorza-installed-2d-'));
function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || `${command} failed`);
  return result.stdout.trim();
}

interface ExampleCapture {
  ok: boolean;
  error?: string | null;
  backend?: { selected: string };
  gpuErrors?: { count: number };
  stats?: {
    backend?: string; exercise?: boolean;
    checksDone?: boolean; passed?: number; failed?: number;
    embedded?: boolean; origin?: string; parentBlocked?: boolean; crossOriginIsolated?: boolean;
    isSecureContext?: boolean; webgpuExposed?: boolean; adapterAvailable?: boolean;
    requestedBackend?: string; skippedWebgpuStage?: string; hardware?: boolean;
    floatColor?: boolean; bloomMode?: string; lateCompiles?: number; gpuErrors?: number;
  };
}

function captureFallback(args: string[]): ExampleCapture {
  const shot = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120_000 });
  // shot.ts prints the structured failure on stdout even when Chrome writes diagnostics to stderr.
  let capture: ExampleCapture;
  try {
    capture = JSON.parse(shot.stdout) as ExampleCapture;
  } catch {
    throw new Error(shot.error?.message || shot.stderr?.trim() || shot.stdout?.trim() || 'The opaque fallback shot did not return JSON');
  }
  if (shot.status !== 0 && !capture.error) capture.error = shot.error?.message || shot.stderr?.trim() || 'The opaque fallback shot failed';
  return capture;
}

function opaqueChecksPassed(capture: ExampleCapture): boolean {
  const s = capture.stats;
  return !!s && s.checksDone === true && s.passed === 10 && s.failed === 0
    && s.embedded === true && s.origin === 'null' && s.parentBlocked === true && s.crossOriginIsolated === false
    && s.isSecureContext === false && s.webgpuExposed === false && s.adapterAvailable === false
    && s.requestedBackend === 'default' && s.skippedWebgpuStage === 'adapter' && s.hardware === true
    && s.floatColor === false && s.bloomMode === 'sdr' && s.lateCompiles === 0 && s.gpuErrors === 0
    && capture.gpuErrors?.count === 0;
}

try {
  const consumer = join(temp, 'consumer'), compiled = join(temp, 'compiled');
  await mkdir(consumer);
  await writeFile(join(consumer, 'package.json'), '{"name":"installed-2d-check","private":true,"type":"module"}\n');
  run('npm', ['install', '--ignore-scripts', '--no-fund', '--no-audit', tarball], consumer);
  const consumerRoot = await realpath(consumer);
  const npmPackage = await realpath(join(consumer, 'node_modules/zorzajs'));
  const exports = [...new Set(Object.values(publicImports))];
  const resolved = JSON.parse(run(process.execPath, ['--input-type=module', '-e',
    `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(exports)}.map(name => [name, import.meta.resolve(name)]))));`,
  ], consumer)) as Record<string, string>;
  const imports: Record<string, string> = {};
  for (const [name, url] of Object.entries(resolved)) {
    const file = await realpath(fileURLToPath(url));
    if (!relative(npmPackage, file).startsWith('dist/')) throw new Error(`${name} resolved outside the installed package's dist`);
    imports[name] = '../../' + relative(consumerRoot, file).replaceAll('\\', '/');
  }

  const pages = Array.from(new Set(demos.map(demo => `examples/${demo.page}`)));
  await build({ root, outDir: compiled, dirs: [...pages, 'examples/lifecycle'] });
  const lifecycleDir = join(consumer, 'examples/lifecycle');
  await mkdir(lifecycleDir, { recursive: true });
  await cp(join(compiled, 'examples/lifecycle/harness.js'), join(lifecycleDir, 'harness.js'));
  for (const page of pages) {
    const src = join(compiled, page), dest = join(consumer, page);
    await cp(src, dest, { recursive: true });
    const main = join(dest, 'main.js'), html = join(dest, 'index.html');
    let code = await readFile(main, 'utf8');
    for (const [old, entry] of Object.entries(publicImports)) code = code.replaceAll(`'${old}'`, `'${entry}'`);
    if (/\.\.\/\.\.\/src\//.test(code)) throw new Error(`${page} still imports the repository's engine source`);
    await writeFile(main, code);
    const markup = await readFile(html, 'utf8');
    await writeFile(html, markup.replace('<script type="module"', `<script type="importmap">${JSON.stringify({ imports })}</script>\n<script type="module"`));
  }

  await mkdir(output, { recursive: true });
  const packageHash = createHash('sha256').update(await readFile(tarball)).digest('hex');
  for (const demo of demos) {
    for (const backend of fallback ? ['auto'] : backends) {
      const expected = fallback ? 'webgl2' : backend;
      const file = `${demo.id}-${backend}`, page = `examples/${demo.page}/index.html`;
      const screenshot = join(output, `${file}.png`);
      const params = new URLSearchParams(demo.params);
      if (!fallback) params.set('backend', backend);
      const args = [join(root, 'tools/shot.ts'), '--root', consumer, '--mode', fallback ? 'opaque' : 'plain',
        '--page', page, '--size', demo.size, '--frames', '2', '--url-params', params.toString(), '--out', screenshot];
      const capture = fallback
        ? captureFallback([...args, '--opaque-fallback'])
        : JSON.parse(run(process.execPath, args, root)) as ExampleCapture;
      const report = () => writeFile(join(output, `${file}.json`), JSON.stringify({ ...capture, packageHash, installedExports: imports }, null, 2) + '\n');
      if (fallback) await report();
      if (capture.error) throw new Error(`${file}: ${capture.error}`);
      if (!capture.ok || (capture.backend?.selected ?? capture.stats?.backend) !== expected || capture.gpuErrors?.count ||
        ('exercise' in demo.params && !capture.stats?.exercise) || (fallback && !opaqueChecksPassed(capture))) {
        throw new Error(`${file} did not complete on ${expected}`);
      }
      if (!fallback) await report();
      process.stderr.write(`Captured installed ${file}\n`);
    }
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
