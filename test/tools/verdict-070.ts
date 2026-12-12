import { runVerdictCli } from '../../tools/bench/verdict-070.ts';

void runVerdictCli().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
