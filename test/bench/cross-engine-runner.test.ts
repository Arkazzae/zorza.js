import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { batchRows } from '../../tools/bench/cross-engine.ts';

const runner = fileURLToPath(new URL('../../tools/bench/cross-engine.sh', import.meta.url));
const sha = '1'.repeat(40);

// Exercise the real runner and its lock subprocess, replacing Linux host tools and Chrome.
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-host-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const state = join(root, '.xc/runs/check');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, '.xc/built-commit'), sha);
  const dependencies: Record<string, string> = {};
  for (const name of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    dependencies[name] = '1.0.0';
    const dir = join(root, 'bench/.vendor/node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: dependencies[name] }));
  }
  writeFileSync(join(root, 'bench/vendor-package.json'), JSON.stringify({ dependencies }));
  const setup = join(root, 'env.sh');
  writeFileSync(setup, `
CHROME_FLAGS=--use-angle=vulkan
git() { case "$1" in rev-parse) echo "${sha}" ;; status|cat-file) ;; *) return 1 ;; esac; }
flock() { if [ "$1" != -n ]; then shift; "$@"; fi; }
date() { echo 1; }
sha256sum() { :; }
google-chrome-stable() { echo mock; }
pgrep() { return 1; }
pkill() { return 1; }
stat() { echo 0; }
node() { if [ "$1" = --input-type=module ]; then echo quiet; else command node "$@"; fi; }
timeout() {
  echo "$*" >> calls
  case " $* " in
    *" --probe "*) echo "bench: WebGL renderer: $RENDERER"; return "$RC" ;;
  esac
  while [ "$1" != --out ]; do shift; done
  mkdir -p "bench/.runs/$2/render/raw"
  echo "$RAW" > "bench/.runs/$2/render/raw/runs.json"
  return "$RC"
}
`);
  return {
    state,
    calls: () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n'),
    run: (args: string[], env: Record<string, string>) => spawnSync(runner, args, {
      cwd: root, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, XC_HOME: root, XC_CLONE: root, XC_ENV: setup, XC_TMP: join(root, 'tmp'), ...env },
    }),
  };
}

test('the executable runner passes the locked diagnostic status through and requires a launch', { skip: process.platform === 'win32' }, t => {
  const { run } = host(t);
  const diag = ['diag', '--name', 'check', '--scene', 'static10k', '--engine', 'zorza'];
  for (const [RC, RAW, expected] of [['0', '[{"ok":true}]', 0], ['2', '[{"ok":false}]', 2], ['0', '[]', 1], ['0', '[{"ok":false}]', 1]] as const) {
    const r = run(diag, { RC, RAW });
    assert.equal(r.status, expected, r.stderr + r.stdout);
  }
});

test('WebGL-only runs recheck every renderer and stop on software without scheduling WebGPU', { skip: process.platform === 'win32' }, t => {
  const { run, state, calls } = host(t);
  const extra = 'playcanvas-webgl:instancing=x';
  const args = ['run', '--name', 'check', '--commit', sha, '--backends', 'webgl2', '--reps', '1', '--scenes', 'static10k', '--extra-engines', extra];
  const renderer = 'ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon AI Pro R9700 (RADV GFX1201) (0x00007551)), radv)';
  const rows = batchRows('webgl2', 0, [extra]);
  const records = rows.flatMap(engine => ['capped', 'uncapped'].map(mode => ({
    engine, mode, scene: 'static10k', ok: true, dirty: [], infoAtStart: { glRenderer: renderer },
  })));
  const env = { RC: '0', RAW: JSON.stringify(records), XC_GL_PROFILE: 'h3', RENDERER: renderer };
  const first = run(args, env);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(readFileSync(join(state, 'DONE'), 'utf8'), /status: complete/);
  const preflight = JSON.parse(readFileSync(join(state, 'renderers.json'), 'utf8'));
  assert.deepEqual(preflight, Object.fromEntries(rows.map(row => [row, renderer])));
  assert.ok(calls().every(call => call.includes('--webgl-profile h3')));
  assert.equal(calls().length, rows.length + 1);
  const resume = run(args, { ...env, RENDERER: 'ANGLE (Mesa, llvmpipe (LLVM 22.1.5 256 bits), OpenGL 4.6)' });
  assert.equal(resume.status, 1, resume.stderr + resume.stdout);
  assert.match(readFileSync(join(state, 'DONE'), 'utf8'), /error: WebGL 2 preflight failed/);
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'renderers.json'), 'utf8')), {});
  const failed = run(args, { ...env, RC: '124' });
  assert.equal(failed.status, 1, failed.stderr + failed.stdout);
  assert.equal(calls().filter(call => call.includes('--engines')).length, 1);
  assert.equal(calls().length, rows.length + 3);
});
