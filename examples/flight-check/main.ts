// See README.md for the two full-size profiles and the limits of the display-space prototype.
import { checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { backend, params, progress } from './shared.ts';

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  if (params.has('quality')) await (await import('./quality.ts')).quality();
  else await (await import('./history.ts')).history(params.get('width') === '3840' ? 3840 : 1920, params.has('native'));
  finishChecks();
  progress(checks.filter(c => c.pass).length + ' of ' + checks.length + ' checks passed on ' + backend);
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
