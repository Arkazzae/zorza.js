import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../../tools/bench/cross-engine.sh', import.meta.url));
const sha = '1'.repeat(40);

// Exercise the real runner and its lock subprocess, replacing Linux host tools and Chrome.
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-host-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const state = join(root, '.xc/runs/check');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, '.xc/built-commit'), sha);
  for (const name of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    const dir = join(root, 'bench/.vendor/node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
  }
  writeFileSync(join(root, 'bench/vendor-package.json'), '{"dependencies":{}}');
  const setup = join(root, 'env.sh');
  writeFileSync(setup, `
CHROME_FLAGS=--use-angle=vulkan
git() { case "$1" in rev-parse) echo "${sha}" ;; status|cat-file) ;; *) return 1 ;; esac; }
flock() { if [ "$1" != -n ]; then shift; "$@"; fi; }
date() { echo 1; }
sha256sum() { :; }
pgrep() { return 1; }
pkill() { return 1; }
stat() { echo 0; }
timeout() {
  while [ "$1" != --out ]; do shift; done
  mkdir -p "bench/.runs/$2/render/raw"
  echo "$RAW" > "bench/.runs/$2/render/raw/runs.json"
  return "$RC"
}
`);
  return {
    state,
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
