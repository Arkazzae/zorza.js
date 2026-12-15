#!/usr/bin/env node
// npm's zorzajs executable. Each subcommand delegates to the same tool used in a checkout.
import { packUsage, runPackCli } from './pack.ts';

const help = `${packUsage('zorzajs pack', 'zorzajs inspect')}\n  zorzajs audio <sprite|manifest|envelope|loudness> [options]\n  zorzajs init <name> [--template <template>] [--lang js|ts] [--yes]`;
const [command, ...args] = process.argv.slice(2);
const [input] = args;
if (command === undefined || command === '--help' || command === '-h'
  || (command === 'inspect' && args.length === 1 && (input === '--help' || input === '-h'))) {
  console.log(help);
} else if (command === 'init') {
  const { runInitCli } = await import('./init/cli.ts');
  process.exitCode = await runInitCli(args);
} else if (command === 'pack') {
  process.exitCode = await runPackCli(args, help);
} else if (command === 'audio') {
  const { runAudioCli } = await import('./audio/cli.ts');
  process.exitCode = await runAudioCli(args);
} else if (command === 'inspect' && args.length === 1 && input && !input.startsWith('--')) {
  process.exitCode = await runPackCli(['--inspect', input], help);
} else {
  const message = command === 'inspect' ? 'inspect needs one pack file' : `unknown command '${command}'`;
  console.error(`zorzajs: ${message}\n${help}`);
  process.exitCode = 2;
}
