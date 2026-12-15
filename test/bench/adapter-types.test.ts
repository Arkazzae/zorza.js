import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { lineOf, parseSource, walkSource } from '../../tools/typescript-source.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const vendor = join(root, 'bench/.vendor');
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('Babylon.js and PlayCanvas adapters keep explicit any out of both backends', () => {
  const dir = join(root, 'bench/adapters');
  const loose: string[] = [];
  for (const file of readdirSync(dir).filter(name => /^(babylon|playcanvas)-.*\.ts$/.test(name))) {
    walkSource(parseSource(readFileSync(join(dir, file), 'utf8')), node => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) loose.push(`${file}:${lineOf(node)}`);
    });
  }
  assert.deepEqual(loose, []);
});

test('both render backends type-check against the pinned engine and loader declarations', {
  skip: !existsSync(join(vendor, 'node_modules')) && 'run sh bench/fetch-vendors.sh first',
}, () => {
  const pins = read(join(root, 'bench/vendor-package.json')).dependencies;
  const versions = read(join(vendor, 'versions.json'));
  const lock = read(join(vendor, 'package-lock.json')).packages;
  for (const name of ['playcanvas', '@babylonjs/core', '@babylonjs/loaders']) {
    const expected = pins[name];
    assert.ok(expected, name);
    assert.equal(versions[name], expected, name);
    assert.equal(lock[''].dependencies[name], expected, name);
    assert.equal(lock['node_modules/' + name].version, expected, name);
    assert.equal(read(join(vendor, 'node_modules', name, 'package.json')).version, expected, name);
  }
  const check = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.adapters.json'], { cwd: root, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});
