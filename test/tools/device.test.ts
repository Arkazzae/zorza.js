// Remote targets of tools/shot.ts without a phone: adb is a shim on PATH that logs every call and plays back canned
// output (test/tools/fake-cdp.ts ADB_SHIM), and Chrome is a fake DevTools endpoint.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AndroidDevice, findAdb, listPorts, parseBattery, parseDevices, parseDevtoolsSockets, parseLocked, parseProps, parseThermal,
  removeLeftoverPorts, selectDevice,
} from '../../tools/device/adb.ts';
import {
  browserFacts, compression, connectEndpoint, deviceLabel, floatReadback, offers, parseEndpoint, parseTarget, type BrowserFacts,
} from '../../tools/device/remote.ts';
import { ADB_SHIM, startFakeCdp, type CdpCommand, type Handler, type Peer } from './fake-cdp.ts';

const SHOT = fileURLToPath(new URL('../../tools/shot.ts', import.meta.url));
const temps: string[] = [];
const temp = (prefix: string): string => { const dir = mkdtempSync(join(tmpdir(), prefix)); temps.push(dir); return dir; };
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const SERIAL = 'R5CT1234ABC';

const THERMAL = `IsStatusOverride: false
ThermalEventListeners:
	callbacks: 1
	killed: false
Thermal Status: 1
Cached temperatures:
	Temperature{mValue=38.5, mType=3, mName=skin, mStatus=0}
HAL Ready: true
HAL connection:
	ThermalHAL 2.0 connected: yes
Current temperatures from HAL:
	Temperature{mValue=36.0, mType=2, mName=battery, mStatus=0}
	Temperature{mValue=41.2, mType=0, mName=cpu0, mStatus=1}
	Temperature{mValue=39.9, mType=3, mName=skin, mStatus=1}
Current cooling devices from HAL:
	CoolingDevice{mValue=0, mType=2, mName=battery}
`;

const BATTERY = `Current Battery Service state:
  AC powered: false
  USB powered: true
  Wireless powered: false
  Max charging current: 500000
  status: 2
  health: 2
  present: true
  level: 87
  scale: 100
  voltage: 4231
  temperature: 301
  technology: Li-ion
`;

const GETPROP = `[ro.build.fingerprint]: [google/panther/panther:14/UQ1A.240205.004/11269751:user/release-keys]
[ro.build.version.release]: [14]
[ro.build.version.sdk]: [34]
[ro.product.manufacturer]: [Google]
[ro.product.model]: [Pixel 7]
[ro.soc.manufacturer]: [Google]
[ro.soc.model]: [GS201]
[ro.product.cpu.abi]: [arm64-v8a]
[ro.hardware]: [panther]
`;

const UNIX = `Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 00010000 0001 01 1234 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 1235 @webview_devtools_remote_4321
0000000000000000: 00000003 00000000 00000000 0001 03 1236 /dev/socket/logdw
0000000000000000: 00000002 00000000 00010000 0001 01 1237 @jdwp-control
`;

interface Rule { match: string; after?: string; before?: string; stdout?: string; stderr?: string; code?: number }

/** An adb shim in a directory of its own; `env` puts it first on PATH and hides any SDK. */
function shim(rules: Rule[]): { env: NodeJS.ProcessEnv; calls(): string[]; use(): void } {
  const dir = temp('zorza-adb-');
  writeFileSync(join(dir, 'adb'), ADB_SHIM);
  chmodSync(join(dir, 'adb'), 0o755);
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify({ rules }));
  const log = join(dir, 'calls.log');
  const env = {
    ...process.env, PATH: `${dir}${delimiter}${dirname(process.execPath)}`, HOME: dir, ANDROID_HOME: '', ANDROID_SDK_ROOT: '',
    ADB_SHIM_SCENARIO: join(dir, 'scenario.json'), ADB_SHIM_LOG: log,
  };
  return {
    env,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
    // In-process calls: runAdb runs the shim by its path with this process's environment.
    use: () => { process.env.ADB_SHIM_SCENARIO = env.ADB_SHIM_SCENARIO; process.env.ADB_SHIM_LOG = env.ADB_SHIM_LOG; },
  };
}

const devices = (lines: string): Rule => ({ match: '^devices -l$', stdout: `List of devices attached\n${lines}\n\n` });

/** A ready phone: Chrome running (or started by the run when `chromeRunning` is false), USB debugging authorised. */
function phone(options: { forwardPort?: number; chromeRunning?: boolean; locked?: boolean; stayOn?: string } = {}): Rule[] {
  const s = `^-s ${SERIAL} `;
  return [
    devices(`${SERIAL}         device usb:1-1 product:panther model:Pixel_7 device:panther transport_id:3`),
    { match: `${s}shell settings get global stay_on_while_plugged_in$`, stdout: `${options.stayOn ?? '0'}\n` },
    { match: `${s}shell settings put global stay_on_while_plugged_in \\d+$` },
    { match: `${s}shell input keyevent KEYCODE_WAKEUP$` },
    { match: `${s}shell wm dismiss-keyguard$` },
    { match: `${s}shell dumpsys window policy$`, stdout: `    mKeyguardShowing=${options.locked ? 'true' : 'false'}\n` },
    ...(options.chromeRunning === false ? [
      { match: `${s}shell cat /proc/net/unix$`, before: 'am start', stdout: UNIX.split('\n').filter(l => !l.includes('chrome')).join('\n') },
    ] : []),
    { match: `${s}shell cat /proc/net/unix$`, stdout: UNIX },
    { match: `${s}shell pm path com.android.chrome$`, stdout: 'package:/data/app/com.android.chrome/base.apk\n' },
    { match: `${s}shell am start -n com.android.chrome/com.google.android.apps.chrome.Main$`, stdout: 'Starting: Intent\n' },
    { match: `${s}forward tcp:0 localabstract:chrome_devtools_remote$`, stdout: `${options.forwardPort ?? 41234}\n` },
    { match: `${s}forward --remove tcp:\\d+$` },
    { match: `${s}reverse --no-rebind tcp:(\\d+) tcp:\\1$` },
    { match: `${s}reverse --remove tcp:\\d+$` },
    { match: `${s}shell getprop$`, stdout: GETPROP },
    { match: `${s}shell wm size$`, stdout: 'Physical size: 1080x2400\n' },
    { match: `${s}shell wm density$`, stdout: 'Physical density: 420\n' },
    { match: `${s}shell dumpsys thermalservice$`, stdout: THERMAL },
    { match: `${s}shell dumpsys battery$`, stdout: BATTERY },
  ];
}

test('adb is found on PATH, then in ANDROID_HOME, and its absence names both', () => {
  const onPath = shim([]);
  assert.equal(findAdb(onPath.env), join(onPath.env.PATH!.split(delimiter)[0], 'adb'));
  const sdk = temp('zorza-sdk-');
  mkdirSync(join(sdk, 'platform-tools'));
  writeFileSync(join(sdk, 'platform-tools', 'adb'), '');
  const empty = temp('zorza-empty-');
  assert.equal(findAdb({ PATH: empty, HOME: empty, ANDROID_HOME: sdk }), join(sdk, 'platform-tools', 'adb'));
  assert.throws(() => findAdb({ PATH: empty, HOME: empty, ANDROID_HOME: join(empty, 'sdk') }, 'linux'),
    (e: Error) => /adb not found on PATH/.test(e.message) && e.message.includes(join(empty, 'sdk', 'platform-tools', 'adb'))
      && e.message.includes(join(empty, 'Android', 'Sdk')) && /ANDROID_HOME/.test(e.message));
});

test('device lists, sockets, properties, thermal and battery state parse as dumpsys and adb print them', () => {
  assert.deepEqual(parseDevices(`List of devices attached
* daemon started successfully
R5CT1234ABC            device usb:1-1 product:panther model:Pixel_7 device:panther transport_id:3
emulator-5554          offline transport_id:1
0123456789             unauthorized usb:1-2 transport_id:4
????????????           no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]
`).map(d => [d.serial, d.state, d.model ?? null]), [
    ['R5CT1234ABC', 'device', 'Pixel_7'], ['emulator-5554', 'offline', null], ['0123456789', 'unauthorized', null], ['????????????', 'no permissions', null],
  ]);
  assert.deepEqual(parseDevtoolsSockets(UNIX), ['chrome_devtools_remote', 'webview_devtools_remote_4321']);
  assert.equal(parseProps(GETPROP)['ro.product.model'], 'Pixel 7');
  const thermal = parseThermal(THERMAL);
  assert.equal(thermal.status, 1);
  assert.equal(thermal.statusName, 'light');
  // The HAL's current values win over the cached ones.
  assert.deepEqual(thermal.temperatures, [
    { name: 'battery', type: 'battery', celsius: 36, status: 0 }, { name: 'cpu0', type: 'cpu', celsius: 41.2, status: 1 },
    { name: 'skin', type: 'skin', celsius: 39.9, status: 1 },
  ]);
  assert.deepEqual(parseThermal('Thermal Status: 0\nCached temperatures:\n\tTemperature{mValue=30.0, mType=3, mName=skin, mStatus=0}\n').temperatures,
    [{ name: 'skin', type: 'skin', celsius: 30, status: 0 }]);
  // No thermal service: unknown, never "cool".
  assert.deepEqual(parseThermal(''), { status: null, statusName: null, temperatures: [] });
  assert.deepEqual(parseBattery(BATTERY), { percent: 87, status: 'charging', plugged: ['usb'], celsius: 30.1 });
  assert.deepEqual(parseBattery(''), { percent: null, status: null, plugged: [], celsius: null });
  assert.equal(parseLocked('    mKeyguardShowing=false\n    mDreamingLockscreen=true'), true);
  assert.equal(parseLocked('mShowingLockscreen=false'), false);
  assert.equal(parseLocked('nothing about the keyguard'), null);
});

test('a device is chosen by serial, and an absent, offline, unauthorised or ambiguous one is refused by name', async () => {
  const several = shim([devices(`${SERIAL}  device usb:1-1 model:Pixel_7\nZY22ABC  device usb:1-2 model:moto_g`)]);
  several.use();
  const adb = findAdb(several.env);
  assert.equal((await selectDevice(adb, 'ZY22ABC')).model, 'moto_g');
  await assert.rejects(selectDevice(adb), /Several Android devices are attached \(R5CT1234ABC \(device\), ZY22ABC \(device\)\): choose one with --device android:<serial>/);
  await assert.rejects(selectDevice(adb, 'NOPE'), /Android device NOPE is not attached \(adb devices lists: R5CT1234ABC \(device\), ZY22ABC \(device\)\)/);
  const cases: [string, RegExp][] = [
    ['', /No Android device is attached: connect the phone by USB with USB debugging on/],
    [`${SERIAL}  offline transport_id:1`, /Android device R5CT1234ABC is offline: unplug the cable/],
    [`${SERIAL}  unauthorized usb:1-1 transport_id:1`, /has not authorised this computer: unlock the phone, accept the "Allow USB debugging\?" prompt/],
    [`${SERIAL}  no permissions (user in plugdev group; are your udev rules wrong?)`, /adb may not open Android device R5CT1234ABC: \(user in plugdev group/],
    [`${SERIAL}  recovery transport_id:1`, /is in state "recovery", not ready for debugging/],
  ];
  for (const [listing, message] of cases) {
    const s = shim([devices(listing)]);
    s.use();
    await assert.rejects(selectDevice(findAdb(s.env)), message);
  }
  // A serial reaches every later command.
  const one = shim(phone());
  one.use();
  const device = await AndroidDevice.open({ serial: SERIAL, env: one.env });
  await device.forwardDevtools();
  await device.close();
  assert.ok(one.calls().slice(1).every(call => call.startsWith(`-s ${SERIAL} `)), one.calls().join('\n'));
});

test('a session forwards DevTools, reverses the server port, keeps the screen on, and undoes exactly that', async () => {
  const s = shim(phone({ forwardPort: 45678, stayOn: '1' }));
  s.use();
  const device = await AndroidDevice.open({ env: s.env });
  await device.keepAwake();
  await device.ensureChrome();
  assert.equal(await device.forwardDevtools(), 45678);
  await device.reverse(4180);
  const facts = await device.facts();
  assert.deepEqual({ model: facts.model, android: facts.android, sdk: facts.sdk, soc: facts.soc, emulator: facts.emulator, screen: facts.screen, locked: facts.locked, chromeStarted: facts.chromeStarted },
    { model: 'Pixel 7', android: '14', sdk: 34, soc: 'Google GS201', emulator: false, screen: { physical: '1080x2400', density: 420 }, locked: false, chromeStarted: false });
  const snapshot = await device.snapshot();
  assert.equal(snapshot.thermal.statusName, 'light');
  assert.equal(snapshot.raw.battery, BATTERY);
  const setUp = s.calls().length;
  assert.deepEqual(await device.close(), []);
  assert.deepEqual(s.calls().slice(setUp), [
    `-s ${SERIAL} reverse --remove tcp:4180`,
    `-s ${SERIAL} forward --remove tcp:45678`,
    `-s ${SERIAL} shell settings put global stay_on_while_plugged_in 1`,
  ]);
  assert.ok(s.calls().includes(`-s ${SERIAL} shell settings put global stay_on_while_plugged_in 3`));
  // Nothing global: no --remove-all, no kill-server.
  assert.ok(!s.calls().some(c => /remove-all|kill-server/.test(c)));
  assert.deepEqual(await device.close(), [], 'a second close does nothing');
  assert.equal(s.calls().length, setUp + 3);
});

test('Chrome is started when it offers no DevTools socket, and refused when it cannot be', async () => {
  const start = shim(phone({ chromeRunning: false }));
  start.use();
  const device = await AndroidDevice.open({ env: start.env });
  await device.ensureChrome();
  assert.ok(start.calls().includes(`-s ${SERIAL} shell am start -n com.android.chrome/com.google.android.apps.chrome.Main`));
  assert.equal((await device.facts()).chromeStarted, true);

  const never = shim([{ match: 'cat /proc/net/unix', stdout: '' }, ...phone()]);
  never.use();
  await assert.rejects((await AndroidDevice.open({ env: never.env })).ensureChrome(1200),
    /Chrome on Android device R5CT1234ABC opened no DevTools socket \(chrome_devtools_remote\) within 1\.2 s of starting/);

  const missing = shim([{ match: 'cat /proc/net/unix', stdout: '' }, { match: 'pm path', code: 1 }, ...phone()]);
  missing.use();
  await assert.rejects((await AndroidDevice.open({ env: missing.env })).ensureChrome(),
    /Chrome is not running on Android device R5CT1234ABC and com\.android\.chrome is not installed/);

  const locked = shim(phone({ locked: true }));
  locked.use();
  const lockedDevice = await AndroidDevice.open({ env: locked.env });
  await assert.rejects(lockedDevice.keepAwake(), /Android device R5CT1234ABC is locked: unlock the phone/);
  // The screen setting it changed before finding the lock is put back.
  await lockedDevice.close();
  assert.equal(locked.calls().at(-1), `-s ${SERIAL} shell settings put global stay_on_while_plugged_in 0`);
});

test('forwards and reverses a killed run left behind are removed, and nothing that was there before', async () => {
  const s = shim([
    { match: '^forward --list$', after: 'reverse tcp:5555', stdout: `${SERIAL} tcp:9222 localabstract:chrome_devtools_remote\n${SERIAL} tcp:41000 localabstract:chrome_devtools_remote\nOTHER tcp:41001 localabstract:chrome_devtools_remote\n` },
    { match: '^forward --list$', stdout: `${SERIAL} tcp:9222 localabstract:chrome_devtools_remote\n` },
    { match: `^-s ${SERIAL} reverse --list$`, after: 'reverse tcp:5555', stdout: 'host-19 tcp:8081 tcp:8081\nhost-19 tcp:5555 tcp:5555\nhost-19 tcp:7000 tcp:7001\n' },
    { match: `^-s ${SERIAL} reverse --list$`, stdout: 'host-19 tcp:8081 tcp:8081\n' },
    { match: 'reverse tcp:5555 tcp:5555' },
    { match: '--remove' },
  ]);
  s.use();
  const adb = findAdb(s.env);
  const before = await listPorts(adb, SERIAL);
  assert.deepEqual(before, { forwards: [`${SERIAL} tcp:9222 localabstract:chrome_devtools_remote`], reverses: ['host-19 tcp:8081 tcp:8081'] });
  const { execFileSync } = await import('node:child_process');
  execFileSync(adb, ['-s', SERIAL, 'reverse', 'tcp:5555', 'tcp:5555'], { env: process.env });
  assert.deepEqual(await removeLeftoverPorts(adb, SERIAL, before), ['forward tcp:41000', 'reverse tcp:5555']);
  assert.deepEqual(s.calls().filter(c => c.includes('--remove')), [`-s ${SERIAL} forward --remove tcp:41000`, `-s ${SERIAL} reverse --remove tcp:5555`]);
});

const FACTS: BrowserFacts = {
  secureContext: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  uaData: { model: 'Pixel 7', platform: 'Android', platformVersion: '14.0.0', mobile: true },
  hardwareConcurrency: 8, deviceMemory: 8,
  display: { devicePixelRatio: 2.625, viewport: { width: 412, height: 915 }, screen: { width: 412, height: 915, orientation: 'portrait-primary' } },
  webgpu: {
    available: true, vendor: 'arm', architecture: 'valhall', device: '', description: 'Mali-G710', fallback: false,
    features: ['texture-compression-astc', 'texture-compression-etc2', 'timestamp-query'], limits: { maxTextureDimension2D: 8192 },
  },
  webgl2: {
    available: true, vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'ARM', unmaskedRenderer: 'Mali-G710',
    extensions: ['EXT_color_buffer_half_float', 'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1'],
    limits: { maxTextureSize: 8192 },
    floatReadback: { colorBufferFloat: false, colorBufferHalfFloat: true, rgba32f: null, rgba16f: null },
  },
};

test('facts name the compressed families each backend offers and whether WebGL 2 reads float colour back', () => {
  assert.deepEqual(compression(FACTS), {
    webgpu: { bc: false, astc: true, etc2: true },
    webgl2: { bc: false, astc: true, etc2: true, s3tc: false, etc1: true, pvrtc: false },
  });
  assert.equal(offers(FACTS, 'webgl2', 'bc'), false);
  assert.equal(offers({ ...FACTS, webgpu: { available: false, reason: 'not a secure context' } }, 'webgpu', 'astc'), null);
  assert.deepEqual(floatReadback(FACTS), { offered: false, works: false, detail: 'EXT_color_buffer_float is missing (EXT_color_buffer_half_float is offered)' });
  const exact = { complete: true, glError: 0, values: [0.25, 1.5, -2, 0.125], ok: true };
  const float = { ...FACTS, webgl2: { ...FACTS.webgl2!, floatReadback: { colorBufferFloat: true, colorBufferHalfFloat: true, rgba32f: exact, rgba16f: exact } } };
  assert.deepEqual(floatReadback(float), { offered: true, works: true, detail: 'EXT_color_buffer_float is offered; RGBA32F and RGBA16F targets read back exactly' });
  const incomplete = { ...float, webgl2: { ...float.webgl2, floatReadback: { ...float.webgl2.floatReadback, rgba32f: { complete: false, glError: 0, values: null, ok: false } } } };
  assert.equal(floatReadback(incomplete).works, false);
  assert.match(floatReadback(incomplete).detail, /did not read back: RGBA32F \{"complete":false/);
  const android = { serial: SERIAL, manufacturer: 'Google', model: 'Pixel 7', android: '14', sdk: 34, build: '', soc: 'Google GS201', abi: '', emulator: false, screen: { physical: null, density: null }, chromeStarted: false, locked: false };
  assert.equal(deviceLabel(android, FACTS, 'Chrome/131.0.6778.39'), 'Google Pixel 7 (Android 14, Google GS201; Chrome/131.0.6778.39)');
  assert.match(deviceLabel({ ...android, emulator: true }, FACTS, 'Chrome/131'), /emulator: its GPU results are not evidence$/);
  assert.equal(deviceLabel(null, FACTS, 'Chrome/131'), 'Pixel 7 14.0.0 as the browser reports it (Chrome/131)');
});

test('targets and endpoints parse as the tools take them', () => {
  assert.deepEqual(parseTarget(undefined, undefined), { kind: 'local' });
  assert.deepEqual(parseTarget('android', undefined), { kind: 'android' });
  assert.deepEqual(parseTarget(`android:${SERIAL}`, undefined), { kind: 'android', serial: SERIAL });
  assert.deepEqual(parseTarget(undefined, '9222'), { kind: 'cdp', endpoint: '9222' });
  assert.throws(() => parseTarget('android', '9222'), /either --device or --cdp, not both/);
  assert.throws(() => parseTarget('ios', undefined), /iOS is not covered yet/);
  assert.throws(() => parseTarget('pixel', undefined), /expected android or android:<serial>/);
  assert.deepEqual(parseEndpoint('9222'), { http: 'http://127.0.0.1:9222', ws: null });
  assert.deepEqual(parseEndpoint('localhost:9333'), { http: 'http://localhost:9333', ws: null });
  assert.deepEqual(parseEndpoint('http://10.0.0.5:9222/'), { http: 'http://10.0.0.5:9222', ws: null });
  assert.deepEqual(parseEndpoint('ws://127.0.0.1:9222/devtools/browser/x'), { http: 'http://127.0.0.1:9222', ws: 'ws://127.0.0.1:9222/devtools/browser/x' });
  assert.throws(() => parseEndpoint('localhost'), /expected a DevTools address such as 127\.0\.0\.1:9222/);
});

interface PageErrors { error?: string; gpuErrors?: string[]; statErrors?: number | string[] }

/** Answers what tools/shot.ts asks a browser in plain mode, as a page that renders frames would. */
function pageBrowser(page: { state?: 'ready' | 'error' | 'never'; atMeasurement?: PageErrors; atCapture?: PageErrors } = {}): Handler & { closed: string[]; navigated: string[] } {
  let targets = 0, frame = 0;
  let captured = false;
  const closed: string[] = [], navigated: string[] = [];
  const handler = ((command: CdpCommand, peer: Peer) => {
    const p = command.params;
    switch (command.method) {
      case 'Browser.getVersion': return { product: 'Chrome/131.0.6778.39', userAgent: FACTS.userAgent };
      case 'Target.createTarget': return { targetId: `T${++targets}` };
      case 'Target.attachToTarget': return { sessionId: `S-${p.targetId}` };
      case 'Target.closeTarget': closed.push(p.targetId); return { success: true };
      case 'Page.navigate':
        navigated.push(p.url);
        setTimeout(() => peer.emit('Page.loadEventFired', { timestamp: 1 }, command.sessionId), 5);
        return { frameId: 'F' };
      case 'Runtime.getHeapUsage': return { usedSize: 1000, totalSize: 2000, backingStorageSize: 0 };
      case 'Page.captureScreenshot':
        captured = true;
        return { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' };
      case 'Runtime.evaluate': {
        const e = String(p.expression);
        const value = (v: unknown): Record<string, unknown> => ({ result: { type: typeof v, value: v } });
        if (e.includes('const facts = {')) return value(FACTS);
        if (e.includes('globalThis.__zorza; return s ?')) {
          if (page.state === 'never') return value(null);
          if (page.state === 'error') return value({ ready: false, error: 'boom', frame: 0 });
          return value({ ready: true, error: null, frame: ++frame });
        }
        if (e === 'devicePixelRatio') return value(2.625);
        if (e.includes('width: innerWidth, height: innerHeight')) return value({ width: 412, height: 915 });
        if (e.includes('globalThis.__zorzaShot = {') || e.includes('__zorzaShot.started = true') || e === 'globalThis.__zorzaShot.done') return value(true);
        if (e.includes('Array.from(globalThis.__zorzaShot.stamps)')) return value([0, 16.7, 33.4]);
        const errors = captured ? page.atCapture : page.atMeasurement;
        if (e.includes('JSON.stringify({ stats:')) return value(JSON.stringify({
          stats: { drawCalls: 3, gpuErrors: errors?.statErrors }, gpuErrors: errors?.gpuErrors ?? null,
          error: errors?.error, frame: frame + 2, backend: { selected: 'webgpu' },
        }));
        if (e.includes('statErrors:')) return value(errors ?? {});
        if (e.includes("querySelectorAll('canvas')")) return value({ x: 0, y: 0, width: 1, height: 1 });
        return { result: { type: 'undefined' } };
      }
      default: return {};
    }
  }) as Handler & { closed: string[]; navigated: string[] };
  handler.closed = closed;
  handler.navigated = navigated;
  return handler;
}

/** A page root for --root and a place for the screenshot. */
function pageRoot(): { root: string; out: string } {
  const root = temp('zorza-root-');
  writeFileSync(join(root, 'page.html'), '<!doctype html><canvas></canvas>');
  return { root, out: join(root, 'shot.png') };
}

interface Run { code: number | null; signal: NodeJS.Signals | null; json: Record<string, any> | null; stderr: string }

function shot(args: string[], env: NodeJS.ProcessEnv, onStart?: (child: ReturnType<typeof spawn>) => void): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SHOT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    // This watchdog covers the fake adb process launches too. The timeout under test belongs to shot itself.
    const kill = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(kill);
      let json: Record<string, any> | null = null;
      try { json = JSON.parse(stdout); } catch { /* no report */ }
      resolve({ code, signal, json, stderr });
    });
    onStart?.(child);
  });
}

/** What a run must leave on the phone: its forward and reverse removed, and the screen setting put back. */
function assertUndone(calls: string[], forwardPort: number): void {
  const reverse = calls.find(c => /reverse --no-rebind tcp:(\d+) tcp:\1$/.test(c));
  assert.ok(reverse, calls.join('\n'));
  const port = /tcp:(\d+)$/.exec(reverse)![1];
  for (const expected of [`-s ${SERIAL} forward tcp:0 localabstract:chrome_devtools_remote`, `-s ${SERIAL} reverse --remove tcp:${port}`,
    `-s ${SERIAL} forward --remove tcp:${forwardPort}`, `-s ${SERIAL} shell settings put global stay_on_while_plugged_in 0`]) {
    assert.ok(calls.includes(expected), `${expected} in\n${calls.join('\n')}`);
  }
  assert.ok(calls.indexOf(`-s ${SERIAL} reverse --remove tcp:${port}`) > calls.indexOf(reverse));
}

test('shot.ts --device android runs the page in the phone\'s Chrome, reports the device and undoes its set-up', async () => {
  const browser = pageBrowser();
  const cdp = await startFakeCdp(browser);
  try {
    const s = shim(phone({ forwardPort: cdp.port }));
    const { root, out } = pageRoot();
    const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--frames', '2', '--timeout', '10', '--out', out, '--device', 'android'], s.env);
    assert.equal(run.code, 0, `${run.stderr}\n${JSON.stringify(run.json?.error)}`);
    const r = run.json!;
    assert.equal(r.ok, true);
    assert.deepEqual(r.target, { kind: 'android', serial: SERIAL });
    assert.deepEqual(r.chrome, { version: 'Chrome/131.0.6778.39', flags: null, endpoint: `http://127.0.0.1:${cdp.port}` });
    // The phone's own viewport, as the page measured it.
    assert.deepEqual([r.size, r.dpr, r.viewport], [{ width: 412, height: 915 }, 2.625, 'device']);
    assert.equal(r.device.source, 'android');
    assert.equal(r.device.label, 'Google Pixel 7 (Android 14, Google GS201; Chrome/131.0.6778.39)');
    assert.deepEqual(r.device.compression.webgpu, { bc: false, astc: true, etc2: true });
    assert.equal(r.device.floatReadback.offered, false);
    assert.equal(r.device.thermal.before.thermal.statusName, 'light');
    assert.equal(r.device.thermal.after.battery.percent, 87);
    assert.ok(existsSync(out));
    // The facts came from a page of the run's own origin, served by the run's server.
    assert.match(browser.navigated[0], /^http:\/\/localhost:\d+\/_serve\/stats$/);
    assert.match(browser.navigated[1], /^http:\/\/localhost:\d+\/page\.html$/);
    assert.ok(!cdp.received.some(c => c.method === 'Browser.close'), 'the phone\'s browser stays open');
    assert.ok(!cdp.received.some(c => c.method === 'Emulation.setDeviceMetricsOverride'));
    assert.ok(cdp.received.some(c => c.method === 'Page.bringToFront'));
    assert.deepEqual(browser.closed, ['T1', 'T2']);
    assertUndone(s.calls(), cdp.port);
  } finally { await cdp.close(); }
});

test('a page error, a timeout and SIGTERM each leave the phone as it was', async () => {
  for (const state of ['error', 'never'] as const) {
    const browser = pageBrowser({ state });
    const cdp = await startFakeCdp(browser);
    try {
      const s = shim(phone({ forwardPort: cdp.port }));
      const { root, out } = pageRoot();
      const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--timeout', '1', '--out', out, '--device', `android:${SERIAL}`], s.env);
      assert.equal(run.code, 1, `exit signal ${run.signal}; ${run.stderr}`);
      assert.match(run.json!.error, state === 'error' ? /page reported __zorza\.error: boom/ : /timed out after 1 s waiting for __zorza\.ready/);
      assert.equal(run.json!.device.thermal.after.thermal.status, 1);
      assert.deepEqual(browser.closed, ['T1', 'T2']);
      assertUndone(s.calls(), cdp.port);
    } finally { await cdp.close(); }
  }
  const browser = pageBrowser({ state: 'never' });
  const cdp = await startFakeCdp(browser);
  try {
    const s = shim(phone({ forwardPort: cdp.port }));
    const { root, out } = pageRoot();
    const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--timeout', '60', '--out', out, '--device', 'android'], s.env, child => {
      const poll = setInterval(() => { if (browser.navigated.length >= 2) { clearInterval(poll); child.kill('SIGTERM'); } }, 20);
      child.once('exit', () => clearInterval(poll));
    });
    assert.equal(run.code, 130, `exit signal ${run.signal}; ${run.stderr}`);
    assert.deepEqual(browser.closed, ['T1', 'T2']);
    assertUndone(s.calls(), cdp.port);
  } finally { await cdp.close(); }
});

for (const [mode, method] of [['plain', 'Page.navigate'], ['plain', 'Runtime.evaluate'], ['origin', 'Page.getFrameTree']] as const) {
  test(`shot.ts times out and releases its tabs when ${method} never answers during startup`, async () => {
    const browser = pageBrowser();
    const cdp = await startFakeCdp((command, peer) => {
      // Leave both the readiness check and any final diagnostic read unanswered.
      if (command.sessionId === 'S-T2' && command.method === method) return new Promise<never>(() => {});
      return browser(command, peer);
    });
    try {
      const { root, out } = pageRoot();
      const run = await shot(['--page', 'page.html', '--root', root, '--mode', mode, '--timeout', '1', '--out', out,
        '--cdp', `127.0.0.1:${cdp.port}`], process.env, child => {
        const guard = setTimeout(() => child.kill('SIGKILL'), 10_000);
        child.once('close', () => clearTimeout(guard));
      });
      assert.equal(run.code, 1, `exit signal ${run.signal} ${run.stderr}`);
      assert.match(run.json?.error, method === 'Page.navigate' ? /Page\.navigate: no DevTools reply/ : /timed out after 1 s waiting for __zorza\.ready/);
      assert.ok(cdp.received.some(c => c.sessionId === 'S-T2' && c.method === method));
      assert.ok(!cdp.received.some(c => c.method === 'Browser.close' || c.method === 'Page.captureScreenshot'));
      assert.deepEqual(browser.closed, ['T1', 'T2']);
      if (cdp.connections.open) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(cdp.connections.open, 0);
      assert.equal(existsSync(out), false);
    } finally { await cdp.close(); }
  });
}

// A page or a browser that stops answering after the page was ready, where no readiness timer runs any more.
for (const [what, hangs, args, message] of [
  ['the screenshot never comes', (c: CdpCommand) => c.method === 'Page.captureScreenshot',
    ['--timeout', '1'], /Page\.captureScreenshot: no DevTools reply within 5000 ms, while taking the screenshot$/],
  ['the page stops answering in the frame run', (c: CdpCommand) => String(c.params.expression).includes('__zorzaShot.done'),
    ['--timeout', '1'], /Runtime\.evaluate: no DevTools reply within 5000 ms, while running the frames$/],
  ['the browser does not open a tab', (c: CdpCommand) => c.method === 'Target.createTarget' && c.sessionId === undefined,
    ['--timeout', '30', '--limit', '3'], /^the run did not end within 3 s \(--limit\), while opening the tab; no reply yet to Target\.createTarget$/],
] as const) {
  test(`shot.ts ends within its limit when ${what}`, async () => {
    const browser = pageBrowser();
    let tabs = 0;
    const cdp = await startFakeCdp((command, peer) => {
      // The first tab is the one that reads the device's facts.
      const first = command.method === 'Target.createTarget' && ++tabs === 1;
      return !first && hangs(command) ? new Promise<never>(() => {}) : browser(command, peer);
    });
    try {
      const { root, out } = pageRoot();
      const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--frames', '2', ...args, '--out', out,
        '--cdp', `127.0.0.1:${cdp.port}`], process.env, child => {
        const guard = setTimeout(() => child.kill('SIGKILL'), 20_000);
        child.once('close', () => clearTimeout(guard));
      });
      assert.equal(run.code, 1, `exit signal ${run.signal} ${run.stderr}`);
      assert.match(run.json?.error, message);
      assert.equal(run.json?.ok, false);
    } finally { await cdp.close(); }
  });
}

test('shot.ts rejects invalid readiness timers before connecting to the browser', async () => {
  const { root, out } = pageRoot();
  for (const timeout of ['NaN', '0', '2147484']) {
    const run = await shot(['--page', 'page.html', '--root', root, '--timeout', timeout, '--out', out, '--cdp', '127.0.0.1:9'], process.env);
    assert.equal(run.code, 1);
    assert.match(run.json?.error, /--timeout must be positive/);
  }
});

test('an offline or unauthorised phone fails the run before anything is set up on it', async () => {
  for (const [state, message] of [['offline', /is offline/], ['unauthorized', /has not authorised this computer/]] as const) {
    const s = shim([devices(`${SERIAL}  ${state} transport_id:1`)]);
    const { root, out } = pageRoot();
    const run = await shot(['--page', 'page.html', '--root', root, '--out', out, '--device', 'android'], s.env);
    assert.equal(run.code, 1);
    assert.match(run.json!.error, message);
    assert.deepEqual(s.calls(), ['devices -l']);
  }
  // Nothing on PATH, not even node's own directory, which may hold a system adb; `shim` already hides any SDK.
  const env = { ...shim([]).env, PATH: temp('zorza-no-adb-') };
  const { root, out } = pageRoot();
  const run = await shot(['--page', 'page.html', '--root', root, '--out', out, '--device', 'android'], env);
  assert.equal(run.code, 1);
  assert.match(run.json!.error, /adb not found on PATH/);
});

test('shot.ts keeps GPU diagnostics when a page error ends the run before measurement', async () => {
  const cdp = await startFakeCdp(pageBrowser({ state: 'error', atMeasurement: { gpuErrors: ['bad pipeline'] } }));
  try {
    const { root, out } = pageRoot();
    const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--frames', '2', '--out', out,
      '--cdp', `127.0.0.1:${cdp.port}`], process.env);
    assert.equal(run.code, 1);
    assert.match(run.json?.error, /boom/);
    assert.deepEqual(run.json?.gpuErrors, { count: 1, messages: ['bad pipeline'] });
  } finally { await cdp.close(); }
});

for (const { name, atMeasurement, atCapture, count, message } of [
  { name: 'GPU messages on the page', atMeasurement: { gpuErrors: ['bad binding'] }, count: 1, message: 'bad binding' },
  { name: 'GPU messages in stats', atMeasurement: { statErrors: ['bad shader'] }, count: 1, message: 'bad shader' },
  { name: 'a late GPU counter', atCapture: { statErrors: 2 }, count: 2 },
  { name: 'a mirrored GPU message', atMeasurement: { gpuErrors: ['bad usage'] }, atCapture: { gpuErrors: ['bad usage'], statErrors: ['bad usage'] }, count: 1, message: 'bad usage' },
  { name: 'a page error during readback', atCapture: { error: 'invalid frame' }, count: 0 },
]) {
  test(`shot.ts rejects ${name} even without a console event`, async () => {
    const cdp = await startFakeCdp(pageBrowser({ atMeasurement, atCapture }));
    try {
      const { root, out } = pageRoot();
      const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--frames', '2', '--out', out,
        '--cdp', `127.0.0.1:${cdp.port}`], process.env);
      assert.equal(run.code, 1, JSON.stringify(run.json?.gpuErrors));
      assert.equal(run.json?.ok, false);
      assert.match(run.json?.error, count ? /GPU validation error/ : /invalid frame/);
      assert.equal(run.json?.gpuErrors.count, count);
      if (message) assert.deepEqual(run.json?.gpuErrors.messages, [message]);
      assert.equal(run.json?.frameIntervalMs.count, 2);
      assert.deepEqual(run.json?.stats.gpuErrors, atMeasurement?.statErrors);
    } finally { await cdp.close(); }
  });
}

test('shot.ts --cdp drives a running Chrome without adb and closes only its own tabs', async () => {
  const browser = pageBrowser();
  const cdp = await startFakeCdp(browser, { host: 'some-other-name' });
  try {
    const s = shim([]);
    const { root, out } = pageRoot();
    const run = await shot(['--page', 'page.html', '--root', root, '--mode', 'plain', '--frames', '2', '--out', out, '--cdp', `127.0.0.1:${cdp.port}`, '--size', '800x600'], s.env);
    assert.equal(run.code, 0, run.json?.error);
    const r = run.json!;
    assert.deepEqual(r.target, { kind: 'cdp', endpoint: `127.0.0.1:${cdp.port}` });
    assert.equal(r.device.source, 'browser');
    assert.equal(r.device.android, null);
    assert.equal(r.device.thermal.before, null);
    assert.match(r.device.label, /as the browser reports it/);
    // --size asks for the override, so the run is at that viewport.
    assert.deepEqual(r.size, { width: 800, height: 600 });
    assert.ok(cdp.received.some(c => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.width === 800));
    assert.ok(!cdp.received.some(c => c.method === 'Browser.close'));
    assert.deepEqual(browser.closed, ['T1', 'T2']);
    assert.deepEqual(s.calls(), [], 'no adb');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(cdp.connections.open, 0);
  } finally { await cdp.close(); }
  const nothing = pageRoot();
  const refused = await shot(['--page', 'page.html', '--root', nothing.root, '--out', nothing.out, '--cdp', '127.0.0.1:9', '--headful'], process.env);
  assert.match(refused.json!.error, /--headful starts a local Chrome/);
  const closed = await shot(['--page', 'page.html', '--root', nothing.root, '--out', nothing.out, '--cdp', '127.0.0.1:9'], process.env);
  assert.match(closed.json!.error, /No DevTools endpoint answered at http:\/\/127\.0\.0\.1:9\/json\/version/);
});

test('connectEndpoint uses the address it was given, and browserFacts closes its tab', async () => {
  const browser = pageBrowser();
  const cdp = await startFakeCdp(browser, { host: 'unreachable.invalid' });
  try {
    const remote = await connectEndpoint(`localhost:${cdp.port}`);
    assert.equal(remote.ws, `ws://localhost:${cdp.port}/devtools/browser/fake-id`);
    assert.equal(remote.product, 'Chrome/131.0.6778.39');
    assert.deepEqual(await browserFacts(remote.cdp, 'http://localhost:1/x'), FACTS);
    assert.deepEqual(browser.closed, ['T1']);
    remote.cdp.close();
    const direct = await connectEndpoint(`ws://127.0.0.1:${cdp.port}/devtools/browser/fake-id`);
    direct.cdp.close();
  } finally { await cdp.close(); }
  const bare = await startFakeCdp(() => ({}), { version: { Browser: 'Chrome/1' } });
  try {
    await assert.rejects(connectEndpoint(String(bare.port)), /\/json\/version names no browser WebSocket/);
  } finally { await bare.close(); }
});

test('a failed adb reverse does not remove another application’s existing mapping', async () => {
  const match = `^-s ${SERIAL} reverse --no-rebind tcp:4180 tcp:4180$`;
  const s = shim([{ match, code: 1, stderr: 'error: cannot rebind the existing reverse' }, ...phone()]);
  s.use();
  const device = await AndroidDevice.open({ env: s.env });
  await assert.rejects(device.reverse(4180), /cannot rebind/);
  assert.deepEqual(await device.close(), []);
  assert.ok(!s.calls().some(call => call.includes('reverse --remove')));
});

test('a silent Browser.getVersion closes its DevTools connection after the command deadline', async () => {
  const cdp = await startFakeCdp(() => new Promise<never>(() => {}));
  try {
    await assert.rejects(connectEndpoint(`ws://127.0.0.1:${cdp.port}/devtools/browser/fake-id`, 1000),
      /Browser.getVersion: no DevTools reply within 1000 ms/);
    assert.deepEqual(cdp.received.map(command => command.method), ['Browser.getVersion']);
  } finally { await cdp.close(); }
});
