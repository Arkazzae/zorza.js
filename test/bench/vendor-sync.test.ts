import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

test('vendor sync verifies the staged npm tree and preserves sibling tools', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-vendor-sync-'));
  try {
    const bench = join(temp, 'bench'), vendor = join(bench, '.vendor'), bin = join(temp, 'bin');
    await mkdir(join(vendor, 'ktx-4.4.2/bin'), { recursive: true });
    await mkdir(bin);
    const encoder = join(vendor, 'ktx-4.4.2/bin/ktx');
    await writeFile(encoder, 'KTX encoder');
    await writeFile(join(vendor, 'package-lock.json'), '{"previous":true}');
    await writeFile(join(vendor, 'versions.json'), '{"pixi.js":"8.22.0"}');
    const dependencies = { 'pixi.js': '8.22.0', 'pixi-filters': '6.1.5' };
    await writeFile(join(bench, 'vendor-package.json'), JSON.stringify({ dependencies }));
    const command = join(bench, 'fetch-vendors.sh');
    await copyFile(new URL('../../bench/fetch-vendors.sh', import.meta.url), command);
    const installer = join(bin, 'npm');
    await writeFile(installer, `#!${process.execPath}
const fs = require('node:fs');
if (!JSON.parse(fs.readFileSync('package-lock.json', 'utf8')).previous) process.exit(2);
if (process.env.VENDOR_TEST_FAIL === 'install') process.exit(1);
const { dependencies } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const packages = { '': { dependencies } };
for (const [name, expected] of Object.entries(dependencies)) {
  const path = 'node_modules/' + name;
  const version = process.env.VENDOR_TEST_FAIL === name ? '0.0.0' : expected;
  fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(path + '/package.json', JSON.stringify({ version }));
  packages[path] = { version };
}
fs.writeFileSync('package-lock.json', JSON.stringify({ packages }));
`, { mode: 0o755 });
    const run = (fail?: string) => spawnSync('sh', [command], { cwd: bench, encoding: 'utf8',
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, VENDOR_TEST_FAIL: fail } });
    for (const fail of ['install', 'pixi-filters']) {
      assert.equal(run(fail).status, 1);
      assert.equal(await readFile(join(vendor, 'versions.json'), 'utf8'), '{"pixi.js":"8.22.0"}');
      assert.equal(await readFile(encoder, 'utf8'), 'KTX encoder');
    }
    const synced = run();
    assert.equal(synced.status, 0, synced.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(vendor, 'versions.json'), 'utf8')), dependencies);
    assert.equal(await readFile(encoder, 'utf8'), 'KTX encoder');
    const secondBench = join(temp, 'other');
    await mkdir(secondBench);
    await symlink(vendor, join(secondBench, '.vendor'));
    const secondCommand = join(secondBench, 'fetch-vendors.sh');
    await copyFile(command, secondCommand);
    const shared = spawnSync('sh', [secondCommand], { encoding: 'utf8' });
    assert.equal(shared.status, 1);
    assert.match(shared.stderr, /requires a private directory/);
    assert.equal(await readFile(encoder, 'utf8'), 'KTX encoder');
  } finally { await rm(temp, { recursive: true, force: true }); }
});
