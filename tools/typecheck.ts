// Optional strict type check with a TypeScript compiler that is already on the
// machine. The engine has no dependencies, so nothing is installed: when no
// compiler is found this prints one line and exits 0.
//
//   node tools/typecheck.ts            (TSC=/path/to/tsc or tsc.js overrides the search)
//
// Browser code (src/, shaders/, examples/) is checked against lib.dom, which
// includes the WebGPU types. tools/ and test/ need @types/node and are checked
// only when it is found.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Compiler { command: string[]; version: number[]; label: string }

// TypeScript's lib.dom (6.0) types the WebGPU interfaces but not the constant
// namespaces the spec exposes as globals; without these every usage flag errors.
const WEBGPU_CONSTANTS = `
declare var GPUBufferUsage: { readonly MAP_READ: number; readonly MAP_WRITE: number; readonly COPY_SRC: number; readonly COPY_DST: number; readonly INDEX: number; readonly VERTEX: number; readonly UNIFORM: number; readonly STORAGE: number; readonly INDIRECT: number; readonly QUERY_RESOLVE: number };
declare var GPUTextureUsage: { readonly COPY_SRC: number; readonly COPY_DST: number; readonly TEXTURE_BINDING: number; readonly STORAGE_BINDING: number; readonly RENDER_ATTACHMENT: number; readonly TRANSIENT_ATTACHMENT: number };
declare var GPUShaderStage: { readonly VERTEX: number; readonly FRAGMENT: number; readonly COMPUTE: number };
declare var GPUMapMode: { readonly READ: number; readonly WRITE: number };
declare var GPUColorWrite: { readonly RED: number; readonly GREEN: number; readonly BLUE: number; readonly ALPHA: number; readonly ALL: number };
`;

/** lib.dom.d.ts next to the compiler, when it can be located. */
function libDom(tsc: Compiler): string | null {
  const entry = tsc.command[tsc.command.length - 1];
  for (const candidate of [join(dirname(entry), 'lib.dom.d.ts'), join(dirname(entry), '..', 'lib', 'lib.dom.d.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const real = realpathSync(entry);
    const candidate = join(dirname(real), '..', 'lib', 'lib.dom.d.ts');
    if (existsSync(candidate)) return candidate;
  } catch { /* not a file */ }
  return null;
}

// Editors ship TypeScript for their language service; the CLI entry is lib/_tsc.js
// (TypeScript 5.5+, where lib/tsc.js is only a wrapper that editors leave out) or lib/tsc.js.
function editorBundles(): string[] {
  const home = homedir();
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const apps = ['Visual Studio Code', 'Visual Studio Code - Insiders', 'VSCodium'];
  return [
    ...apps.flatMap(a => [`/Applications/${a}.app`, join(home, 'Applications', `${a}.app`)].map(p => join(p, 'Contents/Resources/app/extensions/node_modules/typescript'))),
    ...['/usr/share/code', '/usr/lib/code', '/opt/visual-studio-code', '/snap/code/current/usr/share/code']
      .map(p => join(p, 'resources/app/extensions/node_modules/typescript')),
    ...['Programs/Microsoft VS Code'].map(p => join(local, p, 'resources/app/extensions/node_modules/typescript')),
  ];
}

const globalModules = (): string[] => [
  join(ROOT, 'node_modules'), '/opt/homebrew/lib/node_modules', '/usr/local/lib/node_modules', '/usr/lib/node_modules',
  join(homedir(), '.npm-global/lib/node_modules'), join(process.env.APPDATA ?? '', 'npm/node_modules'),
];

function probe(command: string[], label: string): Compiler | null {
  const run = spawnSync(command[0], [...command.slice(1), '--version'], { encoding: 'utf8' });
  const m = /Version (\d+)\.(\d+)\.(\d+)/.exec(run.stdout ?? '');
  return run.status === 0 && m ? { command, version: [Number(m[1]), Number(m[2]), Number(m[3])], label } : null;
}

function findCompilers(): Compiler[] {
  const found: Compiler[] = [];
  const fromPackage = (dir: string, label: string): void => {
    for (const entry of ['lib/_tsc.js', 'lib/tsc.js']) {
      const file = join(dir, entry);
      if (existsSync(file)) { const c = probe([process.execPath, file], `${label} (${dir})`); if (c) { found.push(c); return; } }
    }
  };
  if (process.env.TSC) {
    const c = process.env.TSC.endsWith('.js') ? probe([process.execPath, process.env.TSC], 'TSC') : probe([process.env.TSC], 'TSC');
    if (c) return [c];
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const name of process.platform === 'win32' ? ['tsc.cmd', 'tsc.exe'] : ['tsc']) {
      const file = join(dir, name);
      if (existsSync(file)) { const c = probe([file], 'tsc on PATH'); if (c) found.push(c); }
    }
  }
  for (const dir of globalModules()) fromPackage(join(dir, 'typescript'), 'installed package');
  for (const dir of editorBundles()) fromPackage(dir, 'editor bundle');
  return found;
}

const newer = (a: number[], b: number[]): boolean => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2];
const atLeast = (v: number[], major: number, minor: number): boolean => v[0] > major || (v[0] === major && v[1] >= minor);

function hasTs(dir: string): boolean {
  if (!existsSync(dir)) return false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (entry.isDirectory() ? hasTs(join(dir, entry.name)) : entry.name.endsWith('.ts')) return true;
  }
  return false;
}

function main(): number {
  const compilers = findCompilers();
  if (compilers.length === 0) {
    console.log('typecheck: no TypeScript compiler found on this machine (tsc on PATH, a global typescript package, or an editor bundle); skipped. Set TSC=/path/to/tsc to point at one.');
    return 0;
  }
  const tsc = compilers.reduce((best, c) => newer(c.version, best.version) ? c : best);
  const version = tsc.version.join('.');
  if (!atLeast(tsc.version, 5, 0)) {
    console.log(`typecheck: TypeScript ${version} is too old (5.0+ needed for moduleResolution "bundler"); skipped.`);
    return 0;
  }
  const compilerOptions: Record<string, unknown> = {
    target: 'es2023',
    module: atLeast(tsc.version, 5, 4) ? 'preserve' : 'esnext',
    moduleResolution: 'bundler',
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    verbatimModuleSyntax: true,
    isolatedModules: true,
    noImplicitOverride: true,
    noFallthroughCasesInSwitch: true,
    forceConsistentCasingInFileNames: true,
    skipLibCheck: true,
    ...(atLeast(tsc.version, 5, 8) ? { erasableSyntaxOnly: true } : {}),
  };
  const projects: { name: string; dirs: string[]; options: Record<string, unknown> }[] = [
    { name: 'browser', dirs: ['src', 'shaders', 'examples'], options: { lib: ['es2023', 'dom', 'dom.iterable'], types: [] } },
  ];
  const typesNode = globalModules().map(d => join(d, '@types')).find(d => existsSync(join(d, 'node', 'package.json')));
  if (typesNode) projects.push({ name: 'node', dirs: ['tools', 'test'], options: { lib: ['es2023'], types: ['node'], typeRoots: [typesNode] } });

  const temp = mkdtempSync(join(tmpdir(), 'zorza-typecheck-'));
  const dom = libDom(tsc);
  const addConstants = dom !== null && !/declare var GPUBufferUsage\b/.test(readFileSync(dom, 'utf8'));
  if (addConstants) writeFileSync(join(temp, 'webgpu-constants.d.ts'), WEBGPU_CONSTANTS);
  let status = 0;
  try {
    for (const project of projects) {
      const dirs = project.dirs.filter(d => hasTs(join(ROOT, d)));
      if (dirs.length === 0) continue;
      const config = join(temp, `tsconfig.${project.name}.json`);
      writeFileSync(config, JSON.stringify({
        compilerOptions: { ...compilerOptions, ...project.options },
        include: [...dirs.map(d => join(ROOT, d, '**', '*.ts')), ...(addConstants && project.name === 'browser' ? [join(temp, 'webgpu-constants.d.ts')] : [])],
      }, null, 2));
      const started = performance.now();
      const run = spawnSync(tsc.command[0], [...tsc.command.slice(1), '-p', config, '--pretty', String(Boolean(process.stdout.isTTY))], { encoding: 'utf8', cwd: ROOT, maxBuffer: 1 << 26 });
      const output = (run.stdout ?? '') + (run.stderr ?? '');
      if (output.trim()) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
      const errors = (output.match(/error TS\d+/g) ?? []).length;
      console.log(`typecheck: ${project.name} code (${dirs.join(', ')}): ${errors} error${errors === 1 ? '' : 's'} — TypeScript ${version}, ${tsc.label} (${Math.round(performance.now() - started)} ms)`);
      if (run.status !== 0) status = 1;
    }
    if (addConstants) console.log('typecheck: declared GPUBufferUsage, GPUTextureUsage, GPUShaderStage, GPUMapMode and GPUColorWrite, which this lib.dom lacks.');
    if (!typesNode) console.log('typecheck: tools/ and test/ skipped: they need @types/node, which is not on this machine.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return status;
}

process.exitCode = main();
