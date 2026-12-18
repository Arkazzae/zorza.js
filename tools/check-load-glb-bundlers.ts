// Run after tools/build-package.ts on the bench host. Exercise the installed package in a fresh consumer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { PACKAGE_DIR } from './build-package.ts';
import { type Cdp, connectToChrome, removeProfile, stopChrome } from './cdp.ts';
import { ROLLDOWN_VERSION, VITE_VERSION } from './check-package.ts';
import { CHROME, CHROME_FLAGS } from './chrome.ts';
import { errorSites } from './error-codes.ts';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'load-glb-consumer-'));
try {
  await checkConsumer(dir);
} finally {
  // Includes the npm install, browser profile and both builds, even if setup fails.
  await removeProfile(dir);
}

interface ConsumerResult {
  meshes: number;
  builds: number;
  warnings: string[];
}

function checkLoad(kind: string, { meshes, builds, warnings }: ConsumerResult): void {
  assert.ok(meshes > 0);
  if (kind === 'vite build') assert.equal(builds, 1);
  if (kind === 'esbuild') assert.equal(builds, 0);
  if (builds === 0) {
    assert.equal(warnings.length, 1);
    if (kind === 'vite dev') assert.match(warnings[0], /createPackWorkers/);
    else {
      // The installed production module codes both the warning and its nested reason.
      const file = 'src/pack/load-glb.ts';
      const sites = errorSites(readFileSync(join(root, file), 'utf8'), file).map(({ site }) => site);
      const warning = sites.find(s => s.kind === 'warning' && s.template.includes('createPackWorkers'));
      const reason = sites.find(s => s.kind === 'phrase' && s.template === 'its module did not load');
      assert.ok(warning && reason);
      assert.equal(warnings[0], `${warning.code} ${reason.code}|/room.glb`);
    }
  } else {
    assert.equal(builds, 1);
    assert.deepEqual(warnings, []);
  }
  console.log(kind, { meshes, builds, warnings });
}

async function checkConsumer(dir: string): Promise<void> {
  const npm = (...args: string[]) => execFileSync('npm', args, { cwd: dir, encoding: 'utf8', timeout: 90000 });
  const result = JSON.parse(npm('pack', join(root, PACKAGE_DIR), '--json')) as Record<string, { filename: string }>;
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}');
  npm('install', '--no-audit', '--no-fund', join(dir, Object.values(result)[0].filename), `vite@${VITE_VERSION}`, `rolldown@${ROLLDOWN_VERSION}`);
  const vite = await import(pathToFileURL(join(dir, 'node_modules/vite/dist/node/index.js')).href);
  const esbuild = await import(pathToFileURL(join(root, 'bench/.vendor/node_modules/esbuild/lib/main.js')).href);
  const fixtures = join(dir, 'fixtures');
  execFileSync(process.execPath, [join(root, 'bench/gen/pack-in-browser-check.ts'), fixtures]);
  const model = readFileSync(join(fixtures, 'room.glb'));
  const html = '<!doctype html><script type="module" src="/main.js"></script>';
  mkdirSync(join(dir, 'public'));
  writeFileSync(join(dir, 'public/room.glb'), model);
  writeFileSync(join(dir, 'index.html'), html);
  writeFileSync(join(dir, 'main.js'), `
import { loadGlb } from 'zorzajs/pack';
const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));
let builds = 0;
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function(...args) {
  if (args[0]?.type === 'build') builds++;
  return post.apply(this, args);
};
window.done = loadGlb('/room.glb').then(async model => {
  const content = await model.pack.content();
  return { meshes: content.meshes.length, builds, warnings };
});
  `);
  const config = { root: dir, logLevel: 'error', server: { host: '127.0.0.1', port: 0 }, preview: { host: '127.0.0.1', port: 0 } };
  await vite.build(config);
  const out = join(dir, 'plain');
  await esbuild.build({ entryPoints: [join(dir, 'main.js')], bundle: true, format: 'esm', outdir: out, splitting: true, minify: true });
  writeFileSync(join(out, 'index.html'), html);
  writeFileSync(join(out, 'room.glb'), model);

  const profile = join(dir, 'profile');
  // The Xvfb launcher writes its authorization cookie here before Chrome starts.
  mkdirSync(profile);
  const proc = spawn(CHROME, ['--headless=new', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...CHROME_FLAGS, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Cdp | undefined;
  try {
    cdp = (await connectToChrome(proc, profile)).cdp;
    for (const kind of ['vite build', 'vite dev', 'esbuild']) {
      const server = kind === 'vite dev' ? await vite.createServer(config)
        : await vite.preview({ ...config, build: { outDir: kind === 'esbuild' ? out : 'dist' } });
      try {
        if (kind === 'vite dev') await server.listen();
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.navigate', { url: server.resolvedUrls.local[0] }, sessionId);
        const deadline = Date.now() + 55000;
        for (;;) {
          await sleep(100);
          const reply: { exceptionDetails?: unknown; result?: { value?: ConsumerResult } } = await cdp.send('Runtime.evaluate', {
            expression: 'window.done', awaitPromise: true, returnByValue: true,
          }, sessionId, 50000);
          if (reply.exceptionDetails) throw new Error(JSON.stringify(reply.exceptionDetails).slice(0, 900));
          const value: ConsumerResult | undefined = reply.result?.value;
          if (!value) {
            if (Date.now() > deadline) throw new Error(`${kind} did not load`);
            continue;
          }
          checkLoad(kind, value);
          break;
        }
        await cdp.send('Target.closeTarget', { targetId });
      } finally {
        await server.close();
      }
    }
  } finally {
    await stopChrome(proc, profile, cdp);
  }
}
