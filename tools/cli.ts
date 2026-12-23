#!/usr/bin/env node
// npm's zorzajs executable. Each subcommand delegates to the same tool used in a checkout.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packUsage, runPackCli } from './pack.ts';

const help = `${packUsage('zorzajs pack', 'zorzajs inspect')}\n  zorzajs analyze <file.glb|file.gltf|file.bin> [--json] [--max-bytes <n>]\n  zorzajs fbx <in.fbx> [--out <out.glb>] [--strict] [--textures <dir>] [--json]\n  zorzajs audio <sprite|manifest|envelope|loudness> [options]\n  zorzajs init <name> [--template <template>] [--lang js|ts] [--yes]\n  zorzajs bench --compare <rev> --scene <id> [options]\n  zorzajs perf --budget <file> [options]\n  zorzajs profile --scene <id> [--out <file>] [options]\n  zorzajs dashboard <file|folder...> [--out <file>]`;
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
} else if (command === 'bench' || command === 'perf' || command === 'profile' || command === 'dashboard') {
  // The benchmark pages and scenes are the repository's and are not published. The specifier is computed so that the
  // package build does not take the runner in (tools/build-package.ts follows literal imports).
  if (!existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bench'))) {
    console.error(`zorzajs: '${command}' needs the repository's benchmark, which the npm package does not carry.\n`
      + 'Clone https://github.com/Arkazzae/zorza.js and run it there: node tools/cli.ts ' + command + ' ...');
    process.exitCode = 2;
  } else {
    const runner = command === 'profile' ? './bench/profile.ts' : command === 'dashboard' ? './dashboard/cli.ts' : './bench/ab-cli.ts';
    const tool = await import(runner);
    process.exitCode = command === 'profile' ? await tool.runProfileCli(args)
      : command === 'dashboard' ? await tool.runDashboardCli(args) : await tool.runBenchCli(command, args);
  }
} else if (command === 'analyze') {
  const { runAnalyzeCli } = await import('./analyze.ts');
  process.exitCode = await runAnalyzeCli(args);
} else if (command === 'fbx') {
  const { runFbxCli } = await import('./fbx.ts');
  process.exitCode = await runFbxCli(args);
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
