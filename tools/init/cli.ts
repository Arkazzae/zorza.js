import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { starterFiles, templates } from './templates.ts';

const languages = ['js', 'ts'] as const;
const usage = `usage: zorzajs init <name> [--template ${templates.join('|')}] [--lang js|ts] [--yes]

Create a new folder in the current directory. Use --yes to skip prompts.
Defaults without a terminal or with --yes are 3d and js.`;

function choice<T extends string>(label: string, value: string, options: readonly T[]): T {
  const match = options.find(id => id === value);
  if (!match) throw new Error(`invalid ${label} '${value}', choose ${options.join(', ')}`);
  return match;
}

async function select(template?: string, lang?: string, yes = false) {
  const interactive = !yes && process.stdin.isTTY && process.stdout.isTTY;
  const rl = interactive && (!template || !lang) ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const cancel = new AbortController();
  rl?.on('SIGINT', () => rl.close());
  rl?.on('close', () => cancel.abort());
  async function ask<T extends string>(label: string, options: readonly T[], flag?: string): Promise<T> {
    if (flag !== undefined) return choice(label, flag, options);
    if (!rl) return options[0];
    const menu = options.map((id, i) => `${i + 1}) ${id}`).join('   ');
    for (;;) {
      const answer = (await rl.question(`${label}   ${menu}  [${options[0]}] `, { signal: cancel.signal })).trim();
      if (!answer) return options[0];
      const match = options.find((id, i) => id === answer || String(i + 1) === answer);
      if (match) return match;
      console.log('Enter a number or a name.');
    }
  }
  try {
    return { template: await ask('Template', templates, template), lang: await ask('Language', languages, lang) };
  } finally {
    rl?.close();
  }
}

export async function runInitCli(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        template: { type: 'string' }, lang: { type: 'string' },
        yes: { type: 'boolean', short: 'y' }, help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) { console.log(usage); return 0; }
    if (positionals.length !== 1) throw new Error('provide one project name');
    const name = positionals[0];
    // Use a single folder name, safe in the HTML title and the printed cd command too.
    if (!/^[a-z0-9][a-z0-9._-]{0,213}$/i.test(name) || name.endsWith('.')
      || /^(?:(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|node_modules$|favicon\.ico$|zorzajs$)/i.test(name)) {
      throw new Error('choose a folder name such as my-game, without a path');
    }
    const { template, lang } = await select(values.template, values.lang, values.yes);
    // Self-reference works from both tools/ in a checkout and dist/dev/tools/ on npm.
    const { version } = createRequire(import.meta.url)('zorzajs/package.json');
    const files = starterFiles(name, template, lang, version);
    // mkdir must win exclusively, including against a dangling symlink or another concurrent init.
    mkdirSync(name);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(name, file), text, { flag: 'wx' });
    console.log(`Created ${name} (${template}, ${lang}).\n\n  cd ${name}\n  npm install\n  npm run dev`);
    return 0;
  } catch (error) {
    if ((error as Error).name === 'AbortError') return 130;
    const e = error as NodeJS.ErrnoException;
    console.error(`zorzajs init: ${e.code === 'EEXIST' ? `'${e.path}' already exists` : e.message}\n${usage}`);
    return 2;
  }
}
