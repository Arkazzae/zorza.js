import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../../.githooks/commit-msg', import.meta.url));

test('the commit hook ignores merge branch names and checks attribution in the body', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-commit-hook-'));
  try {
    const file = join(temp, 'commit-msg');
    const check = async (message: string) => {
      await writeFile(file, message + '\n');
      return spawnSync('sh', [hook, file], { encoding: 'utf8' });
    };
    assert.equal((await check("Merge branch 'codex/070-gates'")).status, 0);
    const attributed = await check("Merge branch 'codex/070-gates'\n\nCo-authored-by: Codex <test@example.invalid>");
    assert.equal(attributed.status, 1);
    assert.match(attributed.stderr, /Remove assistant names/);
    assert.equal((await check('fix(ci): run type checks on tags')).status, 0);
    assert.equal((await check('fix(ci): add Codex attribution')).status, 1);
    assert.equal((await check('Unformatted title')).status, 1);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
