import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AudioCommand {
  usage: string;
  run(args: string[]): Promise<void | 2>;
}

export async function runAudioCommand(name: string, command: AudioCommand, args: string[]): Promise<number> {
  const usage = `usage: ${name} ${command.usage}`;
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }
  try {
    const status = await command.run(args);
    if (status === 2) console.error(usage);
    return status ?? 0;
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS_')) {
      console.error(usage);
      return 2;
    }
    return 1;
  }
}

/** Keeps each audio tool runnable directly from a source checkout. */
export async function runAudioScript(script: string, url: string, command: AudioCommand): Promise<void> {
  if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(url)) {
    process.exitCode = await runAudioCommand(`node tools/audio/${script}.ts`, command, process.argv.slice(2));
  }
}
