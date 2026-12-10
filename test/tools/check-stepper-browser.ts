// Run the same fixed-rate and physics2d traces as Node in Chrome and a module worker.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from '../../tools/build.ts';
import { connectToChrome } from '../../tools/cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../../tools/chrome.ts';
import { startServer, type ServeHandle } from '../../tools/serve.ts';
import { runStepperTraces } from '../support/stepper-traces.ts';

const dir = await mkdtemp(join(tmpdir(), 'zorza-stepper-'));
const outDir = join(dir, 'site');
let server: ServeHandle | undefined;
let proc: ReturnType<typeof spawn> | undefined;
try {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, outDir, dirs: ['src/core', 'src/physics2d', 'examples/physics2d', 'test/support'] });
  await writeFile(join(outDir, 'stepper.html'), '<!doctype html><title>Fixed-rate stepper traces</title>');
  await writeFile(join(outDir, 'stepper-worker.js'), `
    import { runStepperTraces } from './test/support/stepper-traces.js';
    postMessage(runStepperTraces());
  `);
  server = await startServer({ root: outDir, mode: 'plain', port: 0 });
  const profile = join(dir, 'chrome');
  proc = spawn(CHROME, [
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-networking',
    ...(CHROME_HEADLESS ? ['--headless=new'] : []), ...CHROME_FLAGS, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.once('exit', () => proc?.stderr?.destroy());

  const { cdp } = await connectToChrome(proc, profile);
  const { product } = await cdp.send('Browser.getVersion');
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const loaded = new Promise<void>(resolve => {
    const off = cdp.on(event => {
      if (event.sessionId === sessionId && event.method === 'Page.loadEventFired') {
        off();
        resolve();
      }
    });
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url: server.pageUrl('stepper.html') }, sessionId);
  await loaded;
  const result = await cdp.send('Runtime.evaluate', {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      const { runStepperTraces } = await import('./test/support/stepper-traces.js');
      const main = runStepperTraces();
      const worker = new Worker('./stepper-worker.js', { type: 'module' });
      const background = await new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(new Error(event.message));
      }).finally(() => worker.terminate());
      return { main, background };
    })()`,
  }, sessionId);
  assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
  const expected = runStepperTraces();
  assert.deepEqual(result.result.value, { main: expected, background: expected });
  console.log(`${product} main and worker traces passed. Physics2D replay: ${JSON.stringify(expected)}`);
} finally {
  if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, 'exit');
    proc.kill();
    await exited;
  }
  await server?.close();
  await rm(dir, { recursive: true, force: true });
}
