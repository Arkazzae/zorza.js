import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../../.githooks/commit-msg', import.meta.url));

let temp = '';
before(async () => { temp = await mkdtemp(join(tmpdir(), 'zorza-commit-hook-')); });
after(async () => { await rm(temp, { recursive: true, force: true }); });

const check = async (message: string) => {
  const file = join(temp, 'commit-msg');
  await writeFile(file, message + '\n');
  return spawnSync('sh', [hook, file], { encoding: 'utf8' });
};
const passes = async (message: string): Promise<void> => {
  const result = await check(message);
  assert.equal(result.status, 0, `${message}\n${result.stderr}`);
};
// The reason is asserted as well as the status: a grep that fails to compile exits 2, which the hook reads as no match.
const refused = async (message: string, reason: RegExp): Promise<void> => {
  const result = await check(message);
  assert.equal(result.status, 1, message);
  assert.match(result.stderr, reason, message);
};
const NAMES = /Remove assistant names/;
const ATTRIBUTION = /Remove assistant attribution/;

test('the commit hook ignores merge branch names and checks attribution in the body', async () => {
  await passes("Merge branch 'codex/070-gates'");
  await refused("Merge branch 'codex/070-gates'\n\nCo-authored-by: Codex <test@example.invalid>", NAMES);
  await passes('fix(ci): run type checks on tags');
  await refused('fix(ci): add Codex attribution', NAMES);
  await refused('fix(ci): run type checks on tags\n\nCo-authored-by: Claude <test@example.invalid>', NAMES);
  assert.equal((await check('Unformatted title')).status, 1);
});

test('AI as a game term passes in the subject', async () => {
  await passes('feat(npc): add enemy AI');
  await passes('fix(ai): clamp the steering force');
  await passes('feat(ai): add behaviour trees');
  await passes('docs(guides): explain squad AI states');
  await passes('fix(npc): free the AI created by a spawner');
  await passes('feat(npc): let the AI pick cover with a clear shot');
});

test('a generic term anywhere in the body is refused, as before game terms were allowed', async () => {
  await refused('feat(npc): hold fire without a clear shot\n\nThe AI now waits for line of sight.', ATTRIBUTION);
  await refused('feat(npc): add enemy AI\n\nCo-authored-by: Some AI <test@example.invalid>', ATTRIBUTION);
  await refused('feat(npc): add enemy AI\n\nCo-Authored-By: Some AI <test@example.invalid>', ATTRIBUTION);
  await refused('feat(core): add pools\n\nGenerated with AI', ATTRIBUTION);
  await refused('feat(core): add pools\n\nWritten by AI.', ATTRIBUTION);
  await refused('fix(render): keep the history\n\nAI wrote this change.', ATTRIBUTION);
  await refused('fix(render): keep the history\n\nThanks to an AI assistant for the patch.', ATTRIBUTION);
  await refused('fix(render): keep the history\n\nPaired with AI on this one.', ATTRIBUTION);
  await refused('fix(render): keep the history\n\n(AI)', ATTRIBUTION);
  await refused('feat(core): add pools\n\nWygenerowane przez sztuczną inteligencję', ATTRIBUTION);
  await refused("Merge branch 'feature/npc'\n\nWritten with the help of an AI", ATTRIBUTION);
});

test('attribution in the subject is refused, and so are language model names anywhere', async () => {
  await refused('feat(core): add AI-generated pools', ATTRIBUTION);
  await refused('feat(core): add pools generated with AI', ATTRIBUTION);
  await refused('feat(core): add pools written by an AI', ATTRIBUTION);
  await refused('fix(render): keep the history, AI wrote it', ATTRIBUTION);
  await refused('fix(render): keep the history (AI)', ATTRIBUTION);
  await refused('fix(render): keep the history [AI]', ATTRIBUTION);
  await refused('fix(render): keep the history, thanks to the AI', ATTRIBUTION);
  await refused('fix(render): keep the history paired with an AI', ATTRIBUTION);
  await refused('fix(render): keep the history with the help of AI', ATTRIBUTION);
  await refused('fix(render): historia napisana przez sztuczną inteligencję', ATTRIBUTION);
  await refused('fix(render): keep the history\n\nCo-authored-by: GPT-5 <test@example.invalid>', NAMES);
  await refused('fix(render): keep the history\n\nWritten by an LLM agent.', NAMES);
  await refused('fix(render): keep the history\n\nwritten by a language model', NAMES);
});
