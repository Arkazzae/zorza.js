import { runAudioCommand, type AudioCommand } from './command.ts';
import { envelopeCommand } from './envelope.ts';
import { loudnessCommand } from './loudness.ts';
import { manifestCommand } from './manifest.ts';
import { spriteCommand } from './sprite.ts';

const commands = new Map<string, AudioCommand>([
  ['sprite', spriteCommand],
  ['manifest', manifestCommand],
  ['envelope', envelopeCommand],
  ['loudness', loudnessCommand],
]);

const usage = `usage:\n${Array.from(commands, ([name, command]) => `  zorzajs audio ${name} ${command.usage}`).join('\n')}`;

export async function runAudioCli([subcommand, ...args]: string[]): Promise<number> {
  if (subcommand === undefined || subcommand === '--help' || subcommand === '-h') {
    console.log(usage);
    return 0;
  }
  const command = commands.get(subcommand);
  if (command === undefined) {
    console.error(`zorzajs audio: unknown command '${subcommand}'\n${usage}`);
    return 2;
  }
  return runAudioCommand(`zorzajs audio ${subcommand}`, command, args);
}
