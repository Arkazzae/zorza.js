// `zorzajs analyze`: exit codes, the JSON schema, side files of a glTF document and what the resolver may reach.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { simpleGlb, grid } from '../pack/fixtures.ts';

const cli = fileURLToPath(new URL('../../tools/cli.ts', import.meta.url));
const zorzajs = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('analyze prints a report, JSON with a versioned schema, and exits 0, 1 or 2', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-analyze-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.glb');
  writeFileSync(file, simpleGlb(grid(2)));

  const text = zorzajs('analyze', file);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /a\.glb: glb, \d+ bytes/);
  assert.match(text.stdout, /captured scene/);

  const json = zorzajs('analyze', file, '--json');
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual([report.schema, report.version, report.kind, report.totals.triangles], ['zorza-asset-analysis', 1, 'glb', 8]);

  for (const args of [['analyze'], ['analyze', file, file], ['analyze', file, '--nope'], ['analyze', file, '--max-bytes', 'x']]) {
    assert.equal(zorzajs(...args).status, 2, args.join(' '));
  }
  writeFileSync(join(dir, 'junk'), 'junk');
  for (const args of [['analyze', join(dir, 'junk')], ['analyze', join(dir, 'missing')], ['analyze', dir], ['analyze', file, '--max-bytes', '10']]) {
    const r = zorzajs(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^error: /);
  }
  assert.match(zorzajs('--help').stdout, /zorzajs analyze/);
});

test('a glTF document reads files in its folder and none outside it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-analyze-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'doc'));
  writeFileSync(join(dir, 'secret.bin'), new Uint8Array(12));
  writeFileSync(join(dir, 'doc', 'in.bin'), new Uint8Array(12));
  const document = (uri: string) => JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri, byteLength: 12 }] });
  const file = join(dir, 'doc', 'a.gltf');
  writeFileSync(file, document('in.bin'));
  const inside = zorzajs('analyze', file, '--json');
  assert.equal(inside.status, 0, inside.stderr);
  assert.equal(JSON.parse(inside.stdout).fileBytes, document('in.bin').length + 12);
  writeFileSync(file, document('../secret.bin'));
  assert.equal(zorzajs('analyze', file).status, 1);
});
