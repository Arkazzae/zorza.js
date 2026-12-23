// GPU check of the shaped lights of zorzajs/lights on both backends (?backend=webgl2), by reading pixels back. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/lights-check/index.html --frames 3

import { finishChecks, harness } from '../lifecycle/harness.ts';
import { checkArea } from './area.ts';
import { checkIes } from './ies.ts';
import { checkProjector } from './projector.ts';

async function main(): Promise<void> {
  await checkProjector();
  await checkArea();
  await checkIes();
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
