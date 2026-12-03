// Optional strict type check with a TypeScript compiler that is already on the
// machine. The engine has no dependencies, so nothing is installed: when no
// compiler is found this prints one line and exits 0.
//
//   node tools/typecheck.ts            (TSC=/path/to/tsc or tsc.js overrides the search)
//
// Browser code (src/, shaders/, examples/) is checked against lib.dom, which
// includes the WebGPU types; the flag globals it lacks (GPUBufferUsage and the
// rest) are declared by src/gpu/webgpu-constants.d.ts. A game that installs the
// engine from a git tag type-checks its sources with its own compiler and
// options (the repository's package.json "exports" point at src/,
// docs/start/installing.md), so browser code is also checked with
// noUnusedLocals and noUnusedParameters, which Vite's TypeScript template turns
// on. tools/build-package.ts emits the npm package's declarations with these
// same options. Checking tools/ and test/ also needs @types/node. Set
// NODE_TYPES_ROOT to the @types directory to require that check.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Compiler { command: string[]; version: number[]; label: string }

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

/** Runs `command --version`; the compiler and its version, or null when it is not a working tsc. */
export function probe(command: string[], label: string): Compiler | null {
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
export const atLeast = (v: number[], major: number, minor: number): boolean => v[0] > major || (v[0] === major && v[1] >= minor);

/** The options every project is checked with, for a compiler of this version. */
export function baseCompilerOptions(version: number[]): Record<string, unknown> {
  return {
    target: 'es2023',
    module: atLeast(version, 5, 4) ? 'preserve' : 'esnext',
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
    ...(atLeast(version, 5, 8) ? { erasableSyntaxOnly: true } : {}),
  };
}

/** Added for the browser code: src/, shaders/ and examples/. */
export const BROWSER_OPTIONS: Readonly<Record<string, unknown>> = {
  lib: ['es2023', 'dom', 'dom.iterable'], types: [], noUnusedLocals: true, noUnusedParameters: true,
};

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
  const compilerOptions = baseCompilerOptions(tsc.version);
  const projects: { name: string; dirs: string[]; options: Record<string, unknown> }[] = [
    { name: 'browser', dirs: ['src', 'shaders', 'examples'], options: BROWSER_OPTIONS },
  ];
  const nodeTypesRoot = process.env.NODE_TYPES_ROOT;
  const typesNode = nodeTypesRoot
    ? resolve(nodeTypesRoot)
    : globalModules().map(d => join(d, '@types')).find(d => existsSync(join(d, 'node', 'package.json')));
  if (typesNode && !existsSync(join(typesNode, 'node', 'package.json'))) {
    console.error(`typecheck: @types/node is missing from ${typesNode}`);
    return 1;
  }
  // Node runs the tests and the standalone 2D comparison runner.
  if (typesNode) projects.push({ name: 'node', dirs: ['tools', 'test', 'bench/physics2d', 'bench/render2d'], options: { lib: BROWSER_OPTIONS.lib, types: ['node'], typeRoots: [typesNode] } });

  const temp = mkdtempSync(join(tmpdir(), 'zorza-typecheck-'));
  let status = 0;
  try {
    for (const project of projects) {
      const dirs = project.dirs.filter(d => hasTs(join(ROOT, d)));
      if (dirs.length === 0) continue;
      const config = join(temp, `tsconfig.${project.name}.json`);
      writeFileSync(config, JSON.stringify({
        compilerOptions: { ...compilerOptions, ...project.options },
        include: dirs.map(d => join(ROOT, d, '**', '*.ts')),
      }, null, 2));
      const started = performance.now();
      const run = spawnSync(tsc.command[0], [...tsc.command.slice(1), '-p', config, '--pretty', String(Boolean(process.stdout.isTTY))], { encoding: 'utf8', cwd: ROOT, maxBuffer: 1 << 26 });
      const output = (run.stdout ?? '') + (run.stderr ?? '');
      if (output.trim()) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
      const errors = (output.match(/error TS\d+/g) ?? []).length;
      console.log(`typecheck: ${project.name} code (${dirs.join(', ')}): ${errors} error${errors === 1 ? '' : 's'} — TypeScript ${version}, ${tsc.label} (${Math.round(performance.now() - started)} ms)`);
      if (run.status !== 0) status = 1;
    }
    if (!typesNode) console.log('typecheck: tools/ and test/ skipped: they need @types/node, which is not on this machine.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
