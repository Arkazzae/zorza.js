// Instance lifecycle test page (ARCHITECTURE §15 and the anchors of §16):
// handles and removal, attachments to instances and to joints, anchors for
// HTML labels. URL parameters:
//   mode=demo      (default) things appear and disappear continuously, a moving
//                  cart carries a stack, a walking figure holds a lamp on its
//                  hand joint and is replaced now and then, HTML labels follow
//                  some of them; checks the labels against the projection
//   mode=churn     live=50000 churn=2000 churnframes=600: steady churn,
//                  interleaved with no churn and with in-place rewrites;
//                  image=0 skips the comparison with a fresh scene (for a heap
//                  measurement of the churn alone); sun=0 turns its shadows off
//   mode=shadow    a shadow caster removed, hidden or moved away under a cached
//                  spot light, compared with a scene where it never existed
//   mode=anchors   anchors against an independent projection and against the
//                  rendered image (bright markers)
//   mode=teardown  scenes built, drawn and destroyed again and again: memory
//                  counters back to the byte, no new pipeline, the same image;
//                  and a second engine destroyed (teardown.ts)
//   shot=1         deterministic: fixed dt
//   scale=0.7      fixed internal render scale (dynamic resolution off)
//   tier=…, hud=0
// globalThis.__zorza = { ready, error, frame, stats }; stats.checks lists every
// check ({ name, pass, measured }). The page reports ready only once its
// checks are done (stats.checksDone), and a failed check sets __zorza.error,
// so tools/shot.ts with default options either runs the checks or fails. Ready
// comes after about 25 s in demo mode (inside shot's default 60 s timeout),
// a few seconds in shadow and anchors mode, and 1–3 minutes in churn mode:
// run that with --timeout 300.

import { createEngine, type Engine } from '../../src/engine.ts';
import type { Tier } from '../../src/render/quality.ts';
import { checks, fail, harness } from './harness.ts';
import { runChurn } from './churn.ts';
import { runDemo } from './demo.ts';
import { runShadowCheck } from './shadow-check.ts';
import { runAnchorCheck } from './anchor-check.ts';
import { runTeardown } from './teardown.ts';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'demo';

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const shot = params.get('shot') === '1' || mode !== 'demo';
  const engine: Engine = await createEngine(canvas, { tier: (params.get('tier') ?? 'high') as Tier, fixedDt: shot ? 1 / 60 : 0, onError: fail });
  if (params.has('scale')) { engine.post.dynamicResolution = false; engine.post.renderScale = Number(params.get('scale')); }
  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);
  harness.stats = { mode, checks, checksDone: false, engine: engine.stats };
  switch (mode) {
    case 'demo': await runDemo(engine, canvas, params); break;
    case 'churn': await runChurn(engine, canvas, params); break;
    case 'shadow': await runShadowCheck(engine, canvas); break;
    case 'anchors': await runAnchorCheck(engine, canvas); break;
    case 'teardown': await runTeardown(engine, canvas); break;
    default: throw new Error(`unknown mode '${mode}' (demo, churn, shadow, anchors, teardown)`);
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
